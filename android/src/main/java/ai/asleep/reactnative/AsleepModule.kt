package ai.asleep.reactnative

import ai.asleep.asleepsdk.Asleep
import ai.asleep.reactnative.TrackingLifecycle.Admission
import ai.asleep.asleepsdk.AsleepErrorCode
import ai.asleep.asleepsdk.data.AsleepConfig
import ai.asleep.asleepsdk.data.Gender
import ai.asleep.asleepsdk.data.ProductInfo
import ai.asleep.asleepsdk.data.UserInfo
import ai.asleep.asleepsdk.data.UserMetadata
import ai.asleep.asleepsdk.data.Report
import ai.asleep.asleepsdk.data.SleepSession
import ai.asleep.asleepsdk.tracking.Reports
import ai.asleep.asleepsdk.tracking.SleepTrackingManager
import com.google.gson.Gson
import com.google.gson.reflect.TypeToken
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record
import expo.modules.kotlin.Promise
import android.Manifest
import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.ServiceConnection
import android.os.Build
import android.os.IBinder
import androidx.core.app.ActivityCompat
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import androidx.lifecycle.LiveData
import androidx.lifecycle.MutableLiveData
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import android.app.Application
import kotlinx.coroutines.*
import kotlinx.coroutines.delay
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import android.os.DeadObjectException
import android.util.Log
import android.os.PowerManager
import android.provider.Settings
import android.net.Uri
import android.util.Patterns
import java.util.Date
import java.util.concurrent.atomic.AtomicReference
import android.os.Handler
import android.os.Looper

class AsleepModule : Module() {
    private val gson = Gson()
    
    private var _asleepConfig: AsleepConfig? = null
    
    private var _sessionId = MutableLiveData<String?>(null)
    val sessionId: LiveData<String?> get() = _sessionId

    private var _sequence = MutableLiveData<Int?>(null)
    val sequence: LiveData<Int?> get() = _sequence

    private var _reportManager: Reports? = null
    
    // Added variables to replace PreferenceHelper
    @Volatile private var isTracking = false
    // Identity of the credentials used for the last initAsleepConfig: "apiKey:<key>" or
    // "appId:<id>". Keys the reconnect short-circuit for both auth modes.
    private var savedCredentialId: String? = null
    private var savedUserId: String? = null
    // The most recent initAsleepConfig call. An answer for an older call is ignored.
    @Volatile private var currentInit: Any? = null

    val trackingState: LiveData<TrackingState> get() = _trackingState
    private var _trackingState = MutableLiveData(TrackingState.STATE_TRACKING_STOPPED)
    enum class TrackingState { STATE_TRACKING_STOPPED, STATE_TRACKING_STARTING, STATE_TRACKING_STARTED, STATE_TRACKING_STOPPING}

    companion object {
        private val trackingLifecycle = TrackingLifecycle()

        // Immediate start refusals do not tear down a running session. In
        // particular, later upload failures must not reject the start promise.
        private val START_REFUSALS = setOf(10000, 10001, 11001, 11002, 11008)

        public const val MICROPHONE_PERMISSION_REQUEST_CODE = 1001

        // The SDK ignores initAsleepConfig without a callback while it is initializing,
        // starting or stopping (Asleep.kt:484-487, 3.3.3). iOS uses the same limit.
        private const val INIT_RESPONSE_TIMEOUT_MS = 60_000L

        // Product registration retries can take three minutes without progress.
        private const val SETUP_INACTIVITY_TIMEOUT_MS = 300_000L

        // Error codes for which Android SDK 3.2.x-3.3.1 AsleepCore.onErrorCodeReceived tears
        // the session down and fires BOTH onFail and onFinish (dual dispatch). Only
        // these may suppress the follow-up onFinish; for any other code the native
        // session is still alive and a later onFinish is a genuine close.
        // Must stay in sync with the first 13 TERMINAL_TRACKING_SDK_CODES in src/AsleepStore.ts.
        private val TERMINAL_TRACKING_ERROR_CODES = setOf(
            11003, // ERR_AUDIO
            22000, 22401, 22409, 22422, 22500, // ERR_CREATE_*
            23499, // ERR_UPLOAD_TRACKING_TERMINATED
            24000, 24400, 24401, 24403, 24404, 24500, // ERR_CLOSE_*
        )
    }

