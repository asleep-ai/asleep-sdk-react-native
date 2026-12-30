import { EventEmitter } from "expo-modules-core";
import { PermissionsAndroid, Platform } from "react-native";
import type {
  AsleepAnalysisAck,
  AsleepAnalysisRange,
  AsleepAnalysisResult,
  AsleepAverageReport,
  AsleepConfig,
  AsleepCredentials,
  AsleepErrorCategory,
  AsleepEventType,
  AsleepProductInfo,
  AsleepReport,
  AsleepSession,
  AsleepSetupConfig,
  AsleepUserMetadata,
  ReanalyzeOptions,
  SetupStatus,
  StopTrackingOptions,
  TrackingConfig,
  TrackingStatus,
} from "./Asleep.types";
import { AsleepError } from "./Asleep.types";
import AsleepModule from "./AsleepModule";
import { createStore } from "./store/createStore";

const emitter = new EventEmitter(AsleepModule);

// Native sessions are already gone for these errors and no close event follows.
const TERMINAL_TRACKING_ERROR_CODES = new Set<string>(["UPLOAD_TRACKING_TERMINATED"]);

// iOS stops recording but leaves the native session open; stopTracking() closes it.
const RECORDING_DEAD_ERROR_CODES = new Set<string>(["AUDIO_INITIALIZATION_FAILED", "INTERRUPTION_RECOVERY_FAILED"]);

// The iOS SDK resumes by itself once the app is in the foreground. Until an
// upload proves it, the recording is not running.
const RECOVERY_REQUIRED_ERROR_CODES = new Set<string>(["CANNOT_ACTIVATE_IN_BACKGROUND"]);

// The first 13 codes are the Android SDK 3.3.x session-teardown set; keep them
// synchronized with AsleepModule.kt's TERMINAL_TRACKING_ERROR_CODES. The rest are
// start failures after which no native session exists: iOS 3.3.2 create HTTP
// 400/403/429/404 (22400, 11403, 11404) and insufficient storage (11008, both
// platforms). Android reports create failures as 22000. 11010 (alreadyTracking)
// is deliberately absent because the existing session survives it.
const TERMINAL_TRACKING_SDK_CODES = new Set<number>([
  11003, 22000, 22401, 22409, 22422, 22500, 23499, 24000, 24400, 24401, 24403, 24404, 24500, 11008, 11403, 11404, 22400,
]);

// The native session survives these exhausted upload attempts.
const TRANSIENT_TRACKING_SDK_CODES = new Set<number>([23000, 23500]);

// Input reads as zero (11005) until sound returns (11006). Tracking continues.
const AUDIO_SILENCED = 11005;
const AUDIO_UNSILENCED = 11006;

const INSUFFICIENT_STORAGE = 11008;
const isCloseFailure = (sdkCode: unknown) => typeof sdkCode === "number" && sdkCode >= 24000 && sdkCode < 25000;

export interface InternalAsleepState {
  setupStatus: SetupStatus;
  trackingStatus: TrackingStatus;
  sessionId: string | null;
  userId: string | null;
  // The native user config for the most recent initAsleepConfig() exists.
  // While an init is in progress its action is the only writer that may enable
  // it (on resolution with a userId; both platforms resolve after the join).
  // onUserJoined enables it only outside an init (SDK-initiated joins), and
  // onUserJoinFailed/onUserDeleted may always disable it.
  isUserConfigReady: boolean;
  error: AsleepError | null;
  // The recordingDead error whose native session is still open. It keeps that
  // error visible and blocks a new start until the session closes.
  deadRecording: AsleepError | null;
  analysisResult: AsleepAnalysisResult | null;
  isAnalyzing: boolean;
  didClose: boolean;
  isODAEnabled: boolean;
  trackingStartTime: Date | null;
  isInitialized: boolean;
  hasCheckedStatus: boolean;
  hasCheckedBatteryOptimization: boolean;
  showDebugLog: boolean;
  log: string;
}

export interface AsleepActions {
  setup: (config: AsleepSetupConfig) => Promise<void>;
  initAsleepConfig: (config: AsleepConfig) => Promise<void>;
  checkAndRestoreTracking: () => Promise<{ hasActiveSession: boolean }>;
  checkBatteryOptimization: () => Promise<{ exempted: boolean; platform: string; message?: string }>;
  requestBatteryOptimizationExemption: () => Promise<boolean>;
  startTracking: (config?: TrackingConfig) => Promise<void>;
  stopTracking: (options?: StopTrackingOptions) => Promise<void>;
  resumeTracking: () => Promise<void>;
  getReport: (sessionId: string) => Promise<AsleepReport>;
  getReportList: (fromDate: string, toDate: string) => Promise<AsleepSession[]>;
  getAverageReport: (fromDate: string, toDate: string) => Promise<AsleepAverageReport>;
  deleteSession: (sessionId: string) => Promise<void>;
  reanalyze: (sessionId: string, options?: ReanalyzeOptions) => Promise<void>;
  saveUserMetadata: (metadata: AsleepUserMetadata) => Promise<void>;
  fetchUserMetadata: () => Promise<AsleepUserMetadata | null>;
  requestAnalysis: () => Promise<AsleepAnalysisResult | AsleepAnalysisAck>;
  hasRequiredPermissions: () => Promise<boolean>;
  requestRequiredPermissions: () => Promise<boolean>;
  setCustomNotification: (title: string, text: string) => Promise<void>;
  enableLog: (print: boolean) => void;
  clearError: () => void;
  addEventListener: <K extends keyof AsleepEventType>(
    eventType: K,
    listener: (data: AsleepEventType[K]) => void,
  ) => () => void;
}

export interface AsleepPublicState {
  status: TrackingStatus;
  isTracking: boolean;
  isTrackingPaused: boolean;
  isRecoveryRequired: boolean;
  isSetupInProgress: boolean;
  isSetupComplete: boolean;
  sessionId: string | null;
  userId: string | null;
  error: AsleepError | null;
  analysisResult: AsleepAnalysisResult | null;
  isAnalyzing: boolean;
  didClose: boolean;
  isODAEnabled: boolean;
  log: string;
}

export type AsleepPublicApi = AsleepPublicState & AsleepActions;

const initialTrackingStatus: TrackingStatus =
  typeof AsleepModule.isTracking === "function" && AsleepModule.isTracking() ? "tracking" : "idle";

export const useAsleepStore = createStore<InternalAsleepState>(() => ({
  setupStatus: "idle",
  trackingStatus: initialTrackingStatus,
  sessionId: null,
  userId: null,
  isUserConfigReady: false,
  error: null,
  deadRecording: null,
  analysisResult: null,
  isAnalyzing: false,
  didClose: false,
  isODAEnabled: false,
  trackingStartTime: null,
  isInitialized: false,
  hasCheckedStatus: false,
  hasCheckedBatteryOptimization: false,
  showDebugLog: false,
  log: "",
}));

