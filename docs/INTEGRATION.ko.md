# react-native-asleep Integration Guide

[English](./INTEGRATION.md) | 한국어

[README로 돌아가기](../README.ko.md)

이 문서는 `react-native-asleep`을 실제 서비스 앱에 연동할 때 필요한 수명 주기, 상태 소유권, 복구, 리포트 처리, 출시 전 검증을 설명합니다. 설치와 첫 측정은 먼저 [README](../README.ko.md)를 참고하세요.

아래 흐름은 `initAsleepConfig()`를 사용하는 서비스 방식의 수면 측정을 기준으로 합니다. 새 ODA(On-Device Analysis) 세션은 `setup()`으로 구성하지만, `setup()`은 활성 tracking 중에는 호출할 수 없으므로 복원 정책을 별도로 설계해야 합니다.

## 1. 전체 수명 주기

아래는 2.1.1 이상 기준입니다. 2.1.0에서는 Android 복원 직후 재초기화가 진행 중인 세션을 닫을 수 있습니다.

```text
앱 시작
→ useAsleep() mount 또는 Asleep.initialize()
→ checkAndRestoreTracking()
→ initAsleepConfig()                    // 대기 상태 또는 Android의 소유자 확인 후 복원
→ checkBatteryOptimization()
→ 사용자 동작에서 권한 요청
→ startTracking()                       // 활성 세션이 없을 때만
→ stopTracking()
→ 리포트 조회
```

각 단계의 역할은 다릅니다.

| 단계 | 역할 |
|---|---|
| `checkAndRestoreTracking()` | Android의 기존 native session 존재 여부를 확인하고 service에 다시 연결 |
| `initAsleepConfig()` | 현재 앱 실행에 인증 정보(API key 또는 `appId`/`appSecret`), `userId`, endpoint 구성을 적용 |
| `checkBatteryOptimization()` | `startTracking()`의 선행 조건을 충족하고 Android 장기 측정 가능 여부를 확인 |
| `requestRequiredPermissions()` | 사용자 동작에서 런타임 권한 요청 |
| `startTracking()` | 새 native session 시작 |

Android 측정이 살아 있으면 같은 계정과 환경에 저장한 SDK 사용자 ID와 기존 인증 정보로 구성을 복원합니다. ID가 없거나 일치하지 않으면 새 가입을 시도하지 말고 종료 기능을 유지하세요.

iOS는 같은 프로세스에서 JS가 다시 로드될 때 측정이 유지될 수 있습니다. 진행 중에는 재초기화하지 마세요.

앱 최상단의 한 곳에서 이 순서를 실행하고, 여러 화면이 각각 초기화를 시작하지 않도록 하세요.

```tsx
import { useCallback } from "react";
import { Platform } from "react-native";
import { useAsleep } from "react-native-asleep";

export function useAsleepBootstrap(apiKey: string, stableUserId?: string) {
  const asleep = useAsleep();

  const initialize = useCallback(async () => {
    const { hasActiveSession } = await asleep.checkAndRestoreTracking();

    const config = {
      apiKey,
      userId: stableUserId,
    };

    if (!hasActiveSession || (Platform.OS === "android" && stableUserId)) {
      await asleep.initAsleepConfig(config);
    }

    const battery = await asleep.checkBatteryOptimization();

    return { hasActiveSession, battery };
  }, [
    apiKey,
    stableUserId,
    asleep.checkAndRestoreTracking,
    asleep.initAsleepConfig,
    asleep.checkBatteryOptimization,
  ]);

  return { ...asleep, initialize };
}
```

초기 가입이나 Android 설정 복원 시 `initAsleepConfig()`의 Promise를 기다리세요. 복원 시에는 가입 이벤트가 발생하지 않습니다. 발급된 사용자 ID를 계정별로 저장하고 재사용하세요.

계정과 환경이 바뀌면 이전 준비 상태를 버리고 초기화를 순서대로 실행하세요. 이전 계정의 비동기 결과는 무시하세요. [README 예제](../README.ko.md)처럼 초기화를 미루거나 실패한 경우에도 측정 종료는 가능해야 합니다. 다른 계정으로 복원하다 실패하면 올바른 계정으로 설정을 복구하기 전까지 리포트 조회와 삭제가 차단됩니다.

API key는 소스에 커밋하지 말고 앱의 배포 환경에 맞는 secret/config 관리 방식을 사용하세요.

