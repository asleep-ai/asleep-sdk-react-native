package ai.asleep.reactnative

// A reconnected recorder serves analysis before the bridge restores its config.
// A configured bridge can also enter the retry loop while recording starts.
internal fun canRequestAnalysis(isTracking: Boolean, hasConfig: Boolean): Boolean = isTracking || hasConfig
