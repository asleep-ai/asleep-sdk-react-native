import ExpoModulesCore
import AsleepSDK

private let trackingStart = TrackingStartGate<Promise>()

public class AsleepModule: Module {
    private var trackingManager: Asleep.SleepTrackingManager? {
        TrackingBridge.shared.manager(for: self)
    }
    private var reportManager: Asleep.Reports?
    private(set) var config: Asleep.Config?
    private var isLogEnabled = false
    // Each initAsleepConfig call gets its own SDK delegate, so a callback can only
    // settle the promise of the call that caused it. Only the most recent call's
    // delegate may change the module's user config: an answer that arrives after a
    // newer call started is ignored (per-user calls stay blocked until the app
    // initializes again), so it can never re-activate a previous user. Only the
    // current delegate is retained; replacing it releases the older one.
    private let initLock = NSLock()
    private var currentInit: InitCallDelegate?
    // The SDK ignores initAsleepConfig without any callback while tracking is
    // starting or stopping, or while a previous init is still waiting for its
    // response (Asleep.swift isInitIgnoredWhileTrackingTransition, 3.3.3). Such a
    // call is rejected after this timeout so it cannot block every later init.
    fileprivate static let initResponseTimeout: TimeInterval = 60

    public func definition() -> ModuleDefinition {
        Name("Asleep")

        OnCreate {
            TrackingBridge.shared.bind(self)
        }

        Events("onTrackingCreated")
        Events("onTrackingUploaded")
        Events("onTrackingClosed")
        Events("onTrackingFailed")
        Events("onTrackingInterrupted")
        Events("onTrackingResumed")
        Events("onMicPermissionDenied")
        Events("onUserJoined")
        Events("onUserJoinFailed")
        Events("onUserDeleted")

        Events("onDebugLog")
        Events("onSetupDidComplete")
        Events("onSetupDidFail")
        Events("onSetupInProgress")
        Events("onAnalysisResult")

        // JS validates that exactly one credential form is present: apiKey, or appId + appSecret,
        // and validates productInfo. A nil productInfo skips product registration.
        // Settles from setupDidComplete/setupDidFail: tracking must not start earlier.
        AsyncFunction("setup") { (credentials: SetupCredentialsRecord, baseUrl: String?, callbackUrl: String?, service: String?, enableODA: Bool?, productInfo: ProductInfoRecord?, promise: Promise) in
            guard !trackingStart.isPending, !Asleep.isSleepTrackingAlive() else {
                promise.reject("INVALID_STATE", "Recording is active")
                return
            }
            // setup() may switch credentials; drop the previous user config until the
            // next userDidJoin so per-user calls never run as the previous user.
            self.config = nil
            self.reportManager = nil
            // A join that answers after its timeout must not restore that user either.
            self.initLock.lock()
            if self.currentInit?.isSettled == true { self.currentInit = nil }
            self.initLock.unlock()
            var product: Asleep.ProductInfo?
            if let productInfo = productInfo {
                guard let identifierType = Asleep.ProductIdentifierType(rawValue: productInfo.identifierType) else {
                    promise.reject("INVALID_ARGUMENT", "Unknown productInfo.identifierType: \(productInfo.identifierType)")
                    return
                }
                product = Asleep.ProductInfo(model: productInfo.model,
                                             identifierType: identifierType,
                                             identifierValue: productInfo.identifierValue)
            }
            guard let setupDelegate = SetupCallDelegate.begin(module: self, promise: promise) else {
                promise.reject("OPERATION_IN_PROGRESS", "setup is already in progress")
                return
            }
            Asleep.setLogger(self)
            if let appId = credentials.appId, let appSecret = credentials.appSecret {
                Asleep.setup(appId: appId,
                            appSecret: appSecret,
                            baseUrl: URL(string: baseUrl ?? ""),
                            callbackUrl: URL(string: callbackUrl ?? ""),
                            service: service,
                            enableODA: enableODA ?? false,
                            productInfo: product,
                            delegate: setupDelegate)
            } else {
                Asleep.setup(apiKey: credentials.apiKey ?? "",
                            baseUrl: URL(string: baseUrl ?? ""),
                            callbackUrl: URL(string: callbackUrl ?? ""),
                            service: service,
                            enableODA: enableODA ?? false,
                            productInfo: product,
                            delegate: setupDelegate)
            }
        }

        // Resolves with { userId } when this call's user join completes and rejects
        // when it fails or the SDK never answers, matching Android. A call while
        // another is still unsettled rejects without touching it.
        AsyncFunction("initAsleepConfig") { (apiKey: String?, appId: String?, appSecret: String?, userId: String?, baseUrl: String?, callbackUrl: String?, promise: Promise) in
            guard !trackingStart.isPending, !Asleep.isSleepTrackingAlive() else {
                promise.reject("INVALID_STATE", "Cannot join while a recording is active")
                return
            }
            let callDelegate = InitCallDelegate(module: self, promise: promise)
            self.initLock.lock()
            if let current = self.currentInit, !current.isSettled {
                self.initLock.unlock()
                promise.reject("OPERATION_IN_PROGRESS", "initAsleepConfig is already in progress")
                return
            }
            self.currentInit = callDelegate
            self.initLock.unlock()
            callDelegate.startTimeout()
            // Drop the previous user's config until a join delivers the new one, so
            // metadata and report calls never run as the previous user.
            self.config = nil
            self.reportManager = nil
            Asleep.setLogger(self)
            if let appId = appId, let appSecret = appSecret {
                Asleep.initAsleepConfig(appId: appId,
                                        appSecret: appSecret,
                                        userId: userId,
                                        baseUrl: URL(string: baseUrl ?? ""),
                                        callbackUrl: URL(string: callbackUrl ?? ""),
                                        delegate: callDelegate)
            } else {
                Asleep.initAsleepConfig(apiKey: apiKey,
                                        userId: userId,
                                        baseUrl: URL(string: baseUrl ?? ""),
                                        callbackUrl: URL(string: callbackUrl ?? ""),
                                        delegate: callDelegate)
            }
        }

        // Gates SDK log forwarding natively so disabled logs never cross the
        // bridge — every forwarded line lands in addLog, and `log` is returned
        // from useAsleep(), so unconditional forwarding re-renders consumers.
        Function("enableLog") { (enabled: Bool) in
            self.isLogEnabled = enabled
        }

        AsyncFunction("isSleepTrackingAlive") { () -> Bool in
            return Asleep.isSleepTrackingAlive()
        }

        AsyncFunction("connectSleepTracking") { () -> Bool in
            // The process-wide delegate already targets this module.
            return self.trackingManager != nil && Asleep.isSleepTrackingAlive()
        }

        AsyncFunction("startTracking") { (config: [String: Any]?, promise: Promise) in
            // The manager outlives a failed setup or join and still holds the
            // previous user's config, so it alone does not permit a start.
            guard self.config != nil, let trackingManager = self.trackingManager else {
                promise.reject("UNINITIALIZED_CONFIG", "AsleepConfig is not initialized")
                return
            }
            guard !Asleep.isSleepTrackingAlive(), let id = trackingStart.begin(promise) else {
                promise.reject("OPERATION_IN_PROGRESS", "Tracking is already active")
                return
            }

            var additionalOptions: AVAudioSession.CategoryOptions = []
            if let iosConfig = config?["ios"] as? [String: Any],
               let optionNames = iosConfig["audioSessionOptions"] as? [String] {
                for name in optionNames {
                    switch name {
                    case "duckOthers":
                        additionalOptions.insert(.duckOthers)
                    case "allowAirPlay":
                        additionalOptions.insert(.allowAirPlay)
                    case "allowBluetooth":
                        additionalOptions.insert(.allowBluetooth)
                    case "allowBluetoothA2DP":
                        additionalOptions.insert(.allowBluetoothA2DP)
                    default:
                        sendEvent("onDebugLog", ["message": "Unknown audio session option: \(name)"])
                    }
                }
            }

            // didCreate and the timeout run on main. In 3.3.3 a stop during
            // startup is deferred until creation (TrackingOrchestrator.swift:292).
            DispatchQueue.main.asyncAfter(deadline: .now() + 60) {
                let alive = Asleep.isSleepTrackingAlive()
                guard let call = trackingStart.expire(id, stopRequested: alive) else { return }
                // A failed create can leave the recorder running without a session.
                trackingManager.stopTracking()
                call.reject("START_TRACKING_FAILED", "No start confirmation within 60 seconds")
            }
            trackingManager.startTracking(additionalAudioSessionOptions: additionalOptions)
        }

        // Range bounds are epoch milliseconds; JS validates start < end before calling.
        AsyncFunction("stopTracking") { (analysisStartMs: Double?, analysisEndMs: Double?) -> Void in
            guard Asleep.isSleepTrackingAlive() else {
                self.trackingManager?.stopTracking()
                throw Exception(name: "TRACKING_INACTIVE", description: "No active recording", code: "TRACKING_INACTIVE")
            }
            guard let trackingManager = self.trackingManager else {
                throw NSError(domain: "AsleepModule", code: 1, userInfo: [NSLocalizedDescriptionKey: "Tracking manager not initialized"])
            }
            if let analysisStartMs = analysisStartMs, let analysisEndMs = analysisEndMs {
                trackingManager.stopTracking(analysisStartTime: Date(timeIntervalSince1970: analysisStartMs / 1000),
                                             analysisEndTime: Date(timeIntervalSince1970: analysisEndMs / 1000))
            } else {
                trackingManager.stopTracking()
            }
        }

        AsyncFunction("resumeTracking") { () -> Void in
            guard let trackingManager = self.trackingManager else {
                throw NSError(domain: "AsleepModule", code: 1, userInfo: [NSLocalizedDescriptionKey: "Tracking manager not initialized"])
            }
            trackingManager.resumeTracking()
        }

        AsyncFunction("getReport") { (sessionId: String) -> [String: Any] in
            sendEvent("onDebugLog", ["message": "getReport"])

            guard let reportManager = self.reportManager else {
                sendEvent("onDebugLog", ["message": "Reports not initialized"])
                throw NSError(domain: "AsleepModule", code: 2, userInfo: [NSLocalizedDescriptionKey: "Reports not initialized"])
            }
            do {
                let report = try await reportManager.report(sessionId: sessionId)
                sendEvent("onDebugLog", ["message": "report: \(report)"])

                return try report.asDictionary()
            } catch {
                sendEvent("onDebugLog", ["message": "Error getting report: \(error)"])
                throw reportRejection("REPORT_ERROR", error)
            }
        }

        AsyncFunction("getReportList") { (fromDate: String, toDate: String) -> [[String: Any]] in
            guard let reportManager = self.reportManager else {
                throw NSError(domain: "AsleepModule", code: 2, userInfo: [NSLocalizedDescriptionKey: "Reports not initialized"])
            }
            let reportList: [Asleep.Model.SleepSession]
            do {
                reportList = try await reportManager.reports(fromDate: fromDate, toDate: toDate, limit: 100)
            } catch {
                throw reportRejection("GET_REPORT_LIST_FAILED", error)
            }
            sendEvent("onDebugLog", ["message": "reportList: \(reportList)"])
            let dictionary: [[String: Any]] = reportList.map { $0.toDictionary() }
            return dictionary
        }

        AsyncFunction("deleteSession") { (sessionId: String) -> Void in
            guard let reportManager = self.reportManager else {
                throw NSError(domain: "AsleepModule", code: 2, userInfo: [NSLocalizedDescriptionKey: "Reports not initialized"])
            }
            sendEvent("onDebugLog", ["message": "deleteSession: \(sessionId)"])
            do {
                try await reportManager.deleteReport(sessionId: sessionId)
            } catch {
                throw reportRejection("DELETE_ERROR", error)
            }
            sendEvent("onDebugLog", ["message": "deleteSession completed"])
        }

        AsyncFunction("getAverageReport") { (fromDate: String, toDate: String) -> [String: Any] in
            sendEvent("onDebugLog", ["message": "getAverageReport"])

            guard let reportManager = self.reportManager else {
                sendEvent("onDebugLog", ["message": "Reports not initialized"])
                throw NSError(domain: "AsleepModule", code: 2, userInfo: [NSLocalizedDescriptionKey: "Reports not initialized"])
            }
            do {
                let averageReport = try await reportManager.getAverageReport(fromDate: fromDate, toDate: toDate)
                sendEvent("onDebugLog", ["message": "averageReport: \(averageReport)"])

                return try averageReport.asDictionary()
            } catch {
                sendEvent("onDebugLog", ["message": "Error getting average report: \(error)"])
                throw reportRejection("AVERAGE_REPORT_ERROR", error)
            }
        }

        // Resolves when the server accepts the request; the completion block is
        // not called on the main queue (Reports.Interface.swift). Range bounds are
        // epoch milliseconds and are always passed explicitly (null when absent).
        AsyncFunction("reanalyze") { (sessionId: String, analysisStartMs: Double?, analysisEndMs: Double?, promise: Promise) in
            guard let reportManager = self.reportManager else {
                promise.reject("MISSING_PREREQUISITE", "Reports not initialized")
                return
            }
            let completion: (String?, Asleep.AsleepError?) -> Void = { _, error in
                if let error = error {
                    let sdkCode = error.errorCode.code
                    // 11009 invalidParameter: start >= end (JS validates this first).
                    let code = sdkCode == 11009 ? "INVALID_ARGUMENT" : "REANALYZE_FAILED"
                    promise.reject(sdkRejection(code, sdkCode: sdkCode, message: sdkMessage(error)))
                } else {
                    promise.resolve(nil)
                }
            }
            if let analysisStartMs = analysisStartMs, let analysisEndMs = analysisEndMs {
                reportManager.reanalyze(sessionId: sessionId,
                                        analysisStartTime: Date(timeIntervalSince1970: analysisStartMs / 1000),
                                        analysisEndTime: Date(timeIntervalSince1970: analysisEndMs / 1000),
                                        completionBlock: completion)
            } else {
                reportManager.reanalyze(sessionId: sessionId, completionBlock: completion)
            }
        }

        // Promise style (not a throwing AsyncFunction) so rejections carry the SDK message
        // as-is instead of Expo's "Calling the '...' function has failed" wrapper,
        // matching reanalyze and Android.
        AsyncFunction("saveUserMetadata") { (metadata: UserMetadataRecord, promise: Promise) in
            Task {
                do {
                    try await self.saveUserMetadata(metadata)
                    promise.resolve(nil)
                } catch let exception as Exception {
                    promise.reject(exception)
                } catch {
                    promise.reject(sdkRejection("SAVE_USER_METADATA_FAILED", sdkCode: 27000, message: error.localizedDescription))
                }
            }
        }

        AsyncFunction("fetchUserMetadata") { (promise: Promise) in
            Task {
                do {
                    promise.resolve(try await self.fetchUserMetadata())
                } catch let exception as Exception {
                    promise.reject(exception)
                } catch {
                    promise.reject(sdkRejection("FETCH_USER_METADATA_FAILED", sdkCode: 27100, message: error.localizedDescription))
                }
            }
        }

        Function("isTracking") { () -> Bool in
            return self.trackingManager != nil && Asleep.isSleepTrackingAlive()
        }

        AsyncFunction("hasRequiredPermissions") { () -> Bool in
            return AVAudioSession.sharedInstance().recordPermission == .granted
        }

        // Deprecated method for backward compatibility
        AsyncFunction("requestMicrophonePermission") { () -> Bool in
            let audioSession = AVAudioSession.sharedInstance()
            var permissionGranted = false
            let semaphore = DispatchSemaphore(value: 0)

            audioSession.requestRecordPermission { granted in
                permissionGranted = granted
                semaphore.signal()
            }

            semaphore.wait()
            return permissionGranted
        }

        AsyncFunction("requestRequiredPermissions") { () -> Bool in
            let audioSession = AVAudioSession.sharedInstance()
            var permissionGranted = false
            let semaphore = DispatchSemaphore(value: 0)
            audioSession.requestRecordPermission { granted in
                permissionGranted = granted
                if granted {
                    self.sendEvent("onDebugLog", ["message": "Microphone permission granted"])
                } else {
                    self.sendEvent("onDebugLog", ["message": "Microphone permission denied"])
                }
                semaphore.signal()
            }
            semaphore.wait()
            return permissionGranted
        }

        AsyncFunction("requestAnalysis") { () -> [String: Any]? in
            guard let trackingManager = self.trackingManager else {
                throw NSError(domain: "AsleepModule", code: 1, userInfo: [NSLocalizedDescriptionKey: "Tracking manager not initialized"])
            }

            trackingManager.requestAnalysis()
            let ackData: [String: Any] = [
                "status": "requested",
                "timestamp": Date().timeIntervalSince1970 * 1000
            ]
            return ackData
        }

        // Battery optimization stub - not applicable on iOS
        Function("isBatteryOptimizationExempted") { () -> Bool in
            // iOS doesn't have battery optimization like Android
            return true
        }

        AsyncFunction("requestBatteryOptimizationExemption") { (promise: Promise) in
            // Not applicable on iOS
            promise.resolve(true)
        }
    }
}

