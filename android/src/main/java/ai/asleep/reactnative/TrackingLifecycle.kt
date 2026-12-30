package ai.asleep.reactnative

// Native setup and recorder state outlive the JS runtime. An old timer or
// callback must not finish a replacement module's setup or start.
internal class TrackingLifecycle {
    private var pending: Any? = null
    private var expired: Any? = null

    enum class Admission { BUSY, ACTIVE, ACCEPTED }

    // Only supersede the late callback once liveness permits a replacement.
    // An active restore leaves a timed-out start responsible for its microphone.
    // Init owns its own pending promise, so it reserves no setup/start token.
    @Synchronized
    fun begin(call: Any?, isAlive: () -> Boolean): Admission {
        if (pending != null) return Admission.BUSY
        if (isAlive()) return Admission.ACTIVE
        expired = null
        pending = call
        return Admission.ACCEPTED
    }

    @Synchronized
    fun progress(call: Any, reschedule: () -> Unit): Boolean {
        if (pending !== call) return false
        reschedule()
        return true
    }

    // A timeout ends the promise, not the underlying native work. Only the
    // latest unsuperseded call can deliver a late event or cancel a late start.
    @Synchronized
    fun expire(call: Any, cleanup: () -> Unit = {}): Boolean {
        if (!finish(call)) return false
        expired = call
        cleanup()
        return true
    }

    @Synchronized
    fun handleLate(call: Any, action: () -> Unit) {
        if (expired !== call) return
        expired = null
        action()
    }

    @Synchronized
    fun finish(call: Any): Boolean {
        if (pending !== call) return false
        pending = null
        return true
    }

    // Asleep.kt:1199-1214 (3.3.3) resets a dead recorder's Started/Starting
    // state via endSleepTracking. Recheck while excluding another bridge start.
    @Synchronized
    fun resetIfInactive(isAlive: () -> Boolean, reset: () -> Unit) {
        if (pending == null && !isAlive()) reset()
    }
}
