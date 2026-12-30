package ai.asleep.reactnative

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class AnalysisRequestTest {
    @Test
    fun reconnectedRecorderAcceptsAnalysisBeforeConfigRestore() {
        assertTrue(canRequestAnalysis(isTracking = true, hasConfig = false))
    }

    @Test
    fun idleUnconfiguredBridgeRejectsAnalysisImmediately() {
        assertFalse(canRequestAnalysis(isTracking = false, hasConfig = false))
    }

    @Test
    fun configuredBridgeCanWaitForRecordingOrAnalyzeImmediately() {
        assertTrue(canRequestAnalysis(isTracking = false, hasConfig = true))
        assertTrue(canRequestAnalysis(isTracking = true, hasConfig = true))
    }
}