// Expo rejections carry only a code string and a message. JS normalizeError
// splits "<CODE>:<sdkCode>" back into AsleepError.code and AsleepError.sdkCode.
// AsleepError is not a LocalizedError, so localizedDescription is only the generic
// "The operation couldn't be completed" text. Prefer the SDK/server message.
private func sdkMessage(_ error: Asleep.AsleepError) -> String {
    if let message = error.errorCode.message, !message.isEmpty { return message }
    return String(describing: error)
}

private func sdkRejection(_ code: String, sdkCode: Int, message: String) -> Exception {
    let encoded = "\(code):\(sdkCode)"
    return Exception(name: encoded, description: message, code: encoded)
}

// Report failures use the same codes as Android. Errors from outside the SDK
// have no documented code and pass through.
private func reportRejection(_ code: String, _ error: Error) -> Error {
    guard let error = error as? Asleep.AsleepError else { return error }
    return sdkRejection(code, sdkCode: error.errorCode.code, message: sdkMessage(error))
}

struct SetupCredentialsRecord: Record {
    @Field var apiKey: String?
    @Field var appId: String?
    @Field var appSecret: String?
}

struct ProductInfoRecord: Record {
    @Field var model: String = ""
    @Field var identifierType: String = ""
    @Field var identifierValue: String = ""
}