    // Factory for the AsleepTrackingListener used by both connectSleepTracking
    // and beginSleepTracking. Pass a non-null `start` for beginSleepTracking
    // (resolved in onStart, rejected in onFail); pass null for connectSleepTracking
    // whose promise is resolved synchronously by the caller.
    //
    // failedTerminally guards against the Android SDK 3.2.x quirk of firing
    // onFinish after onFail for fatal errors. Without it JS receives both
    // onTrackingFailed and onTrackingClosed for one fatal error.
    private fun createTrackingListener(start: AtomicReference<Promise?>? = null): Asleep.AsleepTrackingListener {
        return object : Asleep.AsleepTrackingListener {
            private var failedTerminally = false
            private var started = false

            override fun onFail(errorCode: Int, detail: String) {
                // Only terminal codes kill the native session (and dual-fire onFinish,
                // which failedTerminally suppresses). For any other code tracking is
                // still running: keep isTracking and let a later onFinish through as a
                // genuine close.
                if (errorCode in TERMINAL_TRACKING_ERROR_CODES) {
                    failedTerminally = true
                    isTracking = false
                }
                sendEvent("onDebugLog", mapOf("message" to "Sleep tracking failed: $errorCode"))
                val code = if (errorCode == 23499) "UPLOAD_TRACKING_TERMINATED" else "TRACKING_FAILED"
                sendEvent("onTrackingFailed", mapOf(
                    "error" to detail,
                    "code" to code,
                    "message" to detail,
                    "errorCode" to errorCode,
                    "sdkCode" to errorCode
                ))
                if (failedTerminally || errorCode in START_REFUSALS) {
                    if (start != null) trackingLifecycle.finish(start)
                    start?.getAndSet(null)?.reject("TRACKING_FAILED", "Sleep tracking failed: $errorCode - $detail", null)
                }
            }

            override fun onFinish(sessionId: String?) {
                isTracking = false
                if (failedTerminally) {
                    sendEvent("onDebugLog", mapOf("message" to "onFinish suppressed (already failed)"))
                    return
                }
                sendEvent("onTrackingClosed", mapOf("sessionId" to (sessionId ?: "")))
                sendEvent("onDebugLog", mapOf("message" to "Sleep tracking finished"))
            }

            override fun onPerform(sequence: Int) {
                sendEvent("onTrackingUploaded", mapOf("sequence" to sequence))
                sendEvent("onDebugLog", mapOf("message" to "Sleep tracking performing: $sequence"))
            }

            override fun onStart(sessionId: String) {
                if (started || failedTerminally) return
                started = true
                val accepted = start?.getAndSet(null)
                if (start != null && accepted == null) {
                    trackingLifecycle.handleLate(start) { Asleep.endSleepTracking() }
                    return
                }
                isTracking = true
                if (start != null) trackingLifecycle.finish(start)
                sendEvent("onTrackingCreated", mapOf("sessionId" to sessionId))
                sendEvent("onDebugLog", mapOf("message" to "Sleep tracking started"))
                accepted?.resolve(mapOf("sessionId" to sessionId))
            }
        }
    }

