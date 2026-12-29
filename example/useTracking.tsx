import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, Platform } from "react-native";
import * as FileSystem from "expo-file-system";
import { useAsleep, type AsleepSession } from "../src";
import { create } from "zustand";

// The native guides require reusing the issued user ID. This sample has one
// account; a production host must store one ID per account and environment.
const USER_ID_FILE = `${FileSystem.documentDirectory}asleep-user-id`;

const loadUserId = async () => {
  const { exists } = await FileSystem.getInfoAsync(USER_ID_FILE);
  return exists ? FileSystem.readAsStringAsync(USER_ID_FILE) : null;
};

// Zustand store interface
interface TrackingState {
  reportList: AsleepSession[];
  trackingStartTime: number | null;
  astId: string | null;

  // Actions
  setReportList: (list: AsleepSession[]) => void;
  setTrackingStartTime: (time: number | null) => void;
  setAstId: (id: string | null) => void;
}

// Create Zustand store
const useTrackingStore = create<TrackingState>((set) => ({
  // Initial state
  reportList: [],
  trackingStartTime: null,
  astId: null,

  // State update functions
  setReportList: (list) => set({ reportList: list }),
  setTrackingStartTime: (time) => set({ trackingStartTime: time }),
  setAstId: (id) => set({ astId: id }),
}));