const convertKeysToCamelCase = (value: any): any => {
  if (Array.isArray(value)) return value.map(convertKeysToCamelCase);
  if (value !== null && value.constructor === Object) {
    return Object.keys(value).reduce((result, key) => {
      const camelKey = key.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase());
      result[camelKey] = convertKeysToCamelCase(value[key]);
      return result;
    }, {} as any);
  }
  return value;
};

// Expo promise rejections carry only a code string and a message, so native
// rejections that know the documented SDK code encode it as "<CODE>:<sdkCode>".
const NATIVE_REJECTION_CODE = /^([A-Z][A-Z0-9_]*):(\d+)$/;

type ErrorOptions = {
  category?: AsleepErrorCategory;
  sdkCode?: number;
  caseName?: string;
};

export const normalizeError = (source: unknown, fallbackCode: string, options: ErrorOptions = {}): AsleepError => {
  if (source instanceof AsleepError && Object.keys(options).length === 0) return source;

  const payload =
    source && typeof source === "object"
      ? (source as {
          code?: unknown;
          message?: unknown;
          error?: unknown;
          detail?: unknown;
          sdkCode?: unknown;
          caseName?: unknown;
        })
      : undefined;
  const encoded = typeof payload?.code === "string" ? NATIVE_REJECTION_CODE.exec(payload.code) : null;
  const code = encoded ? encoded[1] : typeof payload?.code === "string" ? payload.code : fallbackCode;
  const message =
    typeof payload?.message === "string"
      ? payload.message
      : typeof payload?.error === "string"
        ? payload.error
        : typeof payload?.detail === "string"
          ? payload.detail
          : source instanceof Error
            ? source.message
            : String(source ?? "Unknown error");

  return new AsleepError(code, message, {
    cause: source instanceof AsleepError ? (source.cause ?? source) : source,
    category: options.category ?? (source instanceof AsleepError ? source.category : undefined),
    sdkCode:
      options.sdkCode ??
      (typeof payload?.sdkCode === "number"
        ? payload.sdkCode
        : encoded
          ? Number(encoded[2])
          : source instanceof AsleepError
            ? source.sdkCode
            : undefined),
    caseName:
      options.caseName ??
      (typeof payload?.caseName === "string"
        ? payload.caseName
        : source instanceof AsleepError
          ? source.caseName
          : undefined),
  });
};

const logPartial = (message: string, state = useAsleepStore.getState()): Partial<InternalAsleepState> => {
  if (!state.showDebugLog) return {};
  const now = new Date();
  const time = `${now.getHours().toString().padStart(2, "0")}:${now
    .getMinutes()
    .toString()
    .padStart(2, "0")}:${now.getSeconds().toString().padStart(2, "0")}`;
  const log = `[${time}]${message}`;
  console.log(`[Asleep]${log}`);
  return { log };
};

const addLog = (message: string) => {
  useAsleepStore.setState(logPartial(message));
};

// The recordingDead error is the consumer's only signal that stopTracking() is
// still required, so other calls and events must not replace or clear it.
const holdsDeadRecording = (state: InternalAsleepState, partial: Partial<InternalAsleepState> = {}) =>
  state.deadRecording !== null && partial.deadRecording !== null && state.error === state.deadRecording;

// Storage exhaustion is reported before iOS finishes closing the recording.
const awaitingStorageClose = (state: InternalAsleepState) =>
  state.trackingStatus !== "idle" && state.error?.sdkCode === INSUFFICIENT_STORAGE;

const storeAndThrow = (error: AsleepError, partial: Partial<InternalAsleepState> = {}): never => {
  const state = useAsleepStore.getState();
  const held = holdsDeadRecording(state, partial) || (awaitingStorageClose(state) && partial.trackingStatus !== "idle");
  useAsleepStore.setState({ ...partial, ...(held ? {} : { error }) });
  throw error;
};

const guardedFailure = (
  source: unknown,
  fallbackCode: string,
  errorBefore: AsleepError | null,
  partial: Partial<InternalAsleepState> = {},
): never => {
  const current = useAsleepStore.getState().error;
  if (current !== null && current !== errorBefore) {
    useAsleepStore.setState(partial);
    throw current;
  }
  return storeAndThrow(normalizeError(source, fallbackCode), partial);
};

const clearErrorIfUnchanged = (errorBefore: AsleepError | null) => {
  const state = useAsleepStore.getState();
  if (
    state.error !== null &&
    state.error === errorBefore &&
    !holdsDeadRecording(state) &&
    !awaitingStorageClose(state)
  ) {
    useAsleepStore.setState({ error: null });
  }
};

type NativeCredentials = { apiKey?: string; appId?: string; appSecret?: string };

// Runtime guard for JS callers and casts that bypass the AsleepCredentials union.
const resolveCredentials = (config: AsleepCredentials): NativeCredentials => {
  const { apiKey, appId, appSecret } = (config ?? {}) as { apiKey?: unknown; appId?: unknown; appSecret?: unknown };
  const hasApiKey = apiKey !== undefined;
  const hasToken = appId !== undefined || appSecret !== undefined;
  if (hasApiKey && hasToken) {
    return storeAndThrow(
      new AsleepError("INVALID_ARGUMENT", "Pass either apiKey or appId/appSecret credentials, not both."),
    );
  }
  if (!hasApiKey && !hasToken) {
    return storeAndThrow(
      new AsleepError("INVALID_ARGUMENT", "Credentials are required: pass apiKey or appId/appSecret."),
    );
  }
  const isNonEmpty = (value: unknown): value is string => typeof value === "string" && value.length > 0;
  if (hasApiKey) {
    if (!isNonEmpty(apiKey))
      return storeAndThrow(new AsleepError("INVALID_ARGUMENT", "apiKey must be a non-empty string."));
    return { apiKey };
  }
  if (!isNonEmpty(appId) || !isNonEmpty(appSecret)) {
    return storeAndThrow(new AsleepError("INVALID_ARGUMENT", "appId and appSecret must both be non-empty strings."));
  }
  return { appId, appSecret };
};

const PRODUCT_INFO_FIELDS = new Set<string>(["model", "identifierType", "identifierValue"]);
const PRODUCT_INFO_LENGTH_LIMITS = { model: 100, identifierValue: 255 } as const;

// Mirrors the native pre-checks (iOS ProductManager.validate, Android
// ProductRegistrar.validate), which otherwise fail the whole setup with 13400:
// not blank after trimming, and the untrimmed value within the length limit.
// Returns null when no productInfo was supplied.
const resolveProductInfo = (productInfo: unknown): AsleepProductInfo | null => {
  if (productInfo == null) return null;
  if (typeof productInfo !== "object" || Array.isArray(productInfo)) {
    return storeAndThrow(new AsleepError("INVALID_ARGUMENT", "productInfo must be an object."));
  }
  const source = productInfo as Record<string, unknown>;
  const unknownField = Object.keys(source).find((field) => !PRODUCT_INFO_FIELDS.has(field));
  if (unknownField !== undefined) {
    return storeAndThrow(new AsleepError("INVALID_ARGUMENT", `productInfo.${unknownField} is not a known field.`));
  }
  for (const [field, max] of Object.entries(PRODUCT_INFO_LENGTH_LIMITS)) {
    const value = source[field];
    if (typeof value !== "string" || value.trim().length === 0 || value.length > max) {
      return storeAndThrow(
        new AsleepError(
          "INVALID_ARGUMENT",
          `productInfo.${field} must be a non-blank string of at most ${max} characters.`,
        ),
      );
    }
  }
  if (source.identifierType !== "serial" && source.identifierType !== "mac_address") {
    return storeAndThrow(
      new AsleepError("INVALID_ARGUMENT", 'productInfo.identifierType must be "serial" or "mac_address".'),
    );
  }
  return {
    model: source.model as string,
    identifierType: source.identifierType,
    identifierValue: source.identifierValue as string,
  };
};