struct UserMetadataRecord: Record {
    @Field var birthYear: Int?
    @Field var birthMonth: Int?
    @Field var birthDay: Int?
    @Field var gender: String?
    @Field var height: Double?
    @Field var weight: Double?
}

/// The SDK delegate for one setup call. The SDK ignores a setup that overlaps
/// another one, without a callback, so the active call is tracked for the whole
/// process: a JS reload must not leave the next setup waiting forever.
private final class SetupCallDelegate: AsleepSetupDelegate {
    private static let lock = NSLock()
    private static var active: SetupCallDelegate?

    private weak var module: AsleepModule?
    private let promise: Promise

    private init(module: AsleepModule, promise: Promise) {
        self.module = module
        self.promise = promise
    }

    static func begin(module: AsleepModule, promise: Promise) -> SetupCallDelegate? {
        lock.lock()
        defer { lock.unlock() }
        guard active == nil else { return nil }
        let call = SetupCallDelegate(module: module, promise: promise)
        active = call
        return call
    }

    private func finish() -> Bool {
        Self.lock.lock()
        defer { Self.lock.unlock() }
        guard Self.active === self else { return false }
        Self.active = nil
        return true
    }

    func setupDidComplete() {
        guard finish() else { return }
        module?.sendEvent("onSetupDidComplete", [:])
        promise.resolve(nil)
    }