토큰 인증도 같은 action을 사용합니다. `setup()`이나 `initAsleepConfig()`에 `{ apiKey }` 대신 `{ appId, appSecret }`을 전달하세요. 두 방식은 서로 배타적이며(`AsleepCredentials`), 둘 다 없거나, 둘 다 있거나, 한쪽만 있는 쌍이거나, 빈 값이면 native 호출 전에 `INVALID_ARGUMENT`로 reject합니다. Android의 복원 service 빠른 경로는 실행 중인 session과 같은 `appId`, `userId`를 인식하므로 토큰 방식에서도 API key와 동일하게 복원됩니다. `appSecret`도 API key와 같은 방식으로 보호하세요. SDK의 `userId`와 앱 계정의 대응 관계, ID 저장 및 변경 정책은 소비 앱이 소유합니다. 활성 session 중에는 다른 `userId`로 다시 초기화하지 마세요.

### 기기 등록

하드웨어 제품은 `setup()`에 `productInfo`를 전달해 기기를 Asleep에 등록합니다(`POST customer/v1/products`). `initAsleepConfig()`는 `productInfo`를 받지 않습니다. 등록이 성공한 뒤 생성된 session만 제품에 연결되므로 `startTracking()` 전에 등록하세요. 아래 동작은 iOS SDK 3.3.3, Android SDK 3.3.1 기준입니다.

```ts
await asleep.setup({
  appId: "YOUR_APP_ID",
  appSecret: "YOUR_APP_SECRET",
  productInfo: { model: "YOUR_PRODUCT_MODEL", identifierType: "mac_address", identifierValue: deviceMacAddress },
});
```

| 필드 | 규칙 |
|---|---|
| `model` | 1-100자, 공백만으로 구성 불가 |
| `identifierType` | `"serial"` 또는 `"mac_address"` |
| `identifierValue` | 1-255자, 공백만으로 구성 불가 |

값은 trim하지 않고 그대로 전송됩니다. 잘못된 값과 알 수 없는 필드는 native 호출 전에 `INVALID_ARGUMENT`로 reject됩니다. `productInfo`가 없으면 `setup()`은 기존과 같이 동작하고 아무것도 등록하지 않습니다.

- **식별자 단위로 멱등입니다.** 같은 `identifierType`과 `identifierValue`는 기존 제품 credential을 돌려줍니다. 같은 인증 주체와 같은 `productInfo`로 이미 credential을 가진 기기는 네트워크 호출을 하지 않으므로, 실행할 때마다 같은 값을 전달해도 됩니다.
- **처음 등록한 `model`이 유지됩니다.** 서버는 식별자의 첫 등록 model을 유지하며 SDK로는 변경할 수 없습니다.
- **새 식별자는 새 제품입니다.** 과금 대상이 될 수 있습니다. 실제 기기 식별자를 사용하고, 운영 credential로 placeholder나 테스트 값을 보내지 마세요.
- **인증 정보를 바꾸면 다시 등록합니다.** 다른 `apiKey`나 `appId`를 쓰면 저장된 credential이 삭제되고, 다음 `productInfo` 포함 `setup()`에서 다시 등록합니다.
- **등록은 setup을 막는 단계입니다.** 실패하면 `setup()` 전체가 `SETUP_FAILED` 코드로 실패하고 `onSetupDidComplete`는 오지 않으며, native SDK가 초기화되어 `setup()`을 다시 호출할 수 있습니다.

| `error.sdkCode` | 의미 | 권장 처리 |
|---|---|---|
| 13400 | 거부: 429를 제외한 4xx 또는 입력 사전 검사 실패 | 같은 값으로 재시도하지 말고 입력이나 계약을 수정 |
| 13000 | 네트워크 실패, 5xx, 429, 응답 해석 실패. SDK가 네트워크 실패, 5xx, 429를 2, 4, 8초 뒤에 이미 재시도함 | 횟수를 제한한 정책으로 나중에 재시도 |

오프라인에서는 13000 실패가 도착하기까지 약 1.5-3분이 걸릴 수 있으므로, setup이 끝날 때까지 tracking 조작을 비활성화하세요.