const isValidDate = (value: unknown): value is Date => value instanceof Date && Number.isFinite(value.getTime());

// Both native SDKs reject start >= end (iOS 11009 via didFail after stop has
// already resolved), and they compare at whole-second precision. Returns epoch
// milliseconds for the bridge, or null when no range was supplied.
const resolveAnalysisRange = (range: AsleepAnalysisRange | undefined): [number, number] | null => {
  if (range == null) return null;
  const { start, end } = range as { start?: unknown; end?: unknown };
  if (!isValidDate(start) || !isValidDate(end)) {
    return storeAndThrow(
      new AsleepError("INVALID_ARGUMENT", "analysisRange.start and analysisRange.end must be valid Date objects."),
    );
  }
  if (Math.floor(start.getTime() / 1000) >= Math.floor(end.getTime() / 1000)) {
    return storeAndThrow(
      new AsleepError("INVALID_ARGUMENT", "analysisRange.start must be at least one second before analysisRange.end."),
    );
  }
  return [start.getTime(), end.getTime()];
};

const USER_METADATA_INTEGER_RANGES = {
  birthYear: [1900, 2100],
  birthMonth: [1, 12],
  birthDay: [1, 31],
} as const;

const USER_METADATA_NUMBER_RANGES = {
  height: [1, 500],
  weight: [1, 1000],
} as const;

const USER_METADATA_GENDERS = new Set<string>(["male", "female", "non_binary", "other", "prefer_not_to_say"]);

// Mirrors the native range checks (iOS UserMetadata.validate(), Android
// UserMetadata init) so invalid input never reaches the bridge. Only known
// fields are forwarded; undefined and null mean "not provided".
const resolveUserMetadata = (metadata: AsleepUserMetadata): AsleepUserMetadata => {
  if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) {
    return storeAndThrow(new AsleepError("INVALID_ARGUMENT", "metadata must be an object."));
  }
  const source = metadata as Record<string, unknown>;
  const resolved: Record<string, number | string> = {};
  for (const [field, [min, max]] of Object.entries(USER_METADATA_INTEGER_RANGES)) {
    const value = source[field];
    if (value == null) continue;
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
      return storeAndThrow(
        new AsleepError("INVALID_ARGUMENT", `${field} must be an integer between ${min} and ${max}.`),
      );
    }
    resolved[field] = value;
  }
  for (const [field, [min, max]] of Object.entries(USER_METADATA_NUMBER_RANGES)) {
    const value = source[field];
    if (value == null) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
      return storeAndThrow(new AsleepError("INVALID_ARGUMENT", `${field} must be a number between ${min} and ${max}.`));
    }
    resolved[field] = value;
  }
  if (source.gender != null) {
    if (typeof source.gender !== "string" || !USER_METADATA_GENDERS.has(source.gender)) {
      return storeAndThrow(
        new AsleepError(
          "INVALID_ARGUMENT",
          'gender must be one of "male", "female", "non_binary", "other", or "prefer_not_to_say".',
        ),
      );
    }
    resolved.gender = source.gender;
  }
  return resolved as AsleepUserMetadata;
};

// The native user config exists only after the most recent initAsleepConfig()
// joined its user. A re-init in progress or a failed re-init invalidates it, so
// these calls never run against a previous user's config.
const requireUserConfig = (action: string) => {
  if (!useAsleepStore.getState().isUserConfigReady) {
    storeAndThrow(
      new AsleepError(
        "MISSING_PREREQUISITE",
        `initAsleepConfig() must resolve (complete its user join) before ${action}().`,
      ),
    );
  }
};

// A reply can race logout or a new configuration. Never publish the old
// owner's result or failure in the new account.
const withUserConfig = async <T>(action: string, code: string, run: () => Promise<T>): Promise<T> => {
  requireUserConfig(action);
  const owner = ownerGeneration;
  const { userId, error } = useAsleepStore.getState();
  const checkOwner = (completedWrite = false) => {
    const current = useAsleepStore.getState();
    if (owner !== ownerGeneration || (!completedWrite && !current.isUserConfigReady) || userId !== current.userId) {
      throw new AsleepError("INVALID_STATE", "The user configuration changed during the request.");
    }
  };
  let result: T;
  try {
    result = await run();
  } catch (failure) {
    checkOwner();
    return guardedFailure(failure, code, error);
  }
  // Acknowledged mutations have no payload. Do not invite a duplicate
  // write just because a same-owner reinitialization is still pending.
  checkOwner(action === "deleteSession" || action === "reanalyze" || action === "saveUserMetadata");
  clearErrorIfUnchanged(error);
  return result;
};

const normalizeReport = (report: any, sessionId: string): AsleepReport => {
  const converted = convertKeysToCamelCase(report);
  if (converted && !converted.session && converted.sessionId) {
    return {
      timezone: converted.timezone || "",
      session: {
        id: converted.sessionId || converted.id || sessionId,
        createdTimezone: converted.createdTimezone || "",
        startTime: converted.sessionStartTime || converted.startTime || "",
        endTime: converted.sessionEndTime || converted.endTime,
        unexpectedEndTime: converted.unexpectedEndTime,
        state: converted.state || "",
        sleepStages: converted.sleepStages,
        breathStages: converted.breathStages,
        snoringStages: converted.snoringStages,
      },
      missingDataRatio: converted.missingDataRatio || 0,
      peculiarities: converted.peculiarities || [],
      stat: converted.stat,
    };
  }
  return converted as AsleepReport;
};

// Android ignores endSleepTracking while beginSleepTracking is still pending.
// Reserve the transition before the permission checks yield to another action.
let pendingStart: Promise<void> | undefined;
let stopping = false;
let restoring: { cancelled: boolean } | undefined;
// setup() and initAsleepConfig() share setupStatus. A host may start the join
// from onSetupDidComplete, or retry from onSetupDidFail, before the setup promise
// settles. Only the latest call may then change the status, and setup events
// never change it during a join.
let configCall = 0;
let joining = false;
// A stalled Android model download can finish after the setup promise times out.
let requestedODA: boolean | undefined;
const setupEvent = (setupStatus: SetupStatus): Partial<InternalAsleepState> => (joining ? {} : { setupStatus });
let ownerGeneration = 0;
let recordingGeneration = 0;
let analysisRequest = 0;
// Keep credential identity out of the observable store. Never retain appSecret.
let product: { apiKey?: string; appId?: string; baseUrl?: string } | undefined;
// Sessions that ended before a later start. Their events can still arrive while
// the new session has no ID yet.
const endedSessionIds = new Set<string>();
// Recorder absence is actionable, but does not prove a successful server close.
const inactiveRecording = {
  trackingStatus: "idle" as const,
  isAnalyzing: false,
  trackingStartTime: null,
  didClose: false,
  deadRecording: null,
};
let pendingClose: { resolve: () => void; reject: (error: AsleepError) => void } | undefined;