    func setupDidFail(error: Asleep.AsleepError) {
        guard finish() else { return }
        module?.sendEvent("onSetupDidFail", [
            "error": error.localizedDescription,
            "caseName": String(describing: error),
            "code": (error as NSError).code,
            "sdkCode": error.errorCode.code
        ])
        promise.reject(sdkRejection("SETUP_FAILED", sdkCode: error.errorCode.code, message: sdkMessage(error)))
    }

    func setupInProgress(progress: Int) {
        module?.sendEvent("onSetupInProgress", ["progress": progress])
    }
}

extension AsleepModule {
    private func saveUserMetadata(_ metadata: UserMetadataRecord) async throws {
        guard let config = self.config else {
            throw Exception(name: "MISSING_PREREQUISITE", description: "AsleepConfig is not initialized", code: "MISSING_PREREQUISITE")
        }
        var gender: Asleep.Model.Gender?
        if let rawGender = metadata.gender {
            guard let parsed = Asleep.Model.Gender(rawValue: rawGender) else {
                throw sdkRejection("INVALID_ARGUMENT", sdkCode: 27400, message: "Unknown gender: \(rawGender)")
            }
            gender = parsed
        }
        let model = Asleep.Model.UserMetadata(birthYear: metadata.birthYear,
                                              birthMonth: metadata.birthMonth,
                                              birthDay: metadata.birthDay,
                                              gender: gender,
                                              height: metadata.height,
                                              weight: metadata.weight)
        do {
            try await Asleep.saveUserMetadata(model, config: config)
        } catch let error as Asleep.AsleepError {
            let sdkCode = error.errorCode.code
            throw sdkRejection(sdkCode == 27400 ? "INVALID_ARGUMENT" : "SAVE_USER_METADATA_FAILED", sdkCode: sdkCode, message: sdkMessage(error))
        } catch {
            // Non-SDK failures (e.g. URLError) map to ERR_SAVE_METADATA_FAILED.
            throw sdkRejection("SAVE_USER_METADATA_FAILED", sdkCode: 27000, message: error.localizedDescription)
        }
    }

