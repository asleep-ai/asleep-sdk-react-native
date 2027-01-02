import type { MockAsleepModule, MockEventEmitter } from "./_helpers/factories.test";

let mockModule: MockAsleepModule;
let mockEmitter: MockEventEmitter;

jest.mock("../AsleepModule", () => {
  const { createMockAsleepModule } = require("./_helpers/factories.test");
  mockModule = createMockAsleepModule();
  return { __esModule: true, default: mockModule };
});

jest.mock("expo-modules-core", () => {
  const { createMockEventEmitter } = require("./_helpers/factories.test");
  mockEmitter = createMockEventEmitter();
  return {
    EventEmitter: jest.fn().mockImplementation(() => mockEmitter),
    requireNativeModule: jest.fn(() => mockModule),
  };
});

jest.mock("react-native", () => ({
  Platform: { OS: "ios", Version: 17 },
  PermissionsAndroid: {
    PERMISSIONS: { RECORD_AUDIO: "RECORD_AUDIO", POST_NOTIFICATIONS: "POST_NOTIFICATIONS" },
    RESULTS: { GRANTED: "granted", DENIED: "denied", NEVER_ASK_AGAIN: "never_ask_again" },
    requestMultiple: jest.fn().mockResolvedValue({ RECORD_AUDIO: "granted", POST_NOTIFICATIONS: "granted" }),
  },
}));

import { AsleepError } from "../Asleep.types";
import {
  asleepActions,
  initializeAsleepListeners,
  normalizeError,
  toPublicState,
  useAsleepStore,
  type InternalAsleepState,
} from "../AsleepStore";
import { setMockPlatform } from "./_helpers/factories.test";

const initialState = useAsleepStore.getState();
let cleanup: () => void;

const resetState = (partial: Partial<InternalAsleepState> = {}) => {
  useAsleepStore.setState({
    ...initialState,
    setupStatus: "idle",
    trackingStatus: "idle",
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
    ...partial,
  });
};

beforeAll(() => {
  cleanup = initializeAsleepListeners();
});

afterAll(() => cleanup());

beforeEach(() => {
  jest.clearAllMocks();
  setMockPlatform({ OS: "ios", Version: 17 });
  resetState();
});

describe("error normalization", () => {
  it("preserves native metadata without stringifying the payload", () => {
    const payload = { code: "NATIVE", detail: "failed", sdkCode: 22000, caseName: "create" };
    const error = normalizeError(payload, "FALLBACK");
    expect(error).toBeInstanceOf(AsleepError);
    expect(error).toMatchObject({
      code: "NATIVE",
      message: "failed",
      sdkCode: 22000,
      caseName: "create",
      cause: payload,
    });
  });

  it("splits an encoded native rejection code into code and sdkCode", () => {
    const rejection = Object.assign(new Error("server said no"), { code: "REANALYZE_FAILED:30409" });
    expect(normalizeError(rejection, "FALLBACK")).toMatchObject({
      code: "REANALYZE_FAILED",
      sdkCode: 30409,
      message: "server said no",
      cause: rejection,
    });
  });

  it("leaves unencoded native rejection codes unchanged", () => {
    const rejection = Object.assign(new Error("x"), { code: "ERR_UNEXPECTED" });
    expect(normalizeError(rejection, "FALLBACK")).toMatchObject({ code: "ERR_UNEXPECTED", sdkCode: undefined });
  });

  it("returns an existing AsleepError unchanged when no overrides are supplied", () => {
    const error = new AsleepError("EXISTING", "message");
    expect(normalizeError(error, "FALLBACK")).toBe(error);
  });
});

describe("public projection", () => {
  it.each([
    ["idle", false, false, false],
    ["tracking", true, false, false],
    ["paused", true, true, false],
    ["recoveryRequired", true, false, true],
  ] as const)("derives %s consistently", (status, isTracking, isTrackingPaused, isRecoveryRequired) => {
    resetState({ trackingStatus: status });
    expect(toPublicState(useAsleepStore.getState())).toMatchObject({
      status,
      isTracking,
      isTrackingPaused,
      isRecoveryRequired,
    });
  });

  it("derives setup booleans and hides internal flags", () => {
    resetState({ setupStatus: "inProgress", hasCheckedStatus: true, showDebugLog: true });
    const state = toPublicState(useAsleepStore.getState());
    expect(state.isSetupInProgress).toBe(true);
    expect(state.isSetupComplete).toBe(false);
    expect(state).not.toHaveProperty("hasCheckedStatus");
    expect(state).not.toHaveProperty("showDebugLog");
    expect(state).not.toHaveProperty("trackingStartTime");
  });

  it("caches the projection for the same internal reference", () => {
    const internal = useAsleepStore.getState();
    expect(toPublicState(internal)).toBe(toPublicState(internal));
  });
});

describe("listener lifecycle", () => {
  it("attaches one native listener set for multiple holders", () => {
    const extraA = initializeAsleepListeners();
    const extraB = initializeAsleepListeners();
    expect(mockEmitter.addListener).not.toHaveBeenCalled();
    extraA();
    expect(mockEmitter.__listenerCount("onTrackingCreated")).toBe(1);
    extraB();
    expect(mockEmitter.__listenerCount("onTrackingCreated")).toBe(1);
  });

  it("caller cleanup is idempotent", () => {
    const extra = initializeAsleepListeners();
    extra();
    extra();
    expect(mockEmitter.__listenerCount("onTrackingCreated")).toBe(1);
  });
});