    override fun definition() = ModuleDefinition {
        Name("Asleep")

        Events("onTrackingCreated", "onTrackingUploaded", "onTrackingClosed", "onTrackingFailed", 
               "onTrackingInterrupted", "onTrackingResumed", "onMicPermissionDenied",
               "onUserJoined", "onUserJoinFailed", "onUserDeleted", "onDebugLog",
               "onSetupDidComplete", "onSetupDidFail", "onSetupInProgress", "onAnalysisResult")

        // JS validates the credential form and productInfo. Credentials travel as one record
        // because AsyncFunction accepts at most eight parameters including the promise.
        // A null productInfo skips product registration.
        AsyncFunction("setup") { credentials: SetupCredentialsRecord, baseUrl: String?, callbackUrl: String?, service: String?, enableODA: Boolean?, productInfo: ProductInfoRecord?, promise: Promise ->
            val apiKey = credentials.apiKey
            val appId = credentials.appId
            val appSecret = credentials.appSecret
            val product = productInfo?.let { record ->
                val identifierType = when (record.identifierType) {
                    "serial" -> Asleep.ProductIdentifierType.SERIAL
                    "mac_address" -> Asleep.ProductIdentifierType.MAC_ADDRESS
                    else -> {
                        promise.reject("INVALID_ARGUMENT", "Unknown productInfo.identifierType: ${record.identifierType}", null)
                        return@AsyncFunction
                    }
                }
                ProductInfo(record.model, identifierType, record.identifierValue)
            }
            // Asleep.kt:130-137,169-177 (3.3.3) ignores overlapping setup and
            // setup during tracking without ever invoking the listener.
            val call = Any()
            var admitted = false
            try {
                val context = appContext.reactContext!!.applicationContext as Application
                when (trackingLifecycle.begin(call) { Asleep.isSleepTrackingAlive(context) }) {
                    Admission.BUSY -> {
                        promise.reject("OPERATION_IN_PROGRESS", "Setup or start is already pending", null)
                        return@AsyncFunction
                    }
                    Admission.ACTIVE -> {
                        promise.reject("INVALID_STATE", "Cannot set up while recording", null)
                        return@AsyncFunction
                    }
                    Admission.ACCEPTED -> admitted = true
                }
                // Only an accepted setup may invalidate the current owner's config.
                currentInit = null
                _asleepConfig = null
                _reportManager = null
                val handler = Handler(Looper.getMainLooper())
                val timeout = Runnable {
                    if (trackingLifecycle.expire(call)) {
                        promise.reject("SETUP_FAILED", "No setup progress or response within five minutes", null)
                    }
                }
                val setupListener = object : Asleep.AsleepSetupListener {
                    override fun onComplete() {
                        if (!trackingLifecycle.finish(call)) {
                            trackingLifecycle.handleLate(call) {
                                sendEvent("onSetupDidComplete", emptyMap<String, Any>())
                            }
                            return
                        }
                        handler.removeCallbacks(timeout)
                        try {
                            sendEvent("onSetupDidComplete", emptyMap<String, Any>())
                        } finally {
                            promise.resolve("Setup completed")
                        }
                    }

                    override fun onProgress(progress: Int) {
                        // SetupTask.kt:49 (3.3.3) reports model download progress.
                        // Progress and the timeout both run on the main looper.
                        val active = trackingLifecycle.progress(call) {
                            handler.removeCallbacks(timeout)
                            handler.postDelayed(timeout, SETUP_INACTIVITY_TIMEOUT_MS)
                        }
                        if (!active) return
                        sendEvent("onSetupInProgress", mapOf("progress" to progress))
                        sendEvent("onDebugLog", mapOf("message" to "Setup progress: $progress%"))
                    }

                    override fun onFail(errorCode: Int, detail: String) {
                        if (!trackingLifecycle.finish(call)) return
                        handler.removeCallbacks(timeout)
                        try {
                            sendEvent("onSetupDidFail", mapOf("error" to detail, "sdkCode" to errorCode))
                        } finally {
                            rejectWithSdkCode(promise, "SETUP_FAILED", errorCode, "Setup failed: $errorCode - $detail")
                        }
                    }
                }

                if (!isUsableBaseUrl(baseUrl)) {
                    setupListener.onFail(AsleepErrorCode.ERR_INVALID_URL, "Invalid URL format: $baseUrl")
                    return@AsyncFunction
                }

                handler.postDelayed(timeout, SETUP_INACTIVITY_TIMEOUT_MS)
                if (appId != null && appSecret != null) {
                    Asleep.setup(
                        context = context,
                        appId = appId,
                        appSecret = appSecret,
                        baseUrl = baseUrl,
                        callbackUrl = callbackUrl,
                        service = service ?: "SleepTracking",
                        enableODA = enableODA,
                        asleepSetupListener = setupListener,
                        productInfo = product
                    )
                } else {
                    Asleep.setup(
                        context = context,
                        apiKey = apiKey ?: "",
                        baseUrl = baseUrl,
                        callbackUrl = callbackUrl,
                        service = service ?: "SleepTracking",
                        enableODA = enableODA,
                        asleepSetupListener = setupListener,
                        productInfo = product
                    )
                }
            } catch (e: Exception) {
                // A missing React context or a failed liveness probe precedes reservation.
                if (!admitted || trackingLifecycle.finish(call)) {
                    promise.reject("UNEXPECTED_ERROR", "Setup failed: ${e.message}", e)
                }
            }
        }

        AsyncFunction("initAsleepConfig") { apiKey: String?, appId: String?, appSecret: String?, userId: String?, baseUrl: String?, callbackUrl: String?, promise: Promise ->
            try {
                val context = appContext.reactContext!!.applicationContext as Application
                val admission = trackingLifecycle.begin(null) { isTracking || Asleep.isSleepTrackingAlive(context) }
                if (admission == Admission.BUSY) {
                    promise.reject("OPERATION_IN_PROGRESS", "Setup or start is already pending", null)
                    return@AsyncFunction
                }
                val useToken = appId != null && appSecret != null
                val credentialId = if (useToken) "appId:$appId" else "apiKey:$apiKey"

                // Invalidate user-bound operations before validating a new owner.
                // A failed restore must keep Stop available without exposing old reports.
                val previousConfig = _asleepConfig
                currentInit = null
                _asleepConfig = null
                _reportManager = null

                // In 3.3.2, a new join can close the current OPEN session
                // (InitAsleepConfigTask.kt:137-161). Never fall back to joining.
                if (admission == Admission.ACTIVE) {
                    if (!isTracking || userId.isNullOrBlank() ||
                        (savedCredentialId != null && savedCredentialId != credentialId) ||
                        (savedUserId != null && savedUserId != userId)) {
                        promise.reject("RESTORE_CONFIG_FAILED", "Reconnect and supply the recording owner's credentials", null)
                        return@AsyncFunction
                    }
                    val restored = previousConfig ?: if (appId != null && appSecret != null) {
                        Asleep.restoreAsleepConfig(context, appId, appSecret)
                    } else {
                        Asleep.restoreAsleepConfig(context, requireNotNull(apiKey))
                    }
                    if (restored == null || restored.userId != userId ||
                        (!baseUrl.isNullOrBlank() && restored.baseUrl != baseUrl)) {
                        promise.reject("RESTORE_CONFIG_FAILED", "No matching recording configuration", null)
                        return@AsyncFunction
                    }
                    _reportManager = Asleep.createReports(restored)
                    _asleepConfig = restored
                    savedCredentialId = credentialId
                    savedUserId = userId
                    promise.resolve(mapOf("userId" to userId))
                    return@AsyncFunction
                }

                val call = Any()
                currentInit = call
                val pending = AtomicReference<Promise?>(promise)
                val configListener = object : Asleep.AsleepConfigListener {
                    override fun onSuccess(userId: String?, asleepConfig: AsleepConfig?) {
                        if (currentInit !== call) {
                            sendEvent("onDebugLog", mapOf("message" to "Ignored a user join for a superseded initAsleepConfig call"))
                            return
                        }
                        // Record the credential identity only once this init succeeded.
                        savedCredentialId = credentialId
                        if (userId != null) {
                            sendEvent("onDebugLog", mapOf("message" to "UserId is not null"))
                            // Store userId in memory instead of preferences
                            savedUserId = userId
                            sendEvent("onUserJoined", mapOf("userId" to userId))
                        }
                        _asleepConfig = asleepConfig

                        if (_asleepConfig != null) { 
                            sendEvent("onDebugLog", mapOf("message" to "AsleepConfig is not null"))
                            _reportManager = Asleep.createReports(_asleepConfig)
                        } else {
                            sendEvent("onDebugLog", mapOf("message" to "AsleepConfig is null"))
                            pending.getAndSet(null)?.reject("CONFIG_ERROR", "AsleepConfig is null", null)
                            return
                        }

                        sendEvent("onDebugLog", mapOf("message" to "AsleepConfig is not null"))

                        // Return userId in the response instead of just a success message
                        pending.getAndSet(null)?.resolve(mapOf("userId" to (userId ?: "")))
                    }

                    override fun onFail(errorCode: Int, detail: String) {
                        if (currentInit !== call) {
                            sendEvent("onDebugLog", mapOf("message" to "Ignored a user join failure for a superseded initAsleepConfig call"))
                            return
                        }
                        sendEvent("onDebugLog", mapOf("message" to "Initialization failed: $errorCode"))
                        sendEvent("onUserJoinFailed", mapOf("errorCode" to errorCode, "detail" to detail, "sdkCode" to errorCode))
                        pending.getAndSet(null)?.let {
                            rejectWithSdkCode(it, "INITIALIZATION_FAILED", errorCode, "Initialization failed: $errorCode - $detail")
                        }
                    }
                }

                // The SDK reports an invalid URL but stays in its initializing state, so
                // it would ignore every later call (Asleep.kt:493-499, 3.3.3).
                if (!isUsableBaseUrl(baseUrl)) {
                    configListener.onFail(AsleepErrorCode.ERR_INVALID_URL, "Invalid URL format: $baseUrl")
                    return@AsyncFunction
                }
                // A late answer still configures the module unless a newer call has started.
                Handler(Looper.getMainLooper()).postDelayed({
                    pending.getAndSet(null)?.reject(
                        "INITIALIZATION_FAILED",
                        "initAsleepConfig got no response from the SDK within 60 s",
                        null
                    )
                }, INIT_RESPONSE_TIMEOUT_MS)

                if (useToken) {
                    Asleep.initAsleepConfig(
                        context = context,
                        appId = appId,
                        appSecret = appSecret,
                        userId = userId,
                        baseUrl = baseUrl,
                        callbackUrl = callbackUrl,
                        service = "SleepTracking",
                        asleepConfigListener = configListener
                    )
                } else {
                    Asleep.initAsleepConfig(
                        context = context,
                        apiKey = apiKey,
                        userId = userId,
                        baseUrl = baseUrl,
                        callbackUrl = callbackUrl,
                        service = "SleepTracking",
                        asleepConfigListener = configListener
                    )
                }
            } catch (e: Exception) {
                sendEvent("onDebugLog", mapOf("message" to "Initialization failed"))
                promise.reject("UNEXPECTED_ERROR", "Initialization failed: ${e.message}", e)
            }
        }
        
        AsyncFunction("isSleepTrackingAlive") { promise: Promise ->
            try {
                val context = appContext.reactContext!!.applicationContext
                val isAlive = Asleep.isSleepTrackingAlive(context)
                if (!isAlive && isTracking) {
                    isTracking = false
                    resetInactiveRecorder(context)
                }

                sendEvent("onDebugLog", mapOf("message" to "isSleepTrackingAlive: $isAlive"))
                promise.resolve(isAlive)
            } catch (e: Exception) {
                sendEvent("onDebugLog", mapOf("message" to "Error checking tracking status"))
                promise.reject("STATUS_CHECK_ERROR", "Failed to check tracking status: ${e.message}", e)
            }
        }
        
        AsyncFunction("connectSleepTracking") { promise: Promise ->
            try {
                // This function assumes the caller has already verified the service is alive
                // The TypeScript layer checks isSleepTrackingAlive before calling this
                sendEvent("onDebugLog", mapOf("message" to "Restoring connection to sleep tracking service..."))
                
                if (!Asleep.isSleepTrackingAlive(appContext.reactContext!!.applicationContext)) {
                    promise.reject("CONNECTION_ERROR", "Recorder is no longer active", null)
                    return@AsyncFunction
                }
                isTracking = true
                
                // Re-establish the tracking listener to receive events from the existing service
                // This ensures we continue to receive tracking events even after app restart
                Asleep.connectSleepTracking(createTrackingListener())
                
                sendEvent("onDebugLog", mapOf("message" to "Successfully restored connection to existing sleep tracking service"))
                promise.resolve(true)

                requestRestoredSessionId()
            } catch (e: Exception) {
                isTracking = false
                sendEvent("onDebugLog", mapOf("message" to "Error connecting to tracking service"))
                promise.reject("CONNECTION_ERROR", "Failed to connect to tracking service: ${e.message}", e)
            }
        }
        
        AsyncFunction("startTracking") { config: Map<String, Any>?, promise: Promise ->
            val start = AtomicReference<Promise?>(promise)
            try {
                if (!hasRequiredPermissions()) {
                    // beginSleepTracking would crash with SecurityException at
                    // startForeground(type=microphone) on API 34+. Reject so JS requests via
                    // requestRequiredPermissions() and retries.
                    promise.reject(
                        "PERMISSION_REQUIRED",
                        "Microphone permission must be granted before startTracking; request it via requestRequiredPermissions() first",
                        null
                    )
                    return@AsyncFunction
                }



                
                sendEvent("onDebugLog", mapOf("message" to "Starting tracking"))
                if (_asleepConfig == null) {
                    sendEvent("onDebugLog", mapOf("message" to "AsleepConfig is not initialized"))
                    promise.reject("UNINITIALIZED_CONFIG", "AsleepConfig is not initialized", null)
                    return@AsyncFunction
                } else {
                    sendEvent("onDebugLog", mapOf("message" to "AsleepConfig is initialized"))
                }

                sendEvent("onDebugLog", mapOf("message" to "Starting tracking!"))
                
                // Extract Android notification settings from config
                val notification = (config?.get("android") as? Map<*, *>)
                    ?.get("notification") as? Map<*, *>
                
                val context = appContext.reactContext!!
                val notificationTitle = notification?.get("title") as? String ?: "Sleep Tracking"
                val notificationText = notification?.get("text") as? String ?: "Monitoring your sleep"
                // getIdentifier returns 0 for an unknown name, and a foreground service
                // notification without a valid icon cannot be shown.
                val notificationIcon = (notification?.get("icon") as? String)
                    ?.let { name ->
                        listOf("drawable", "mipmap").firstNotNullOfOrNull { type ->
                            context.resources.getIdentifier(name, type, context.packageName).takeIf { it != 0 }
                        }
                    }
                    ?: context.applicationInfo.icon.takeIf { it != 0 }
                    ?: android.R.drawable.ic_dialog_info
                
                val admission = trackingLifecycle.begin(start) { isTracking || Asleep.isSleepTrackingAlive(context) }
                if (admission != Admission.ACCEPTED) {
                    promise.reject("OPERATION_IN_PROGRESS", "Setup or tracking is already in progress", null)
                    return@AsyncFunction
                }
                // A start during an SDK transition may be ignored without a callback.
                Handler(Looper.getMainLooper()).postDelayed({
                    start.getAndSet(null)?.let {
                        trackingLifecycle.expire(start) { resetInactiveRecorder(context) }
                        it.reject("START_TRACKING_FAILED", "No start confirmation within 60 seconds", null)
                    }
                }, 60_000L)
                
                Asleep.beginSleepTracking(
                    asleepConfig = _asleepConfig!!,
                    notificationClass = appContext.currentActivity?.javaClass,
                    notificationTitle = notificationTitle,
                    notificationText = notificationText,
                    notificationIcon = notificationIcon,
                    asleepTrackingListener = createTrackingListener(start)
                )
            } catch (e: Exception) {
                // A failed foreground-service dispatch can leave native status Starting.
                trackingLifecycle.expire(start) {
                    appContext.reactContext?.let { resetInactiveRecorder(it) }
                }
                start.getAndSet(null)?.reject("UNEXPECTED_ERROR", "Failed to start tracking: ${e.message}", e)
            }
        }

        Function("isTracking") {
            return@Function isTracking
        }

        // Range bounds are epoch milliseconds; JS validates start < end before calling.
        AsyncFunction("stopTracking") { analysisStartMs: Double?, analysisEndMs: Double?, promise: Promise ->
            val context = appContext.reactContext!!.applicationContext
            if (!Asleep.isSleepTrackingAlive(context)) {
                isTracking = false
                resetInactiveRecorder(context)
                promise.reject("TRACKING_INACTIVE", "No active recorder to confirm a close", null)
                return@AsyncFunction
            }
            if (analysisStartMs != null && analysisEndMs != null) {
                Asleep.endSleepTracking(Date(analysisStartMs.toLong()), Date(analysisEndMs.toLong()))
            } else {
                Asleep.endSleepTracking()
            }
            // Only onFinish or a terminal onFail confirms termination.
            promise.resolve(null)
        }

        AsyncFunction("getReport") { sessionId: String, promise: Promise ->
            try {
                val manager = _reportManager
                if (manager == null) {
                    promise.reject("UNINITIALIZED_REPORT_MANAGER", "Report manager is not initialized", null)
                    return@AsyncFunction
                }
                manager.getReport(sessionId, object : Reports.ReportListener {
                    override fun onSuccess(report: Report?) {
                        sendEvent("onDebugLog", mapOf("message" to "Report retrieval successful"))
                        promise.resolve(report?.serializeToMap())
                    }
                    override fun onFail(errorCode: Int, detail: String) {
                        val errorMessage = "Report retrieval failed: errorCode=$errorCode, detail=$detail"
                        rejectWithSdkCode(promise, "REPORT_ERROR", errorCode, errorMessage)
                    }
                })
            } catch (e: Exception) {
                val errorMessage = "Report retrieval failed: ${e.message}"
                promise.reject("UNEXPECTED_ERROR", errorMessage, e)
            }
        }

        

        AsyncFunction("getReportList") { fromDate: String, toDate: String, promise: Promise ->
            try {
                val manager = _reportManager
                if (manager == null) {
                    promise.reject("UNINITIALIZED_REPORT_MANAGER", "Report manager is not initialized", null)
                    return@AsyncFunction
                }
                manager.getReports(
                    fromDate, 
                    toDate,  
                    orderBy = "DESC", 
                    offset = 0, 
                    limit = 100, 
                object : Reports.ReportsListener {
                    override fun onSuccess(reports: List<SleepSession>?) {
                        sendEvent("onDebugLog", mapOf("message" to "Get report list success"))
                        promise.resolve(reports?.map { it.serializeToMap() } ?: emptyList<Map<String, Any>>())
                    }
                    override fun onFail(errorCode: Int, detail: String) {
                        val errorMessage = "Get report list failed: errorCode=$errorCode, detail=$detail"
                        rejectWithSdkCode(promise, "GET_REPORT_LIST_FAILED", errorCode, errorMessage)
                    }
                })
            } catch (e: Exception) {
                val errorMessage = "Get report list failed: ${e.message}"
                promise.reject("GET_REPORT_LIST_FAILED", errorMessage, e)
            }
        }

        AsyncFunction("deleteSession") { sessionId: String, promise: Promise ->
            try {
                val manager = _reportManager
                if (manager == null) {
                    promise.reject("UNINITIALIZED_REPORT_MANAGER", "Report manager is not initialized", null)
                    return@AsyncFunction
                }

                sendEvent("onDebugLog", mapOf("message" to "deleteSession"))

                manager.deleteReport(sessionId, object : Reports.DeleteReportListener {
                    override fun onSuccess(sessionId: String?) {
                        sendEvent("onDebugLog", mapOf("message" to "deleteSession completed"))
                        promise.resolve("Session deleted successfully")
                    }

                    override fun onFail(errorCode: Int, detail: String) {
                        val errorMessage = "Delete session failed: errorCode=$errorCode, detail=$detail"
                        rejectWithSdkCode(promise, "DELETE_ERROR", errorCode, errorMessage)
                    }
                })
            } catch (e: Exception) {
                val errorMessage = "Delete session failed: ${e.message}"
                promise.reject("UNEXPECTED_ERROR", errorMessage, e)
            }
        }

        AsyncFunction("getAverageReport") { fromDate: String, toDate: String, promise: Promise ->
            try {
                val manager = _reportManager
                if (manager == null) {
                    promise.reject("UNINITIALIZED_REPORT_MANAGER", "Report manager is not initialized", null)
                    return@AsyncFunction
                }

                sendEvent("onDebugLog", mapOf("message" to "getAverageReport"))

                manager.getAverageReport(fromDate, toDate, object : Reports.AverageReportListener {
                    override fun onSuccess(averageReport: ai.asleep.asleepsdk.data.AverageReport?) {
                        sendEvent("onDebugLog", mapOf("message" to "Average report retrieval successful"))
                        promise.resolve(averageReport?.serializeToMap())
                    }

                    override fun onFail(errorCode: Int, detail: String) {
                        val errorMessage = "Average report retrieval failed: errorCode=$errorCode, detail=$detail"
                        rejectWithSdkCode(promise, "AVERAGE_REPORT_ERROR", errorCode, errorMessage)
                    }
                })
            } catch (e: Exception) {
                val errorMessage = "Average report retrieval failed: ${e.message}"
                promise.reject("UNEXPECTED_ERROR", errorMessage, e)
            }
        }

        // Resolves when the server accepts the request. Range bounds are epoch
        // milliseconds and are always passed explicitly (null when absent).
        AsyncFunction("reanalyze") { sessionId: String, analysisStartMs: Double?, analysisEndMs: Double?, promise: Promise ->
            val reportManager = _reportManager
            if (reportManager == null) {
                promise.reject("MISSING_PREREQUISITE", "Report manager is not initialized", null)
                return@AsyncFunction
            }
            val listener = object : Reports.ReanalyzeListener {
                override fun onSuccess(sessionId: String) {
                    sendEvent("onDebugLog", mapOf("message" to "reanalyze accepted"))
                    promise.resolve(null)
                }

                override fun onFail(errorCode: Int, detail: String) {
                    sendEvent("onDebugLog", mapOf("message" to "reanalyze failed: $errorCode"))
                    // 11009 ERR_INVALID_PARAMETER: start >= end (JS validates this first).
                    val code = if (errorCode == 11009) "INVALID_ARGUMENT" else "REANALYZE_FAILED"
                    rejectWithSdkCode(promise, code, errorCode, detail)
                }
            }
            try {
                if (analysisStartMs != null && analysisEndMs != null) {
                    reportManager.reanalyze(sessionId, Date(analysisStartMs.toLong()), Date(analysisEndMs.toLong()), listener)
                } else {
                    reportManager.reanalyze(sessionId, listener)
                }
            } catch (e: Exception) {
                rejectWithSdkCode(promise, "REANALYZE_FAILED", 30000, e.message ?: "Failed to request reanalysis")
            }
        }

        AsyncFunction("saveUserMetadata") { metadata: UserMetadataRecord, promise: Promise ->
            val config = _asleepConfig
            if (config == null) {
                promise.reject("MISSING_PREREQUISITE", "AsleepConfig is not initialized", null)
                return@AsyncFunction
            }
            val model = try {
                val gender = metadata.gender?.let { raw ->
                    Gender.values().firstOrNull { it.value == raw }
                        ?: throw IllegalArgumentException("Unknown gender: $raw")
                }
                // The UserMetadata constructor throws IllegalArgumentException for out-of-range values.
                UserMetadata(
                    birthYear = metadata.birthYear,
                    birthMonth = metadata.birthMonth,
                    birthDay = metadata.birthDay,
                    gender = gender,
                    height = metadata.height?.toFloat(),
                    weight = metadata.weight?.toFloat()
                )
            } catch (e: IllegalArgumentException) {
                rejectWithSdkCode(promise, "INVALID_ARGUMENT", 27400, e.message ?: "Invalid user metadata")
                return@AsyncFunction
            }
            try {
                config.saveUserMetadata(model, object : Asleep.SaveUserMetadataListener {
                    override fun onSuccess(userInfo: UserInfo) {
                        sendEvent("onDebugLog", mapOf("message" to "saveUserMetadata completed"))
                        promise.resolve(null)
                    }

                    override fun onFail(errorCode: Int, detail: String) {
                        sendEvent("onDebugLog", mapOf("message" to "saveUserMetadata failed: $errorCode"))
                        val code = if (errorCode == 27400) "INVALID_ARGUMENT" else "SAVE_USER_METADATA_FAILED"
                        rejectWithSdkCode(promise, code, errorCode, detail)
                    }
                })
            } catch (e: Exception) {
                rejectWithSdkCode(promise, "SAVE_USER_METADATA_FAILED", 27000, e.message ?: "Failed to save user metadata")
            }
        }

        AsyncFunction("fetchUserMetadata") { promise: Promise ->
            val config = _asleepConfig
            if (config == null) {
                promise.reject("MISSING_PREREQUISITE", "AsleepConfig is not initialized", null)
                return@AsyncFunction
            }
            try {
                config.fetchUserMetadata(object : Asleep.FetchUserMetadataListener {
                    override fun onSuccess(metadata: UserMetadata?) {
                        promise.resolve(metadata?.serializeToMap())
                    }

                    override fun onFail(errorCode: Int, detail: String) {
                        sendEvent("onDebugLog", mapOf("message" to "fetchUserMetadata failed: $errorCode"))
                        rejectWithSdkCode(promise, "FETCH_USER_METADATA_FAILED", errorCode, detail)
                    }
                })
            } catch (e: Exception) {
                rejectWithSdkCode(promise, "FETCH_USER_METADATA_FAILED", 27100, e.message ?: "Failed to fetch user metadata")
            }
        }

        AsyncFunction("hasRequiredPermissions") { promise: Promise ->
            promise.resolve(hasRequiredPermissions())
        }

        // Deprecated method for backward compatibility
        AsyncFunction("requestMicrophonePermission") { promise: Promise ->
            // Delegate to the new method
            CoroutineScope(Dispatchers.Main).launch {
                try {
                    val permissions = mutableListOf(android.Manifest.permission.RECORD_AUDIO)
                    
                    // Add notification permission for Android 13+
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                        permissions.add(android.Manifest.permission.POST_NOTIFICATIONS)
                    }
                    
                    // Request permissions
                    val permissionsArray = permissions.toTypedArray()
                    if (appContext.currentActivity != null) {
                        ActivityCompat.requestPermissions(
                            appContext.currentActivity!!,
                            permissionsArray,
                            100
                        )
                    }
                    
                    // Check granted status
                    val allGranted = permissions.all { permission ->
                        ContextCompat.checkSelfPermission(appContext.reactContext!!, permission) == 
                            PackageManager.PERMISSION_GRANTED
                    }
                    
                    promise.resolve(allGranted)
                } catch (e: Exception) {
                    promise.reject("PERMISSION_ERROR", e.message, e)
                }
            }
        }

