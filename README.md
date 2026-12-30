# react-native-asleep

[English](./README.md) | [한국어](./README.ko.md)

Sleep tracking for React Native and Expo apps, powered by Asleep's AI technology. The SDK uses the device microphone, requires no wearable, and exposes one React hook plus typed data models for iOS and Android.

> This SDK is under active development. v2 has a deliberately small public surface. Pin exact versions and review the [changelog](./CHANGELOG.md) before upgrading.

## What is included

- Microphone-based sleep tracking and Android service restoration
- Sleep reports, session lists, average reports, and in-progress analysis
- A shared state model across iOS and Android
- Structured `AsleepError` values with recovery categories
- `useAsleep()` for React and a small `Asleep` API for non-React code

## Requirements

| Component | Minimum |
|---|---|
| React Native | 0.74 |
| React | 18.2 |
| iOS deployment target | 15.0 |
| Android `minSdkVersion` | 24 |

The example app is currently verified with React Native 0.79.2, Expo 53, React 19.0.0, and Android compile/target SDK 34.

Bundled native SDK versions. The React Native package follows its own semver; its version number does not mirror the native SDKs.

| react-native-asleep | iOS SDK | Android SDK |
|---|---|---|
| 2.1.2 | 3.3.3 | 3.3.3 |
| 2.1.1 | 3.3.3 | 3.3.3 |
| 2.1.0 | 3.3.3 | 3.3.1 |
| 2.0.0 | 3.3.2 | 3.3.1 |
| 1.0.17 – 1.2.0 | 3.2.0 | 3.2.1 |
| 1.0.15 | 3.2.0 | 3.2.0 |
| 1.0.14 | 3.1.8 | 3.1.5 |
| 1.0.13 | 3.1.6 | 3.1.4 |

Version 2.1.1 no longer adds `SYSTEM_ALERT_WINDOW` and `USE_FULL_SCREEN_INTENT` to your Android manifest, because sleep tracking does not use them. If your app uses either one, for example for an alarm screen, declare it in your own manifest.

The Android 3.3.3 update in 2.1.1 restores callback delivery and authentication after process loss. It migrates the SDK database to a dedicated filename. Test an in-place upgrade as well as a fresh install.

1.2.0 already contained the breaking v2 API; 2.0.0 is the semver-correct release of that API.

## Installation

### Expo projects

```bash
expo install react-native-asleep
```

This package contains native modules, so create a new development or store build after installing or upgrading it. It does not run in Expo Go and cannot be upgraded through an OTA update alone.

### Bare React Native projects

This library uses the Expo Modules API. Install Expo modules once if the app does not already use them:

```bash
npx install-expo-modules@latest
npm install react-native-asleep
```

Then install iOS pods:

```bash
cd ios
bundle install
bundle exec pod install
```

Android needs no additional linking step.

#### Static frameworks

The iOS pod is a static framework. Do not add `use_frameworks!` only for this package. If the app already requires it, use static linkage:

```ruby
use_frameworks! :linkage => :static
```