    private func fetchUserMetadata() async throws -> [String: Any]? {
        guard let config = self.config else {
            throw Exception(name: "MISSING_PREREQUISITE", description: "AsleepConfig is not initialized", code: "MISSING_PREREQUISITE")
        }
        let metadata: Asleep.Model.UserMetadata?
        do {
            metadata = try await Asleep.fetchUserMetadata(config: config)
        } catch let error as Asleep.AsleepError {
            throw sdkRejection("FETCH_USER_METADATA_FAILED", sdkCode: error.errorCode.code, message: sdkMessage(error))
        } catch {
            // Non-SDK failures (e.g. URLError) map to ERR_FETCH_METADATA_FAILED.
            throw sdkRejection("FETCH_USER_METADATA_FAILED", sdkCode: 27100, message: error.localizedDescription)
        }
        return try metadata?.asDictionary()
    }

}

extension AsleepModule: AsleepConfigDelegate {
    public func userDidJoin(userId: String, config: Asleep.Config) {
        applyUserJoin(userId: userId, config: config)
    }

    public func didFailUserJoin(error: Asleep.AsleepError) {
        applyUserJoinFailure(error: error)
    }

    public func userDidDelete(userId: String) {
        sendEvent("onUserDeleted", ["userId": userId])
    }

    // The SDK is now configured for this user, whichever call it answers, so the
    // module state follows it and the event is always emitted. Only the calling
    // InitCallDelegate settles a promise.
    fileprivate func applyUserJoin(userId: String, config: Asleep.Config) {
        self.config = config
        TrackingBridge.shared.configure(config, for: self)
        self.reportManager = Asleep.createReports(config: config)
        sendEvent("onUserJoined", ["userId": userId])
    }