        AsyncFunction("requestRequiredPermissions") { promise: Promise ->
            CoroutineScope(Dispatchers.Main).launch {
                try {
                    if (!hasRequiredPermissions()) {
                        // FOREGROUND_SERVICE_MICROPHONE is a manifest permission on API 34+.
                        // Only RECORD_AUDIO has a runtime prompt.
                        val activity = appContext.currentActivity
                        if (activity != null &&
                            ContextCompat.checkSelfPermission(activity, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                            ActivityCompat.requestPermissions(activity, arrayOf(Manifest.permission.RECORD_AUDIO), MICROPHONE_PERMISSION_REQUEST_CODE)
                        }
                        promise.resolve(false)
                    } else {
                        promise.resolve(true)
                    }
                } catch (e: Exception) {
                    promise.reject("PERMISSION_ERROR", "Error requesting microphone permission: ${e.message}", e)
                }
            }
        }

        AsyncFunction("requestAnalysis") { promise: Promise ->
            CoroutineScope(Dispatchers.Main).launch {
                try {
                    if (!canRequestAnalysis(isTracking, hasConfig = _asleepConfig != null)) {
                        promise.reject("UNINITIALIZED_CONFIG", "AsleepConfig is not initialized", null)
                        return@launch
                    }

                    var retryCount = 0
                    val maxRetries = 3
                    val delayMs = 5000L // 5 seconds

                    while (retryCount < maxRetries) {
                        if (isTracking) {
                            // If tracking is active, request analysis
                            try {
                                Asleep.getCurrentSleepData(object : Asleep.AsleepSleepDataListener {
                                    override fun onSleepDataReceived(session: ai.asleep.asleepsdk.data.Session) {
                                        val sessionData = session.serializeToMap()
                                        sendEvent("onAnalysisResult", sessionData)
                                        sendEvent("onDebugLog", mapOf("message" to "Request analysis result"))
                                        promise.resolve(sessionData)
                                    }

                                    override fun onFail(errorCode: Int, detail: String) {
                                        val errorMessage = "Get current sleep data failed: errorCode=$errorCode, detail=$detail"
                                        rejectWithSdkCode(promise, "ANALYSIS_ERROR", errorCode, errorMessage)
                                    }
                                })
                                return@launch
                            } catch (e: Exception) {
                                val errorMessage = "Analysis request failed during getCurrentSleepData: ${e.message}"
                                promise.reject("ANALYSIS_ERROR", errorMessage, e)
                                return@launch
                            }
                        } else {
                            retryCount++
                            sendEvent("onDebugLog", mapOf("message" to "Sleep tracking not active, retry $retryCount/$maxRetries"))
                            
                            if (retryCount < maxRetries) {
                                delay(delayMs)
                            }
                        }
                    }

                    // All retries failed
                    val errorMessage = "Sleep tracking is not active after $maxRetries retries"
                    promise.reject("NOT_TRACKING", errorMessage, null)
                    
                } catch (e: Exception) {
                    val errorMessage = "Analysis request failed: ${e.message}"
                    promise.reject("UNEXPECTED_ERROR", errorMessage, e)
                }
            }
        }
        
        // Battery optimization check function - minimal implementation
        AsyncFunction("isBatteryOptimizationExempted") { promise: Promise ->
            try {
                // API 23+ required for battery optimization checks
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    val context = appContext.reactContext!!
                    val pm = context.getSystemService(Context.POWER_SERVICE) as PowerManager
                    val packageName = context.packageName
                    val isExempted = pm.isIgnoringBatteryOptimizations(packageName)
                    promise.resolve(isExempted)
                } else {
                    // For older Android versions, return true (no battery optimization restrictions)
                    sendEvent("onDebugLog", mapOf("message" to "Battery optimization not applicable for API < 23"))
                    promise.resolve(true)
                }
            } catch (e: Exception) {
                sendEvent("onDebugLog", mapOf("message" to "Error checking battery optimization"))
                promise.resolve(false)
            }
        }
        