describe("one reducer transaction per native event", () => {
  const cases: Array<[string, unknown, Partial<InternalAsleepState>]> = [
    ["onUserJoined", { userId: "user" }, {}],
    ["onUserJoinFailed", { detail: "join failed", sdkCode: 10000 }, {}],
    ["onUserDeleted", { userId: "user" }, { userId: "old" }],
    ["onTrackingCreated", { sessionId: "session" }, {}],
    ["onTrackingUploaded", { sequence: 2 }, { trackingStatus: "tracking" }],
    ["onTrackingClosed", { sessionId: "session" }, { trackingStatus: "tracking" }],
    ["onTrackingFailed", { code: "TRACKING_FAILED", error: "failed", sdkCode: 23000 }, { trackingStatus: "tracking" }],
    ["onTrackingInterrupted", undefined, { trackingStatus: "tracking" }],
    ["onTrackingResumed", undefined, { trackingStatus: "paused", error: new AsleepError("OLD", "old") }],
    ["onMicPermissionDenied", undefined, {}],
    ["onDebugLog", { message: "native" }, {}],
    ["onSetupDidComplete", undefined, { setupStatus: "inProgress" }],
    ["onSetupDidFail", { error: "setup failed", sdkCode: 10000 }, { setupStatus: "inProgress" }],
    ["onSetupInProgress", { progress: 50 }, {}],
    ["onAnalysisResult", { sleep_stages: [1, 2] }, { isAnalyzing: true }],
  ];

  it.each(cases)("%s emits exactly once with debug logging enabled", async (event, payload, setup) => {
    resetState({ ...setup, showDebugLog: true });
    const listener = jest.fn();
    const unsubscribe = useAsleepStore.subscribe(listener);
    mockEmitter.__emit(event, payload);
    await Promise.resolve();
    unsubscribe();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("no-op events emit zero times with debug logging disabled", () => {
    const listener = jest.fn();
    const unsubscribe = useAsleepStore.subscribe(listener);
    mockEmitter.__emit("onMicPermissionDenied", undefined);
    mockEmitter.__emit("onDebugLog", { message: "ignored" });
    unsubscribe();
    expect(listener).not.toHaveBeenCalled();
  });

  it("normalizes Android analysis casing", () => {
    mockEmitter.__emit("onAnalysisResult", { sleep_stages: [1], start_time: "now" });
    expect(useAsleepStore.getState().analysisResult).toEqual({ sleepStages: [1], startTime: "now" });
  });
});

describe("tracking failure classification", () => {
  beforeEach(() => resetState({ trackingStatus: "tracking", isAnalyzing: true, trackingStartTime: new Date() }));

  it("classifies recording-dead strings before the numeric terminal fallback", () => {
    mockEmitter.__emit("onTrackingFailed", {
      code: "AUDIO_INITIALIZATION_FAILED",
      message: "audio",
      sdkCode: 11003,
    });
    const state = useAsleepStore.getState();
    expect(state.error).toMatchObject({ category: "recordingDead", sdkCode: 11003 });
    expect(state.trackingStatus).toBe("idle");
    expect(state.didClose).toBe(false);
  });

  it("classifies recovery-required failures and keeps the session live", () => {
    mockEmitter.__emit("onTrackingFailed", {
      code: "CANNOT_ACTIVATE_IN_BACKGROUND",
      message: "background",
      sdkCode: 11003,
    });
    const state = useAsleepStore.getState();
    expect(state.error?.category).toBe("recoveryRequired");
    expect(state.trackingStatus).toBe("recoveryRequired");
    expect(toPublicState(state).isTracking).toBe(true);
  });

  it("classifies terminal string and numeric codes", () => {
    mockEmitter.__emit("onTrackingFailed", {
      code: "TRACKING_FAILED",
      message: "terminal",
      sdkCode: 22500,
    });
    expect(useAsleepStore.getState()).toMatchObject({
      trackingStatus: "idle",
      didClose: true,
      isAnalyzing: false,
    });
    expect(useAsleepStore.getState().error?.category).toBe("terminal");
  });

  it("classifies iOS interruption-recovery exhaustion as recording-dead with the session still open", () => {
    mockEmitter.__emit("onTrackingFailed", {
      code: "INTERRUPTION_RECOVERY_FAILED",
      message: "recovery failed",
      sdkCode: 11007,
    });
    const state = useAsleepStore.getState();
    expect(state.error?.category).toBe("recordingDead");
    expect(state.trackingStatus).toBe("idle");
    expect(state.didClose).toBe(false);
  });

  it.each([22400, 11403, 11404])("classifies start failure %i as terminal and leaves tracking", (sdkCode) => {
    const listener = jest.fn();
    const unsubscribe = useAsleepStore.subscribe(listener);
    mockEmitter.__emit("onTrackingFailed", { code: "UNKNOWN_ERROR", message: "start failed", sdkCode });
    unsubscribe();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(useAsleepStore.getState()).toMatchObject({ trackingStatus: "idle", trackingStartTime: null });
    expect(useAsleepStore.getState().error).toMatchObject({ category: "terminal", sdkCode });
  });

  it("keeps the live session for iOS alreadyTracking (11010)", () => {
    mockEmitter.__emit("onTrackingFailed", { code: "UNKNOWN_ERROR", message: "already tracking", sdkCode: 11010 });
    expect(useAsleepStore.getState().error?.category).toBe("unknown");
    expect(useAsleepStore.getState().trackingStatus).toBe("tracking");
  });

  // Android 3.3.2 retries HTTP 408 as 23500, preserving the live session.
  it.each([
    [23000, false],
    [23000, true],
    [23500, false],
    [23500, true],
  ] as const)("keeps upload failure %i transient with logging %s", (sdkCode, showDebugLog) => {
    resetState({ trackingStatus: "tracking", isAnalyzing: true, trackingStartTime: new Date(), showDebugLog });
    const listener = jest.fn();
    const unsubscribe = useAsleepStore.subscribe(listener);
    mockEmitter.__emit("onTrackingFailed", {
      code: "TRACKING_FAILED",
      message: "retry exhausted",
      sdkCode,
    });
    unsubscribe();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(useAsleepStore.getState().error).toMatchObject({ category: "transient", sdkCode });
    expect(useAsleepStore.getState().trackingStatus).toBe("tracking");
    expect(useAsleepStore.getState().didClose).toBe(false);
  });

  it("classifies unknown codes without changing liveness", () => {
    mockEmitter.__emit("onTrackingFailed", { code: "NEW_CODE", message: "unknown", sdkCode: 34999 });
    expect(useAsleepStore.getState().error?.category).toBe("unknown");
    expect(useAsleepStore.getState().trackingStatus).toBe("tracking");
  });

  it("only a completed upload clears recovery-required state", () => {
    resetState({
      trackingStatus: "recoveryRequired",
      error: new AsleepError("RECOVERY", "needed", { category: "recoveryRequired" }),
    });
    mockEmitter.__emit("onTrackingResumed", undefined);
    expect(useAsleepStore.getState().trackingStatus).toBe("recoveryRequired");
    expect(useAsleepStore.getState().error).toBeNull();
    mockEmitter.__emit("onTrackingUploaded", { sequence: 2 });
    expect(useAsleepStore.getState().trackingStatus).toBe("tracking");
  });
});

describe("credentials", () => {
  it("setup forwards an API key without token fields", async () => {
    await asleepActions.setup({ apiKey: "key", baseUrl: "https://api", service: "svc", enableODA: true });
    expect(mockModule.setup).toHaveBeenCalledWith({ apiKey: "key" }, "https://api", undefined, "svc", true, null);
  });

  it("setup forwards appId/appSecret token credentials", async () => {
    await asleepActions.setup({ appId: "app", appSecret: "secret" });
    expect(mockModule.setup).toHaveBeenCalledWith(
      { appId: "app", appSecret: "secret" },
      undefined,
      undefined,
      undefined,
      undefined,
      null,
    );
    expect(useAsleepStore.getState().setupStatus).toBe("complete");
  });

  it("initAsleepConfig forwards token credentials and userId", async () => {
    await asleepActions.initAsleepConfig({ appId: "app", appSecret: "secret", userId: "user" });
    expect(mockModule.initAsleepConfig).toHaveBeenCalledWith(undefined, "app", "secret", "user", undefined, undefined);
  });

  it("initAsleepConfig forwards an API key", async () => {
    await asleepActions.initAsleepConfig({ apiKey: "key", userId: "user" });
    expect(mockModule.initAsleepConfig).toHaveBeenCalledWith("key", undefined, undefined, "user", undefined, undefined);
  });

  const invalid: Array<[string, unknown]> = [
    ["neither form", {}],
    ["both forms", { apiKey: "key", appId: "app", appSecret: "secret" }],
    ["apiKey with appId only", { apiKey: "key", appId: "app" }],
    ["appId without appSecret", { appId: "app" }],
    ["appSecret without appId", { appSecret: "secret" }],
    ["empty apiKey", { apiKey: "" }],
    ["empty appSecret", { appId: "app", appSecret: "" }],
  ];

  it.each(invalid)("setup rejects %s with INVALID_ARGUMENT before native", async (_name, config) => {
    await expect(asleepActions.setup(config as any)).rejects.toMatchObject({
      name: "AsleepError",
      code: "INVALID_ARGUMENT",
    });
    expect(mockModule.setup).not.toHaveBeenCalled();
    expect(useAsleepStore.getState()).toMatchObject({ setupStatus: "idle", error: { code: "INVALID_ARGUMENT" } });
  });

  it.each(invalid)("initAsleepConfig rejects %s with INVALID_ARGUMENT before native", async (_name, config) => {
    await expect(asleepActions.initAsleepConfig(config as any)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(mockModule.initAsleepConfig).not.toHaveBeenCalled();
    expect(useAsleepStore.getState().setupStatus).toBe("idle");
  });

  it("an invalid-credential rejection notifies subscribers exactly once", async () => {
    const listener = jest.fn();
    const unsubscribe = useAsleepStore.subscribe(listener);
    await expect(asleepActions.setup({} as any)).rejects.toBeInstanceOf(AsleepError);
    unsubscribe();
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe("action contracts", () => {
  it("startTracking checks permission without requesting it", async () => {
    resetState({ hasCheckedStatus: true, hasCheckedBatteryOptimization: true });
    await asleepActions.startTracking();
    expect(mockModule.hasRequiredPermissions).toHaveBeenCalledTimes(1);
    expect(mockModule.requestRequiredPermissions).not.toHaveBeenCalled();
    expect(mockModule.startTracking).toHaveBeenCalledTimes(1);
  });

  it("startTracking rejects denied permission with AsleepError", async () => {
    resetState({ hasCheckedStatus: true, hasCheckedBatteryOptimization: true });
    mockModule.hasRequiredPermissions.mockResolvedValueOnce(false);
    await expect(asleepActions.startTracking()).rejects.toMatchObject({
      name: "AsleepError",
      code: "PERMISSION_DENIED",
    });
    expect(mockModule.startTracking).not.toHaveBeenCalled();
  });

  it("requestRequiredPermissions returns false for a normal Android denial", async () => {
    setMockPlatform({ OS: "android", Version: 34 });
    const { PermissionsAndroid } = require("react-native");
    PermissionsAndroid.requestMultiple.mockResolvedValueOnce({
      RECORD_AUDIO: "denied",
      POST_NOTIFICATIONS: "granted",
    });
    await expect(asleepActions.requestRequiredPermissions()).resolves.toBe(false);
    expect(useAsleepStore.getState().error).toBeNull();
  });

  it("requestRequiredPermissions still requests notifications but does not require them", async () => {
    setMockPlatform({ OS: "android", Version: 34 });
    const { PermissionsAndroid } = require("react-native");
    PermissionsAndroid.requestMultiple.mockResolvedValueOnce({
      RECORD_AUDIO: "granted",
      POST_NOTIFICATIONS: "denied",
    });
    await expect(asleepActions.requestRequiredPermissions()).resolves.toBe(true);
    expect(PermissionsAndroid.requestMultiple).toHaveBeenLastCalledWith([
      PermissionsAndroid.PERMISSIONS.RECORD_AUDIO,
      PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS,
    ]);
  });

  it("initAsleepConfig stays callable for Android saved-config restore", async () => {
    setMockPlatform({ OS: "android", Version: 34 });
    resetState({ trackingStatus: "tracking" });
    await asleepActions.initAsleepConfig({ apiKey: "key" });
    expect(mockModule.initAsleepConfig).toHaveBeenCalledTimes(1);
    expect(useAsleepStore.getState().setupStatus).toBe("complete");
  });

  it("getReport throws REPORT_NOT_FOUND when native resolves no report", async () => {
    resetState({ isUserConfigReady: true });
    mockModule.getReport.mockResolvedValueOnce(null);
    await expect(asleepActions.getReport("session-1")).rejects.toMatchObject({ code: "REPORT_NOT_FOUND" });
    expect(useAsleepStore.getState().error).toMatchObject({ code: "REPORT_NOT_FOUND" });
  });

  it("getAverageReport throws REPORT_NOT_FOUND when native resolves no report", async () => {
    resetState({ isUserConfigReady: true });
    mockModule.getAverageReport.mockResolvedValueOnce(null);
    await expect(asleepActions.getAverageReport("2026-07-01", "2026-07-07")).rejects.toMatchObject({
      code: "REPORT_NOT_FOUND",
    });
  });

  it("getReportList treats a null native payload as an empty list", async () => {
    resetState({ isUserConfigReady: true });
    mockModule.getReportList.mockResolvedValueOnce(null);
    await expect(asleepActions.getReportList("2026-07-01", "2026-07-07")).resolves.toEqual([]);
  });

  it("requestRequiredPermissions normalizes a bridge failure", async () => {
    mockModule.requestRequiredPermissions.mockRejectedValueOnce(new Error("bridge failed"));
    await expect(asleepActions.requestRequiredPermissions()).rejects.toMatchObject({
      code: "REQUEST_PERMISSION_FAILED",
    });
    expect(useAsleepStore.getState().error).toBeInstanceOf(AsleepError);
  });

  it("startTracking enforces restore and battery prerequisites", async () => {
    await expect(asleepActions.startTracking()).rejects.toMatchObject({ code: "MISSING_PREREQUISITE" });
    resetState({ hasCheckedStatus: true });
    await expect(asleepActions.startTracking()).rejects.toMatchObject({ code: "MISSING_PREREQUISITE" });
  });

  it("resumeTracking rejects Android with a typed error", async () => {
    setMockPlatform({ OS: "android", Version: 34 });
    await expect(asleepActions.resumeTracking()).rejects.toMatchObject({ code: "UNSUPPORTED_PLATFORM" });
  });

  it.each([
    ["getReport", () => asleepActions.getReport("session")],
    ["getReportList", () => asleepActions.getReportList("2026-01-01", "2026-01-02")],
    ["getAverageReport", () => asleepActions.getAverageReport("2026-01-01", "2026-01-02")],
    ["deleteSession", () => asleepActions.deleteSession("session")],
    ["requestAnalysis", () => asleepActions.requestAnalysis()],
  ])("%s throws AsleepError rather than returning a sentinel", async (nativeName, call) => {
    resetState({ isUserConfigReady: true });
    (mockModule as any)[nativeName].mockRejectedValueOnce(new Error("native failure"));
    await expect(call()).rejects.toBeInstanceOf(AsleepError);
  });

  it("requestAnalysis return never writes analysisResult", async () => {
    resetState({ trackingStatus: "tracking" });
    mockModule.requestAnalysis.mockResolvedValueOnce({ sleep_stages: [1] });
    await expect(asleepActions.requestAnalysis()).resolves.toEqual({ sleepStages: [1] });
    expect(useAsleepStore.getState().analysisResult).toBeNull();
    expect(useAsleepStore.getState().isAnalyzing).toBe(true);
  });

  it("keeps a tracking failure emitted before lifecycle rejection", async () => {
    resetState({ hasCheckedStatus: true, hasCheckedBatteryOptimization: true });
    let rejectStart!: (error: Error) => void;
    mockModule.startTracking.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        rejectStart = reject;
      }),
    );
    const promise = asleepActions.startTracking();
    await Promise.resolve();
    await Promise.resolve();
    mockEmitter.__emit("onTrackingFailed", {
      code: "TRACKING_FAILED",
      message: "classified",
      sdkCode: 22500,
    });
    const classified = useAsleepStore.getState().error;
    rejectStart(new Error("raw rejection"));
    await expect(promise).rejects.toBe(classified);
    expect(useAsleepStore.getState().error).toBe(classified);
  });

  it("query success does not clobber an error emitted during the await", async () => {
    const stale = new AsleepError("STALE", "stale");
    resetState({ error: stale, trackingStatus: "tracking", isUserConfigReady: true });
    let resolveReport!: (report: unknown) => void;
    mockModule.getReport.mockReturnValueOnce(new Promise((resolve) => (resolveReport = resolve)));
    const promise = asleepActions.getReport("session");
    mockEmitter.__emit("onTrackingFailed", {
      code: "TRACKING_FAILED",
      message: "concurrent",
      sdkCode: 23000,
    });
    const concurrent = useAsleepStore.getState().error;
    resolveReport({ timezone: "UTC", session: { id: "session" }, missingDataRatio: 0, peculiarities: [] });
    await promise;
    expect(useAsleepStore.getState().error).toBe(concurrent);
  });

  it("never pairs console.error with thrown failures", async () => {
    resetState({ isUserConfigReady: true });
    const spy = jest.spyOn(console, "error").mockImplementation(() => undefined);
    mockModule.getReport.mockRejectedValueOnce(new Error("failure"));
    await expect(asleepActions.getReport("session")).rejects.toBeInstanceOf(AsleepError);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe("user metadata", () => {
  const metadata = {
    birthYear: 1990,
    birthMonth: 5,
    birthDay: 17,
    gender: "female",
    height: 165.5,
    weight: 55.2,
  } as const;

  const countNotifications = async (call: () => Promise<unknown>) => {
    const listener = jest.fn();
    const unsubscribe = useAsleepStore.subscribe(listener);
    await call().catch(() => undefined);
    unsubscribe();
    return listener.mock.calls.length;
  };

  it("saveUserMetadata forwards only provided fields and resolves void", async () => {
    resetState({ setupStatus: "complete", isUserConfigReady: true });
    await expect(asleepActions.saveUserMetadata({ ...metadata, weight: undefined })).resolves.toBeUndefined();
    expect(mockModule.saveUserMetadata).toHaveBeenCalledWith({
      birthYear: 1990,
      birthMonth: 5,
      birthDay: 17,
      gender: "female",
      height: 165.5,
    });
  });

  it("saveUserMetadata success does not notify subscribers", async () => {
    resetState({ setupStatus: "complete", isUserConfigReady: true });
    expect(await countNotifications(() => asleepActions.saveUserMetadata(metadata))).toBe(0);
  });

  it.each<[string, Record<string, unknown>]>([
    ["birthYear below range", { birthYear: 1899 }],
    ["birthYear above range", { birthYear: 2101 }],
    ["non-integer birthYear", { birthYear: 1990.5 }],
    ["birthMonth 0", { birthMonth: 0 }],
    ["birthMonth 13", { birthMonth: 13 }],
    ["birthDay 32", { birthDay: 32 }],
    ["string birthDay", { birthDay: "17" }],
    ["unknown gender", { gender: "unknown" }],
    ["height below range", { height: 0.5 }],
    ["height above range", { height: 500.1 }],
    ["NaN height", { height: Number.NaN }],
    ["weight above range", { weight: 1000.1 }],
    ["weight below range", { weight: 0 }],
  ])("saveUserMetadata rejects %s with INVALID_ARGUMENT before native", async (_name, invalid) => {
    resetState({ setupStatus: "complete", isUserConfigReady: true });
    await expect(asleepActions.saveUserMetadata(invalid as any)).rejects.toMatchObject({
      name: "AsleepError",
      code: "INVALID_ARGUMENT",
    });
    expect(mockModule.saveUserMetadata).not.toHaveBeenCalled();
    expect(useAsleepStore.getState().error).toMatchObject({ code: "INVALID_ARGUMENT" });
  });

  it("saveUserMetadata rejects a non-object argument before native", async () => {
    resetState({ setupStatus: "complete", isUserConfigReady: true });
    await expect(asleepActions.saveUserMetadata(null as any)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(mockModule.saveUserMetadata).not.toHaveBeenCalled();
  });

  it("accepts range boundaries", async () => {
    resetState({ setupStatus: "complete", isUserConfigReady: true });
    await asleepActions.saveUserMetadata({ birthYear: 1900, birthMonth: 12, birthDay: 31, height: 1, weight: 1000 });
    await asleepActions.saveUserMetadata({ birthYear: 2100, birthMonth: 1, birthDay: 1, height: 500, weight: 1 });
    expect(mockModule.saveUserMetadata).toHaveBeenCalledTimes(2);
  });

  it("an invalid-metadata rejection notifies subscribers exactly once", async () => {
    resetState({ setupStatus: "complete", isUserConfigReady: true });
    expect(await countNotifications(() => asleepActions.saveUserMetadata({ birthMonth: 13 }))).toBe(1);
  });

  it.each([
    ["saveUserMetadata", () => asleepActions.saveUserMetadata(metadata)],
    ["fetchUserMetadata", () => asleepActions.fetchUserMetadata()],
  ])("%s rejects MISSING_PREREQUISITE before initAsleepConfig", async (nativeName, call) => {
    await expect(call()).rejects.toMatchObject({ code: "MISSING_PREREQUISITE" });
    expect((mockModule as any)[nativeName]).not.toHaveBeenCalled();
  });

  it.each([
    ["INVALID_ARGUMENT:27400", "INVALID_ARGUMENT", 27400],
    ["SAVE_USER_METADATA_FAILED:27000", "SAVE_USER_METADATA_FAILED", 27000],
  ])("saveUserMetadata preserves the native SDK code from %s", async (nativeCode, code, sdkCode) => {
    resetState({ setupStatus: "complete", isUserConfigReady: true });
    const rejection = Object.assign(new Error("native"), { code: nativeCode });
    mockModule.saveUserMetadata.mockRejectedValueOnce(rejection);
    await expect(asleepActions.saveUserMetadata(metadata)).rejects.toMatchObject({
      code,
      sdkCode,
      message: "native",
      cause: rejection,
    });
    expect(useAsleepStore.getState().error).toMatchObject({ code, sdkCode });
  });

  it("a native save failure notifies subscribers exactly once", async () => {
    resetState({ setupStatus: "complete", isUserConfigReady: true });
    mockModule.saveUserMetadata.mockRejectedValueOnce(
      Object.assign(new Error("x"), { code: "SAVE_USER_METADATA_FAILED:27000" }),
    );
    expect(await countNotifications(() => asleepActions.saveUserMetadata(metadata))).toBe(1);
  });

  it("fetchUserMetadata normalizes Android snake_case keys", async () => {
    resetState({ setupStatus: "complete", isUserConfigReady: true });
    mockModule.fetchUserMetadata.mockResolvedValueOnce({ birth_year: 1990, birth_month: 5, gender: "non_binary" });
    await expect(asleepActions.fetchUserMetadata()).resolves.toEqual({
      birthYear: 1990,
      birthMonth: 5,
      gender: "non_binary",
    });
  });

  it("fetchUserMetadata resolves null when nothing was saved", async () => {
    resetState({ setupStatus: "complete", isUserConfigReady: true });
    await expect(asleepActions.fetchUserMetadata()).resolves.toBeNull();
  });

  it("fetchUserMetadata success does not notify subscribers", async () => {
    resetState({ setupStatus: "complete", isUserConfigReady: true });
    expect(await countNotifications(() => asleepActions.fetchUserMetadata())).toBe(0);
  });

  it("fetchUserMetadata preserves the native SDK code", async () => {
    resetState({ setupStatus: "complete", isUserConfigReady: true });
    mockModule.fetchUserMetadata.mockRejectedValueOnce(
      Object.assign(new Error("fetch failed"), { code: "FETCH_USER_METADATA_FAILED:27100" }),
    );
    await expect(asleepActions.fetchUserMetadata()).rejects.toMatchObject({
      code: "FETCH_USER_METADATA_FAILED",
      sdkCode: 27100,
    });
  });

  it("fetchUserMetadata falls back to its own code for an unencoded rejection", async () => {
    resetState({ setupStatus: "complete", isUserConfigReady: true });
    mockModule.fetchUserMetadata.mockRejectedValueOnce(new Error("bridge"));
    const error = await asleepActions.fetchUserMetadata().catch((e) => e);
    expect(error).toMatchObject({ code: "FETCH_USER_METADATA_FAILED", sdkCode: undefined });
  });
});

describe("tracking transitions", () => {
  it("rejects iOS re-init while a recording survives", async () => {
    mockModule.isSleepTrackingAlive.mockResolvedValueOnce(true);
    await expect(asleepActions.checkAndRestoreTracking()).resolves.toEqual({ hasActiveSession: true });
    expect(useAsleepStore.getState().trackingStatus).toBe("tracking");
    await expect(asleepActions.initAsleepConfig({ apiKey: "key" })).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect(mockModule.initAsleepConfig).not.toHaveBeenCalled();
  });

  it.each([null, undefined])("does not mistake bridge acknowledgement %p for close", async (ack) => {
    resetState({ trackingStatus: "tracking", sessionId: "live" });
    mockModule.stopTracking.mockResolvedValueOnce(ack);
    const stop = asleepActions.stopTracking();
    await Promise.resolve();
    expect(useAsleepStore.getState()).toMatchObject({ trackingStatus: "tracking", didClose: false });
    mockEmitter.__emit("onTrackingClosed", { sessionId: "stale" });
    expect(useAsleepStore.getState().didClose).toBe(false);
    mockEmitter.__emit("onTrackingFailed", { sdkCode: 23000 });
    mockEmitter.__emit("onTrackingClosed", { sessionId: "live" });
    await stop;
    expect(useAsleepStore.getState()).toMatchObject({ trackingStatus: "idle", didClose: true, sessionId: "live" });
  });

  it("satisfies the first status check even if a close overtakes the liveness probe", async () => {
    setMockPlatform({ OS: "android", Version: 34 });
    resetState({ trackingStatus: "tracking", sessionId: "current", hasCheckedBatteryOptimization: true });
    mockModule.isSleepTrackingAlive.mockResolvedValueOnce(true);
    const restore = asleepActions.checkAndRestoreTracking();
    mockEmitter.__emit("onTrackingClosed", { sessionId: "current" });
    await expect(restore).resolves.toEqual({ hasActiveSession: false });
    expect(mockModule.connectSleepTracking).not.toHaveBeenCalled();
    expect(useAsleepStore.getState()).toMatchObject({ hasCheckedStatus: true, didClose: true });
    await asleepActions.startTracking();
    expect(mockModule.startTracking).toHaveBeenCalledTimes(1);
  });

  it.each(["stop", "closed", "terminal"])(
    "does not resurrect a recorder after %s during Android reconnect",
    async (ending) => {
      setMockPlatform({ OS: "android", Version: 34 });
      resetState({ trackingStatus: "tracking", sessionId: "current" });
      mockModule.isSleepTrackingAlive.mockResolvedValueOnce(true);
      let complete!: (connected: boolean) => void;
      mockModule.connectSleepTracking.mockReturnValueOnce(
        new Promise<boolean>((resolve) => {
          complete = resolve;
        }),
      );
      const restore = asleepActions.checkAndRestoreTracking();
      await Promise.resolve();
      expect(mockModule.connectSleepTracking).toHaveBeenCalledTimes(1);
      const stop = ending === "stop" ? asleepActions.stopTracking() : undefined;
      if (ending === "terminal") mockEmitter.__emit("onTrackingFailed", { sdkCode: 23499 });
      else mockEmitter.__emit("onTrackingClosed", { sessionId: "current" });
      await stop;
      complete(true);
      await expect(restore).resolves.toEqual({ hasActiveSession: false });
      expect(useAsleepStore.getState()).toMatchObject({
        hasCheckedStatus: true,
        trackingStatus: "idle",
        didClose: true,
        sessionId: "current",
      });
    },
  );

  it("treats a confirmed prior close as idempotent", async () => {
    resetState({ didClose: true, sessionId: "closed" });
    await asleepActions.stopTracking();
    expect(mockModule.stopTracking).not.toHaveBeenCalled();
  });

  it("preserves the active listener during start and stop and ignores a delayed previous close", async () => {
    setMockPlatform({ OS: "android", Version: 34 });
    resetState({ hasCheckedStatus: true, hasCheckedBatteryOptimization: true, sessionId: "old", didClose: true });
    const start = asleepActions.startTracking();
    await expect(asleepActions.checkAndRestoreTracking()).rejects.toMatchObject({ code: "OPERATION_IN_PROGRESS" });
    await start;
    const stop = asleepActions.stopTracking();
    await expect(asleepActions.checkAndRestoreTracking()).rejects.toMatchObject({ code: "OPERATION_IN_PROGRESS" });
    mockEmitter.__emit("onTrackingClosed", { sessionId: "old" });
    expect(useAsleepStore.getState()).toMatchObject({ didClose: false, trackingStatus: "tracking" });
    expect(mockModule.connectSleepTracking).not.toHaveBeenCalled();
    mockEmitter.__emit("onTrackingCreated", { sessionId: "new" });
    mockEmitter.__emit("onTrackingClosed", { sessionId: "new" });
    await stop;
    expect(useAsleepStore.getState()).toMatchObject({ didClose: true, sessionId: "new" });
  });

  describe.each(["ios", "android"] as const)("%s overlapping restore errors", (OS) => {
    beforeEach(() => {
      setMockPlatform({ OS, Version: 34 });
      resetState({ hasCheckedStatus: true, hasCheckedBatteryOptimization: true });
    });

    it("keeps a failed start error after rejecting an overlapping restore", async () => {
      let rejectStart!: (error: AsleepError) => void;
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      mockModule.startTracking.mockImplementationOnce(() => {
        markStarted();
        return new Promise<void>((_, reject) => {
          rejectStart = reject;
        });
      });
      const start = asleepActions.startTracking();
      await started;
      await expect(asleepActions.checkAndRestoreTracking()).rejects.toMatchObject({ code: "OPERATION_IN_PROGRESS" });
      const failure = new AsleepError("START_TRACKING_FAILED", "Native start failed.");
      rejectStart(failure);
      await expect(start).rejects.toBe(failure);
      expect(useAsleepStore.getState().error).toBe(failure);
    });

    it("does not leave an overlapping restore error after the first restore succeeds", async () => {
      let completeProbe!: (alive: boolean) => void;
      mockModule.isSleepTrackingAlive.mockReturnValueOnce(
        new Promise<boolean>((resolve) => {
          completeProbe = resolve;
        }),
      );
      const restore = asleepActions.checkAndRestoreTracking();
      await expect(asleepActions.checkAndRestoreTracking()).rejects.toMatchObject({ code: "OPERATION_IN_PROGRESS" });
      completeProbe(false);
      await expect(restore).resolves.toEqual({ hasActiveSession: false });
      expect(useAsleepStore.getState().error).toBeNull();
      expect(mockModule.isSleepTrackingAlive).toHaveBeenCalledTimes(1);
    });

    it("preserves a classified event error when another restore is rejected", async () => {
      let completeProbe!: (alive: boolean) => void;
      mockModule.isSleepTrackingAlive.mockReturnValueOnce(
        new Promise<boolean>((resolve) => {
          completeProbe = resolve;
        }),
      );
      const restore = asleepActions.checkAndRestoreTracking();
      mockEmitter.__emit("onTrackingFailed", { code: "TRACKING_FAILED", sdkCode: 23000 });
      const failure = useAsleepStore.getState().error;
      expect(failure).toMatchObject({ code: "TRACKING_FAILED", sdkCode: 23000, category: "transient" });
      await expect(asleepActions.checkAndRestoreTracking()).rejects.toMatchObject({ code: "OPERATION_IN_PROGRESS" });
      completeProbe(false);
      await expect(restore).resolves.toEqual({ hasActiveSession: false });
      expect(useAsleepStore.getState().error).toBe(failure);
    });
  });

  it("preserves a classified event when stop later rejects TRACKING_INACTIVE", async () => {
    resetState({ trackingStatus: "tracking", sessionId: "live", isAnalyzing: true });
    let rejectStop!: (error: Error) => void;
    mockModule.stopTracking.mockReturnValueOnce(
      new Promise<void>((_, reject) => {
        rejectStop = reject;
      }),
    );
    const stop = asleepActions.stopTracking();
    mockEmitter.__emit("onTrackingFailed", { code: "AUDIO_INITIALIZATION_FAILED", sdkCode: 11003 });
    const classified = useAsleepStore.getState().error;
    expect(classified?.category).toBe("recordingDead");
    rejectStop(Object.assign(new Error("No recorder"), { code: "TRACKING_INACTIVE" }));
    await expect(stop).rejects.toBe(classified);
    expect(useAsleepStore.getState().error).toBe(classified);
    expect(useAsleepStore.getState()).toMatchObject({
      trackingStatus: "idle",
      isAnalyzing: false,
      didClose: false,
      sessionId: "live",
    });
  });

  it("rejects close failure without requiring didClose", async () => {
    resetState({ trackingStatus: "tracking", sessionId: "live" });
    const stop = asleepActions.stopTracking();
    mockEmitter.__emit("onTrackingFailed", { sdkCode: 24401 });
    await expect(stop).rejects.toMatchObject({ sdkCode: 24401 });
    expect(useAsleepStore.getState().sessionId).toBe("live");
  });

  describe.each(["android", "ios"] as const)("%s external termination", (OS) => {
    beforeEach(() => {
      setMockPlatform({ OS, Version: 34 });
      resetState({ trackingStatus: "tracking", sessionId: "live", isAnalyzing: true });
    });
    it("makes the recorder idle without inventing a close on a negative restore probe", async () => {
      await asleepActions.checkAndRestoreTracking();
      expect(useAsleepStore.getState()).toMatchObject({
        trackingStatus: "idle",
        didClose: false,
        isAnalyzing: false,
        sessionId: "live",
      });
    });
    it("clears stale activity when native reports no recorder", async () => {
      mockModule.stopTracking.mockRejectedValueOnce({ code: "TRACKING_INACTIVE" });
      await expect(asleepActions.stopTracking()).rejects.toMatchObject({ code: "TRACKING_INACTIVE" });
      expect(useAsleepStore.getState()).toMatchObject({ trackingStatus: "idle", didClose: false, sessionId: "live" });
    });
    it("rechecks liveness after a silent stop", async () => {
      jest.useFakeTimers();
      try {
        const stop = asleepActions.stopTracking();
        jest.advanceTimersByTime(60000);
        await expect(stop).rejects.toMatchObject({ code: "TRACKING_INACTIVE" });
        expect(useAsleepStore.getState()).toMatchObject({ trackingStatus: "idle", didClose: false, sessionId: "live" });
      } finally {
        jest.useRealTimers();
      }
    });
  });
  it("times out without asserting success, then accepts a late close", async () => {
    mockModule.isSleepTrackingAlive.mockResolvedValueOnce(true);
    jest.useFakeTimers();
    try {
      resetState({ trackingStatus: "tracking", sessionId: "live" });
      const stop = asleepActions.stopTracking();
      jest.advanceTimersByTime(60000);
      await expect(stop).rejects.toMatchObject({ code: "STOP_TRACKING_FAILED" });
      expect(useAsleepStore.getState()).toMatchObject({ trackingStatus: "tracking", didClose: false });
      mockEmitter.__emit("onTrackingClosed", { sessionId: "live" });
      expect(useAsleepStore.getState().didClose).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it("does not issue stop after iOS rejects a pending start on mic denial", async () => {
    resetState({ hasCheckedStatus: true, hasCheckedBatteryOptimization: true });
    mockModule.startTracking.mockRejectedValueOnce({ code: "PERMISSION_DENIED" });
    const start = asleepActions.startTracking();
    const stop = asleepActions.stopTracking();
    await expect(start).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    await expect(stop).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(mockModule.stopTracking).not.toHaveBeenCalled();
    expect(useAsleepStore.getState().trackingStatus).toBe("idle");
  });

  it.each(["android", "ios"] as const)("waits for a %s start before issuing one stop", async (OS) => {
    setMockPlatform({ OS, Version: 34 });
    resetState({ hasCheckedStatus: true, hasCheckedBatteryOptimization: true });
    let resolve!: () => void;
    mockModule.startTracking.mockReturnValueOnce(
      new Promise<void>((done) => {
        resolve = done;
      }),
    );
    const start = asleepActions.startTracking();
    const stop = asleepActions.stopTracking();
    expect(mockModule.stopTracking).not.toHaveBeenCalled();
    resolve();
    await start;
    expect(mockModule.stopTracking).toHaveBeenCalledTimes(1);
    mockEmitter.__emit("onTrackingClosed", { sessionId: "live" });
    await stop;
  });
});

describe("stopTracking analysis range", () => {
  beforeEach(() => {
    mockModule.stopTracking.mockImplementation(async () => {
      mockEmitter.__emit("onTrackingClosed", { sessionId: "session-1" });
    });
  });
  const start = new Date("2026-11-18T00:00:00.000Z");
  const end = new Date("2026-11-18T06:30:00.000Z");

  it("keeps the zero-argument native call when no range is supplied", async () => {
    resetState({ trackingStatus: "tracking" });
    await asleepActions.stopTracking();
    resetState({ trackingStatus: "tracking" });
    await asleepActions.stopTracking({});
    expect(mockModule.stopTracking).toHaveBeenCalledTimes(2);
    expect(mockModule.stopTracking.mock.calls).toEqual([
      [null, null],
      [null, null],
    ]);
  });

  it("forwards the range as epoch milliseconds and closes like a plain stop", async () => {
    resetState({ trackingStatus: "tracking", sessionId: "session-1" });
    const listener = jest.fn();
    const unsubscribe = useAsleepStore.subscribe(listener);
    await asleepActions.stopTracking({ analysisRange: { start, end } });
    unsubscribe();
    expect(mockModule.stopTracking).toHaveBeenCalledWith(start.getTime(), end.getTime());
    expect(useAsleepStore.getState()).toMatchObject({ trackingStatus: "idle", didClose: true, isAnalyzing: false });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it.each<[string, unknown]>([
    ["start equal to end", { start, end: new Date(start.getTime()) }],
    ["start after end", { start: end, end: start }],
    ["start and end within the same second", { start, end: new Date(start.getTime() + 999) }],
    ["an invalid Date", { start: new Date(Number.NaN), end }],
    ["a non-Date bound", { start: start.toISOString(), end }],
    ["a missing end", { start }],
  ])("rejects %s with INVALID_ARGUMENT before native", async (_name, analysisRange) => {
    resetState({ trackingStatus: "tracking" });
    const listener = jest.fn();
    const unsubscribe = useAsleepStore.subscribe(listener);
    await expect(asleepActions.stopTracking({ analysisRange } as any)).rejects.toMatchObject({
      name: "AsleepError",
      code: "INVALID_ARGUMENT",
    });
    unsubscribe();
    expect(mockModule.stopTracking).not.toHaveBeenCalled();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(useAsleepStore.getState()).toMatchObject({
      trackingStatus: "tracking",
      error: { code: "INVALID_ARGUMENT" },
    });
  });

  it("accepts bounds exactly one whole second apart", async () => {
    resetState({ trackingStatus: "tracking" });
    await asleepActions.stopTracking({ analysisRange: { start: new Date(1999), end: new Date(2000) } });
    expect(mockModule.stopTracking).toHaveBeenCalledWith(1999, 2000);
  });
});

describe("reanalyze", () => {
  const start = new Date("2026-11-18T00:00:00.000Z");
  const end = new Date("2026-11-18T06:30:00.000Z");

  it("passes explicit nulls when no range is supplied", async () => {
    resetState({ setupStatus: "complete", isUserConfigReady: true });
    await expect(asleepActions.reanalyze("session-1")).resolves.toBeUndefined();
    expect(mockModule.reanalyze).toHaveBeenCalledWith("session-1", null, null);
  });

  it("forwards the range as epoch milliseconds", async () => {
    resetState({ setupStatus: "complete", isUserConfigReady: true });
    await asleepActions.reanalyze("session-1", { analysisRange: { start, end } });
    expect(mockModule.reanalyze).toHaveBeenCalledWith("session-1", start.getTime(), end.getTime());
  });

  it("success does not notify subscribers or touch tracking state", async () => {
    resetState({ setupStatus: "complete", isUserConfigReady: true, sessionId: "current", didClose: true });
    const before = useAsleepStore.getState();
    const listener = jest.fn();
    const unsubscribe = useAsleepStore.subscribe(listener);
    await asleepActions.reanalyze("session-1");
    unsubscribe();
    expect(listener).not.toHaveBeenCalled();
    expect(useAsleepStore.getState()).toBe(before);
  });

  it.each<[string, unknown, unknown]>([
    ["an empty sessionId", "", undefined],
    ["a blank sessionId", "   ", undefined],
    ["a non-string sessionId", 42, undefined],
    ["start equal to end", "session-1", { analysisRange: { start, end: new Date(start.getTime()) } }],
    ["start after end", "session-1", { analysisRange: { start: end, end: start } }],
    ["bounds within one second", "session-1", { analysisRange: { start, end: new Date(start.getTime() + 500) } }],
    ["an invalid Date", "session-1", { analysisRange: { start, end: new Date("nope") } }],
  ])("rejects %s with INVALID_ARGUMENT before native", async (_name, sessionId, options) => {
    resetState({ setupStatus: "complete", isUserConfigReady: true });
    const listener = jest.fn();
    const unsubscribe = useAsleepStore.subscribe(listener);
    await expect(asleepActions.reanalyze(sessionId as any, options as any)).rejects.toMatchObject({
      name: "AsleepError",
      code: "INVALID_ARGUMENT",
    });
    unsubscribe();
    expect(mockModule.reanalyze).not.toHaveBeenCalled();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("rejects MISSING_PREREQUISITE before initAsleepConfig", async () => {
    await expect(asleepActions.reanalyze("session-1")).rejects.toMatchObject({ code: "MISSING_PREREQUISITE" });
    expect(mockModule.reanalyze).not.toHaveBeenCalled();
  });

  it.each([30000, 30400, 30401, 30403, 30404, 30409, 30410, 30422, 30500])(
    "preserves native sdkCode %i",
    async (sdkCode) => {
      resetState({ setupStatus: "complete", isUserConfigReady: true });
      mockModule.reanalyze.mockRejectedValueOnce(
        Object.assign(new Error("reanalyze failed"), { code: `REANALYZE_FAILED:${sdkCode}` }),
      );
      const listener = jest.fn();
      const unsubscribe = useAsleepStore.subscribe(listener);
      await expect(asleepActions.reanalyze("session-1")).rejects.toMatchObject({ code: "REANALYZE_FAILED", sdkCode });
      unsubscribe();
      expect(listener).toHaveBeenCalledTimes(1);
      expect(useAsleepStore.getState().error).toMatchObject({ code: "REANALYZE_FAILED", sdkCode });
    },
  );

  it("passes a native MISSING_PREREQUISITE rejection through", async () => {
    resetState({ setupStatus: "complete", isUserConfigReady: true });
    mockModule.reanalyze.mockRejectedValueOnce(
      Object.assign(new Error("no reports"), { code: "MISSING_PREREQUISITE" }),
    );
    await expect(asleepActions.reanalyze("session-1")).rejects.toMatchObject({
      code: "MISSING_PREREQUISITE",
      sdkCode: undefined,
    });
  });

  it("keeps a tracking failure emitted during the await", async () => {
    resetState({ setupStatus: "complete", isUserConfigReady: true, trackingStatus: "tracking" });
    let resolveNative!: () => void;
    mockModule.reanalyze.mockReturnValueOnce(new Promise<void>((resolve) => (resolveNative = resolve)));
    const promise = asleepActions.reanalyze("session-1");
    mockEmitter.__emit("onTrackingFailed", { code: "TRACKING_FAILED", message: "concurrent", sdkCode: 23000 });
    const concurrent = useAsleepStore.getState().error;
    resolveNative();
    await promise;
    expect(useAsleepStore.getState().error).toBe(concurrent);
  });
});

describe("user config readiness", () => {
  it("setup() clears readiness so per-user actions reject before native", async () => {
    resetState({ setupStatus: "complete", isUserConfigReady: true, userId: "A" });
    const pending = asleepActions.setup({ apiKey: "other-key" });
    expect(useAsleepStore.getState().isUserConfigReady).toBe(false);
    await pending.catch(() => undefined);
    await expect(asleepActions.saveUserMetadata({ birthYear: 1990 })).rejects.toMatchObject({
      code: "MISSING_PREREQUISITE",
    });
    expect(mockModule.saveUserMetadata).not.toHaveBeenCalled();
  });

  it("onUserDeleted clears readiness so per-user actions reject before native", async () => {
    resetState({ setupStatus: "complete", isUserConfigReady: true, userId: "A" });
    mockEmitter.__emit("onUserDeleted", { userId: "A" });
    expect(useAsleepStore.getState().isUserConfigReady).toBe(false);
    await expect(asleepActions.fetchUserMetadata()).rejects.toMatchObject({ code: "MISSING_PREREQUISITE" });
    expect(mockModule.fetchUserMetadata).not.toHaveBeenCalled();
  });

  const userConfigCalls: Array<[string, () => Promise<unknown>]> = [
    ["getReport", () => asleepActions.getReport("session")],
    ["getReportList", () => asleepActions.getReportList("2026-01-01", "2026-01-02")],
    ["getAverageReport", () => asleepActions.getAverageReport("2026-01-01", "2026-01-02")],
    ["deleteSession", () => asleepActions.deleteSession("session")],
    ["saveUserMetadata", () => asleepActions.saveUserMetadata({ birthYear: 1990 })],
    ["fetchUserMetadata", () => asleepActions.fetchUserMetadata()],
    ["reanalyze", () => asleepActions.reanalyze("session-1")],
  ];

  const expectAllRejectBeforeNative = async () => {
    for (const [nativeName, call] of userConfigCalls) {
      await expect(call()).rejects.toMatchObject({ code: "MISSING_PREREQUISITE" });
      expect((mockModule as any)[nativeName]).not.toHaveBeenCalled();
    }
  };

  const expectAllReachNative = async () => {
    mockModule.getReport.mockResolvedValueOnce({ session: { id: "session" } });
    mockModule.getAverageReport.mockResolvedValueOnce({});
    for (const [nativeName, call] of userConfigCalls) {
      await call();
      expect((mockModule as any)[nativeName]).toHaveBeenCalledTimes(1);
    }
  };

  // Both platforms resolve initAsleepConfig() only after the native user join;
  // iOS emits onUserJoined just before resolving with { userId }.
  const deferNativeInit = () => {
    let resolve!: (value: unknown) => void;
    let reject!: (error: unknown) => void;
    mockModule.initAsleepConfig.mockReturnValueOnce(
      new Promise((res, rej) => {
        resolve = res;
        reject = rej;
      }),
    );
    return { resolve: (value: unknown) => resolve(value), reject: (error: unknown) => reject(error) };
  };

  it("iOS: enables user-config calls only when initAsleepConfig resolves after the join", async () => {
    const native = deferNativeInit();
    const pending = asleepActions.initAsleepConfig({ apiKey: "key", userId: "A" });
    expect(useAsleepStore.getState().setupStatus).toBe("inProgress");
    await expectAllRejectBeforeNative();
    mockEmitter.__emit("onUserJoined", { userId: "A" });
    expect(useAsleepStore.getState()).toMatchObject({ setupStatus: "inProgress", isUserConfigReady: false });
    await expectAllRejectBeforeNative();
    native.resolve({ userId: "A" });
    await pending;
    expect(useAsleepStore.getState()).toMatchObject({ setupStatus: "complete", isUserConfigReady: true, userId: "A" });
    await expectAllReachNative();
  });

  it("Android: enables user-config calls when initAsleepConfig resolves with a userId", async () => {
    setMockPlatform({ OS: "android", Version: 34 });
    mockModule.initAsleepConfig.mockResolvedValueOnce({ userId: "A" });
    await asleepActions.initAsleepConfig({ apiKey: "key", userId: "A" });
    await expectAllReachNative();
  });

  it("a second initAsleepConfig during the join rejects OPERATION_IN_PROGRESS before native", async () => {
    const native = deferNativeInit();
    const pending = asleepActions.initAsleepConfig({ apiKey: "key", userId: "A" });
    await expect(asleepActions.initAsleepConfig({ apiKey: "key", userId: "B" })).rejects.toMatchObject({
      code: "OPERATION_IN_PROGRESS",
    });
    expect(mockModule.initAsleepConfig).toHaveBeenCalledTimes(1);
    native.resolve({ userId: "A" });
    await pending;
    expect(useAsleepStore.getState()).toMatchObject({ setupStatus: "complete", isUserConfigReady: true });
  });

  it("a stale onUserJoined for A during B's init does not enable readiness", async () => {
    mockModule.initAsleepConfig.mockResolvedValueOnce({ userId: "A" });
    await asleepActions.initAsleepConfig({ apiKey: "key", userId: "A" });
    expect(useAsleepStore.getState().isUserConfigReady).toBe(true);

    const native = deferNativeInit();
    const pending = asleepActions.initAsleepConfig({ apiKey: "key", userId: "B" });
    mockEmitter.__emit("onUserJoined", { userId: "A" });
    expect(useAsleepStore.getState().isUserConfigReady).toBe(false);
    await expectAllRejectBeforeNative();

    mockEmitter.__emit("onUserJoined", { userId: "B" });
    native.resolve({ userId: "B" });
    await pending;
    expect(useAsleepStore.getState()).toMatchObject({ isUserConfigReady: true, userId: "B" });
  });

  it("onUserJoined outside an init (SDK-initiated join) enables readiness", () => {
    resetState({ setupStatus: "complete" });
    mockEmitter.__emit("onUserJoined", { userId: "A" });
    expect(useAsleepStore.getState()).toMatchObject({ isUserConfigReady: true, userId: "A" });
  });

  it("iOS: a failed re-init for user B rejects and never runs user A's config", async () => {
    mockModule.initAsleepConfig.mockResolvedValueOnce({ userId: "A" });
    await asleepActions.initAsleepConfig({ apiKey: "key", userId: "A" });
    expect(useAsleepStore.getState().isUserConfigReady).toBe(true);

    const native = deferNativeInit();
    const pending = asleepActions.initAsleepConfig({ apiKey: "key", userId: "B" });
    await expectAllRejectBeforeNative();
    mockEmitter.__emit("onUserJoinFailed", { error: "join failed", caseName: "httpStatus", sdkCode: 10000 });
    const joinError = useAsleepStore.getState().error;
    native.reject(Object.assign(new Error("join failed"), { code: "INITIALIZATION_FAILED:10000" }));
    await expect(pending).rejects.toBe(joinError);
    expect(useAsleepStore.getState()).toMatchObject({ setupStatus: "idle", isUserConfigReady: false });
    await expectAllRejectBeforeNative();
  });

  it("Android: a failed re-init for user B never runs user A's config", async () => {
    setMockPlatform({ OS: "android", Version: 34 });
    mockModule.initAsleepConfig.mockResolvedValueOnce({ userId: "A" });
    await asleepActions.initAsleepConfig({ apiKey: "key", userId: "A" });
    expect(useAsleepStore.getState().isUserConfigReady).toBe(true);

    mockModule.initAsleepConfig.mockImplementationOnce(async () => {
      mockEmitter.__emit("onUserJoinFailed", { errorCode: 10000, detail: "join failed", sdkCode: 10000 });
      throw Object.assign(new Error("Initialization failed"), { code: "INITIALIZATION_FAILED" });
    });
    await expect(asleepActions.initAsleepConfig({ apiKey: "key", userId: "B" })).rejects.toBeDefined();
    await expectAllRejectBeforeNative();
  });

  it("invalidates the config while a re-init is in progress", async () => {
    resetState({ setupStatus: "complete", isUserConfigReady: true });
    let resolveNative!: (value: unknown) => void;
    mockModule.initAsleepConfig.mockReturnValueOnce(new Promise((resolve) => (resolveNative = resolve)));
    const pending = asleepActions.initAsleepConfig({ apiKey: "key", userId: "B" });
    await expectAllRejectBeforeNative();
    resolveNative(undefined);
    await pending;
    expect(useAsleepStore.getState().isUserConfigReady).toBe(false);
  });

  it("a rejected initAsleepConfig clears readiness", async () => {
    resetState({ setupStatus: "complete", isUserConfigReady: true });
    mockModule.initAsleepConfig.mockRejectedValueOnce(new Error("bridge"));
    await expect(asleepActions.initAsleepConfig({ apiKey: "key", userId: "B" })).rejects.toBeDefined();
    expect(useAsleepStore.getState()).toMatchObject({ setupStatus: "idle", isUserConfigReady: false });
  });

  it("onUserJoinFailed disables user-config calls", async () => {
    resetState({ setupStatus: "complete", isUserConfigReady: true });
    mockEmitter.__emit("onUserJoinFailed", { error: "join failed", sdkCode: 10000 });
    await expectAllRejectBeforeNative();
  });

  it.each([false, true])(
    "onUserJoined and onUserJoinFailed notify exactly once each (debug logging %s)",
    (showDebugLog) => {
      resetState({ showDebugLog });
      const listener = jest.fn();
      const unsubscribe = useAsleepStore.subscribe(listener);
      mockEmitter.__emit("onUserJoined", { userId: "A" });
      expect(listener).toHaveBeenCalledTimes(1);
      mockEmitter.__emit("onUserJoinFailed", { error: "join failed", sdkCode: 10000 });
      expect(listener).toHaveBeenCalledTimes(2);
      unsubscribe();
    },
  );

  it.each([false, true])(
    "onUserJoined and onUserJoinFailed notify exactly once each during an init (debug logging %s)",
    (showDebugLog) => {
      resetState({ showDebugLog, setupStatus: "inProgress" });
      const listener = jest.fn();
      const unsubscribe = useAsleepStore.subscribe(listener);
      mockEmitter.__emit("onUserJoined", { userId: "A" });
      expect(listener).toHaveBeenCalledTimes(1);
      mockEmitter.__emit("onUserJoinFailed", { error: "join failed", sdkCode: 10000 });
      expect(listener).toHaveBeenCalledTimes(2);
      unsubscribe();
    },
  );
});

describe("setup productInfo", () => {
  const productInfo = { model: "SleepHub-1", identifierType: "serial", identifierValue: "SN-0001" } as const;

  it.each<[string, Record<string, string>]>([
    ["apiKey", { apiKey: "key" }],
    ["appId/appSecret", { appId: "app", appSecret: "secret" }],
  ])("forwards productInfo with %s credentials", async (_name, credentials) => {
    await asleepActions.setup({ ...credentials, productInfo } as any);
    expect(mockModule.setup).toHaveBeenCalledWith(credentials, undefined, undefined, undefined, undefined, productInfo);
    expect(useAsleepStore.getState().setupStatus).toBe("complete");
  });

  it("forwards a mac_address identifier unchanged", async () => {
    const mac = { model: " M ", identifierType: "mac_address", identifierValue: "AA:BB:CC:DD:EE:FF" } as const;
    await asleepActions.setup({ apiKey: "key", productInfo: mac });
    expect(mockModule.setup.mock.calls[0][5]).toEqual(mac);
  });

  it.each([
    ["omitted", undefined],
    ["null", null],
  ])("forwards null when productInfo is %s", async (_name, value) => {
    await asleepActions.setup({ apiKey: "key", productInfo: value as any });
    expect(mockModule.setup.mock.calls[0][5]).toBeNull();
  });

  it("accepts length boundaries", async () => {
    await asleepActions.setup({
      apiKey: "key",
      productInfo: { model: "m".repeat(100), identifierType: "serial", identifierValue: "v".repeat(255) },
    });
    expect(mockModule.setup).toHaveBeenCalledTimes(1);
  });

  it.each<[string, unknown]>([
    ["a non-object", "SN-0001"],
    ["an array", []],
    ["a missing model", { identifierType: "serial", identifierValue: "SN" }],
    ["an empty model", { ...productInfo, model: "" }],
    ["a blank model", { ...productInfo, model: " \t\n " }],
    ["a 101-character model", { ...productInfo, model: "m".repeat(101) }],
    ["a non-string model", { ...productInfo, model: 1 }],
    ["a missing identifierValue", { model: "M", identifierType: "serial" }],
    ["a blank identifierValue", { ...productInfo, identifierValue: "   " }],
    ["a 256-character identifierValue", { ...productInfo, identifierValue: "v".repeat(256) }],
    ["a missing identifierType", { model: "M", identifierValue: "SN" }],
    ["an unknown identifierType", { ...productInfo, identifierType: "imei" }],
    ["the native enum spelling", { ...productInfo, identifierType: "MAC_ADDRESS" }],
    ["an unknown field", { ...productInfo, serial: "SN" }],
  ])("rejects %s with INVALID_ARGUMENT before native", async (_name, invalid) => {
    await expect(asleepActions.setup({ apiKey: "key", productInfo: invalid as any })).rejects.toMatchObject({
      name: "AsleepError",
      code: "INVALID_ARGUMENT",
    });
    expect(mockModule.setup).not.toHaveBeenCalled();
    expect(useAsleepStore.getState()).toMatchObject({ setupStatus: "idle", error: { code: "INVALID_ARGUMENT" } });
  });

  it("an invalid-productInfo rejection notifies subscribers exactly once", async () => {
    const listener = jest.fn();
    const unsubscribe = useAsleepStore.subscribe(listener);
    await asleepActions.setup({ apiKey: "key", productInfo: { ...productInfo, model: "" } }).catch(() => undefined);
    unsubscribe();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  // iOS also sends `code`, the Swift enum ordinal; its value here is arbitrary.
  it.each([
    [
      "iOS rejected (13400)",
      { error: "Product registration rejected", caseName: "productRegisterRejected", code: 61, sdkCode: 13400 },
    ],
    [
      "iOS transient (13000)",
      { error: "Failed to register a product", caseName: "productRegisterFailed", code: 60, sdkCode: 13000 },
    ],
    ["Android rejected (13400)", { error: "Invalid model: must not be empty", sdkCode: 13400 }],
    ["Android transient (13000)", { error: "network error", sdkCode: 13000 }],
  ])("onSetupDidFail for %s keeps sdkCode and resets setup", (_name, payload) => {
    resetState({ setupStatus: "complete", isInitialized: true });
    mockEmitter.__emit("onSetupDidFail", payload);
    expect(useAsleepStore.getState()).toMatchObject({
      setupStatus: "idle",
      error: { name: "AsleepError", code: "SETUP_FAILED", sdkCode: payload.sdkCode, message: payload.error },
    });
  });

  it.each([13400, 13000])("an Android setup rejection carrying %i keeps sdkCode", async (sdkCode) => {
    const rejection = Object.assign(new Error(`Setup failed: ${sdkCode} - detail`), {
      code: `SETUP_FAILED:${sdkCode}`,
    });
    mockModule.setup.mockRejectedValueOnce(rejection);
    await expect(asleepActions.setup({ apiKey: "key", productInfo })).rejects.toMatchObject({
      code: "SETUP_FAILED",
      sdkCode,
      cause: rejection,
    });
    expect(useAsleepStore.getState()).toMatchObject({ setupStatus: "idle", error: { code: "SETUP_FAILED", sdkCode } });
  });

  it("throws the event error published while the Android setup promise was pending", async () => {
    mockModule.setup.mockImplementationOnce(async () => {
      mockEmitter.__emit("onSetupDidFail", { error: "rejected", sdkCode: 13400 });
      throw Object.assign(new Error("Setup failed: 13400 - rejected"), { code: "SETUP_FAILED:13400" });
    });
    const error = await asleepActions.setup({ apiKey: "key", productInfo }).catch((e) => e);
    expect(error).toBe(useAsleepStore.getState().error);
    expect(error).toMatchObject({ code: "SETUP_FAILED", sdkCode: 13400, message: "rejected" });
  });
});

// Each block follows a passage in the native SDK documentation.
describe("official native contracts", () => {
  // ios-sleep-tracking-manager: "If the session close request itself fails, only
  // didFail(error:) is called, and didClose ... do not proceed."
  it.each([24000, 24400, 24401, 24403, 24404, 24500])("iOS close failure %i never reports a close", async (sdkCode) => {
    resetState({ trackingStatus: "tracking", sessionId: "live" });
    const stop = asleepActions.stopTracking();
    mockEmitter.__emit("onTrackingFailed", { code: "UNKNOWN_ERROR", message: "close failed", sdkCode });
    await expect(stop).rejects.toMatchObject({ category: "terminal", sdkCode });
    expect(useAsleepStore.getState()).toMatchObject({ trackingStatus: "idle", didClose: false, sessionId: "live" });

    // A second stop must not turn the failed close into a success.
    useAsleepStore.setState({ error: null });
    mockModule.stopTracking.mockRejectedValueOnce({ code: "TRACKING_INACTIVE" });
    await expect(asleepActions.stopTracking()).rejects.toMatchObject({ code: "TRACKING_INACTIVE" });
    expect(useAsleepStore.getState().didClose).toBe(false);
  });

  it("Android ends local recording without claiming a successful close on 24500", async () => {
    setMockPlatform({ OS: "android", Version: 34 });
    resetState({ trackingStatus: "tracking", sessionId: "live" });
    mockEmitter.__emit("onTrackingFailed", { code: "TRACKING_FAILED", message: "close failed", sdkCode: 24500 });
    expect(useAsleepStore.getState()).toMatchObject({ trackingStatus: "idle", didClose: false, sessionId: "live" });
    asleepActions.clearError();
    mockModule.stopTracking.mockRejectedValueOnce({ code: "TRACKING_INACTIVE" });
    await expect(asleepActions.stopTracking()).rejects.toMatchObject({ code: "TRACKING_INACTIVE" });
    expect(useAsleepStore.getState().didClose).toBe(false);
  });

  // ios-sdk-v333: 11008 during tracking, "then the session is closed normally and didClose is called".
  describe("iOS insufficient storage (11008)", () => {
    const storageFull = { code: "UNKNOWN_ERROR", message: "storage", sdkCode: 11008 };

    it.each([false, true])("waits for didClose during tracking, logging %s", (showDebugLog) => {
      resetState({ trackingStatus: "tracking", sessionId: "live", isAnalyzing: true, showDebugLog });
      const listener = jest.fn();
      const unsubscribe = useAsleepStore.subscribe(listener);
      mockEmitter.__emit("onTrackingFailed", storageFull);
      unsubscribe();
      expect(listener).toHaveBeenCalledTimes(1);
      expect(useAsleepStore.getState()).toMatchObject({
        trackingStatus: "tracking",
        didClose: false,
        isAnalyzing: false,
        error: { category: "terminal", sdkCode: 11008 },
      });
      mockEmitter.__emit("onTrackingClosed", { sessionId: "live" });
      expect(useAsleepStore.getState()).toMatchObject({
        trackingStatus: "idle",
        didClose: true,
        sessionId: "live",
        error: { sdkCode: 11008 },
      });
    });

    it("lets a pending stop resolve on the close that follows", async () => {
      resetState({ trackingStatus: "tracking", sessionId: "live" });
      const stop = asleepActions.stopTracking();
      mockEmitter.__emit("onTrackingFailed", storageFull);
      mockEmitter.__emit("onTrackingClosed", { sessionId: "live" });
      await expect(stop).resolves.toBeUndefined();
    });

    it("waits for didClose when the session exists before the start promise settles", async () => {
      resetState({ hasCheckedStatus: true, hasCheckedBatteryOptimization: true });
      mockModule.startTracking.mockImplementationOnce(async () => {
        mockEmitter.__emit("onTrackingCreated", { sessionId: "new" });
        mockEmitter.__emit("onTrackingFailed", storageFull);
      });
      await asleepActions.startTracking();
      expect(useAsleepStore.getState()).toMatchObject({
        trackingStatus: "tracking",
        didClose: false,
        error: { sdkCode: 11008 },
      });
    });

    it("ends a pending start, which never created a session", async () => {
      resetState({ hasCheckedStatus: true, hasCheckedBatteryOptimization: true });
      mockModule.startTracking.mockImplementationOnce(async () => {
        mockEmitter.__emit("onTrackingFailed", storageFull);
        throw Object.assign(new Error("storage"), { code: "START_TRACKING_FAILED:11008" });
      });
      await expect(asleepActions.startTracking()).rejects.toMatchObject({ category: "terminal", sdkCode: 11008 });
      expect(useAsleepStore.getState().trackingStatus).toBe("idle");
    });
  });

  // android-error-codes: 11005 reads zero input, 11006 "recovers normally".
  describe("silence signals", () => {
    beforeEach(() => resetState({ trackingStatus: "tracking", sessionId: "live" }));
    const silenced = { code: "TRACKING_FAILED", message: "silenced", sdkCode: 11005 };
    const unsilenced = { code: "TRACKING_FAILED", message: "unsilenced", sdkCode: 11006 };

    it.each([false, true])("11006 clears the 11005 warning in one update each, logging %s", (showDebugLog) => {
      useAsleepStore.setState({ showDebugLog });
      const listener = jest.fn();
      const unsubscribe = useAsleepStore.subscribe(listener);
      mockEmitter.__emit("onTrackingFailed", silenced);
      expect(useAsleepStore.getState().error).toMatchObject({ category: "transient", sdkCode: 11005 });
      mockEmitter.__emit("onTrackingFailed", unsilenced);
      unsubscribe();
      expect(listener).toHaveBeenCalledTimes(2);
      expect(useAsleepStore.getState()).toMatchObject({ error: null, trackingStatus: "tracking" });
    });

    it("11006 preserves an unrelated error", () => {
      const other = new AsleepError("UPLOAD", "upload", { category: "transient", sdkCode: 23500 });
      useAsleepStore.setState({ error: other });
      mockEmitter.__emit("onTrackingFailed", unsilenced);
      expect(useAsleepStore.getState().error).toBe(other);
    });
  });

  // ios-setup: "Always start tracking after you receive setupDidComplete()".
  describe("setup completion", () => {
    it("allows init from onSetupDidComplete and keeps it locked when the setup promise settles", async () => {
      let resolveSetup!: () => void;
      let resolveInit!: (value: { userId: string }) => void;
      mockModule.setup.mockReturnValueOnce(new Promise<void>((resolve) => (resolveSetup = resolve)));
      mockModule.initAsleepConfig.mockReturnValueOnce(new Promise((resolve) => (resolveInit = resolve)));
      const setup = asleepActions.setup({ apiKey: "key" });
      expect(toPublicState(useAsleepStore.getState()).isSetupComplete).toBe(false);
      mockEmitter.__emit("onSetupDidComplete", undefined);
      const init = asleepActions.initAsleepConfig({ apiKey: "key" });
      resolveSetup();
      await setup;
      expect(useAsleepStore.getState().setupStatus).toBe("inProgress");
      resolveInit({ userId: "user" });
      await init;
      expect(useAsleepStore.getState()).toMatchObject({ setupStatus: "complete", isUserConfigReady: true });
    });

    it("keeps a retry from onSetupDidFail in progress when the first promise rejects", async () => {
      let rejectFirst!: (error: Error) => void;
      let resolveRetry!: () => void;
      mockModule.setup
        .mockReturnValueOnce(new Promise<void>((_, reject) => (rejectFirst = reject)))
        .mockReturnValueOnce(new Promise<void>((resolve) => (resolveRetry = resolve)));
      const first = asleepActions.setup({ apiKey: "key" });
      mockEmitter.__emit("onSetupDidFail", { error: "network", sdkCode: 13000 });
      const retry = asleepActions.setup({ apiKey: "key" });
      rejectFirst(Object.assign(new Error("network"), { code: "SETUP_FAILED:13000" }));
      await expect(first).rejects.toMatchObject({ sdkCode: 13000 });
      expect(useAsleepStore.getState().setupStatus).toBe("inProgress");
      resolveRetry();
      await retry;
      expect(useAsleepStore.getState().setupStatus).toBe("complete");
    });

    it.each([
      ["onSetupDidComplete", undefined],
      ["onSetupDidFail", { error: "late", sdkCode: 13000 }],
    ])("a late %s does not unlock a pending init", async (event, payload) => {
      let resolveInit!: (value: { userId: string }) => void;
      mockModule.initAsleepConfig.mockReturnValueOnce(new Promise((resolve) => (resolveInit = resolve)));
      const init = asleepActions.initAsleepConfig({ apiKey: "key" });
      mockEmitter.__emit(event, payload);
      expect(useAsleepStore.getState().setupStatus).toBe("inProgress");
      resolveInit({ userId: "user" });
      await init;
      expect(useAsleepStore.getState().setupStatus).toBe("complete");
    });
  });

  // ios-error-codes: "Branch your app logic on the case or the 5-digit code."
  it.each([
    ["getReport", () => asleepActions.getReport("s"), "REPORT_ERROR", 32404],
    ["getReportList", () => asleepActions.getReportList("a", "b"), "GET_REPORT_LIST_FAILED", 33500],
    ["getAverageReport", () => asleepActions.getAverageReport("a", "b"), "AVERAGE_REPORT_ERROR", 34500],
    ["deleteSession", () => asleepActions.deleteSession("s"), "DELETE_ERROR", 26404],
  ] as const)("%s exposes the native SDK code", async (method, call, code, sdkCode) => {
    resetState({ isUserConfigReady: true });
    mockModule[method].mockRejectedValueOnce(Object.assign(new Error("failed"), { code: `${code}:${sdkCode}` }));
    await expect(call()).rejects.toMatchObject({ code, sdkCode });
  });
});

describe("a stopped recorder whose session is still open", () => {
  const ready = { hasCheckedStatus: true, hasCheckedBatteryOptimization: true };
  const die = (code = "INTERRUPTION_RECOVERY_FAILED") => {
    resetState({ ...ready, isUserConfigReady: true, trackingStatus: "tracking", sessionId: "open" });
    mockEmitter.__emit("onTrackingFailed", { code, sdkCode: code === "INTERRUPTION_RECOVERY_FAILED" ? 11007 : 11003 });
    return useAsleepStore.getState().error;
  };

  it("rejects a start without losing the session, and stop still closes it", async () => {
    const dead = die();
    await expect(asleepActions.startTracking()).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect(mockModule.startTracking).not.toHaveBeenCalled();
    expect(useAsleepStore.getState()).toMatchObject({ sessionId: "open", error: dead });
    const stop = asleepActions.stopTracking();
    mockEmitter.__emit("onTrackingClosed", { sessionId: "open" });
    await stop;
    expect(useAsleepStore.getState()).toMatchObject({ didClose: true, sessionId: "open", error: null });
    await asleepActions.startTracking();
    expect(mockModule.startTracking).toHaveBeenCalledTimes(1);
  });

  it("keeps the error through other calls and events, which still report their own failures", async () => {
    const dead = die();
    await asleepActions.getReportList("2026-01-01", "2026-01-02");
    mockModule.getReport.mockRejectedValueOnce({ code: "REPORT_ERROR:30404" });
    await expect(asleepActions.getReport("other")).rejects.toMatchObject({ sdkCode: 30404 });
    mockEmitter.__emit("onTrackingFailed", { code: "UNKNOWN_ERROR", sdkCode: 23000 });
    expect(useAsleepStore.getState().error).toBe(dead);
  });

  it("keeps the signal when the same failure is reported twice", () => {
    die();
    mockEmitter.__emit("onTrackingFailed", { code: "INTERRUPTION_RECOVERY_FAILED", sdkCode: 11007 });
    asleepActions.clearError();
    expect(useAsleepStore.getState().error?.category).toBe("recordingDead");
  });

  it("keeps the error when the app calls clearError", () => {
    const dead = die();
    asleepActions.clearError();
    expect(useAsleepStore.getState().error).toBe(dead);
  });

  it.each(["setup", "initAsleepConfig"] as const)("rejects %s before it invalidates the user config", async (name) => {
    die();
    useAsleepStore.setState({ isUserConfigReady: true, setupStatus: "complete" });
    await expect(asleepActions[name]({ apiKey: "key" })).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect(useAsleepStore.getState()).toMatchObject({ isUserConfigReady: true, setupStatus: "complete" });
  });

  it("is not reported as recording by a restore check", async () => {
    const dead = die();
    mockModule.isSleepTrackingAlive.mockResolvedValueOnce(true);
    await asleepActions.checkAndRestoreTracking();
    expect(useAsleepStore.getState()).toMatchObject({ trackingStatus: "idle", sessionId: "open", error: dead });
  });

  it("allows a start once native reports that nothing is open", async () => {
    die();
    await asleepActions.checkAndRestoreTracking();
    await asleepActions.startTracking();
    expect(mockModule.startTracking).toHaveBeenCalledTimes(1);
  });

  it("returns to tracking when iOS restarts the recorder after 11007", () => {
    die();
    mockEmitter.__emit("onTrackingResumed", {});
    expect(useAsleepStore.getState()).toMatchObject({ trackingStatus: "tracking", sessionId: "open", error: null });
  });

  it("ignores a late resume after a failed audio initialization", () => {
    const dead = die("AUDIO_INITIALIZATION_FAILED");
    mockEmitter.__emit("onTrackingResumed", {});
    expect(useAsleepStore.getState()).toMatchObject({ trackingStatus: "idle", error: dead });
  });

  it("does not require a stop when the start itself failed on audio", async () => {
    resetState(ready);
    mockModule.startTracking.mockImplementationOnce(async () => {
      mockEmitter.__emit("onTrackingFailed", { code: "AUDIO_INITIALIZATION_FAILED", sdkCode: 11003 });
      throw { code: "START_TRACKING_FAILED:11003" };
    });
    await expect(asleepActions.startTracking()).rejects.toMatchObject({ sdkCode: 11003 });
    await asleepActions.startTracking();
    expect(mockModule.startTracking).toHaveBeenCalledTimes(2);
  });
});

describe("analysis of the current session only", () => {
  it("clears the previous result on start and ignores its late result", async () => {
    resetState({
      hasCheckedStatus: true,
      hasCheckedBatteryOptimization: true,
      sessionId: "old",
      didClose: true,
      analysisResult: { id: "old" },
    });
    await asleepActions.startTracking();
    expect(useAsleepStore.getState().analysisResult).toBeNull();
    mockEmitter.__emit("onAnalysisResult", { id: "old" });
    expect(useAsleepStore.getState()).toMatchObject({ analysisResult: null, sessionId: null });
    mockEmitter.__emit("onTrackingCreated", { sessionId: "new" });
    mockEmitter.__emit("onAnalysisResult", { id: "old" });
    expect(useAsleepStore.getState().analysisResult).toBeNull();
    mockEmitter.__emit("onAnalysisResult", { id: "new" });
    expect(useAsleepStore.getState().analysisResult).toEqual({ id: "new" });
  });

  it("ignores a result from a session before the previous one", async () => {
    resetState({ hasCheckedStatus: true, hasCheckedBatteryOptimization: true, sessionId: "stale-a", didClose: true });
    await asleepActions.startTracking();
    mockEmitter.__emit("onTrackingCreated", { sessionId: "stale-b" });
    mockEmitter.__emit("onTrackingClosed", { sessionId: "stale-b" });
    await asleepActions.startTracking();
    mockEmitter.__emit("onAnalysisResult", { id: "stale-a" });
    expect(useAsleepStore.getState()).toMatchObject({ analysisResult: null, sessionId: null });
  });

  it("publishes the second iOS session ID before start resolves even when the creation event is delayed", async () => {
    resetState({
      hasCheckedStatus: true,
      hasCheckedBatteryOptimization: true,
      sessionId: "first",
      didClose: true,
      analysisResult: { id: "first" },
    });
    mockModule.startTracking.mockResolvedValueOnce("second");
    await expect(asleepActions.startTracking()).resolves.toBeUndefined();
    expect(useAsleepStore.getState()).toMatchObject({ sessionId: "second", analysisResult: null });
    mockEmitter.__emit("onTrackingCreated", { sessionId: "second" });
    expect(useAsleepStore.getState().sessionId).toBe("second");
  });

  it("does not wait for a result requested before iOS created the session", async () => {
    resetState({ hasCheckedStatus: true, hasCheckedBatteryOptimization: true });
    let created!: () => void;
    mockModule.startTracking.mockReturnValueOnce(new Promise<void>((resolve) => (created = resolve)));
    const start = asleepActions.startTracking();
    await new Promise((resolve) => setImmediate(resolve));
    expect(useAsleepStore.getState().trackingStatus).toBe("tracking");
    await asleepActions.requestAnalysis();
    expect(useAsleepStore.getState().isAnalyzing).toBe(false);
    created();
    await start;
    await asleepActions.requestAnalysis();
    expect(useAsleepStore.getState().isAnalyzing).toBe(true);
  });

  it("keeps a result that arrives after its own session closed", () => {
    resetState({ sessionId: "closed", didClose: true });
    mockEmitter.__emit("onAnalysisResult", { id: "closed" });
    expect(useAsleepStore.getState().analysisResult).toEqual({ id: "closed" });
  });

  it("restores the session ID on Android and keeps it after a terminal error", async () => {
    setMockPlatform({ OS: "android", Version: 34 });
    mockModule.isSleepTrackingAlive.mockResolvedValueOnce(true);
    mockModule.connectSleepTracking.mockResolvedValueOnce(true);
    await asleepActions.checkAndRestoreTracking();
    mockEmitter.__emit("onAnalysisResult", { id: "restored", sleep_stages: [0] });
    mockEmitter.__emit("onTrackingFailed", { code: "TRACKING_FAILED", sdkCode: 11003 });
    expect(useAsleepStore.getState()).toMatchObject({ trackingStatus: "idle", sessionId: "restored" });
  });

  it("requests live analysis after Android reconnects before user configuration is restored", async () => {
    setMockPlatform({ OS: "android", Version: 34 });
    mockModule.isSleepTrackingAlive.mockResolvedValueOnce(true);
    mockModule.connectSleepTracking.mockResolvedValueOnce(true);
    await asleepActions.checkAndRestoreTracking();
    expect(useAsleepStore.getState().isUserConfigReady).toBe(false);

    mockEmitter.__emit("onTrackingUploaded", { sequence: 11 });
    expect(mockModule.requestAnalysis).toHaveBeenCalledTimes(1);
    mockEmitter.__emit("onAnalysisResult", { id: "restored", sleep_stages: [0] });
    expect(useAsleepStore.getState()).toMatchObject({
      trackingStatus: "tracking",
      isAnalyzing: false,
      analysisResult: { id: "restored", sleepStages: [0] },
      isUserConfigReady: false,
      error: null,
    });
  });

  it("keeps the restored session ID when its analysis arrives before the reconnect resolves", async () => {
    setMockPlatform({ OS: "android", Version: 34 });
    mockModule.isSleepTrackingAlive.mockResolvedValueOnce(true);
    mockModule.connectSleepTracking.mockImplementationOnce(async () => {
      mockEmitter.__emit("onAnalysisResult", { id: "early" });
      return true;
    });
    await asleepActions.checkAndRestoreTracking();
    expect(useAsleepStore.getState()).toMatchObject({
      trackingStatus: "tracking",
      sessionId: "early",
      analysisResult: { id: "early" },
    });
  });

  it.each([false, true])("an iOS analysis failure ends isAnalyzing in one update, logging %s", (showDebugLog) => {
    resetState({ trackingStatus: "tracking", isAnalyzing: true, showDebugLog });
    const listener = jest.fn();
    const unsubscribe = useAsleepStore.subscribe(listener);
    mockEmitter.__emit("onTrackingFailed", {
      code: "UNKNOWN_ERROR",
      sdkCode: 31500,
      error: "The operation could not be completed (AsleepError error 69).",
      message: "Tracking failed (SDK code 31500)",
    });
    expect(useAsleepStore.getState().error).toMatchObject({
      code: "UNKNOWN_ERROR",
      sdkCode: 31500,
      message: "Tracking failed (SDK code 31500)",
    });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(useAsleepStore.getState()).toMatchObject({ isAnalyzing: false, trackingStatus: "tracking" });
    unsubscribe();
  });

  it("an upload failure does not end a running analysis", () => {
    resetState({ trackingStatus: "tracking", isAnalyzing: true });
    mockEmitter.__emit("onTrackingFailed", { code: "UNKNOWN_ERROR", sdkCode: 23500 });
    expect(useAsleepStore.getState().isAnalyzing).toBe(true);
  });

  it("does not wait for a result iOS will never send without a session", async () => {
    await asleepActions.requestAnalysis();
    expect(useAsleepStore.getState().isAnalyzing).toBe(false);
  });
});

describe("a join that answers after its timeout", () => {
  it("completes setup and clears the timeout error", async () => {
    mockModule.initAsleepConfig.mockRejectedValueOnce({ code: "INITIALIZATION_FAILED", message: "no response" });
    await expect(asleepActions.initAsleepConfig({ apiKey: "key" })).rejects.toMatchObject({
      code: "INITIALIZATION_FAILED",
    });
    mockEmitter.__emit("onUserJoined", { userId: "A" });
    expect(useAsleepStore.getState()).toMatchObject({
      setupStatus: "complete",
      isUserConfigReady: true,
      userId: "A",
      error: null,
    });
  });

  it("keeps an unrelated error", () => {
    const error = new AsleepError("GET_REPORT_FAILED", "report");
    resetState({ error });
    mockEmitter.__emit("onUserJoined", { userId: "A" });
    expect(useAsleepStore.getState().error).toBe(error);
  });
});

describe("session isolation", () => {
  it.each(["android", "ios"] as const)("invalidates the previous owner's snapshot on %s", async (os) => {
    setMockPlatform({ OS: os, Version: os === "android" ? 34 : 17 });
    resetState({ userId: "owner-a", trackingStatus: "tracking", sessionId: "session-a" });
    mockEmitter.__emit("onAnalysisResult", { id: "session-a" });
    mockEmitter.__emit("onTrackingClosed", { sessionId: "session-a" });
    mockModule.initAsleepConfig.mockImplementationOnce(async () => {
      mockEmitter.__emit("onUserJoined", { userId: "owner-b" });
      expect(useAsleepStore.getState().sessionId).toBeNull();
      return { userId: "owner-b" };
    });
    await asleepActions.initAsleepConfig({ apiKey: "test", userId: "owner-b" });
    mockEmitter.__emit("onAnalysisResult", { id: "session-a" });
    mockEmitter.__emit("onTrackingClosed", { sessionId: "session-a" });
    expect(toPublicState(useAsleepStore.getState())).toMatchObject({
      userId: "owner-b",
      sessionId: null,
      analysisResult: null,
      didClose: false,
    });
  });

  it("preserves same-owner data but discards it across environments", async () => {
    const join = async (baseUrl: string) => {
      mockModule.initAsleepConfig.mockResolvedValueOnce({ userId: "owner" });
      await asleepActions.initAsleepConfig({ apiKey: "test", userId: "owner", baseUrl });
    };
    await join("https://test.example.com");
    mockEmitter.__emit("onTrackingClosed", { sessionId: "previous" });
    await join("https://test.example.com");
    expect(useAsleepStore.getState().sessionId).toBe("previous");
    await join("https://live.example.com");
    expect(useAsleepStore.getState().sessionId).toBeNull();
  });

  it("does not return a pending report across an owner switch", async () => {
    resetState({ userId: "prior", isUserConfigReady: true });
    let finish!: (report: unknown) => void;
    mockModule.getReport.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const report = asleepActions.getReport("former");
    mockModule.initAsleepConfig.mockResolvedValueOnce({ userId: "current" });
    await asleepActions.initAsleepConfig({ apiKey: "key", userId: "current" });
    finish({ session: { id: "former" } });
    await expect(report).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect(useAsleepStore.getState().error).toBeNull();
  });

  it("does not publish a late analysis failure to another session", async () => {
    setMockPlatform({ OS: "android", Version: 34 });
    resetState({ trackingStatus: "tracking", sessionId: "A" });
    let rejectA!: (e: Error) => void;
    mockModule.requestAnalysis.mockReturnValueOnce(
      new Promise((_, reject) => {
        rejectA = reject;
      }),
    );
    const a = asleepActions.requestAnalysis();
    mockEmitter.__emit("onTrackingClosed", { sessionId: "A" });
    mockEmitter.__emit("onTrackingCreated", { sessionId: "B" });
    await asleepActions.requestAnalysis();
    rejectA(new Error("A failed"));
    await expect(a).rejects.toMatchObject({ message: "A failed" });
    expect(useAsleepStore.getState()).toMatchObject({ sessionId: "B", isAnalyzing: true, error: null });
  });

  it("keeps a storage failure during unrelated calls until close", async () => {
    resetState({ trackingStatus: "tracking", sessionId: "storage" });
    mockEmitter.__emit("onTrackingFailed", { code: "UNKNOWN_ERROR", sdkCode: 11008 });
    await asleepActions.checkBatteryOptimization();
    mockEmitter.__emit("onTrackingClosed", { sessionId: "storage" });
    expect(useAsleepStore.getState().error?.sdkCode).toBe(11008);
  });

  it("ignores late interruption and resume after close", () => {
    resetState({ trackingStatus: "tracking", sessionId: "done" });
    mockEmitter.__emit("onTrackingFailed", { code: "UNKNOWN_ERROR", sdkCode: 11008 });
    mockEmitter.__emit("onTrackingClosed", { sessionId: "done" });
    mockEmitter.__emit("onTrackingInterrupted", {});
    mockEmitter.__emit("onTrackingResumed", {});
    expect(useAsleepStore.getState()).toMatchObject({
      trackingStatus: "idle",
      didClose: true,
      error: { sdkCode: 11008 },
    });
  });
});

it("does not return a delayed analysis payload after changing accounts", async () => {
  setMockPlatform({ OS: "android", Version: 34 });
  resetState({ userId: "A", sessionId: "previous", trackingStatus: "tracking" });
  let finish!: (value: unknown) => void;
  mockModule.requestAnalysis.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const pending = asleepActions.requestAnalysis();
  mockEmitter.__emit("onTrackingClosed", { sessionId: "previous" });
  mockModule.initAsleepConfig.mockResolvedValueOnce({ userId: "B" });
  await asleepActions.initAsleepConfig({ apiKey: "key", userId: "B" });
  finish({ id: "previous" });
  await expect(pending).rejects.toMatchObject({ code: "INVALID_STATE" });
  expect(useAsleepStore.getState()).toMatchObject({ userId: "B", analysisResult: null, error: null });
});

it("does not log user IDs, session IDs or detailed analysis payloads", () => {
  const log = jest.spyOn(console, "log").mockImplementation(() => {});
  try {
    resetState({ showDebugLog: true });
    mockEmitter.__emit("onUserJoined", { userId: "private-user" });
    mockEmitter.__emit("onTrackingCreated", { sessionId: "private-session" });
    mockEmitter.__emit("onAnalysisResult", { id: "private-session", data: "private-payload" });
    mockEmitter.__emit("onTrackingClosed", { sessionId: "private-session" });
    expect(log).toHaveBeenCalledTimes(4);
    expect(JSON.stringify(log.mock.calls)).not.toContain("private-");
  } finally {
    log.mockRestore();
  }
});

it("refuses configuration without invalidating an ongoing restore", async () => {
  setMockPlatform({ OS: "android", Version: 34 });
  mockModule.isSleepTrackingAlive.mockResolvedValueOnce(true);
  mockModule.connectSleepTracking.mockResolvedValueOnce(true);
  const restore = asleepActions.checkAndRestoreTracking();
  await expect(asleepActions.initAsleepConfig({ apiKey: "key" })).rejects.toMatchObject({
    code: "OPERATION_IN_PROGRESS",
  });
  await expect(restore).resolves.toEqual({ hasActiveSession: true });
  expect(mockModule.initAsleepConfig).not.toHaveBeenCalled();
  expect(useAsleepStore.getState().trackingStatus).toBe("tracking");
});

it("keeps a closed session after setup and a confirmed same-user join without a supplied ID", async () => {
  mockModule.initAsleepConfig.mockResolvedValueOnce({ userId: "A" }).mockResolvedValueOnce({ userId: "A" });
  await asleepActions.initAsleepConfig({ apiKey: "key", userId: "A" });
  mockEmitter.__emit("onTrackingClosed", { sessionId: "saved" });
  await asleepActions.setup({ apiKey: "key" });
  await asleepActions.initAsleepConfig({ apiKey: "key" });
  expect(useAsleepStore.getState()).toMatchObject({ sessionId: "saved", didClose: true });
});

it("preserves a confirmed deletion through same-owner reinitialization", async () => {
  mockModule.initAsleepConfig.mockResolvedValueOnce({ userId: "A" }).mockResolvedValueOnce({ userId: "A" });
  await asleepActions.initAsleepConfig({ apiKey: "key", userId: "A" });
  let finish!: () => void;
  mockModule.deleteSession.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      finish = resolve;
    }),
  );
  const deletion = asleepActions.deleteSession("deleted");
  await asleepActions.initAsleepConfig({ apiKey: "key", userId: "A" });
  finish();
  await expect(deletion).resolves.toBeUndefined();
});

it("honors late Android setup completion after a stalled model download", async () => {
  setMockPlatform({ OS: "android", Version: 34 });
  mockModule.setup.mockRejectedValueOnce({ code: "SETUP_FAILED", message: "timed out" });
  await expect(asleepActions.setup({ apiKey: "key", enableODA: true })).rejects.toMatchObject({ code: "SETUP_FAILED" });
  mockEmitter.__emit("onSetupDidComplete", undefined);
  expect(useAsleepStore.getState()).toMatchObject({ setupStatus: "complete", isODAEnabled: true, error: null });
});

it("keeps a completed write while the same owner is reinitializing", async () => {
  mockModule.initAsleepConfig.mockResolvedValueOnce({ userId: "A" });
  await asleepActions.initAsleepConfig({ apiKey: "key", userId: "A" });
  let finish!: () => void;
  mockModule.deleteSession.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      finish = resolve;
    }),
  );
  const deletion = asleepActions.deleteSession("deleted");
  let join!: (owner: { userId: string }) => void;
  mockModule.initAsleepConfig.mockReturnValueOnce(
    new Promise((resolve) => {
      join = resolve;
    }),
  );
  const pending = asleepActions.initAsleepConfig({ apiKey: "key", userId: "A" });
  finish();
  try {
    await expect(deletion).resolves.toBeUndefined();
  } finally {
    join({ userId: "A" });
    await pending;
  }
});

it("clears the busy state if analysis fails after an unconfirmed stop", async () => {
  setMockPlatform({ OS: "android", Version: 34 });
  resetState({ trackingStatus: "tracking", sessionId: "continuing" });
  let fail!: (error: Error) => void;
  mockModule.requestAnalysis.mockReturnValueOnce(
    new Promise((_, reject) => {
      fail = reject;
    }),
  );
  const analysis = asleepActions.requestAnalysis();
  mockModule.stopTracking.mockRejectedValueOnce(new Error("still recording"));
  await expect(asleepActions.stopTracking()).rejects.toMatchObject({ code: "STOP_TRACKING_FAILED" });
  fail(new Error("analysis"));
  await expect(analysis).rejects.toBeInstanceOf(AsleepError);
  expect(useAsleepStore.getState()).toMatchObject({ trackingStatus: "tracking", isAnalyzing: false });
});