export const useTracking = () => {
  const {
    userId: asleepUserId,
    sessionId,
    checkAndRestoreTracking,
    startTracking,
    stopTracking,
    initAsleepConfig,
    getReport,
    analysisResult,
    getReportList,
    getAverageReport,
    isTracking,
    error,
    didClose,
    log,
    enableLog,
    isODAEnabled,
    isAnalyzing,
    requestAnalysis,
    requestRequiredPermissions,
    checkBatteryOptimization,
    requestBatteryOptimizationExemption,
    isTrackingPaused,
    isSetupInProgress,
    isSetupComplete,
  } = useAsleep();

  // Use Zustand store
  const {
    reportList,
    trackingStartTime,
    astId,
    setReportList,
    setTrackingStartTime,
    setAstId,
  } = useTrackingStore();

  const attemptedSetup = useRef(false);
  const [deferred, setDeferred] = useState(false);
  const shouldStop = isTracking || (error?.category === "recordingDead" && !didClose);

  useEffect(() => {
    if (isSetupComplete || isSetupInProgress || attemptedSetup.current) return;
    if (deferred && shouldStop) return;
    attemptedSetup.current = true;
    enableLog(true);
    void initSDK();
  }, [deferred, shouldStop, isSetupComplete, isSetupInProgress]);

  // Manage start time when tracking state changes
  useEffect(() => {
    if (isTracking && !trackingStartTime) {
      setTrackingStartTime(Date.now());
    } else if (!isTracking) {
      setTrackingStartTime(null);
    }
  }, [isTracking]);

  // After an error that stops the SDK, the native guides require starting again
  // from initAsleepConfig.
  const needsInit = useRef(false);
  useEffect(() => {
    if (error?.category === "terminal") needsInit.current = true;
  }, [error]);

  // Set astId
  useEffect(() => {
    if (asleepUserId) {
      console.log("asleepUserId (astId):", asleepUserId);
      setAstId(asleepUserId);
      FileSystem.writeAsStringAsync(USER_ID_FILE, asleepUserId).catch((error) =>
        console.error("Failed to save the user ID:", error)
      );
    }
  }, [asleepUserId]);

  const starting = useRef(false);
  const startTrackingWrapper = async () => {
    // Permission checks and initialization run before isTracking changes.
    if (starting.current) return;
    starting.current = true;
    try {
      if (isSetupInProgress) {
        console.log(
          "🐤 Setup is in progress. Please try again after completion."
        );
        Alert.alert(
          "Notice",
          "Setup is in progress. Please try again after completion."
        );
        return;
      }

      if (!isTracking) {
        const permissionGranted = await requestRequiredPermissions();
        if (!permissionGranted) {
          Alert.alert(
            "Microphone Permission Required",
            "Grant microphone permission, then tap Start Tracking again."
          );
          return;
        }
        if (needsInit.current && !(await initSDK())) return;
        await startTracking({ "android": { "notification": { "title": "Asleep Tracking", "text": "Look at the useTracking code to change!" } } });
        setTrackingStartTime(Date.now());
        console.log("🐤 Tracking started");
      }
    } catch (error: any) {
      // startTracking() leaves nothing to stop when it rejects. Stopping here
      // could end a recording that is already running.
      console.error("startTrackingWrapper error:", error);
      Alert.alert(
        "Error",
        `Failed to start tracking: ${error?.message || String(error)}`
      );
    } finally {
      starting.current = false;
    }
  };

  const stopTrackingWrapper = async () => {
    try {
      await stopTracking();
      setTrackingStartTime(null);
    } catch {
      Alert.alert("Stop not confirmed", "Check tracking status before starting again.");
    }
  };

  const hasBeen30 = () => {
    if (!trackingStartTime) return false;
    return Date.now() - trackingStartTime >= 30 * 60 * 1000;
  };

  const tryStopTracking = () => {
    console.log("tryStopTracking, hasBeen30()", hasBeen30());
    if (hasBeen30()) {
      stopTrackingWrapper();
      return true;
    } else {
      Alert.alert(
        "Stop Tracking",
        "Less than 30 minutes. Are you sure you want to stop?",
        [
          { text: "Cancel", style: "cancel" },
          { text: "Stop", onPress: stopTrackingWrapper },
        ]
      );
      return false;
    }
  };

  const initSDK = async (preferredAstId?: string): Promise<boolean> => {
    try {
      const _astId = preferredAstId || astId || (await loadUserId());
      console.log("initSDK astId:", _astId);

      if (isSetupInProgress) {
        console.log("🐤 Setup is already in progress.");
        return false;
      }

      const { hasActiveSession } = await checkAndRestoreTracking();
      if (hasActiveSession && (Platform.OS === "ios" || !_astId)) {
        attemptedSetup.current = false;
        setDeferred(true);
        return false;
      }

      // IMPORTANT: Check battery optimization on BOTH platforms
      // This ensures iOS developers test battery optimization handling,
      // preventing issues for their Android users in production
      const batteryStatus = await checkBatteryOptimization();
      console.log(`🔋 Battery optimization check - Platform: ${batteryStatus.platform}, Exempted: ${batteryStatus.exempted}`);

      // Only prompt on Android when not exempted
      if (!batteryStatus.exempted) {
        console.log("🔋 Battery optimization not exempted, requesting...");
        Alert.alert(
          "Battery Optimization Required",
          "To track sleep continuously for 6-8 hours, battery optimization must be disabled. This ensures uninterrupted sleep tracking.",
          [
            { text: "Cancel", style: "cancel" },
            {
              text: "Open Settings",
              onPress: async () => {
                const result = await requestBatteryOptimizationExemption();
                if (!result) {
                  console.log("🔋 Battery settings opened, user needs to disable optimization");
                }
              }
            }
          ]
        );
      }

      // Disabled setup() - using initAsleepConfig only
      // await setup({
      //   apiKey: process.env.EXPO_PUBLIC_API_KEY || "",
      //   enableODA: true,
      // });

      await initAsleepConfig({
        apiKey: process.env.EXPO_PUBLIC_API_KEY || "",
        userId: _astId ?? undefined,
      });

      needsInit.current = false;
      console.log("🐤 SDK initialized successfully");
      return true;
    } catch (error: any) {
      console.error("initSDK error:", error);
      Alert.alert(
        "Error",
        `Failed to initialize SDK: ${error?.message || String(error)}`,
        [{ text: "Cancel" }, { text: "Retry", onPress: () => void initSDK(preferredAstId) }]
      );
      return false;
    }
  };

  const getReportListWrapper = useCallback(
    async (fromDate: string, toDate: string) => {
      try {
        return await getReportList(fromDate, toDate);
      } catch (error) {
        console.error("getReportListWrapper error:", error);
        // Wait 2 seconds and retry even on error
        await new Promise((resolve) => setTimeout(resolve, 2000));
        try {
          return await getReportList(fromDate, toDate);
        } catch (error) {
          console.error("getReportListWrapper retry error:", error);
        }
      }
    },
    [getReportList]
  );

  const fetchReportList = useCallback(async () => {
    console.log("fetchReportList, isSetupComplete", isSetupComplete);
    if (!isSetupComplete) return;

    const today = new Date();
    const lastWeek = new Date(today.getTime() - 7 * 24 * 60 * 60 * 1000);

    const fromDate = lastWeek.toISOString().split("T")[0];
    const toDate = today.toISOString().split("T")[0];

    const reportList = await getReportListWrapper(fromDate, toDate);
    setReportList(reportList ?? []);
  }, [isSetupComplete, getReportListWrapper]);

  const checkPermissionAndStartTracking = async () => {
    if (isSetupInProgress) {
      console.log(
        "🐤 Setup is in progress. Please try again after completion."
      );
      Alert.alert(
        "Notice",
        "Setup is in progress. Please try again after completion."
      );
      return;
    }

    await startTrackingWrapper();
  };

  return {
    startTracking: startTrackingWrapper,
    stopTracking: stopTrackingWrapper,
    initSDK,
    isSetupComplete,
    tryStopTracking,
    getReport,
    getReportList: getReportListWrapper,
    getAverageReport,
    reportList,
    fetchReportList,
    trackingStartTime,
    astId,
    checkPermissionAndStartTracking,
    isTracking,
    analysisResult,
    sessionId,
    error,
    didClose,
    log,
    userId: astId,
    isODAEnabled,
    isAnalyzing,
    requestAnalysis,
    enableLog,
    isTrackingPaused,
    isSetupInProgress,
  };
};

// Export store for direct access
export { useTrackingStore };