// An unknown Android owner can be identified after reconnecting. Do not
// discard the live session when binding that configuration.
const discardSnapshot = (state: InternalAsleepState) => {
  if (state.sessionId) endedSessionIds.add(state.sessionId);
  recordingGeneration++;
  ownerGeneration++;
  return {
    userId: null,
    sessionId: null,
    analysisResult: null,
    isAnalyzing: false,
    didClose: false,
    log: "",
    ...(state.userId ? { error: null } : {}),
  };
};

export const asleepActions: AsleepActions = {
  setup: async (config) => {
    const credentials = resolveCredentials(config);
    const productInfo = resolveProductInfo(config.productInfo);
    const state = useAsleepStore.getState();
    if (state.setupStatus === "inProgress") {
      storeAndThrow(new AsleepError("OPERATION_IN_PROGRESS", "Setup is already in progress."));
    }
    if (pendingStart || stopping || restoring || state.trackingStatus !== "idle" || state.deadRecording) {
      storeAndThrow(new AsleepError("INVALID_STATE", "Cannot execute setup while tracking is in progress."));
    }

    const errorBefore = state.error;
    addLog("[setup] Start");
    requestedODA = config.enableODA ?? false;
    const call = ++configCall;
    const setupResult = (setupStatus: SetupStatus) => (call === configCall ? { setupStatus } : {});
    // setup() reconfigures the SDK (possibly with other credentials), so the
    // previous user config is no longer valid until initAsleepConfig() resolves.
    useAsleepStore.setState({ setupStatus: "inProgress", isUserConfigReady: false });
    try {
      // Credentials travel as one record: Expo's Kotlin AsyncFunction accepts at
      // most eight parameters including the promise.
      await AsleepModule.setup(
        credentials,
        config.baseUrl,
        config.callbackUrl,
        config.service,
        config.enableODA,
        productInfo,
      );
      useAsleepStore.setState({
        ...setupResult("complete"),
        isODAEnabled: config.enableODA || false,
        isInitialized: true,
      });
      clearErrorIfUnchanged(errorBefore);
      addLog(`[setup] Success - ODA enabled: ${config.enableODA || false}`);
    } catch (error) {
      return guardedFailure(error, "SETUP_FAILED", errorBefore, setupResult("idle"));
    }
  },

  initAsleepConfig: async (config) => {
    const credentials = resolveCredentials(config);
    const state = useAsleepStore.getState();
    if (state.setupStatus === "inProgress") {
      return storeAndThrow(new AsleepError("OPERATION_IN_PROGRESS", "Setup is already in progress."));
    }
    if (restoring) {
      return storeAndThrow(
        new AsleepError("OPERATION_IN_PROGRESS", "Wait for tracking restoration before configuring."),
      );
    }
    // Android can restore a live recorder's config without a join. On iOS
    // even a same-user join can end the recording (Asleep.swift, 3.3.3).
    if (pendingStart || stopping || state.deadRecording || (Platform.OS === "ios" && state.trackingStatus !== "idle")) {
      return storeAndThrow(new AsleepError("INVALID_STATE", "Cannot reconfigure an active recording."));
    }
    const errorBefore = state.error;
    addLog("[initAsleepConfig] Start");
    configCall++;
    requestedODA = undefined;
    joining = true;
    const sameProduct =
      product &&
      product.apiKey === credentials.apiKey &&
      product.appId === credentials.appId &&
      product.baseUrl === config.baseUrl;
    const switching =
      state.trackingStatus === "idle" && (!sameProduct || (config.userId != null && config.userId !== state.userId));
    useAsleepStore.setState({
      ...(switching ? discardSnapshot(state) : {}),
      setupStatus: "inProgress",
      isUserConfigReady: false,
    });
    try {
      const result = await AsleepModule.initAsleepConfig(
        credentials.apiKey,
        credentials.appId,
        credentials.appSecret,
        config.userId,
        config.baseUrl,
        config.callbackUrl,
      );
      // A saved Android configuration has no user-joined callback.
      const joined = typeof result?.userId === "string" && result.userId.length > 0;
      if (joined) product = { apiKey: credentials.apiKey, appId: credentials.appId, baseUrl: config.baseUrl };
      const current = useAsleepStore.getState();
      useAsleepStore.setState({
        setupStatus: "complete",
        isInitialized: true,
        ...(joined && current.trackingStatus === "idle" && current.userId !== result.userId && !switching
          ? discardSnapshot(current)
          : {}),
        ...(joined ? { isUserConfigReady: true, userId: result.userId } : {}),
      });
      clearErrorIfUnchanged(errorBefore);
      addLog("[initAsleepConfig] Success");
    } catch (error) {
      return guardedFailure(error, "INIT_CONFIG_FAILED", errorBefore, {
        setupStatus: "idle",
        isUserConfigReady: false,
      });
    } finally {
      joining = false;
    }
  },

  checkAndRestoreTracking: async () => {
    if (pendingStart || stopping || restoring || joining) {
      return storeAndThrow(new AsleepError("OPERATION_IN_PROGRESS", "Tracking transition is already pending."));
    }
    const probe = { cancelled: false };
    restoring = probe;
    const generation = recordingGeneration;
    const { error: errorBefore, analysisResult: analysisBefore } = useAsleepStore.getState();
    addLog("[checkAndRestoreTracking] Start");
    try {
      const isAlive = await AsleepModule.isSleepTrackingAlive();
      // A complete stop can fit inside either await. Checking only the current
      // stopping flag would then republish the old recorder as active.
      const connected =
        !probe.cancelled &&
        generation === recordingGeneration &&
        isAlive &&
        (Platform.OS === "ios" || (await AsleepModule.connectSleepTracking()));
      if (probe.cancelled || generation !== recordingGeneration) {
        useAsleepStore.setState({ hasCheckedStatus: true });
        return { hasActiveSession: useAsleepStore.getState().trackingStatus !== "idle" };
      }
      const current = useAsleepStore.getState();
      // The restored recording's analysis can arrive before the reconnect resolves.
      const restoredAnalysis = current.analysisResult === analysisBefore ? null : current.analysisResult;
      const lostRecorder = !isAlive && !stopping && (current.trackingStatus !== "idle" || current.deadRecording);
      if (lostRecorder) recordingGeneration++;
      useAsleepStore.setState({
        hasCheckedStatus: true,
        ...(lostRecorder ? inactiveRecording : {}),
        // A dead recording is alive natively only because its session is open.
        ...(connected && !stopping && current.trackingStatus === "idle" && !current.deadRecording
          ? {
              trackingStatus: "tracking" as const,
              didClose: false,
              sessionId: restoredAnalysis?.id ?? null,
              analysisResult: restoredAnalysis,
            }
          : {}),
      });
      clearErrorIfUnchanged(errorBefore);
      addLog(`[checkAndRestoreTracking] Complete - hasActiveSession: ${isAlive}`);
      return { hasActiveSession: isAlive };
    } catch (error) {
      return guardedFailure(error, "CHECK_AND_RESTORE_FAILED", errorBefore);
    } finally {
      restoring = undefined;
    }
  },

  checkBatteryOptimization: async () => {
    const errorBefore = useAsleepStore.getState().error;
    addLog("[checkBatteryOptimization] Checking battery optimization status...");
    useAsleepStore.setState({ hasCheckedBatteryOptimization: true });
    try {
      if (Platform.OS === "ios") {
        clearErrorIfUnchanged(errorBefore);
        return { exempted: true, platform: "ios" };
      }
      const exempted = await AsleepModule.isBatteryOptimizationExempted();
      clearErrorIfUnchanged(errorBefore);
      return {
        exempted,
        platform: "android",
        message: exempted
          ? "Battery optimization disabled - ready for tracking"
          : "Battery optimization must be disabled for reliable tracking",
      };
    } catch (error) {
      return guardedFailure(error, "CHECK_BATTERY_OPTIMIZATION_FAILED", errorBefore);
    }
  },

  requestBatteryOptimizationExemption: async () => {
    const errorBefore = useAsleepStore.getState().error;
    if (Platform.OS === "ios") {
      clearErrorIfUnchanged(errorBefore);
      return true;
    }
    try {
      const result = await AsleepModule.requestBatteryOptimizationExemption();
      clearErrorIfUnchanged(errorBefore);
      return result;
    } catch (error) {
      return guardedFailure(error, "REQUEST_BATTERY_EXEMPTION_FAILED", errorBefore);
    }
  },

  startTracking: async (config) => {
    const state = useAsleepStore.getState();
    if (!state.hasCheckedStatus) {
      storeAndThrow(
        new AsleepError(
          "MISSING_PREREQUISITE",
          "Must call checkAndRestoreTracking() at app startup before starting tracking.",
        ),
      );
    }
    if (!state.hasCheckedBatteryOptimization) {
      storeAndThrow(
        new AsleepError("MISSING_PREREQUISITE", "Must call checkBatteryOptimization() before starting tracking."),
      );
    }
    if (state.setupStatus === "inProgress") {
      storeAndThrow(new AsleepError("INVALID_STATE", "Cannot start tracking while setup is in progress."));
    }
    if (pendingStart || stopping || restoring || state.trackingStatus !== "idle") {
      storeAndThrow(new AsleepError("OPERATION_IN_PROGRESS", "Tracking is already in progress."));
    }
    if (state.deadRecording) {
      storeAndThrow(
        new AsleepError("INVALID_STATE", "The previous session is still open. Call stopTracking() before starting."),
      );
    }

    const errorBefore = state.error;
    pendingStart = (async () => {
      try {
        if (!(await asleepActions.hasRequiredPermissions())) {
          storeAndThrow(
            new AsleepError(
              "PERMISSION_DENIED",
              "Microphone permission is required. Call requestRequiredPermissions() before startTracking().",
            ),
          );
        }

        if (Platform.OS === "android" && !(await AsleepModule.isBatteryOptimizationExempted())) {
          storeAndThrow(
            new AsleepError(
              "BATTERY_NOT_EXEMPTED",
              "Battery optimization must be disabled before startTracking(). Call requestBatteryOptimizationExemption().",
            ),
          );
        }

        const generation = ++recordingGeneration;
        if (state.sessionId) endedSessionIds.add(state.sessionId);
        useAsleepStore.setState({
          didClose: false,
          sessionId: null,
          trackingStatus: "tracking",
          analysisResult: null,
          isAnalyzing: false,
          trackingStartTime: new Date(),
        });
        const id = await AsleepModule.startTracking(config);
        // Older bridges deliver the ID only through onTrackingCreated.
        const current = useAsleepStore.getState();
        if (
          Platform.OS === "ios" &&
          typeof id === "string" &&
          id &&
          generation === recordingGeneration &&
          current.trackingStatus !== "idle" &&
          !current.sessionId
        ) {
          useAsleepStore.setState({ sessionId: id });
        }
        clearErrorIfUnchanged(errorBefore);
        addLog("[startTracking] Success");
      } catch (error) {
        return guardedFailure(error, "START_TRACKING_FAILED", errorBefore, {
          trackingStatus: "idle",
          isAnalyzing: false,
          trackingStartTime: null,
        });
      }
    })();
    try {
      await pendingStart;
    } finally {
      pendingStart = undefined;
    }
  },

  stopTracking: async (options) => {
    const range = resolveAnalysisRange(options?.analysisRange);
    if (stopping) return storeAndThrow(new AsleepError("OPERATION_IN_PROGRESS", "Stop is already pending."));
    const errorBefore = useAsleepStore.getState().error;
    stopping = true;
    // Cancel a concurrent liveness probe immediately. Analysis still belongs
    // to this recording until it ends or the recorder is confirmed absent.
    if (restoring) restoring.cancelled = true;
    const release = initializeAsleepListeners();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      if (pendingStart) await pendingStart;
      const current = useAsleepStore.getState();
      if (current.trackingStatus === "idle" && current.didClose) {
        if (current.error?.category === "terminal") throw current.error;
        return;
      }
      await new Promise<void>((resolve, reject) => {
        // Register first: native may synchronously deliver the final event.
        pendingClose = { resolve, reject };
        timeout = setTimeout(() => {
          const unconfirmed = () =>
            reject(new AsleepError("STOP_TRACKING_FAILED", "No close confirmation within 60 seconds."));
          // Keep the close listener live while probing. A failed or silent probe
          // must not clear a session whose recorder may still be running.
          timeout = setTimeout(unconfirmed, 2000);
          Promise.resolve()
            .then(() => AsleepModule.isSleepTrackingAlive())
            .then((alive) => {
              if (alive === false) reject(new AsleepError("TRACKING_INACTIVE", "Recorder is no longer active."));
              else unconfirmed();
            }, unconfirmed);
        }, 60000);
        // Native acknowledgement alone never proves that recording ended.
        AsleepModule.stopTracking(range ? range[0] : null, range ? range[1] : null).catch(reject);
      });
      clearErrorIfUnchanged(errorBefore);
      addLog("[stopTracking] Confirmed");
    } catch (error) {
      if (
        normalizeError(error, "STOP_TRACKING_FAILED").code === "TRACKING_INACTIVE" &&
        !useAsleepStore.getState().didClose
      ) {
        recordingGeneration++;
        return guardedFailure(error, "TRACKING_INACTIVE", errorBefore, inactiveRecording);
      }
      return guardedFailure(error, "STOP_TRACKING_FAILED", errorBefore);
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
      pendingClose = undefined;
      stopping = false;
      release();
    }
  },

  resumeTracking: async () => {
    if (Platform.OS !== "ios") {
      storeAndThrow(new AsleepError("UNSUPPORTED_PLATFORM", "resumeTracking is only supported on iOS."));
    }
    const errorBefore = useAsleepStore.getState().error;
    try {
      await AsleepModule.resumeTracking();
      clearErrorIfUnchanged(errorBefore);
    } catch (error) {
      return guardedFailure(error, "RESUME_TRACKING_FAILED", errorBefore);
    }
  },

  getReport: async (sessionId) => {
    return withUserConfig("getReport", "GET_REPORT_FAILED", async () => {
      const payload = await AsleepModule.getReport(sessionId);
      if (payload == null) {
        throw new AsleepError("REPORT_NOT_FOUND", "No report available for this session.");
      }
      return normalizeReport(payload, sessionId);
    });
  },

  getReportList: async (fromDate, toDate) => {
    return withUserConfig("getReportList", "GET_REPORT_LIST_FAILED", async () => {
      const reportList = (await AsleepModule.getReportList(fromDate, toDate)) ?? [];
      return reportList.map((session: any) => {
        const converted = convertKeysToCamelCase(session);
        return {
          id: converted.sessionId || converted.id,
          state: converted.state,
          startTime: converted.sessionStartTime || converted.startTime,
          endTime: converted.sessionEndTime || converted.endTime,
          createdTimezone: converted.createdTimezone,
          unexpectedEndTime: converted.unexpectedEndTime,
          lastReceivedSeqNum: converted.lastReceivedSeqNum,
          timeInBed: converted.timeInBed,
        };
      });
    });
  },

  getAverageReport: async (fromDate, toDate) => {
    return withUserConfig("getAverageReport", "GET_AVERAGE_REPORT_FAILED", async () => {
      const payload = await AsleepModule.getAverageReport(fromDate, toDate);
      if (payload == null) {
        throw new AsleepError("REPORT_NOT_FOUND", `No average report available for ${fromDate} to ${toDate}.`);
      }
      return convertKeysToCamelCase(payload);
    });
  },

  deleteSession: async (sessionId) => {
    return withUserConfig("deleteSession", "DELETE_SESSION_FAILED", async () => {
      await AsleepModule.deleteSession(sessionId);
    });
  },

  reanalyze: async (sessionId, options) => {
    if (typeof sessionId !== "string" || sessionId.trim().length === 0) {
      storeAndThrow(new AsleepError("INVALID_ARGUMENT", "sessionId must be a non-empty string."));
    }
    const range = resolveAnalysisRange(options?.analysisRange);
    return withUserConfig("reanalyze", "REANALYZE_FAILED", async () => {
      // Resolves once the server accepts the request, not when analysis finishes.
      // Nulls are explicit: iOS treats arguments before a Promise as required.
      await AsleepModule.reanalyze(sessionId, range?.[0] ?? null, range?.[1] ?? null);
    });
  },

  saveUserMetadata: async (metadata) => {
    const resolved = resolveUserMetadata(metadata);
    return withUserConfig("saveUserMetadata", "SAVE_USER_METADATA_FAILED", async () => {
      await AsleepModule.saveUserMetadata(resolved);
    });
  },

  fetchUserMetadata: async () => {
    return withUserConfig("fetchUserMetadata", "FETCH_USER_METADATA_FAILED", async () => {
      const payload = await AsleepModule.fetchUserMetadata();
      // Android serializes the native model with snake_case keys.
      return payload == null ? null : convertKeysToCamelCase(payload);
    });
  },

  requestAnalysis: async () => {
    const generation = recordingGeneration;
    const request = ++analysisRequest;
    const isCurrent = () => generation === recordingGeneration && request === analysisRequest;
    const { error: errorBefore, trackingStatus, sessionId, deadRecording } = useAsleepStore.getState();
    // Without an open session iOS drops the request and sends no event.
    const hasSession = deadRecording || (trackingStatus !== "idle" && (!pendingStart || sessionId !== null));
    if (Platform.OS === "android" || hasSession) {
      useAsleepStore.setState({ isAnalyzing: true });
    }
    try {
      const result = convertKeysToCamelCase(await AsleepModule.requestAnalysis());
      if (generation !== recordingGeneration) {
        throw new AsleepError("INVALID_STATE", "The recording changed during analysis.");
      }
      if (isCurrent()) clearErrorIfUnchanged(errorBefore);
      return result;
    } catch (error) {
      if (!isCurrent()) throw normalizeError(error, "REQUEST_ANALYSIS_FAILED");
      return guardedFailure(error, "REQUEST_ANALYSIS_FAILED", errorBefore, { isAnalyzing: false });
    }
  },

  hasRequiredPermissions: async () => {
    const errorBefore = useAsleepStore.getState().error;
    try {
      const result = await AsleepModule.hasRequiredPermissions();
      clearErrorIfUnchanged(errorBefore);
      return result;
    } catch (error) {
      return guardedFailure(error, "CHECK_PERMISSION_FAILED", errorBefore);
    }
  },

  requestRequiredPermissions: async () => {
    const errorBefore = useAsleepStore.getState().error;
    try {
      if (Platform.OS === "android") {
        const permissions = [PermissionsAndroid.PERMISSIONS.RECORD_AUDIO];
        if (Platform.Version >= 33) permissions.push(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
        const results = await PermissionsAndroid.requestMultiple(permissions);
        // POST_NOTIFICATIONS is requested for foreground-service notification
        // visibility but is not needed for tracking to run, so the returned
        // boolean mirrors hasRequiredPermissions(): microphone-side grants only.
        const audioGranted =
          results[PermissionsAndroid.PERMISSIONS.RECORD_AUDIO] === PermissionsAndroid.RESULTS.GRANTED;
        clearErrorIfUnchanged(errorBefore);
        return audioGranted;
      }
      const result = await AsleepModule.requestRequiredPermissions();
      clearErrorIfUnchanged(errorBefore);
      return result;
    } catch (error) {
      return guardedFailure(error, "REQUEST_PERMISSION_FAILED", errorBefore);
    }
  },

  setCustomNotification: async (_title, _text) => {
    if (typeof __DEV__ !== "undefined" && __DEV__) {
      console.warn(
        "[Asleep] setCustomNotification is deprecated and a no-op; pass notification options to startTracking() instead.",
      );
    }
  },

  enableLog: (print) => {
    if (Platform.OS === "ios") AsleepModule.enableLog(print);
    useAsleepStore.setState({ showDebugLog: print });
  },

  clearError: () => {
    const state = useAsleepStore.getState();
    if (!holdsDeadRecording(state) && !awaitingStorageClose(state)) useAsleepStore.setState({ error: null });
  },

  addEventListener: (eventType, listener) => {
    const subscription = emitter.addListener(eventType, listener);
    return () => subscription.remove();
  },
};

