package ai.asleep.reactnative

import ai.asleep.reactnative.TrackingLifecycle.Admission
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TrackingLifecycleTest {
    private val lifecycle = TrackingLifecycle()

    private fun begin(call: Any?) = lifecycle.begin(call) { false } == Admission.ACCEPTED

    @Test
    fun failedLivenessProbeDoesNotReserveSetupOrLoseLateCleanup() {
        val start = Any()
        assertTrue(begin(start))
        assertTrue(lifecycle.expire(start))
        val setup = Any()
        val failure = runCatching { lifecycle.begin(setup) { error("probe failed") } }
        assertTrue(failure.isFailure)
        assertFalse(lifecycle.finish(setup))
        var cancelled = false
        lifecycle.handleLate(start) { cancelled = true }
        assertTrue(cancelled)
        assertTrue(begin(Any()))
    }

    @Test
    fun reloadCannotOverlapSetupOrStart() {
        val first = Any()
        assertTrue(begin(first))
        assertFalse(begin(Any()))
        assertTrue(lifecycle.progress(first) {})
        assertTrue(lifecycle.finish(first))
        assertTrue(begin(Any()))
    }

    @Test
    fun timeoutAndLateCallbackCannotReleaseTheNextCall() {
        val expired = Any()
        val retry = Any()
        assertTrue(begin(expired))
        assertTrue(lifecycle.finish(expired))
        assertTrue(begin(retry))
        assertFalse(lifecycle.progress(expired) {})
        assertFalse(lifecycle.finish(expired))
        assertTrue(lifecycle.progress(retry) {})
    }

    @Test
    fun deadRecorderIsResetBeforeRetry() {
        var stale = true
        lifecycle.resetIfInactive({ false }) { stale = false }
        assertFalse(stale)
        assertTrue(begin(Any()))
    }

    @Test
    fun resetCannotStopAnOverlappingOrLiveStart() {
        val start = Any()
        assertTrue(begin(start))
        lifecycle.resetIfInactive({ false }) { error("Start is pending") }
        assertTrue(lifecycle.finish(start))
        lifecycle.resetIfInactive({ true }) { error("Recorder is alive") }
    }

    @Test
    fun setupProgressExtendsInactivityDeadlineOnlyWhilePending() {
        val setup = Any()
        var deadline = 60
        assertTrue(begin(setup))
        assertTrue(lifecycle.progress(setup) { deadline = 55 + 60 })
        assertTrue(lifecycle.progress(setup) { deadline = 90 + 60 })
        assertTrue(deadline == 150)
        assertTrue(lifecycle.expire(setup))
        assertFalse(lifecycle.progress(setup) { error("Already expired") })
    }

    @Test
    fun lateSetupCompletionIsDeliveredOnceWithoutSettlingThePromiseAgain() {
        val setup = Any()
        assertTrue(begin(setup))
        assertTrue(lifecycle.expire(setup))
        assertFalse(lifecycle.finish(setup))
        var delivered = false
        lifecycle.handleLate(setup) { delivered = true }
        assertTrue(delivered)
        lifecycle.handleLate(setup) { error("Duplicate event") }
    }

    @Test
    fun newerOwnerInvalidatesLateSetupCompletion() {
        val setup = Any()
        assertTrue(begin(setup))
        assertFalse(begin(null))
        assertTrue(lifecycle.expire(setup))
        assertTrue(begin(null))
        lifecycle.handleLate(setup) { error("Owner changed") }
        val retry = Any()
        assertTrue(begin(retry))
        assertTrue(lifecycle.expire(retry))
        assertTrue(begin(Any()))
        lifecycle.handleLate(retry) { error("Superseded setup") }
    }

    @Test
    fun startTimeoutReleasesTokenBeforeResetAndNeverStopsReplacement() {
        val start = Any()
        var stale = true
        assertTrue(begin(start))
        assertTrue(lifecycle.expire(start) {
            lifecycle.resetIfInactive({ false }) { stale = false }
        })
        assertFalse(stale)
        assertTrue(begin(Any()))
        assertFalse(lifecycle.expire(start) { error("Stale timeout") })
        lifecycle.handleLate(start) { error("Replacement must survive") }
    }

    @Test
    fun liveRecorderRefusalsKeepLateStartCancellationUntilDelivered() {
        val original = Any()
        assertTrue(begin(original))
        assertTrue(lifecycle.expire(original))
        assertEquals(Admission.ACTIVE, lifecycle.begin(Any()) { true })
        assertEquals(Admission.ACTIVE, lifecycle.begin(null) { true })
        assertEquals(Admission.ACTIVE, lifecycle.begin(Any()) { true })
        var stops = 0
        lifecycle.handleLate(original) { stops++ }
        lifecycle.handleLate(original) { stops++ }
        assertEquals(1, stops)
    }

    @Test
    fun acceptingAReplacementStartAfterRejectedRetryInvalidatesCancellation() {
        val original = Any()
        assertTrue(begin(original))
        assertTrue(lifecycle.expire(original))
        assertEquals(Admission.ACTIVE, lifecycle.begin(Any()) { true })
        val replacement = Any()
        assertTrue(begin(replacement))
        lifecycle.handleLate(original) { error("Must not stop the replacement") }
        assertTrue(lifecycle.finish(replacement))
    }
}