Android에서는 5분간 설정 진행이나 완료 응답이 없으면 Promise가 거절됩니다. 다운로드 진행 이벤트마다 대기 시간이 갱신됩니다. 네이티브 작업은 계속될 수 있어 새 설정, 초기화, 측정 시작이 없으면 뒤늦게 성공했을 때 `onSetupDidComplete`가 전달될 수 있습니다.

`setup()`은 등록과 setup이 끝난 뒤 resolve되고, 실패하면 reject됩니다. 그 전까지 `isSetupComplete`는 `false`입니다. `setup()`이 실패하면 측정을 시작하지 마세요. 이전 등록 정보가 남아 있어 이전 기기로 session이 기록될 수 있습니다. 이미 `onSetupDidComplete`와 `onSetupDidFail`을 받고 있는 앱에는 두 이벤트가 계속 전달됩니다.

## 2. 권한과 Android 배터리 최적화

`startTracking()`은 권한 대화상자를 열지 않습니다. 먼저 비대화형 확인을 하고, 버튼 탭처럼 사용자가 원인을 이해할 수 있는 동작에서 권한을 요청하세요.

```ts
async function ensureTrackingPermission() {
  if (await asleep.hasRequiredPermissions()) return true;
  return asleep.requestRequiredPermissions();
}
```

Android에서는 `checkBatteryOptimization()` 결과가 `exempted: false`이면 사용자 동작에서 `requestBatteryOptimizationExemption()`을 호출합니다. 시스템 설정 화면에서 돌아온 뒤 실제 상태를 다시 확인하세요.

```ts
async function prepareAndroidBattery() {
  const battery = await asleep.checkBatteryOptimization();
  if (battery.exempted) return true;

  await asleep.requestBatteryOptimizationExemption();
  return false;
}
```

iOS의 `checkBatteryOptimization()`은 `{ exempted: true, platform: "ios" }`를 반환하므로 플랫폼 공통 순서를 유지할 수 있습니다.

Android 13 이상에서는 `requestRequiredPermissions()`가 알림 권한도 요청하지만 반환값은 마이크 측정 가능 여부를 나타냅니다. 알림 거절 UX는 앱 정책으로 별도 처리할 수 있습니다.

## 3. 앱 상태와 SDK 상태의 경계

SDK는 native SDK에서 확인한 사실을 저장하고, 제품 정책과 영속 상태는 앱이 관리합니다.

| SDK가 관리 | 앱이 관리 |
|---|---|
| `status`, `isTracking`, `isTrackingPaused` | 화면 상태와 사용자 안내 |
| `isRecoveryRequired`, `error` | 재시도 횟수와 재시도 시점 |
| `sessionId`, `userId` | SDK ID와 앱 계정의 연결 및 영속화 |
| `analysisResult`, `isAnalyzing` | 분석 결과의 표시와 서버 동기화 |
| `didClose`, `isSetupComplete` | 측정 시작 wall-clock, 타이머, 알람 |

`trackingStartTime`은 공개 API가 아닙니다. 경과 시간은 앱이 시작 시각을 저장하고 현재 시각과의 차이로 계산하세요. interval 횟수를 누적하면 앱이 백그라운드에 있는 동안 시간이 틀어질 수 있습니다.

다음 항목은 SDK에 넣지 않고 소비 앱에 둡니다.

- 인증과 cloud sync
- Alarm, Live Activity, Widget, Health 연동
- 권한 거절 화면, alert, toast
- analytics와 observability
- 리포트 재시도 및 사용자 알림 정책
- 수면 단계 문구와 제품별 지표 계산

부가 기능의 실패가 `startTracking()`이나 `stopTracking()` 실행 자체를 건너뛰게 하지 않도록 경계를 분리하세요.

## 4. listener 수명 주기

`useAsleep()`은 mount 시 native listener를 연결하고 unmount 시 정리합니다. 앱의 안정적인 상위 컴포넌트에서 훅을 유지하면 화면 전환 중 listener가 불필요하게 반복 연결되는 것을 피할 수 있습니다.

React 훅을 사용할 수 없는 백그라운드 callback이나 서비스 계층에서는 `Asleep`을 사용합니다.

```ts
import { Asleep } from "react-native-asleep";

const teardown = Asleep.initialize();

const unsubscribe = Asleep.subscribe((state) => {
  console.log(state.status, state.error?.code);
});

const removeAnalysisListener = Asleep.addEventListener(
  "onAnalysisResult",
  () => {
    console.log("Analysis received");
  },
);

// 해당 소유자의 수명 주기가 끝날 때
removeAnalysisListener();
unsubscribe();
teardown();
```