    fileprivate func applyUserJoinFailure(error: Asleep.AsleepError) {
        self.config = nil
        self.reportManager = nil
        sendEvent("onUserJoinFailed", [
            "error": error.localizedDescription,
            "caseName": String(describing: error),
            "code": (error as NSError).code,
            "sdkCode": error.errorCode.code
        ])
    }

    fileprivate func isCurrentInit(_ callDelegate: InitCallDelegate) -> Bool {
        initLock.lock()
        defer { initLock.unlock() }
        return currentInit === callDelegate
    }
}

/// The SDK delegate for one initAsleepConfig call. Settles its promise at most once.
final class InitCallDelegate: AsleepConfigDelegate {
    private weak var module: AsleepModule?
    private let promise: Promise
    private let lock = NSLock()
    private var settled = false

    init(module: AsleepModule, promise: Promise) {
        self.module = module
        self.promise = promise
    }

    var isSettled: Bool {
        lock.lock()
        defer { lock.unlock() }
        return settled
    }

    func startTimeout() {
        DispatchQueue.global().asyncAfter(deadline: .now() + AsleepModule.initResponseTimeout) { [weak self] in
            guard let self = self else { return }
            // The module keeps this delegate while it is the current call, so a late
            // answer can still configure the module if no newer call has started.
            self.settle { promise in
                promise.reject("INITIALIZATION_FAILED", "initAsleepConfig got no response from the SDK within \(Int(AsleepModule.initResponseTimeout)) s (it ignores init while tracking is starting or stopping, or while a previous init is pending)")
            }
        }
    }

    func userDidJoin(userId: String, config: Asleep.Config) {
        guard let module = module, module.isCurrentInit(self) else {
            module?.sendEvent("onDebugLog", ["message": "Ignored a user join for a superseded initAsleepConfig call"])
            return
        }
        module.applyUserJoin(userId: userId, config: config)
        settle { $0.resolve(["userId": userId]) }
    }

    func didFailUserJoin(error: Asleep.AsleepError) {
        guard let module = module, module.isCurrentInit(self) else {
            module?.sendEvent("onDebugLog", ["message": "Ignored a user join failure for a superseded initAsleepConfig call"])
            return
        }
        module.applyUserJoinFailure(error: error)
        settle { $0.reject(sdkRejection("INITIALIZATION_FAILED", sdkCode: error.errorCode.code, message: sdkMessage(error))) }
    }

    func userDidDelete(userId: String) {
        module?.userDidDelete(userId: userId)
    }

    private func settle(_ action: (Promise) -> Void) {
        lock.lock()
        if settled {
            lock.unlock()
            return
        }
        settled = true
        lock.unlock()
        action(promise)
    }
}

// The native manager survives JS reloads (Asleep.swift:875, 3.3.3).
// Route its callbacks to the current runtime without retaining an old module.
// Keep didCreate() off BaseModule, where Expo also uses it for its own lifecycle.
private final class TrackingBridge: AsleepSleepTrackingManagerDelegate {
    static let shared = TrackingBridge()
    private let lock = NSLock()
    private weak var module: AsleepModule?
    private var trackingManager: Asleep.SleepTrackingManager?

    func bind(_ module: AsleepModule) {
        let active = Asleep.isSleepTrackingAlive()
        lock.lock()
        defer { lock.unlock() }
        self.module = module
        if !active { trackingManager = nil }
    }

