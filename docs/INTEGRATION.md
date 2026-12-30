# React Native Asleep Integration Guide

[English](./INTEGRATION.md) | [한국어](./INTEGRATION.ko.md)

This guide covers production integration of `react-native-asleep` in React Native and Expo apps. It expands on the [README](../README.md) with restoration, lifecycle ownership, platform differences, recovery, analysis, reports, and release verification.

The examples use service-based sleep tracking through `initAsleepConfig()`. ODA (On-Device Analysis) is outside this guide: `setup()` configures a new ODA session and cannot run while a restored session is tracking.

## Integration flow

Await `startTracking()` for native creation (Android `onStart`, iOS `didCreate`). The UI can show tracking while the request is pending. Handle microphone denial, start failures and a 60-second confirmation timeout. A stop requested while starting waits for creation.

Await `stopTracking()` before clearing recovery metadata. A bridge acknowledgement does not complete the action. It waits for a close event, rejects on terminal failure and times out after 60 seconds without confirmation. A negative liveness probe yields `TRACKING_INACTIVE` and clears active state without asserting a successful close. A failed or inconclusive probe yields `STOP_TRACKING_FAILED`. A stop during startup can also wait up to 60 seconds for that start before issuing stop. Allow up to two additional seconds for the final liveness probe.

```mermaid
flowchart LR
    A["App starts"] --> B["Mount useAsleep or initialize listeners"]
    B --> C["checkAndRestoreTracking()"]
    C --> D["Configure idle SDK or restore known Android owner"]
    D --> E["checkBatteryOptimization()"]
    E --> F{"Recording active?"}
    F -- "Yes" --> G["Render restored SDK state"]
    F -- "No" --> H["User starts tracking"]
    H --> I["Check and request permission"]
    I --> J["Recheck Android battery exemption"]
    J --> K["startTracking()"]
    G --> L["Observe state and events"]
    K --> L
    L --> M["stopTracking()"]
    M --> N["Fetch report when ready"]
```

Three rules prevent most integration failures:

1. Check for surviving tracking before configuration. These instructions require 2.1.1 or later. In 2.1.0, initializing after Android process loss may close a live session.
2. Request runtime permissions only from a user action. `startTracking()` checks permissions but does not request them.
3. Treat the SDK state as native facts. Keep product workflow, persistence, timers, retries, UI, and analytics in the app.

## 1. Installation and native configuration