let lastInternal: InternalAsleepState | null = null;
let lastPublic: AsleepPublicApi | null = null;

export const toPublicState = (internal: InternalAsleepState): AsleepPublicApi => {
  if (internal === lastInternal && lastPublic) return lastPublic;
  // Recovery-required is still a live native session on main; preserve that
  // contract while representing the recovery fact with one enum value.
  const isTracking = internal.trackingStatus !== "idle";
  const next: AsleepPublicApi = {
    status: internal.trackingStatus,
    isTracking,
    isTrackingPaused: internal.trackingStatus === "paused",
    isRecoveryRequired: internal.trackingStatus === "recoveryRequired",
    isSetupInProgress: internal.setupStatus === "inProgress",
    isSetupComplete: internal.setupStatus === "complete",
    sessionId: internal.sessionId,
    userId: internal.userId,
    error: internal.error,
    analysisResult: internal.analysisResult,
    isAnalyzing: internal.isAnalyzing,
    didClose: internal.didClose,
    isODAEnabled: internal.isODAEnabled,
    log: internal.log,
    ...asleepActions,
  };
  lastInternal = internal;
  if (
    lastPublic &&
    lastPublic.status === next.status &&
    lastPublic.sessionId === next.sessionId &&
    lastPublic.userId === next.userId &&
    lastPublic.error === next.error &&
    lastPublic.analysisResult === next.analysisResult &&
    lastPublic.isAnalyzing === next.isAnalyzing &&
    lastPublic.didClose === next.didClose &&
    lastPublic.isODAEnabled === next.isODAEnabled &&
    lastPublic.log === next.log &&
    lastPublic.isSetupInProgress === next.isSetupInProgress &&
    lastPublic.isSetupComplete === next.isSetupComplete
  ) {
    return lastPublic;
  }
  lastPublic = next;
  return lastPublic;
};

