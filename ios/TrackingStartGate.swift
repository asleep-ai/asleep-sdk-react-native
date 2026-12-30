import Foundation

/// A native start is asynchronous even after startTracking() returns. Serialize
/// callbacks from different SDK queues, without invoking any SDK code under lock.
final class TrackingStartGate<Pending> {
    private let lock = NSLock()
    private var request: (id: UUID, pending: Pending)?
    private var cancelLateCreation = false
    private var cleanup: UUID?

    var isPending: Bool {
        lock.lock()
        defer { lock.unlock() }
        return request != nil || cleanup != nil
    }

    func begin(_ pending: Pending) -> UUID? {
        lock.lock()
        defer { lock.unlock() }
        guard request == nil, cleanup == nil else { return nil }
        let id = UUID()
        request = (id, pending)
        cancelLateCreation = false
        return id
    }

    /// A timer from an earlier request cannot consume a later start.
    func expire(_ id: UUID, stopRequested: Bool) -> Pending? {
        lock.lock()
        defer { lock.unlock() }
        guard let active = request, active.id == id else { return nil }
        request = nil
        cancelLateCreation = !stopRequested
        return active.pending
    }

    func finish() -> Pending? {
        lock.lock()
        defer { lock.unlock() }
        defer { request = nil }
        return request?.pending
    }

    // In 3.3.3 the recorder starts before token/user lookup, ODA recheck
    // and session creation. Even a 204 response (22000) can leave it running.
    // Keep this start reserved until native has left its starting transition.
    func failedCreation(code: Int) -> (id: UUID, pending: Pending)? {
        switch code {
        case 10000, 10001, 12000...12003, 21000, 22000: break
        default: return nil
        }
        lock.lock()
        defer { lock.unlock() }
        guard let active = request else { return nil }
        request = nil
        cleanup = active.id
        return active
    }

    /// Return false only when the same failed start still needs another probe.
    func cleanUp(_ id: UUID, alive: Bool, lastProbe: Bool, stop: () -> Void) -> Bool {
        lock.lock()
        guard cleanup == id else {
            lock.unlock()
            return true
        }
        if alive {
            if lastProbe {
                // Liveness alone also includes stopping or an unrelated session.
                // Cancel only a creation delivered to this delegate before the
                // next accepted start, which resets this reservation in begin().
                cleanup = nil
                cancelLateCreation = true
            }
            lock.unlock()
            return lastProbe
        }
        lock.unlock()
        stop()
        lock.lock()
        cleanup = nil
        lock.unlock()
        return true
    }

    enum Creation {
        case started(Pending)
        case cancel
        case ignore
    }

    func created() -> Creation {
        lock.lock()
        defer { lock.unlock() }
        if let active = request {
            request = nil
            return .started(active.pending)
        }
        if cleanup != nil || cancelLateCreation {
            // The failed start still owns this creation. Retire its queued
            // probe so it cannot stop a subsequent recording.
            cleanup = nil
            cancelLateCreation = false
            return .cancel
        }
        return .ignore
    }
}