`Asleep.initialize()`는 ref-counted이므로 mount된 `useAsleep()`과 함께 사용할 수 있습니다. 다만 호출한 소유자는 반환된 teardown 함수를 반드시 실행해야 합니다. 패키지를 import하는 것만으로는 listener가 연결되지 않습니다.

## 5. 측정 시작과 종료

앱이 현재 계정의 초기화를 완료하면 `isReady`를 설정하세요. 활성 session이 없을 때만 새 측정을 시작합니다.

```ts
async function startSleepTracking() {
  if (!isReady || asleep.isTracking) return;

  if (!(await prepareAndroidBattery())) {
    return;
  }

  if (!(await ensureTrackingPermission())) {
    return;
  }

  await asleep.startTracking({
    android: {
      notification: {
        title: "수면 측정 중",
        text: "수면 분석을 위해 오디오를 처리하고 있습니다.",
      },
    },
  });
}

async function handleTrackingPress() {
  const shouldStop =
    asleep.isTracking || (asleep.error?.category === "recordingDead" && !asleep.didClose);

  if (shouldStop) {
    await asleep.stopTracking();
    return;
  }

  await startSleepTracking();
}
```

`startTracking()`은 다음 조건을 직접 검증하고 `AsleepError`를 throw합니다.

- 앱 시작 후 `checkAndRestoreTracking()`을 호출했는가
- `checkBatteryOptimization()`을 호출했는가
- setup이 진행 중이 아닌가
- 이미 측정 중이 아닌가
- 마이크 권한이 있는가
- Android 배터리 최적화에서 제외됐는가

녹음 일부만 분석하려면 `stopTracking({ analysisRange: { start, end } })`를 전달합니다. 두 경계가 모두 유효한 `Date`이고 `start`가 `end`보다 최소 1초(초 단위 기준) 앞서지 않으면 wrapper가 native 호출 전에 `INVALID_ARGUMENT`로 reject합니다. 이 검사가 없으면 native SDK는 구간을 버리고 종료 Promise가 resolve된 뒤에야 실패를 알립니다. 나머지 종료 흐름과 상태 처리는 일반 종료와 같습니다. 검사를 통과한 구간도 서버가 무시할 수 있으며, 그 경우 앱에 통지 없이 session 전체가 분석됩니다. 구간은 측정된 session 안에 있어야 합니다. native session 시작보다 앞선 `start`를 보내면 분석된 데이터가 없는 session(`missing_data_ratio` 1.0)이 되고 이후 `reanalyze()`도 30410으로 실패하는 것을 실기기에서 확인했습니다. `startTracking()`이 끝나기 전에 앱이 기록한 시각을 `start`로 쓰지 마세요. 어떤 구간을 보낼지(예: 사용자가 확인한 취침 시각부터)는 앱 정책입니다.

`startTracking()`은 Android의 `onStart` 또는 iOS의 `didCreate`까지 기다립니다. 마이크 권한 거부, 시작 실패, 60초 내 미응답을 처리하세요. 시작 중 종료를 요청하면 먼저 생성 결과를 기다립니다.

종료 콜백이 60초 내에 오지 않거나 종료 오류가 발생하면 실패합니다. 시작 대기 중이라면 최대 60초가 추가되며, 최종 상태 확인에는 최대 2초가 더 걸립니다. `TRACKING_INACTIVE`는 녹음기가 사라졌다는 뜻으로 종료 성공을 보장하지 않습니다. 복구 정보를 유지하고 상태를 재확인하세요. 정상 종료는 `stopTracking()`이 성공한 뒤 앱이 관리하는 타이머와 부가 상태를 정리합니다. 먼저 앱 상태를 지우면 native 종료 실패 후 복구할 근거를 잃을 수 있습니다.

버튼 문구와 동작도 같은 `shouldStop` 조건을 사용하세요. `recordingDead` 오류에서는 `isTracking === false`여도 native session이 열려 있으므로 예외적으로 `stopTracking()`을 호출해야 합니다. session이 닫힐 때까지 `error`는 이 값을 유지하고 `startTracking()`은 `INVALID_STATE`로 실패합니다. 반면 `terminal`은 native session이 이미 종료된 상태입니다.

## 6. 플랫폼 차이와 복구

