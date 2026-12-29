/**
 * Authentication passed to `setup()` and `initAsleepConfig()`: either an API
 * key or a token-auth `appId` / `appSecret` pair. The two forms are mutually
 * exclusive; supplying neither or both is rejected with `INVALID_ARGUMENT`.
 */
export type AsleepCredentials =
  | { apiKey: string; appId?: never; appSecret?: never }
  | { appId: string; appSecret: string; apiKey?: never };

export type AsleepConfig = AsleepCredentials & {
  userId?: string;
  baseUrl?: string;
  callbackUrl?: string;
};

export type AsleepProductIdentifierType = "serial" | "mac_address";

/**
 * The hardware product this app runs on, registered with Asleep during
 * `setup()`. `setup()` rejects invalid input with `INVALID_ARGUMENT` before any
 * native call. Values are sent as given; they are not trimmed.
 */
export type AsleepProductInfo = {
  /** Product model name, 1-100 characters, not blank. */
  model: string;
  identifierType: AsleepProductIdentifierType;
  /** The device's serial number or MAC address, 1-255 characters, not blank. */
  identifierValue: string;
};

export type AsleepSetupConfig = AsleepCredentials & {
  baseUrl?: string;
  callbackUrl?: string;
  service?: string;
  enableODA?: boolean;
  /**
   * Registers this device as a product before setup completes. Omit it to skip
   * registration. See "Device registration" in the README.
   */
  productInfo?: AsleepProductInfo;
};

export type AsleepReport = {
  timezone: string;
  session: {
    id: string;
    createdTimezone: string;
    startTime: string;
    endTime?: string;
    unexpectedEndTime?: string;
    state: string;
    sleepStages?: number[];
    breathStages?: number[];
    snoringStages?: number[];
  };
  missingDataRatio: number;
  peculiarities: string[];
  stat?: AsleepStat;
};

export type AsleepStat = {
  sleepCycleTime?: number[];
  timeInStableBreath?: number;
  timeInBed?: number;
  unstableBreathRatio?: number;
  sleepCycle?: number;
  timeInSleep?: number;
  breathingIndex?: number;
  deepLatency?: number;
  remLatency?: number;
  timeInSnoring?: number;
  wakeTime?: string;
  longestWaso?: number;
  lightRatio?: number;
  noSnoringRatio?: number;
  snoringCount?: number;
  unstableBreathCount?: number;
  timeInDeep?: number;
  sleepTime?: string;
  sleepCycleCount?: number;
  wakeupLatency?: number;
  breathingPattern?: string;
  timeInRem?: number;
  snoringRatio?: number;
  stableBreathRatio?: number;
  timeInSleepPeriod?: number;
  lightLatency?: number;
  remRatio?: number;
  sleepEfficiency?: number;
  timeInNoSnoring?: number;
  sleepLatency?: number;
  timeInLight?: number;
  sleepIndex?: number;
  sleepRatio?: number;
  timeInUnstableBreath?: number;
  wasoCount?: number;
  wakeRatio?: number;
  deepRatio?: number;
  timeInWake?: number;
};

// From getReportList() - maps to SDK SleepSession
export type AsleepSession = {
  id: string; // mapped from sessionId
  state: string;
  startTime: string; // mapped from sessionStartTime
  endTime?: string; // mapped from sessionEndTime
  createdTimezone: string;
  unexpectedEndTime?: string;
  lastReceivedSeqNum?: number;
  timeInBed?: number;
};

// From getAverageReport() sleptSessions - maps to SDK SleptSession
export type AsleepSleptSession = {
  id: string;
  createdTimezone: string;
  startTime: string;
  endTime: string;
  completedTime: string;
  sleepEfficiency: number;
  sleepLatency?: number;
  wakeupLatency?: number;
  lightLatency?: number;
  deepLatency?: number;
  remLatency?: number;
  sleepTime?: string;
  wakeTime?: string;
  timeInWake: number;
  timeInSleepPeriod: number;
  timeInSleep: number;
  timeInBed: number;
  timeInRem?: number;
  timeInLight?: number;
  timeInDeep?: number;
  timeInStableBreath?: number;
  timeInUnstableBreath?: number;
  timeInSnoring?: number;
  timeInNoSnoring?: number;
  wakeRatio: number;
  sleepRatio: number;
  remRatio?: number;
  lightRatio?: number;
  deepRatio?: number;
  stableBreathRatio?: number;
  unstableBreathRatio?: number;
  snoringRatio?: number;
  noSnoringRatio?: number;
  unstableBreathCount?: number;
  breathingPattern?: string;
  breathingIndex?: number;
  sleepCycle?: number;
  sleepCycleCount?: number;
  wasoCount?: number;
  longestWaso?: number;
  snoringCount?: number;
};

// From getAverageReport() neverSleptSessions - maps to SDK NeverSleptSession
export type AsleepNeverSleptSession = {
  id: string;
  startTime: string;
  endTime: string;
  completedTime: string;
};

export type AsleepAverageReport = {
  period: {
    timezone: string;
    startDate: string;
    endDate: string;
  };
  peculiarities: string[];
  averageStats?: AsleepStat;
  neverSleptSessions?: AsleepNeverSleptSession[];
  sleptSessions?: AsleepSleptSession[];
};

/**
 * Wall-clock window the server analyzes instead of the whole recording.
 * `start` must be at least one second before `end` (whole-second precision);
 * otherwise the action rejects with `INVALID_ARGUMENT` before any native call.
 */