    func configure(_ config: Asleep.Config, for owner: AsleepModule) {
        let manager = Asleep.createSleepTrackingManager(config: config, delegate: self)
        lock.lock()
        defer { lock.unlock() }
        if module === owner { trackingManager = manager }
    }

    func manager(for owner: AsleepModule) -> Asleep.SleepTrackingManager? {
        lock.lock()
        defer { lock.unlock() }
        return module === owner ? trackingManager : nil
    }

    private var currentManager: Asleep.SleepTrackingManager? {
        lock.lock()
        defer { lock.unlock() }
        return trackingManager
    }

    private func sendEvent(_ name: String, _ body: [String: Any?]) {
        lock.lock()
        let target = module
        lock.unlock()
        target?.sendEvent(name, body)
    }

    func didFail(error: Asleep.AsleepError) {
        let code = error.errorCode.code
        let fallbackMessage = "Tracking failed (SDK code \(code))"
        sendEvent("onDebugLog", ["message": fallbackMessage])

        var errorInfo: [String: Any] = ["error": error.localizedDescription]

        switch error {
        case .ODAIntegrityFail:
            errorInfo["code"] = "ODA_INTEGRITY_FAIL"
            errorInfo["message"] = "The model has been updated or the file is corrupted"
        case .networkOffline:
            errorInfo["code"] = "NETWORK_OFFLINE"
            errorInfo["message"] = "The Internet connection appears to be offline"
        case .unableODA:
            errorInfo["code"] = "UNABLE_ODA"
            errorInfo["message"] = "On-device analysis is not available"
        case .uploadTrackingTerminated(let msg):
            errorInfo["code"] = "UPLOAD_TRACKING_TERMINATED"
            errorInfo["message"] = msg
        case .interruptionRecoveryFailed(let attemptsCount):
            errorInfo["code"] = "INTERRUPTION_RECOVERY_FAILED"
            errorInfo["message"] = "Failed to recover from audio interruption after \(attemptsCount) attempts"
            errorInfo["attemptsCount"] = attemptsCount
        case .audioInitializationFailed:
            errorInfo["code"] = "AUDIO_INITIALIZATION_FAILED"
            errorInfo["message"] = "Audio recording could not be initialized and the recording engine has been torn down. resumeTracking() will not help; the session must be stopped and restarted."
        case .cannotActivateInBackground:
            errorInfo["code"] = "CANNOT_ACTIVATE_IN_BACKGROUND"
            errorInfo["message"] = "Recording could not resume in background. The SDK resumes by itself when the app returns to the foreground; ask the user to open the app."
        default:
            errorInfo["code"] = "UNKNOWN_ERROR"
            errorInfo["message"] = fallbackMessage
            errorInfo["caseName"] = String(describing: error)
        }
        // (error as NSError).code is the Swift enum declaration ordinal, not the
        // documented Asleep error code; kept for backward compatibility only.
        // It shifts when the SDK adds enum cases (3.3.x moved 38/39 to 59/60).
        errorInfo["errorCode"] = (error as NSError).code
        // Documented numeric code (10000-34999) via the SDK's errorCode computed
        // property — the v3.2.0+ recommended API (Asleep.Interface.swift). This is
        // what JS uses to classify errors, including cases in the default: arm.
        errorInfo["sdkCode"] = code

        sendEvent("onTrackingFailed", errorInfo)
        // Late upload or analysis errors do not reject a new start.
        if let failed = trackingStart.failedCreation(code: code) {
            failed.pending.reject(sdkRejection("START_TRACKING_FAILED", sdkCode: code, message: sdkMessage(error)))
            cleanUpFailedCreation(failed.id, manager: currentManager)
            return
        }
        switch code {
        case 10000...10002, 11001...11003, 11008, 11010, 11403, 11404, 11500, 22000...22999:
            trackingStart.finish()?.reject(sdkRejection("START_TRACKING_FAILED", sdkCode: code, message: sdkMessage(error)))
        default:
            break
        }
    }