        AsyncFunction("requestBatteryOptimizationExemption") { promise: Promise ->
            try {
                // API 23+ required for battery optimization
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    val context = appContext.reactContext!!
                    val pm = context.getSystemService(Context.POWER_SERVICE) as PowerManager
                    val packageName = context.packageName
                    
                    // Check if already exempted
                    if (pm.isIgnoringBatteryOptimizations(packageName)) {
                        sendEvent("onDebugLog", mapOf("message" to "Battery optimization already exempted"))
                        promise.resolve(true)
                        return@AsyncFunction
                    }
                    
                    // Open battery optimization settings
                    val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS)
                    intent.data = Uri.parse("package:$packageName")
                    appContext.currentActivity?.startActivity(intent)
                    
                    sendEvent("onDebugLog", mapOf("message" to "Opened battery optimization settings"))
                    promise.resolve(false)  // Settings opened, not exempted yet
                } else {
                    // For older Android versions, return true (no battery optimization restrictions)
                    sendEvent("onDebugLog", mapOf("message" to "Battery optimization not applicable for API < 23"))
                    promise.resolve(true)
                }
            } catch (e: Exception) {
                sendEvent("onDebugLog", mapOf("message" to "Error opening battery settings"))
                promise.reject("SETTINGS_ERROR", "Cannot open battery optimization settings", e)
            }
        }
    }

    private fun resetInactiveRecorder(context: Context) {
        try {
            trackingLifecycle.resetIfInactive({ Asleep.isSleepTrackingAlive(context) }) { Asleep.endSleepTracking() }
        } catch (_: Exception) {
            // Keep the original start or stop error if native cleanup also fails.
        }
    }

    // Android 3.3.3 accepts a URL without a scheme (Patterns.WEB_URL), but OkHttp then
    // throws on an SDK thread and crashes the app. An empty value means the default URL.
    private fun isUsableBaseUrl(baseUrl: String?): Boolean =
        baseUrl.isNullOrEmpty() ||
            (Patterns.WEB_URL.matcher(baseUrl).matches() &&
                (baseUrl.startsWith("https://", ignoreCase = true) || baseUrl.startsWith("http://", ignoreCase = true)))

    // The SDK does not repeat onStart after a reconnect, and its onFinish for a terminal
    // error has no session ID in this process (AsleepCore.kt, 3.3.3). The live analysis
    // is the only public source of the ID.
    private fun requestRestoredSessionId() {
        try {
            Asleep.getCurrentSleepData(object : Asleep.AsleepSleepDataListener {
                override fun onSleepDataReceived(session: ai.asleep.asleepsdk.data.Session) {
                    sendEvent("onAnalysisResult", session.serializeToMap())
                }

                override fun onFail(errorCode: Int, detail: String) {
                    sendEvent("onDebugLog", mapOf("message" to "No session data after reconnecting: $errorCode"))
                }
            })
        } catch (e: Exception) {
            sendEvent("onDebugLog", mapOf("message" to "No session data after reconnecting"))
        }
    }

    // Expo rejections carry only a code string and a message. JS normalizeError
    // splits "<CODE>:<sdkCode>" back into AsleepError.code and AsleepError.sdkCode.
    private fun rejectWithSdkCode(promise: Promise, code: String, sdkCode: Int, message: String) {
        promise.reject("$code:$sdkCode", message, null)
    }

    private fun <T> T.serializeToMap(): Map<String, Any> {
        return convert()
    }

    private inline fun <reified T> Map<String, Any>.toDataClass(): T {
        return convert()
    }

    private inline fun <I, reified O> I.convert(): O {
        val json = gson.toJson(this)
        return gson.fromJson(json, object : TypeToken<O>() {}.type)
    }

    private fun hasRequiredPermissions(): Boolean {
        val context = appContext.reactContext!!
        val audioPermission = ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO)
        // FOREGROUND_SERVICE_MICROPHONE was introduced in API 34 (UPSIDE_DOWN_CAKE).
        // Gating on TIRAMISU (API 33) would false-deny on Android 13 where the permission
        // doesn't exist yet.
        val fgsPermission = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            ContextCompat.checkSelfPermission(context, Manifest.permission.FOREGROUND_SERVICE_MICROPHONE)
        } else {
            PackageManager.PERMISSION_GRANTED
        }
        return audioPermission == PackageManager.PERMISSION_GRANTED &&
            fgsPermission == PackageManager.PERMISSION_GRANTED
    }

    private suspend fun requestMicrophonePermission(): Boolean = suspendCancellableCoroutine { cont ->
        val activity = appContext.currentActivity
        if (activity != null) {
            val permission = ContextCompat.checkSelfPermission(activity, Manifest.permission.RECORD_AUDIO)
            if (permission != PackageManager.PERMISSION_GRANTED) {
                ActivityCompat.requestPermissions(activity, arrayOf(Manifest.permission.RECORD_AUDIO), MICROPHONE_PERMISSION_REQUEST_CODE)
                cont.resume(false)
            } else {
                cont.resume(true)
            }
        } else {
            cont.resumeWithException(Exception("Activity is null, cannot request microphone permission"))
        }
    }
}

class SetupCredentialsRecord : Record {
    @Field val apiKey: String? = null
    @Field val appId: String? = null
    @Field val appSecret: String? = null
}

class ProductInfoRecord : Record {
    @Field val model: String = ""
    @Field val identifierType: String = ""
    @Field val identifierValue: String = ""
}

class UserMetadataRecord : Record {
    @Field val birthYear: Int? = null
    @Field val birthMonth: Int? = null
    @Field val birthDay: Int? = null
    @Field val gender: String? = null
    @Field val height: Double? = null
    @Field val weight: Double? = null
}