export type AsleepAnalysisRange = {
  start: Date;
  end: Date;
};

export type StopTrackingOptions = {
  /**
   * Analyze only this window of the session. The server may silently ignore
   * an invalid range and analyze the full session; no event reports that.
   */
  analysisRange?: AsleepAnalysisRange;
};

export type ReanalyzeOptions = {
  /**
   * Re-run analysis only for this window. Omitting it re-analyzes the full
   * session and replaces any range set earlier, including one set at stop.
   */
  analysisRange?: AsleepAnalysisRange;
};

export type AsleepGender = "male" | "female" | "non_binary" | "other" | "prefer_not_to_say";

/**
 * Optional user profile used by the server to personalize analysis. Every
 * field is optional; omitted fields are not sent. `saveUserMetadata()` rejects
 * out-of-range values with `INVALID_ARGUMENT` before any native call.
 */
export type AsleepUserMetadata = {
  /** Integer, 1900-2100. */
  birthYear?: number;
  /** Integer, 1-12. */
  birthMonth?: number;
  /** Integer, 1-31. */
  birthDay?: number;
  gender?: AsleepGender;
  /** Centimeters, 1-500. The native SDKs truncate to one decimal place. */
  height?: number;
  /** Kilograms, 1-1000. The native SDKs truncate to one decimal place. */
  weight?: number;
};

export type AsleepAnalysisResult = {
  id?: string;
  state?: string;
  startTime?: string;
  endTime?: string;
  sleepStages?: number[];
  breathStages?: number[];
  snoringStages?: number[];
};

// iOS resolves requestAnalysis with an ack while the real payload arrives via the
// onAnalysisResult event. Android resolves with the full AsleepAnalysisResult and also
// fires the event. Consumers reading the promise return value should narrow on `status`.
export type AsleepAnalysisAck = {
  status: "requested";
  timestamp: number;
};

export type SetupStatus = "idle" | "inProgress" | "complete";

export type TrackingStatus = "idle" | "tracking" | "paused" | "recoveryRequired";

export type AudioSessionOption = "duckOthers" | "allowAirPlay" | "allowBluetooth" | "allowBluetoothA2DP";

export type TrackingConfig = {
  android?: {
    notification?: {
      title?: string;
      text?: string;
      icon?: string;
    };
  };
  ios?: {
    /**
     * Additional AVAudioSession options appended to SDK defaults (mixWithOthers, allowBluetoothA2DP, defaultToSpeaker). Options reset on each startTracking() call.
     * The native SDK ignores `allowBluetooth` (HFP) and always records with the built-in microphone.
     */
    audioSessionOptions?: AudioSessionOption[];
  };
};

/**
 * Coarse classification of a tracking-runtime failure (onTrackingFailed),
 * derived from the native error code. The library reports the objective fact;
 * the app decides log severity. Recommended mapping:
 * - "terminal" / "recordingDead" → error (session or recorder is gone)
 * - "recoveryRequired" / "transient" → warning (tracking is still alive and a
 *   defined recovery path exists)
 * - "unknown" → error (unclassified; do not assume it is benign)
 */
export type AsleepErrorCategory = "terminal" | "recordingDead" | "recoveryRequired" | "transient" | "unknown";

/**
 * Structured error used everywhere the SDK reports a failure.
 *
 * `code` is a stable machine identifier. Classified tracking failures also
 * carry their category and documented native SDK code, while `cause` retains
 * the original rejection or event payload for observability.
 */
export class AsleepError extends Error {
  readonly code: string;
  readonly category?: AsleepErrorCategory;
  readonly sdkCode?: number;
  readonly caseName?: string;
  readonly cause?: unknown;

  constructor(
    code: string,
    message: string,
    options?: {
      cause?: unknown;
      category?: AsleepErrorCategory;
      sdkCode?: number;
      caseName?: string;
    },
  ) {
    super(message);
    this.name = "AsleepError";
    this.code = code;
    this.category = options?.category;
    this.sdkCode = options?.sdkCode;
    this.caseName = options?.caseName;
    this.cause = options?.cause;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export type AsleepEventType = {
  onTrackingCreated: { sessionId?: string };
  onTrackingUploaded: { sequence: number };
  onTrackingClosed: { sessionId: string };
  onTrackingFailed: {
    error: string;
    code: string;
    message?: string;
    /**
     * @deprecated On iOS this is the Swift enum declaration ordinal from
     * NSError bridging, not the documented Asleep error code, and it shifts
     * when the native enum gains cases (iOS SDK 3.3.x moved 38/39 to 59/60).
     * Use `sdkCode`, `caseName`, or `category`.
     */
    errorCode?: number;
    /** Numeric code documented by the native Asleep SDKs (both platforms). */
    sdkCode?: number;
    caseName?: string;
  };
  onTrackingInterrupted: undefined;
  onTrackingResumed: undefined;
  onMicPermissionDenied: undefined;
  onUserJoined: { userId: string };
  onUserJoinFailed: {
    error?: string;
    errorCode?: number;
    detail?: string;
    caseName?: string;
    code?: number;
    /** Numeric code documented by the native Asleep SDKs (both platforms). */
    sdkCode?: number;
  };
  onUserDeleted: { userId: string };
  onDebugLog: { message: string };
  onSetupDidComplete: undefined;
  onSetupDidFail: {
    error: string;
    /** Numeric code documented by the native Asleep SDKs (both platforms). */
    sdkCode?: number;
  };
  onSetupInProgress: { progress: number };
  onAnalysisResult: AsleepAnalysisResult;
};