Follow the [README installation instructions](../README.md#installation) and [native configuration](../README.md#native-configuration).

Because the package contains native modules:

- rebuild the development or store binary after installation or a version change;
- do not validate it with Expo Go;
- do not expect an OTA update alone to install a new native SDK.

The app must provide iOS microphone usage text and the audio background mode. Android permissions and the foreground service come from the library manifest.

## 2. Own the listener lifecycle

### React applications

Mount `useAsleep()` in the integration owner that coordinates app-wide sleep tracking. The hook attaches native listeners on mount and releases them on unmount.

The listener bridge is ref-counted, so additional components may also use the hook without creating competing SDK stores. Keeping one app-level integration hook is still useful because it gives product workflow a single owner.

Importing `react-native-asleep` is side-effect-free; it does not attach listeners.

### Non-React code

Call `Asleep.initialize()` before relying on state or native events where no mounted hook owns the bridge. Always call the returned cleanup function.

```ts
import { Asleep } from "react-native-asleep";

const releaseListeners = Asleep.initialize();

const unsubscribe = Asleep.subscribe((state) => {
  console.log(state.status);
});

const removeAnalysisListener = Asleep.addEventListener(
  "onAnalysisResult",
  () => {
    console.log("Analysis received");
  },
);

// When the owner is disposed:
removeAnalysisListener();
unsubscribe();
releaseListeners();
```

`Asleep.initialize()` is also ref-counted, so it can coexist with mounted `useAsleep()` hooks.

## 3. Restore, then configure

Run this sequence from the app-level integration owner. On account or environment changes, reset readiness, serialize initialization and discard stale completions as in the [README](../README.md). A rejected owner switch blocks report reads and session deletion until the correct owner is configured again.

```tsx
import { useCallback } from "react";
import { Platform } from "react-native";
import { useAsleep } from "react-native-asleep";

export function useSleepTrackingBootstrap(stableUserId?: string) {
  const asleep = useAsleep();

  const initialize = useCallback(async () => {
    const restoration = await asleep.checkAndRestoreTracking();

    const config = {
      apiKey: "YOUR_API_KEY",
      userId: stableUserId,
    };

    if (!restoration.hasActiveSession || (Platform.OS === "android" && stableUserId)) {
      await asleep.initAsleepConfig(config);
    }

    const battery = await asleep.checkBatteryOptimization();

    return {
      hasActiveSession: restoration.hasActiveSession,
      battery,
    };
  }, [
    asleep.checkAndRestoreTracking,
    asleep.initAsleepConfig,
    asleep.checkBatteryOptimization,
    stableUserId,
  ]);

  return { ...asleep, initialize };
}
```

### Why this order is required

- `checkAndRestoreTracking()` reports recorder liveness. It reconnects the Android listener. On iOS only a JS reload within the same process can retain the manager. Do not reinitialize while it is active.
- With an active Android recorder, pass the saved SDK user ID and the original credentials for this account and environment. The native bridge restores the saved configuration without a new join. An unknown owner or a mismatch must never trigger a retry with a new identity.
- Await `initAsleepConfig()` to confirm the idle user join or Android restore. Restoration does not emit `onUserJoined`.
- A concurrent initialization rejects with `OPERATION_IN_PROGRESS`. Wait for any start or stop to finish before configuration.
- `checkBatteryOptimization()` marks the required prerequisite as checked. On iOS it resolves with `{ exempted: true, platform: "ios" }`.
- `startTracking()` rejects with `MISSING_PREREQUISITE` if restoration or the battery check has not run.

Serialize restoration and configuration. Keep Stop available if configuration fails or was deferred. Configure again after close before starting another session.

If initialization fails, keep new starts disabled and offer an app-owned retry.

Do not commit the API key to source control. Load it through the secret or configuration mechanism used by the app's build environment.

Token authentication uses the same actions: pass `{ appId, appSecret }` instead of `{ apiKey }` to `setup()` or `initAsleepConfig()`. The two forms are mutually exclusive (`AsleepCredentials`); neither, both, an incomplete pair, or an empty value rejects with `INVALID_ARGUMENT` before the native call. Android 3.3.3 can restore saved token-mode configuration with the original credentials. Treat `appSecret` with the same secret handling as the API key.

### Stable user identity

Persist the issued SDK `userId` per account and environment even when the first call omits it. The SDK exposes the current native `userId`, but account mapping and guest-to-member policy belong to the app.

Do not reconfigure a live session with a different product identity. Define any identity migration policy outside the SDK.

### User metadata

`saveUserMetadata(metadata)` and `fetchUserMetadata()` read and write optional profile data (birth date, gender, height, weight) on the configured user. Call them only after the most recent `initAsleepConfig()` has resolved. Earlier calls, calls while a re-init is in progress, and calls after a failed re-init reject with `MISSING_PREREQUISITE`; the previous user's config is never reused. `setup()` also invalidates it, so call `initAsleepConfig()` again after `setup()`.

```ts
await asleep.saveUserMetadata({ birthYear: 1990, birthMonth: 5, birthDay: 17, gender: "female" });
const metadata = await asleep.fetchUserMetadata(); // null when nothing was saved
```

The wrapper validates the native ranges before any bridge call and rejects with `INVALID_ARGUMENT`; see the README for the ranges. The server can still reject a value (for example a future `birthYear`) with `INVALID_ARGUMENT` and `sdkCode` 27400. Other failures arrive as `SAVE_USER_METADATA_FAILED` (`sdkCode` 27000) or `FETCH_USER_METADATA_FAILED` (`sdkCode` 27100). Both native SDKs truncate `height` and `weight` to one decimal place, so a fetched value can differ from the saved input. Whether and when to collect this data, consent, and editing UI are app-owned.

### Device registration

Hardware products register the device with Asleep by passing `productInfo` to `setup()` (`POST customer/v1/products`); `initAsleepConfig()` does not accept it. Register before `startTracking()`: only sessions created after a successful registration are bound to the product. Behavior below is as of iOS SDK 3.3.3 and Android SDK 3.3.1.

```ts
await asleep.setup({
  appId: "YOUR_APP_ID",
  appSecret: "YOUR_APP_SECRET",
  productInfo: { model: "YOUR_PRODUCT_MODEL", identifierType: "mac_address", identifierValue: deviceMacAddress },
});
```

| Field | Rule |
|---|---|
| `model` | 1-100 characters, not blank |
| `identifierType` | `"serial"` or `"mac_address"` |
| `identifierValue` | 1-255 characters, not blank |

Values are sent untrimmed. Invalid values and unknown fields reject with `INVALID_ARGUMENT` before any native call; without `productInfo`, `setup()` behaves as before and nothing is registered.

- **Idempotent per identifier.** The same `identifierType` and `identifierValue` return the existing product credential. A device that already holds a credential for the same credentials owner and the same `productInfo` makes no network call, so passing the same value on every launch is safe.
- **The first `model` wins.** The server keeps the model of the first registration for an identifier; the SDK cannot change it.
- **A new identifier is a new product.** It may be billable. Use real device identifiers and never send placeholder or test values with production credentials.
- **Changing credentials re-registers.** A different `apiKey` or `appId` drops the stored credential, and the next `setup()` with `productInfo` registers again.
- **Registration blocks setup.** On failure the whole `setup()` fails with code `SETUP_FAILED` and no `onSetupDidComplete`, and the native SDK is reset so `setup()` can be called again:

| `error.sdkCode` | Meaning | Suggested handling |
|---|---|---|
| 13400 | Rejected: a 4xx other than 429, or failed input checks | Do not retry unchanged; fix the input or the contract |
| 13000 | Network failure, 5xx, 429, or an unreadable response. The SDK already retried network failures, 5xx and 429 after 2, 4 and 8 seconds | Retry later with a bounded policy |

Offline, a 13000 failure can take about 1.5-3 minutes to arrive; keep tracking controls disabled until setup finishes.

On Android, five minutes without setup progress or completion rejects the promise. Download progress restarts this timer. The native operation may continue. A late success can still emit `onSetupDidComplete` if no newer setup, initialization or start has superseded it.

`setup()` resolves after registration and setup complete, and rejects with the failure. `isSetupComplete` stays `false` until then. Do not start tracking after a failed `setup()`: a previous registration remains stored, so the session could be recorded with the previous device. `onSetupDidComplete` and `onSetupDidFail` still arrive for apps that already listen for them.

## 4. Check prerequisites and start

Permission prompts must originate from a user-driven interaction:

```ts
async function startSleepTracking() {
  if (!(await asleep.hasRequiredPermissions())) {
    const granted = await asleep.requestRequiredPermissions();
    if (!granted) return { status: "permissionDenied" as const };
  }

  const battery = await asleep.checkBatteryOptimization();
  if (!battery.exempted) {
    await asleep.requestBatteryOptimizationExemption();
    return { status: "batterySettingsOpened" as const };
  }

  await asleep.startTracking({
    android: {
      notification: {
        title: "Sleep tracking",
        text: "Sleep analysis is running.",
      },
    },
  });

  return { status: "started" as const };
}

async function handleTrackingPress() {
  const shouldStop =
    asleep.isTracking || (asleep.error?.category === "recordingDead" && !asleep.didClose);

  if (shouldStop) {
    await asleep.stopTracking();
    return { status: "stopped" as const };
  }

  return startSleepTracking();
}
```

When Android opens battery settings, the result only means the settings flow was requested. Recheck `checkBatteryOptimization()` after the app returns and let the user retry. `startTracking()` performs its own Android exemption check and throws `BATTERY_NOT_EXEMPTED` if the device is still not exempted.

Use the same `shouldStop` predicate for the primary button label and action. In the `recordingDead` state, `isTracking` is `false` but the native session is still open, so the app must stop that session instead of starting another one. Until it closes, `error` keeps the `recordingDead` value and `startTracking()` rejects with `INVALID_STATE`.

On Android 13 and later, `requestRequiredPermissions()` also requests notification permission for foreground-service visibility. Its boolean result reflects microphone-side permissions, matching `hasRequiredPermissions()`; notification denial alone does not prevent tracking.

The app owns permission-denied screens, settings guidance, retry buttons, and analytics. The library never renders UI.

## 5. Separate SDK state from app state

| SDK-owned native facts | App-owned product state |
|---|---|
| `status`, `isTracking`, `isTrackingPaused` | Bootstrap or screen readiness |
| `isRecoveryRequired`, `error` | Permission education and retry UI |
| `sessionId`, `userId` | Persisted identity mapping |
| `analysisResult`, `isAnalyzing` | Wall-clock tracking start time and duration |
| `didClose`, `isSetupComplete`, `isODAEnabled` | Alarm, widget, Live Activity, cloud sync |
| Native event and action transitions | Business retry policy and observability severity |

`status` is the lifecycle source:

| `status` | Meaning |
|---|---|
| `idle` | No projected live tracking session |
| `tracking` | Tracking is active |
| `paused` | The live native session is interrupted |
| `recoveryRequired` | The live iOS session resumes after the user opens the app |

`isTracking` is derived from `status` and is `true` for `tracking`, `paused`, and `recoveryRequired`. Do not store a competing app boolean for the same fact.

The SDK does not expose wall-clock tracking duration. Store a start timestamp in the app and compute `now - startedAt`; do not count timer ticks because background suspension makes them inaccurate.

## 6. Platform behavior

| Concern | Android | iOS |
|---|---|---|
| Background operation | Foreground service with a persistent notification | Audio background mode |
| Cold restoration | `checkAndRestoreTracking()` reconnects the live service | Only a JS reload can retain the native manager |
| Battery prerequisite | Exemption is required and checked again by `startTracking()` | Check resolves as exempted |
| Runtime permissions | Microphone; notification is also requested on API 33+ | Microphone |
| Interruption recovery | `resumeTracking()` is unsupported | Automatic; a background failure needs the app in the foreground |
| `requestAnalysis()` promise | Full analysis payload | `{ status: "requested", timestamp }` acknowledgement |
| Reactive analysis | `onAnalysisResult`, normalized to camelCase | `onAnalysisResult` |

### Android foreground behavior

Pass notification text to `startTracking()` rather than configuring a separate notification API. The notification is part of the long-running recording service.

Test cold restoration by starting tracking, terminating the app process without ending the native session, reopening the app, and verifying that `checkAndRestoreTracking()` reconnects before configuration continues.

### iOS interruption recovery

A phone call, audio-session conflict, or failed background activation can interrupt recording. The iOS SDK resumes by itself when the interruption ends.

`isRecoveryRequired` means iOS refused to restart the microphone in the background. Notify the user, for example with a local notification, to open the app. The SDK resumes recording when the app returns to the foreground. The native SDK documentation [recommends not calling `resumeTracking()` yourself](https://docs-en.asleep.ai/docs/ios-sleep-tracking-manager).

The status stays `"recoveryRequired"` until a later successful upload changes it back to `"tracking"`. Returning to the foreground alone does not prove that recording recovered.

`resumeTracking()` is iOS-only and throws `UNSUPPORTED_PLATFORM` on Android.

## 7. Handle structured errors

All actions and queries reject with `AsleepError`. Do not use `null`, an empty array, or parsed message text as a generic error channel.

```ts
import { AsleepError } from "react-native-asleep";

try {
  await asleep.startTracking();
} catch (cause: unknown) {
  if (!(cause instanceof AsleepError)) throw cause;

  console.log({
    code: cause.code,
    category: cause.category,
    sdkCode: cause.sdkCode,
  });
}
```

Tracking-runtime failures carry an objective recovery classification:

| `error.category` | Native state | Required integration behavior |
|---|---|---|
| `terminal` | Tracking is ending or has ended | Check `isTracking` and `didClose` before cleanup. Call `initAsleepConfig()` again before a new session |
| `recordingDead` | The recorder stopped, but the native session remains open | Call `stopTracking()` to close it, then start a new session |
| `recoveryRequired` | The iOS session remains live | Ask the user to open the app and wait for a successful upload |
| `transient` | The session survived | Keep tracking and observe later state/events. `sdkCode` 11005 means the microphone reads silence; the SDK clears it when sound returns |
| `unknown` | Not safely classified | Record the error code and check tracking health |

Only tracking-runtime failures are guaranteed to have `category`; precondition, setup, permission, report, and other action errors may leave it undefined. Use the stable `code` for action-specific behavior.

When `isTracking` becomes `false`, check the failure category. Call `stopTracking()` for `recordingDead` because the native session remains open. Avoid issuing another stop for a terminal failure.

Handle these `terminal` errors separately:

- **Android and iOS `sdkCode` 24000-24500:** the close request failed. Recording has ended, but `didClose` stays `false` because the server did not confirm the close. Keep the session ID and recovery data.
- **iOS `sdkCode` 11008 while tracking:** storage ran out. `isTracking` stays `true` until the SDK closes the session and `didClose` becomes `true`. The recording up to that point is kept. Ask the user to free storage.

After stopping a restored recording, save its session ID under the verified owner before deferred initialization. If the SDK cannot verify the previous owner and environment, it clears the old session snapshot when initializing.

Log only `code`, `category`, and `sdkCode`. Raw errors, messages, `caseName`, and `cause` can contain session data.

## 8. Stop tracking and read reports

`stopTracking()` closes the active session and marks the public state closed. The final `sessionId` may also arrive through the native close event. Product cleanup—alarms, app timers, cloud state, and navigation—belongs to the app and should occur only after the SDK stop succeeds or a terminal event proves the session is gone.

To analyze only part of the recording, pass `stopTracking({ analysisRange: { start, end } })`. The wrapper rejects `INVALID_ARGUMENT` before any native call unless both bounds are valid `Date` objects and `start` is at least one whole second before `end`; the native SDKs would otherwise drop the range and report the failure only after the stop promise resolved. The rest of the stop flow and state handling are identical to a plain stop. A range that passes this check can still be ignored by the server, which then analyzes the full session without notifying the app. Keep the range inside the measured session: a range that starts before the native session start was verified on devices to produce no analyzed data (`missing_data_ratio` 1.0) and later `reanalyze()` then fails with 30410, so do not use an app-side timestamp taken before `startTracking()` resolved. Which window to send (for example, from an in-bed time the user confirmed) is app policy.

Report generation may lag behind session close. The wrapper produces `REPORT_NOT_FOUND` when native code resolves without a report payload, but platform SDK failures arrive with `code` `REPORT_ERROR` and the documented native code in `sdkCode`. Do not blanket-retry every report failure. Branch on `sdkCode` using the [iOS](https://docs-en.asleep.ai/docs/ios-error-codes) and [Android](https://docs-en.asleep.ai/docs/android-error-codes) tables, and choose retry behavior only for error cases the app has explicitly verified; keep network, authentication, and other failures visible.

Report APIs:

| Action | Result |
|---|---|
| `getReport(sessionId)` | One `AsleepReport`; may throw `REPORT_NOT_FOUND` when native resolves no payload |
| `getReportList(fromDate, toDate)` | `AsleepSession[]`; an empty array is a valid result |
| `getAverageReport(fromDate, toDate)` | `AsleepAverageReport`; may throw `REPORT_NOT_FOUND` when native resolves no payload |
| `deleteSession(sessionId)` | Deletes a session or throws |
| `reanalyze(sessionId, options?)` | Resolves when the server accepted a reanalysis request; poll `getReport()` for the result |

`getReportList()` currently returns at most 100 sessions and has no public pagination API. Pass dates as `YYYY-MM-DD`.

### Reanalysis

`reanalyze(sessionId)` re-runs server analysis for a closed session; `reanalyze(sessionId, { analysisRange: { start, end } })` restricts it to a window. The promise resolves when the server accepts the request, not when analysis is done. Poll `getReport(sessionId)` until `report.session.state` is `"COMPLETE"`; interval, timeout, and user messaging are app policy.

**Reanalyzing without a range replaces any earlier range on the server**, including one set through `stopTracking({ analysisRange })`: the whole session is analyzed and that result overwrites the trimmed one. To keep a window, pass it again.

Branch on `error.sdkCode` (code `REANALYZE_FAILED`):

| `sdkCode` | Meaning | Suggested handling |
|---|---|---|
| 30409 | A reanalysis is already in progress | Poll `getReport()` instead; if retrying, cap attempts with backoff, never loop unboundedly |
| 30422 | The session is still being tracked | Stop tracking first |
| 30404 / 30410 | Session not found / data retention expired | Do not retry |
| 30400 | Server rejected the range | Fix the input |
| 30401 / 30403 | Unauthorized / not allowed for this customer | Do not retry; check credentials and contract |
| 30000 / 30500 | Network or server failure | Retry with a bounded policy |

Input checks (empty `sessionId`, invalid range) reject with `INVALID_ARGUMENT` before any native call, and calls before the most recent `initAsleepConfig()` has resolved, while a re-init is in progress, or after it failed reject with `MISSING_PREREQUISITE`.

## 9. Consume analysis consistently

`requestAnalysis()` has different promise results:

- Android resolves with the analysis payload and also emits `onAnalysisResult`.
- iOS resolves with `{ status: "requested", timestamp }`; the result arrives later through `onAnalysisResult`.

For cross-platform UI, read `analysisResult` and `isAnalyzing` from `useAsleep()` or subscribe to `onAnalysisResult`. The event transition is the only writer of reactive `analysisResult`, preventing an Android promise and event from updating state twice.

```tsx
import { useAsleep } from "react-native-asleep";

export function useLiveSleepAnalysis() {
  const { analysisResult, isAnalyzing, requestAnalysis } = useAsleep();

  async function refresh() {
    await requestAnalysis();
    // Read `analysisResult`; the promise is not the cross-platform result.
  }

  return { analysisResult, isAnalyzing, refresh };
}
```

Android snake_case event payloads are normalized to camelCase before they reach `analysisResult`. Starting a new session clears `analysisResult`, and a late result from an earlier session is ignored.

## 10. Keep optional product features outside the SDK

These concerns are intentionally app-owned:

- account authentication and cloud synchronization;
- alarms, widgets, Live Activities, and notifications unrelated to the Android tracking service;
- report-derived labels, timeline slots, and product metrics;
- persistent storage and wall-clock duration;
- permission-denied UI and retry policy;
- analytics and observability.

Integrate them around SDK state and events. Their failure should not silently skip or replace the SDK's required start, stop, restore, or recovery operations.

## Production checklist

- [ ] Install an exact package version and create a new native build.
- [ ] Verify the API key and initialization-failure UI.
- [ ] Test a cold start with no granted permissions.
- [ ] Test microphone denial and a later successful request from a user action.
- [ ] On Android 13+, test both notification grant and denial.
- [ ] Verify the Android foreground-service notification.
- [ ] Verify battery exemption, settings return, and the second check.
- [ ] On Android, start tracking, kill the JavaScript app process, reopen it, and restore the live session.
- [ ] Confirm Android restoration performs no fresh join, preserves the same session and receives later uploads. Verify Stop remains reachable if identity verification fails.
- [ ] Keep tracking through background and foreground transitions.
- [ ] On iOS, trigger an audio interruption and verify foreground recovery through a later upload.
- [ ] Verify each handled error category against its documented action.
- [ ] Verify `recordingDead` closes the remaining native session before restart.
- [ ] Verify a terminal failure does not wait for or synthesize a second close event. The exception is iOS 11008 while tracking, which is followed by a close.
- [ ] Stop tracking and verify the app distinguishes a pending report from network, authentication, and other failures on both platforms.
- [ ] Verify analysis UI from `analysisResult` on both platforms.
- [ ] Run a full-night-length session on representative physical iOS and Android devices.

Simulator audio behavior and warm-path testing alone are not sufficient release evidence.

## References

- [SDK README](../README.md)
- [Example app](https://github.com/asleep-ai/asleep-sdk-react-native/tree/main/example)
- [Asleep developer documentation](https://docs.asleep.ai)
- [GitHub issues](https://github.com/asleep-ai/asleep-sdk-react-native/issues)