type EventName = keyof AsleepEventType;

const transitionForEvent = (
  eventType: EventName,
  payload: any,
  state: InternalAsleepState,
): { partial: Partial<InternalAsleepState>; log: string; requestAnalysis?: boolean } => {
  switch (eventType) {
    case "onUserJoined":
      // During initAsleepConfig() the action's resolution owns readiness, so a
      // stale join from an earlier init cannot enable the config for this one.
      return {
        partial: {
          userId: payload.userId,
          // A join that answers after initAsleepConfig() timed out still
          // configured the SDK, so it also completes that setup.
          ...(state.setupStatus === "inProgress"
            ? {}
            : {
                isUserConfigReady: true,
                setupStatus: "complete" as const,
                ...(state.error?.code === "INITIALIZATION_FAILED" && state.error.sdkCode === undefined
                  ? { error: null }
                  : {}),
              }),
        },
        log: "[onUserJoined]",
      };
    case "onUserJoinFailed":
      return {
        partial: { error: normalizeError(payload, "USER_JOIN_FAILED"), isUserConfigReady: false },
        log: "[onUserJoinFailed]",
      };
    case "onUserDeleted":
      return { partial: { userId: null, isUserConfigReady: false }, log: "[onUserDeleted]" };
    case "onTrackingCreated":
      return {
        partial: { trackingStatus: "tracking", ...(payload?.sessionId ? { sessionId: payload.sessionId } : {}) },
        log: "[onTrackingCreated]",
      };
    case "onTrackingUploaded": {
      const shouldAnalyze =
        state.trackingStatus !== "idle" &&
        (state.isODAEnabled || (payload.sequence >= 10 && payload.sequence % 10 === 1));
      return {
        partial: {
          // iOS 3.2.0 emits didResume before its engine restart is proven.
          // Only a completed upload clears recovery; see AGENTS.md
          // "Native Behavior Compensations".
          ...(state.trackingStatus === "recoveryRequired" ? { trackingStatus: "tracking" as const } : {}),
          ...(shouldAnalyze ? { isAnalyzing: true } : {}),
        },
        log: `[onTrackingUploaded] sequence: ${payload.sequence}`,
        requestAnalysis: shouldAnalyze,
      };
    }
    case "onTrackingClosed":
      return {
        partial: {
          sessionId: payload.sessionId || state.sessionId,
          trackingStatus: "idle",
          isAnalyzing: false,
          didClose: true,
          trackingStartTime: null,
          deadRecording: null,
        },
        log: "[onTrackingClosed]",
      };
    case "onTrackingFailed": {
      if (payload?.sdkCode === AUDIO_UNSILENCED) {
        return {
          partial: state.error?.sdkCode === AUDIO_SILENCED ? { error: null } : {},
          log: "[onTrackingFailed] sound returned",
        };
      }
      const recordingDead = !!payload && RECORDING_DEAD_ERROR_CODES.has(payload.code);
      const recoveryRequired = !!payload && RECOVERY_REQUIRED_ERROR_CODES.has(payload.code);
      const terminal =
        !!payload &&
        !recordingDead &&
        !recoveryRequired &&
        (TERMINAL_TRACKING_ERROR_CODES.has(payload.code) || TERMINAL_TRACKING_SDK_CODES.has(payload.sdkCode));
      const transient =
        !!payload && (TRANSIENT_TRACKING_SDK_CODES.has(payload.sdkCode) || payload.sdkCode === AUDIO_SILENCED);
      const category: AsleepErrorCategory = recordingDead
        ? "recordingDead"
        : recoveryRequired
          ? "recoveryRequired"
          : terminal
            ? "terminal"
            : transient
              ? "transient"
              : "unknown";
      const error = normalizeError(payload, "TRACKING_FAILED", {
        category,
        sdkCode: typeof payload?.sdkCode === "number" ? payload.sdkCode : undefined,
        caseName: typeof payload?.caseName === "string" ? payload.caseName : undefined,
      });

      const isIos = Platform.OS === "ios";
      // iOS 3.3.3 closes the session after running out of storage while
      // tracking, and reports the outcome separately. A start that failed on
      // storage has no session; a created one has its ID before the promise settles.
      const hasSession = state.trackingStatus !== "idle" && (!pendingStart || state.sessionId !== null);
      if (isIos && payload?.sdkCode === INSUFFICIENT_STORAGE && hasSession) {
        return { partial: { error, isAnalyzing: false }, log: `[onTrackingError] ${error.sdkCode ?? error.category}` };
      }
      if (terminal) {
        return {
          partial: {
            // iOS closeSessionSilently (upload 4xx) does not emit didClose, and
            // start failures never create a session, so this branch must clear
            // the projected session state itself.
            error,
            trackingStatus: "idle",
            isAnalyzing: false,
            // Android also fires onFinish after a failed close. That proves
            // local termination only, not server acknowledgement.
            didClose: !isCloseFailure(payload.sdkCode),
            trackingStartTime: null,
            deadRecording: null,
          },
          log: `[onTrackingError] ${error.sdkCode ?? error.category}`,
        };
      }
      if (recordingDead) {
        return {
          partial: {
            // iOS audioInitializationFailed and interruptionRecoveryFailed stop
            // the recorder but keep the native session open (didClose=false).
            error,
            trackingStatus: "idle",
            isAnalyzing: false,
            didClose: false,
            trackingStartTime: null,
            // A start that failed on audio never created a session to close.
            ...(hasSession || state.deadRecording ? { deadRecording: error } : {}),
          },
          log: `[onTrackingError] ${error.sdkCode ?? error.category}`,
        };
      }
      if (recoveryRequired) {
        return {
          // iOS cannotActivateInBackground keeps the session alive. 3.3.x also
          // retries on foreground; only a later upload proves recovery.
          partial: { error, trackingStatus: "recoveryRequired" },
          log: `[onTrackingError] ${error.sdkCode ?? error.category}`,
        };
      }
      return {
        partial: {
          ...(holdsDeadRecording(state) || awaitingStorageClose(state) ? {} : { error }),
          // iOS reports a failed requestAnalysis() (31xxx, or a network error)
          // only through didFail. Android rejects the request itself.
          ...(isIos && category === "unknown" ? { isAnalyzing: false } : {}),
        },
        log: `[onTrackingError] ${error.sdkCode ?? error.category}`,
      };
    }
    case "onTrackingInterrupted":
      if (state.trackingStatus === "idle") return { partial: {}, log: "[onTrackingInterrupted] ignored while idle" };
      return { partial: { trackingStatus: "paused" }, log: "[onTrackingInterrupted]" };
    case "onTrackingResumed":
      if ((state.trackingStatus === "idle" && !state.deadRecording) || awaitingStorageClose(state)) {
        return { partial: {}, log: "[onTrackingResumed] ignored" };
      }
      if (state.deadRecording) {
        // An audio route change or the end of a call can restart the iOS recorder
        // after 11007. A failed initialization has been stopped for good.
        return state.deadRecording.code === "INTERRUPTION_RECOVERY_FAILED"
          ? {
              partial: { error: null, deadRecording: null, trackingStatus: "tracking" },
              log: "[onTrackingResumed] recording recovered",
            }
          : { partial: {}, log: "[onTrackingResumed] ignored; the recorder has stopped" };
      }
      return {
        partial: {
          error: null,
          // iOS 3.2.1-3.3.0 can emit didResume twice, and recovery paths can
          // resume without a prior pause. Always clear the error, but mutate
          // the paused state only for the first event.
          ...(state.trackingStatus === "paused" ? { trackingStatus: "tracking" as const } : {}),
        },
        log:
          state.trackingStatus === "paused"
            ? "[onTrackingResumed]"
            : "[onTrackingResumed] (no prior pause; error cleared)",
      };
    case "onMicPermissionDenied":
      return { partial: {}, log: "[onMicPermissionDenied]" };
    case "onDebugLog":
      return { partial: {}, log: `[onDebugLog] message: ${payload.message}` };
    case "onSetupDidComplete":
      return {
        partial: {
          ...setupEvent("complete"),
          ...(requestedODA !== undefined ? { isODAEnabled: requestedODA, isInitialized: true } : {}),
          ...(requestedODA !== undefined && state.error?.code === "SETUP_FAILED" && state.error.sdkCode === undefined
            ? { error: null }
            : {}),
        },
        log: "[onSetupDidComplete]",
      };
    case "onSetupDidFail":
      return {
        partial: { error: normalizeError(payload, "SETUP_FAILED"), ...setupEvent("idle") },
        log: "[onSetupDidFail]",
      };
    case "onSetupInProgress":
      return { partial: setupEvent("inProgress"), log: `[onSetupInProgress] progress: ${payload.progress}%` };
    case "onAnalysisResult": {
      // Android SDK 3.2.x emits snake_case while iOS emits camelCase.
      const analysisResult = convertKeysToCamelCase(payload);
      return {
        partial: {
          analysisResult,
          isAnalyzing: false,
          // A restored recording has no onTrackingCreated event to supply its ID.
          ...(state.sessionId === null && state.trackingStatus !== "idle" && !pendingStart && analysisResult?.id
            ? { sessionId: analysisResult.id }
            : {}),
        },
        log: "[onAnalysisResult]",
      };
    }
  }
};