    // didFail runs before start unwinds. A stop during that interval is
    // deferred and dropped if no session opened (TrackingOrchestrator:295).
    private func cleanUpFailedCreation(_ id: UUID, manager: Asleep.SleepTrackingManager?, probes: Int = 100) {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.02) {
            let done = trackingStart.cleanUp(id, alive: Asleep.isSleepTrackingAlive(), lastProbe: probes == 1) {
                manager?.stopTracking()
            }
            if !done { self.cleanUpFailedCreation(id, manager: manager, probes: probes - 1) }
        }
    }

    func didCreate() {
        switch trackingStart.created() {
        case .started(let call):
            attemptGetSessionId(retriesLeft: 5, retryInterval: 1.0)
            call.resolve(nil)
        case .cancel:
            currentManager?.stopTracking()
        case .ignore:
            break
        }
    }

    private func attemptGetSessionId(retriesLeft: Int, retryInterval: TimeInterval) {
        guard Asleep.isSleepTrackingAlive() else { return }
        if let sessionId = currentManager?.getTrackingStatus().sessionId {
            sendEvent("onTrackingCreated", ["sessionId": sessionId])
            return
        }

        if retriesLeft > 0 {
            DispatchQueue.global().asyncAfter(deadline: .now() + retryInterval) { [weak self] in
                self?.attemptGetSessionId(retriesLeft: retriesLeft - 1, retryInterval: retryInterval)
            }
        } else {
            sendEvent("onTrackingCreated", [:])
        }
    }

    func didUpload(sequence: Int) {
        sendEvent("onTrackingUploaded", ["sequence": sequence])
    }

    func didClose(sessionId: String) {
        sendEvent("onTrackingClosed", ["sessionId": sessionId])
    }

    func didInterrupt() {
        sendEvent("onTrackingInterrupted", [:])
    }

    func didResume() {
        sendEvent("onTrackingResumed", [:])
    }

    func micPermissionWasDenied() {
        sendEvent("onMicPermissionDenied", [:])
        trackingStart.finish()?.reject("PERMISSION_DENIED", "Microphone permission was denied")
    }

    func analysing(session: Asleep.Model.Session) {
        sendEvent("onDebugLog", ["message": "Analysing session: \(session)"])

        // Convert session to dictionary and send as analysis result
        do {
            let sessionData = try session.asDictionary()
            sendEvent("onAnalysisResult", sessionData)
        } catch {
            sendEvent("onDebugLog", ["message": "Failed to convert session to dictionary: \(error)"])
        }
    }
}

// AsleepDebugLoggerDelegate is deprecated in 3.2.0 and removed in 3.3.0.
extension AsleepModule: AsleepLogger {
    private func sendLoggerEvent(level: String, tag: LogTag, msg: String, error: Error?) {
        var message = "[\(level)][\(tag.value)] \(msg)"
        if let error = error {
            message += " | \(error.localizedDescription)"
        }
        sendEvent("onDebugLog", ["message": message])
    }

    public func d(tag: LogTag, msg: String, error: Error?) {
        guard isLogEnabled else { return }
        sendLoggerEvent(level: "D", tag: tag, msg: msg, error: error)
    }

    public func e(tag: LogTag, msg: String, error: Error?) {
        guard isLogEnabled else { return }
        sendLoggerEvent(level: "E", tag: tag, msg: msg, error: error)
    }

    public func i(tag: LogTag, msg: String, error: Error?) {
        guard isLogEnabled else { return }
        sendLoggerEvent(level: "I", tag: tag, msg: msg, error: error)
    }

    public func w(tag: LogTag, msg: String, error: Error?) {
        guard isLogEnabled else { return }
        sendLoggerEvent(level: "W", tag: tag, msg: msg, error: error)
    }
}

extension Encodable {
  func asDictionary() throws -> [String: Any] {
    let encoder = JSONEncoder()
    encoder.dateEncodingStrategy = .iso8601
    let data = try encoder.encode(self)
    guard let dictionary = try JSONSerialization.jsonObject(with: data, options: .allowFragments) as? [String: Any] else {
      throw NSError()
    }
    return dictionary
  }
}

extension Asleep.Model.SleepSession {
    func toDictionary() -> [String: Any] {
        var dict: [String: Any] = [
            "sessionId": sessionId,
            "state": state.rawValue,
            "sessionStartTime": ISO8601DateFormatter().string(from: sessionStartTime),
            "createdTimezone": createdTimezone
        ]

        if let sessionEndTime = sessionEndTime {
            dict["sessionEndTime"] = ISO8601DateFormatter().string(from: sessionEndTime)
        }

        if let unexpectedEndTime = unexpectedEndTime {
            dict["unexpectedEndTime"] = ISO8601DateFormatter().string(from: unexpectedEndTime)
        }

        if let lastReceivedSeqNum = lastReceivedSeqNum {
            dict["lastReceivedSeqNum"] = lastReceivedSeqNum
        }

        if let timeInBed = timeInBed {
            dict["timeInBed"] = timeInBed
        }

        return dict
    }
}