Dynamic linkage is known to break Expo SDK 55 builds; see [expo/expo#44487](https://github.com/expo/expo/issues/44487) and [expo/expo#41556](https://github.com/expo/expo/issues/41556).

#### Monorepos and workspaces

If `react-native-asleep` is hoisted to a parent `node_modules`, configure Expo autolinking in the app's `package.json`:

```json
{
  "expo": {
    "autolinking": {
      "nativeModulesDir": ".."
    }
  }
}
```

## Native configuration

Create an API key in the [Asleep Dashboard](https://dashboard.asleep.ai).

### iOS

Your app must declare microphone usage and background audio.

For Expo projects:

```json
{
  "expo": {
    "ios": {
      "infoPlist": {
        "NSMicrophoneUsageDescription": "This app uses the microphone for sleep tracking.",
        "UIBackgroundModes": ["audio"]
      }
    }
  }
}
```

For bare React Native projects, add the equivalent entries to the app's `Info.plist`:

```xml
<key>NSMicrophoneUsageDescription</key>
<string>This app uses the microphone for sleep tracking.</string>
<key>UIBackgroundModes</key>
<array>
  <string>audio</string>
</array>
```

### Android

The library declares its required permissions and foreground service in its manifest. The manifest merger adds them to the app, so do not duplicate them only for this SDK.

Android SDK 3.3.2 also declares `ACCESS_NETWORK_STATE` for network-type logging. It is merged from the native SDK and granted at install time, with no runtime permission prompt.

`RECORD_AUDIO` is required at runtime. On Android 13 and later, `requestRequiredPermissions()` also requests `POST_NOTIFICATIONS` so the foreground-service notification can remain visible, but notification denial does not make its return value `false`.

## Quick Start

Await `startTracking()` for native creation (Android `onStart`, iOS `didCreate`). The UI can show tracking while the request is pending. Handle microphone denial, start failures and a 60-second confirmation timeout. A stop requested while starting waits for creation.

The required startup order is:

```text
check for surviving tracking
→ configure when idle or restore a known Android owner
→ check battery optimization
→ request permissions from a user action
→ start tracking only when idle
```

This example targets 2.1.1 or later. Supply the stored SDK user ID for the current account and environment. When Android reconnects, the bridge restores the matching saved configuration without a new join. If the owner is unknown, keep Stop available and defer configuration. On iOS, leave a surviving recording alone. **Do not apply the Android restore sequence to 2.1.0**: a fresh join can close the live session.

Pass an app-owned `accountKey` that distinguishes accounts and environments, including users without a stored SDK ID. Changing it disables Start until the new initialization finishes.

```tsx
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button, Platform, Text, View } from "react-native";
import { AsleepError, useAsleep } from "react-native-asleep";

export function SleepTracker({ accountKey, userId }: { accountKey: string; userId?: string }) {
  const asleep = useAsleep();
  const owner = useMemo(() => ({ accountKey, userId }), [accountKey, userId]);
  const current = useRef<typeof owner | null>(null);
  const pending = useRef(Promise.resolve());
  const [readyFor, setReadyFor] = useState<typeof owner | null>(null);
  const isReady = readyFor === owner;
  const [bootstrapMessage, setBootstrapMessage] = useState<string | null>(null);

  const shouldStop =
    asleep.isTracking || (asleep.error?.category === "recordingDead" && !asleep.didClose);

  const [deferred, setDeferred] = useState(false);
  const [retry, setRetry] = useState(0);

  useLayoutEffect(() => {
    current.current = owner;
    setBootstrapMessage(null);
    return () => { current.current = null; };
  }, [owner]);

  const waitForClose = deferred && shouldStop;
  useEffect(() => {
    if (waitForClose || isReady) return;
    let cancelled = false;
    async function bootstrap() {
      if (cancelled || current.current !== owner) return;
      const { hasActiveSession } = await asleep.checkAndRestoreTracking();
      if (cancelled || current.current !== owner) return;
      if (hasActiveSession && (Platform.OS === "ios" || !owner.userId)) {
        setDeferred(true);
        return;
      }
      await asleep.initAsleepConfig({ apiKey: "YOUR_API_KEY", userId: owner.userId });
      if (cancelled || current.current !== owner) return;
      await asleep.checkBatteryOptimization();
      if (!cancelled && current.current === owner) setReadyFor(owner);
    }

    pending.current = pending.current.then(bootstrap).catch((cause: unknown) => {
      if (!cancelled && current.current === owner) {
        setBootstrapMessage(cause instanceof AsleepError ? cause.code : "Setup failed");
      }
    });
    return () => { cancelled = true; };
  }, [
    waitForClose,
    isReady,
    retry,
    owner,
    asleep.checkAndRestoreTracking,
    asleep.initAsleepConfig,
    asleep.checkBatteryOptimization,
  ]);

  async function start() {
    try {
      if (!(await asleep.hasRequiredPermissions())) {
        const granted = await asleep.requestRequiredPermissions();
        if (!granted) return;
      }

      const battery = await asleep.checkBatteryOptimization();
      if (!battery.exempted) {
        await asleep.requestBatteryOptimizationExemption();
        return; // Check again after the user returns from Android settings.
      }

      if (current.current !== owner || !isReady) return;
      await asleep.startTracking({
        android: {
          notification: {
            title: "Sleep tracking",
            text: "Sleep analysis is running.",
          },
        },
      });
    } catch (cause: unknown) {
      if (!(cause instanceof AsleepError)) throw cause;
      // The same AsleepError is also available reactively as asleep.error.
    }
  }

  async function stop() {
    try {
      await asleep.stopTracking();
    } catch (cause: unknown) {
      if (!(cause instanceof AsleepError)) throw cause;
    }
  }

  return (
    <View>
      <Text>Status: {asleep.status}</Text>
      {bootstrapMessage ? <Text>{bootstrapMessage}</Text> : null}
      {bootstrapMessage && !shouldStop ? (
        <Button
          title="Retry setup"
          onPress={() => {
            setBootstrapMessage(null);
            setRetry((value) => value + 1);
          }}
        />
      ) : null}
      {asleep.error ? <Text>{asleep.error.message}</Text> : null}
      <Button
        title={shouldStop ? "Stop tracking" : "Start tracking"}
        disabled={!isReady && !shouldStop}
        onPress={shouldStop ? stop : start}
      />
    </View>
  );
}
```

Call `requestRequiredPermissions()` from a user-driven interaction. `startTracking()` checks permission but never opens a permission dialog. On Android, return from the battery settings screen and call `checkBatteryOptimization()` again before retrying.

Persist any newly issued `userId` for the account. Await `initAsleepConfig()` rather than the join event because restoration can resolve without emitting it. If initialization was deferred, run it after close before starting again. A concurrent init rejects with `OPERATION_IN_PROGRESS`.

`stopTracking()` now waits for the native close event. A terminal failure or a missing confirmation after 60 seconds rejects the call. Retain recovery information and check native state before retrying. `TRACKING_INACTIVE` means the recorder is gone without proof of a successful close. Allow an additional 60 seconds for a pending start and up to two seconds for a final liveness probe.

On Android and iOS, a close failure (24xxx) ends recording but leaves `didClose` false. Keep the session ID and recovery data until closure is confirmed. After a rejected owner switch, report reads and session deletion are blocked until the correct owner is configured again.

After stopping a restored recording, save its session ID under the verified owner before deferred initialization. If the SDK cannot verify the previous owner and environment, it clears the old session snapshot when initializing.

The `recordingDead` category is another deliberate exception: `isTracking` is `false`, but the native session remains open, so the action must still call `stopTracking()` before starting a new session. Until the session closes, `error` keeps this value and `startTracking()` rejects with `INVALID_STATE`.

For ODA (On-Device Analysis), `setup()` is the configuration entry point for a new ODA session. This Quick Start documents service mode; `setup()` cannot run while a restored session is tracking.

## Core API

```ts
import {
  Asleep,
  AsleepError,
  useAsleep,
  type AsleepReport,
  type AsleepSession,
  type TrackingStatus,
} from "react-native-asleep";
```

### Credentials

`setup()` and `initAsleepConfig()` accept exactly one credential form, typed as `AsleepCredentials`:

```ts
const asleep = useAsleep();

await asleep.initAsleepConfig({ apiKey: "YOUR_API_KEY", userId });
// or token authentication
await asleep.initAsleepConfig({ appId: "YOUR_APP_ID", appSecret: "YOUR_APP_SECRET", userId });
```

Mixing `apiKey` with `appId`/`appSecret` is a type error. At runtime, passing neither form, both forms, an incomplete pair, or an empty string rejects with `AsleepError` code `INVALID_ARGUMENT` before any native call. Keep the secret out of source control like the API key.

### Device registration

`setup()` can register the hardware product the app runs on with Asleep (`POST customer/v1/products`). Pass `productInfo` with either credential form:

```ts
import type { AsleepProductInfo } from "react-native-asleep";

const productInfo: AsleepProductInfo = {
  model: "YOUR_PRODUCT_MODEL",
  identifierType: "serial", // or "mac_address"
  identifierValue: deviceSerialNumber,
};
await asleep.setup({ apiKey: "YOUR_API_KEY", productInfo });
```

Behavior as of iOS SDK 3.3.3 and Android SDK 3.3.1:

- Only `setup()` accepts `productInfo`; `initAsleepConfig()` does not. Sessions created after a successful registration are bound to the product, so register before `startTracking()`. Omitting `productInfo` skips registration and keeps the previous `setup()` behavior.
- `model` is 1-100 characters and `identifierValue` 1-255 characters; neither may be blank, and values are sent untrimmed. `identifierType` is `"serial"` or `"mac_address"`. Invalid or unknown fields reject with `INVALID_ARGUMENT` before any native call.
- Registration is idempotent per identifier: the same `identifierType` and `identifierValue` return the existing product credential, and a device that already holds a credential for the same credentials owner and the same `productInfo` makes no network call. The server keeps the first `model` registered for an identifier; it cannot be changed through the SDK.
- A different identifier creates a new product on the server, which may be billable. Use the device's real serial number or MAC address, and never send placeholder or test values with production credentials.
- Changing the `apiKey` or `appId` drops the stored credential, and the next `setup()` with `productInfo` registers again.
- Registration blocks `setup()`. A failure fails the whole setup with code `SETUP_FAILED` and `error.sdkCode` 13400 (rejected: a 4xx other than 429, or failed input checks; fix the input or the contract) or 13000 (network, 5xx, 429, or an unreadable response; retry later). The SDK retries network failures, 5xx and 429 after 2, 4 and 8 seconds before reporting 13000. Offline, the failure can take about 1.5-3 minutes to arrive. After a failure the native SDK is left unconfigured and `setup()` can be called again.
- `setup()` resolves after registration and setup complete, and rejects when they fail. `isSetupComplete` stays `false` until then. Do not start tracking after a failure: the session could be recorded with the previously registered device. A second `setup()` while one is running rejects with `OPERATION_IN_PROGRESS`.

### `useAsleep()`

The primary React API. It attaches the ref-counted native listeners while mounted and returns state plus actions from the shared SDK store.

Important state:

| Field | Meaning |
|---|---|
| `status` | `"idle"`, `"tracking"`, `"paused"`, or `"recoveryRequired"` |
| `isTracking` | `true` for every status except `"idle"` |
| `isTrackingPaused` | The native session is temporarily interrupted |
| `isRecoveryRequired` | iOS cannot resume recording until the user opens the app |
| `isSetupComplete` | SDK configuration completed |
| `sessionId`, `userId` | Current native identifiers |
| `analysisResult`, `isAnalyzing` | Latest analysis of the current session and request state. A new start clears the previous result |
| `error` | The latest `AsleepError`, or `null` |

Important actions:

| Area | Actions |
|---|---|
| Configuration and restore | `setup`, `initAsleepConfig`, `checkAndRestoreTracking` |
| Prerequisites | `checkBatteryOptimization`, `requestBatteryOptimizationExemption`, `hasRequiredPermissions`, `requestRequiredPermissions` |
| Tracking | `startTracking`, `stopTracking`, `resumeTracking` |
| Reports | `getReport`, `getReportList`, `getAverageReport`, `deleteSession`, `reanalyze` |
| Analysis | `requestAnalysis` |
| User metadata | `saveUserMetadata`, `fetchUserMetadata` |
| Utilities | `addEventListener`, `enableLog`, `clearError` |

### Analysis range at stop

`stopTracking()` accepts an optional window that the server analyzes instead of the whole recording:

```ts
await asleep.stopTracking({
  analysisRange: { start: bedtime, end: new Date() },
});
```

`start` must be at least one whole second before `end`, and both must be valid `Date` objects; otherwise the call rejects with `INVALID_ARGUMENT` before any native call. Without options, the full session is selected. The server may silently ignore a range it does not accept and analyze the full session; the session still closes normally and the app receives no signal that the range was dropped, so verify the result with `getReport()` when the window matters. Keep the range inside the measured session: a range that starts before the native session start was verified on devices to produce a session with no analyzed data (`missing_data_ratio` 1.0, `TOO_MANY_DEFECTS_IN_SLEEP_STAGES`), so derive `start` from a time you know is after tracking began rather than from an earlier app-side timestamp.

### Reanalysis

`reanalyze(sessionId, options?)` asks the server to analyze a closed session again, optionally restricted to `options.analysisRange`:

```ts
await asleep.reanalyze(sessionId, { analysisRange: { start, end } });
// Resolves when the server accepted the request, not when analysis finished.
// Poll getReport(sessionId) until report.session.state is "COMPLETE".
```

> **Reanalyzing without a range replaces any earlier range on the server**, including one passed to `stopTracking({ analysisRange })`. Pass the range again to keep it.

An empty `sessionId` or an invalid range rejects with `INVALID_ARGUMENT` before any native call, and calling before the most recent `initAsleepConfig()` has resolved, while a re-init is in progress, or after it failed rejects with `MISSING_PREREQUISITE`. Server failures reject with code `REANALYZE_FAILED` and keep the SDK code in `error.sdkCode`: 30000 (generic/network), 30400, 30401, 30403, 30404, 30409 (reanalysis already in progress: back off, do not retry unboundedly), 30410 (data retention expired), 30422 (the session is still tracking), 30500.

### User metadata

After `initAsleepConfig()` completes, the app can save optional profile data that the server uses for analysis:

```ts
import type { AsleepUserMetadata } from "react-native-asleep";

const metadata: AsleepUserMetadata = { birthYear: 1990, gender: "female", height: 165.5 };
await asleep.saveUserMetadata(metadata);

const saved = await asleep.fetchUserMetadata(); // AsleepUserMetadata | null
```

Every field is optional and omitted fields are not sent. Out-of-range values reject with `INVALID_ARGUMENT` before any native call: `birthYear` 1900-2100, `birthMonth` 1-12, `birthDay` 1-31 (integers), `height` 1-500 cm, `weight` 1-1000 kg, and `gender` one of `"male"`, `"female"`, `"non_binary"`, `"other"`, `"prefer_not_to_say"`. Call them after the most recent `initAsleepConfig()` has resolved. Calling them before that, while a re-init is in progress, or after it failed rejects with `MISSING_PREREQUISITE`, so a failed re-init never reads or writes the previous user's profile. `setup()` also invalidates the user config: call `initAsleepConfig()` again after it. Native failures keep the SDK code in `error.sdkCode`: 27400 (server validation, code `INVALID_ARGUMENT`), 27000 (`SAVE_USER_METADATA_FAILED`), 27100 (`FETCH_USER_METADATA_FAILED`). `fetchUserMetadata()` resolves `null` when nothing has been saved.

### `Asleep`

Use the imperative escape hatch where React hooks are unavailable:

```ts
import { Asleep } from "react-native-asleep";

const releaseListeners = Asleep.initialize();
const unsubscribe = Asleep.subscribe((state) => {
  console.log(state.status, state.error?.code);
});

console.log(Asleep.getState().status);

unsubscribe();
releaseListeners();
```

`Asleep.initialize()` is ref-counted and must be paired with its returned cleanup function. Importing the package alone does not attach native listeners.

### Errors

Every failed action throws `AsleepError`; the same error is stored in `useAsleep().error` when applicable.

```ts
try {
  await asleep.startTracking();
} catch (cause: unknown) {
  if (cause instanceof AsleepError) {
    console.log(cause.code, cause.category, cause.sdkCode);
  }
}
```

Use `code` for stable machine branching and `message` for display. Runtime tracking failures can also have one of these recovery categories:

| Category | Meaning |
|---|---|
| `terminal` | Check `isTracking` and `didClose` before cleanup. Call `initAsleepConfig()` again before the next start |
| `recordingDead` | Recording stopped but the native session remains open |
| `recoveryRequired` | The iOS session is live and resumes when the app returns to the foreground |
| `transient` | The native session survived the failure |
| `unknown` | The failure is not classified; do not assume it is recoverable |

See the integration guide for the required action for each category.

## Production integration

The README covers installation and the first successful tracking flow. Before shipping, read the [Integration Guide](./docs/INTEGRATION.md) for:

- cold-start restoration and listener ownership
- app-owned versus SDK-owned state
- Android foreground-service and battery behavior
- iOS interruption recovery
- recovery-category handling
- analysis and report timing
- real-device release checks

## Migrating from 1.x

v2 removes the parallel and mutable v1 surfaces:

| 1.x | v2 |
|---|---|
| `error: string \| null` and `errorInfo` | One `AsleepError`; use `message`, `code`, `category`, and `sdkCode` |
| Report failures returned `null` or `[]` | Report APIs throw `AsleepError`; an empty report list remains a valid result |
| Public state setters and raw store | Native events and SDK actions are the only writers |
| `getTrackingDurationMinutes()` | Store a wall-clock start time in the app |
| `requestMicrophonePermission()` | `requestRequiredPermissions()` |
| `startTracking()` requested permission | Check and request permission explicitly before starting |
| Default export, `AsleepSDK`, and `Asleep` class | `useAsleep()` and the named thin `Asleep` escape hatch |
| Required `zustand` dependency | No external state-library dependency |

Android 13 and later still request notification permission, but `requestRequiredPermissions()` now returns the microphone-side result that determines whether tracking can start. Pin the new version, update all imports and error branches, and test cold-start permissions before release.

## Example app

See the [example app on GitHub](https://github.com/asleep-ai/asleep-sdk-react-native/tree/main/example) for a runnable implementation.

## License

See [LICENSE.md](./LICENSE.md).

## Support

- [GitHub Issues](https://github.com/asleep-ai/asleep-sdk-react-native/issues)
- [Asleep Documentation](https://docs.asleep.ai)
- [Asleep Dashboard](https://dashboard.asleep.ai)