const applyEvent = (eventType: EventName, payload: unknown) => {
  const state = useAsleepStore.getState();
  if (eventType === "onTrackingClosed" || eventType === "onAnalysisResult") {
    // A late event from an earlier session must not change the current one.
    const { sessionId, id: analysisId } = (payload ?? {}) as { sessionId?: string; id?: string };
    const id = eventType === "onTrackingClosed" ? sessionId : analysisId;
    if (id && (state.sessionId ? id !== state.sessionId : endedSessionIds.has(id))) return;
  }
  // A pending join publishes identity and readiness together on resolution.
  if (eventType === "onUserJoined" && joining) return;
  const transition = transitionForEvent(eventType, payload, state);
  if (eventType === "onSetupDidComplete" || eventType === "onSetupDidFail") requestedODA = undefined;
  if (eventType === "onUserDeleted" || (eventType === "onUserJoined" && state.userId !== transition.partial.userId)) {
    if (state.trackingStatus === "idle" && !state.deadRecording) {
      transition.partial = { ...discardSnapshot(state), ...transition.partial };
    }
  }
  if (eventType === "onTrackingClosed") {
    recordingGeneration++;
    pendingClose?.resolve();
  }
  const { error, trackingStatus } = transition.partial;
  if (eventType === "onTrackingFailed" && error?.category === "terminal" && trackingStatus === "idle") {
    recordingGeneration++;
    pendingClose?.reject(error);
  }
  useAsleepStore.setState({ ...transition.partial, ...logPartial(transition.log, state) });
  if (transition.requestAnalysis) {
    void asleepActions.requestAnalysis().catch(() => {
      addLog("[onTrackingUploaded] Auto analysis failed");
    });
  }
};

let refCount = 0;
let teardown: (() => void) | null = null;

export const initializeAsleepListeners = (): (() => void) => {
  if (teardown) {
    refCount++;
    return makeCleanup();
  }

  const eventTypes: EventName[] = [
    "onUserJoined",
    "onUserJoinFailed",
    "onUserDeleted",
    "onTrackingCreated",
    "onTrackingUploaded",
    "onTrackingClosed",
    "onTrackingFailed",
    "onTrackingInterrupted",
    "onTrackingResumed",
    "onMicPermissionDenied",
    "onDebugLog",
    "onSetupDidComplete",
    "onSetupDidFail",
    "onSetupInProgress",
    "onAnalysisResult",
  ];
  const subscriptions = eventTypes.map((eventType) =>
    emitter.addListener(eventType, (payload: unknown) => applyEvent(eventType, payload)),
  );

  refCount++;
  teardown = () => {
    subscriptions.forEach((subscription) => subscription.remove());
    teardown = null;
  };
  return makeCleanup();
};

const makeCleanup = (): (() => void) => {
  let called = false;
  return () => {
    if (called) return;
    called = true;
    refCount--;
    if (refCount === 0 && teardown) teardown();
  };
};