### Android

- 측정은 별도 foreground service에서 실행됩니다.
- 앱 process가 다시 시작되면 `checkAndRestoreTracking()`이 살아 있는 측정을 확인하고 service에 재연결합니다.
- 장기 측정 전 배터리 최적화 제외 여부를 확인해야 합니다.
- `requestAnalysis()` Promise가 전체 분석 결과를 반환하고 `onAnalysisResult` 이벤트도 발생시킵니다.

### iOS

- 백그라운드 측정을 위해 `UIBackgroundModes: ["audio"]`가 필요합니다.
- 전화나 다른 오디오 session 때문에 측정이 `paused` 또는 `recoveryRequired` 상태가 될 수 있습니다.
- `resumeTracking()`은 iOS 전용이며 Android에서는 `UNSUPPORTED_PLATFORM`을 throw합니다.
- `requestAnalysis()` Promise는 `{ status: "requested", timestamp }` acknowledgment를 반환하고 실제 결과는 `onAnalysisResult` 이벤트로 도착합니다.

iOS SDK는 중단이 끝나면 스스로 녹음을 재개합니다. `isRecoveryRequired === true`는 iOS가 백그라운드에서 마이크를 다시 켜지 못했다는 뜻입니다. 로컬 알림 등으로 사용자에게 앱을 열도록 안내하세요. 앱이 foreground로 돌아오면 SDK가 녹음을 재개합니다. 네이티브 SDK 공식 문서는 [`resumeTracking()`을 직접 호출하지 않기를 권장](https://docs-en.asleep.ai/docs/ios-sleep-tracking-manager)합니다.

foreground로 돌아온 것만으로 복구 완료로 판단하지 마세요. 다음 audio upload가 성공해야 `isRecoveryRequired`가 `false`로 바뀝니다.

### 오류 category별 처리

| `error.category` | native 상태 | 앱 처리 |
|---|---|---|
| `recoveryRequired` | session은 살아 있고 foreground 복구 필요 | 사용자에게 앱을 열도록 안내하고, 이후 upload로 복구 확인 |
| `recordingDead` | recorder는 종료됐지만 session은 열려 있음 | `stopTracking()` 성공 후 새 측정 |
| `terminal` | 종료 처리 중이거나 측정이 종료됨 | `isTracking`과 `didClose`를 확인해 복구 정보를 유지하고 `initAsleepConfig()`를 다시 호출한 뒤 새 측정 |
| `transient` | session이 유지됨 | 측정을 유지하고 이후 upload와 상태 관찰. `sdkCode` 11005는 마이크 입력이 무음이라는 뜻이며, 소리가 돌아오면 SDK가 오류를 지움 |
| `unknown` | 분류되지 않음 | 오류 코드를 기록하고 측정 상태를 확인 |

다음 `terminal` 오류는 종료 확인을 별도로 처리하세요.

- **Android 및 iOS에서 `sdkCode` 24000-24500:** 종료 요청이 실패했습니다. 녹음은 끝났지만 서버가 종료를 확인하지 않았으므로 `didClose`는 `false`로 남습니다. 세션 ID와 복구 정보를 유지하세요.
- **iOS 측정 중 `sdkCode` 11008:** 저장 공간이 부족합니다. SDK가 session을 닫아 `didClose`가 `true`가 될 때까지 `isTracking`은 `true`입니다. 그때까지의 녹음은 보존됩니다. 사용자에게 저장 공간 확보를 안내하세요.

복원한 측정을 종료하면 지연된 초기화를 실행하기 전에 세션 ID를 확인된 소유자 계정에 저장하세요. SDK가 이전 소유자와 환경을 확인할 수 없으면 초기화할 때 이전 세션 정보를 지웁니다.

문자열 message나 iOS enum 순번이 아니라 `error.code`와 `error.category`로 분기하세요. native SDK의 문서화된 숫자 코드가 필요하면 `error.sdkCode`를 사용합니다. 외부 로그에는 `code`, `category`, `sdkCode`만 기록하세요. 원본 오류, 메시지, `caseName`, `cause`에는 세션 정보가 포함될 수 있습니다.

## 7. 분석 결과와 리포트

### 실시간 분석

`requestAnalysis()`의 Promise 반환 형태는 플랫폼마다 다르지만, reactive `analysisResult`는 두 플랫폼 모두 `onAnalysisResult` 이벤트만 갱신합니다. 앱의 공통 UI는 Promise 결과보다 `analysisResult`를 구독하는 편이 안전합니다. 새 측정을 시작하면 `analysisResult`가 비워지고, 이전 session의 늦은 결과는 무시됩니다.

| 플랫폼 | `requestAnalysis()` 반환 | 공통 상태 갱신 |
|---|---|---|
| Android | `AsleepAnalysisResult` | `onAnalysisResult` → `analysisResult` |
| iOS | `AsleepAnalysisAck` | `onAnalysisResult` → `analysisResult` |

Android에서 Promise 결과를 별도로 store에 다시 쓰면 같은 분석에 대해 중복 update가 발생할 수 있습니다.

### 사용자 메타데이터

`saveUserMetadata(metadata)`와 `fetchUserMetadata()`는 설정된 사용자의 선택적 프로필 정보(생년월일, 성별, 키, 몸무게)를 저장하고 조회합니다. 가장 최근 `initAsleepConfig()`가 resolve된 뒤에만 호출하세요. 그 전, 재초기화 진행 중, 재초기화 실패 후에 호출하면 `MISSING_PREREQUISITE`로 reject되며 이전 사용자의 config는 재사용되지 않습니다. `setup()`도 사용자 설정을 무효화하므로 `setup()` 뒤에는 `initAsleepConfig()`를 다시 호출하세요.

```ts
await asleep.saveUserMetadata({ birthYear: 1990, birthMonth: 5, birthDay: 17, gender: "female" });
const metadata = await asleep.fetchUserMetadata(); // 저장된 값이 없으면 null
```

wrapper는 bridge 호출 전에 native와 같은 범위를 검증하고 `INVALID_ARGUMENT`로 reject합니다. 범위는 README를 참고하세요. 서버도 값(예: 미래의 `birthYear`)을 `INVALID_ARGUMENT`, `sdkCode` 27400으로 거부할 수 있습니다. 그 밖의 실패는 `SAVE_USER_METADATA_FAILED`(`sdkCode` 27000) 또는 `FETCH_USER_METADATA_FAILED`(`sdkCode` 27100)로 도착합니다. 두 native SDK 모두 `height`와 `weight`를 소수점 첫째 자리까지 버림하므로 조회한 값이 저장한 입력과 다를 수 있습니다. 수집 여부와 시점, 동의, 편집 UI는 앱이 소유합니다.

### 완료 리포트

| API | 반환 |
|---|---|
| `getReport(sessionId)` | 단일 `AsleepReport` |
| `getReportList(fromDate, toDate)` | `AsleepSession[]` |
| `getAverageReport(fromDate, toDate)` | `AsleepAverageReport` |
| `deleteSession(sessionId)` | session 삭제 완료 |
| `reanalyze(sessionId, options?)` | 서버가 재분석 요청을 수락하면 resolve. 결과는 `getReport()`로 polling |

모든 조회 실패는 `AsleepError`로 throw됩니다. 네이티브 코드가 리포트 payload 없이 resolve하면 wrapper가 `REPORT_NOT_FOUND`를 생성하지만, 플랫폼 SDK의 실패는 `code`가 `REPORT_ERROR`이고 문서화된 네이티브 코드는 `sdkCode`에 담깁니다. 모든 리포트 오류를 일괄 재시도하지 말고 [iOS](https://docs-en.asleep.ai/docs/ios-error-codes)와 [Android](https://docs-en.asleep.ai/docs/android-error-codes) 오류 표의 `sdkCode`로 분기하세요. 앱이 실제로 확인한 미생성 리포트 조건만 제한적으로 재시도하고, 네트워크·인증을 비롯한 다른 실패는 그대로 노출해야 합니다.

`getReportList()`는 현재 native SDK에서 최대 100개를 반환하며 별도 pagination API는 없습니다. 날짜는 `YYYY-MM-DD` 형식으로 전달하세요.

재시도 횟수, 간격, backoff, 취소와 사용자 안내는 앱 정책입니다.

### 재분석

`reanalyze(sessionId)`는 종료된 session의 서버 분석을 다시 실행하고, `reanalyze(sessionId, { analysisRange: { start, end } })`는 그 구간으로 제한합니다. Promise는 분석이 끝났을 때가 아니라 서버가 요청을 수락했을 때 resolve됩니다. `report.session.state`가 `"COMPLETE"`가 될 때까지 `getReport(sessionId)`를 polling하세요. 간격, timeout, 사용자 안내는 앱 정책입니다.

**구간 없이 재분석하면 서버에 저장된 이전 구간이 대체됩니다.** `stopTracking({ analysisRange })`로 지정한 구간도 마찬가지로, session 전체가 다시 분석되어 잘라 낸 결과를 덮어씁니다. 구간을 유지하려면 다시 전달하세요.

`error.sdkCode`로 분기하세요(code는 `REANALYZE_FAILED`).

| `sdkCode` | 의미 | 권장 처리 |
|---|---|---|
| 30409 | 재분석이 이미 진행 중 | 대신 `getReport()`를 polling. 재시도한다면 backoff와 횟수 상한을 두고, 무한 반복하지 마세요 |
| 30422 | session이 아직 측정 중 | 먼저 측정을 종료 |
| 30404 / 30410 | session 없음 / 데이터 보존 기간 만료 | 재시도하지 않음 |
| 30400 | 서버가 구간을 거부 | 입력 수정 |
| 30401 / 30403 | 인증 실패 / 이 고객에게 허용되지 않음 | 재시도하지 않음. 인증 정보와 계약 확인 |
| 30000 / 30500 | 네트워크 또는 서버 실패 | 상한이 있는 정책으로 재시도 |

입력 검사(빈 `sessionId`, 잘못된 구간)는 native 호출 전에 `INVALID_ARGUMENT`로, 가장 최근 `initAsleepConfig()`가 resolve되기 전, 재초기화 진행 중, 재초기화 실패 후의 호출은 `MISSING_PREREQUISITE`로 reject됩니다.

## 8. 프로덕션 체크리스트

### 빌드와 설정

- [ ] SDK 버전을 의도적으로 고정하고 업그레이드 시 CHANGELOG 확인
- [ ] 설치 또는 버전 변경 후 iOS/Android 네이티브 빌드 생성
- [ ] iOS 마이크 설명과 `UIBackgroundModes: ["audio"]` 확인
- [ ] Android merged manifest에 foreground service와 필요한 권한이 포함됐는지 확인
- [ ] API key가 소스와 로그에 노출되지 않는지 확인

### cold start와 권한

- [ ] 앱 데이터와 권한을 지운 실제 기기에서 첫 실행
- [ ] 마이크 허용, 거절, 다시 허용하는 흐름
- [ ] Android 13 이상 알림 거절 상태에서 측정과 알림 UX 확인
- [ ] Android 배터리 최적화 설정을 연 뒤 앱 복귀 시 상태 재확인

### 수명 주기와 복구

- [ ] `checkAndRestoreTracking()` → `initAsleepConfig()` → `checkBatteryOptimization()` 순서 확인
- [ ] Android 복원 시 신규 가입 없이 동일 세션에서 업로드가 이어지는지 확인
- [ ] 활성 session에서 `startTracking()`을 중복 호출하지 않는지 확인
- [ ] Android 앱 process 종료 후 foreground service session 복원
- [ ] iOS 오디오 중단 후 foreground 복귀 시 자동 재개와 다음 upload 확인
- [ ] `recordingDead`에서 `stopTracking()` 후 새 측정
- [ ] `terminal`, `transient`, `unknown` 오류 분기 확인
- [ ] listener와 `Asleep.initialize()` teardown 누락이 없는지 확인

### 데이터와 장시간 측정

- [ ] Android와 iOS의 `requestAnalysis()` 반환 차이 확인
- [ ] `analysisResult`를 이벤트 기반으로 한 번만 갱신
- [ ] 정상적인 빈 리포트 목록과 조회 실패를 구분
- [ ] 두 플랫폼에서 미생성 리포트와 네트워크·인증 등 다른 실패를 구분
- [ ] 지원하는 대표 iOS/Android 실제 기기에서 백그라운드 장시간 측정 완료

시뮬레이터의 오디오 동작이나 warm start만으로 출시 가능 여부를 판단하지 마세요. 권한이 없는 cold start, process 복원, 실제 백그라운드 장시간 측정이 각각 필요합니다.

## 참고

- [SDK README](../README.ko.md)
- [English Integration Guide](./INTEGRATION.md)
- [Asleep 개발자 문서](https://docs.asleep.ai)
