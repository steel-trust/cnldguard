# 모바일(Android) 앱으로 대시보드 보기

앱은 **PC에서 돌고 있는 개발 서버(`npm run dev`, 5173) 화면을 그대로 띄운다.**
화면과 `/api`가 같은 주소로 나가므로 쿠키 로그인이 유지되고, CORS 설정이 필요 없다.
웹 코드를 고치면 앱을 다시 설치하지 않아도 반영된다 (앱을 껐다 켜기).

```
[휴대폰 앱] ──(Tailscale 또는 USB)──▶ [PC: npm run dev :5173] ──/api, /cam──▶ [docker compose api :8000]
```

> 앱을 dist 번들(server.url 없음)로 만들면 앱 주소가 `https://localhost`가 되어 API와 출처가 달라지고 쿠키 로그인이 깨진다. 그래서 이 방식을 쓰지 않는다.

## 준비물
- 루트 README대로 `docker compose up -d --build` 완료 (api가 8000에서 동작)
- Node.js, Android Studio (JDK 21 — Capacitor 8 요구사항)
- USB 없이 쓰려면: PC와 휴대폰에 **Tailscale** (같은 계정)

## 1. 최초 1회: android 폴더 만들기
`web/android/`는 PC마다 만드는 폴더라 git에 올리지 않는다.

```powershell
cd web
npm install
npx cap add android
```

`android/app/src/main/AndroidManifest.xml`의 `<uses-permission android:name="android.permission.INTERNET" />` 아래에 추가한다 (Android 13+ 알림 권한 팝업에 필요).
```xml
<uses-permission android:name="android.permission.POST_NOTIFICATIONS" />
<uses-permission android:name="android.permission.VIBRATE" />
```

(선택) 모니터링 중 화면 꺼짐 방지: `android/app/src/main/java/com/steeltrust/coldguard/MainActivity.java`
```java
package com.steeltrust.coldguard;

import android.os.Bundle;
import android.view.WindowManager;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        // 화면이 보일 때만 경보 조회·경보음이 동작하므로, 앱이 앞에 있는 동안 화면 꺼짐을 막는다
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
    }
}
```

푸시를 쓰려면 Firebase의 `google-services.json`을 `android/app/`에 넣는다 (git에 올리지 않음).

## 2. PC 준비
```powershell
tailscale ip -4                      # 100.x.x.x 확인
```
관리자 PowerShell에서 방화벽 5173 허용 (최초 1회):
```powershell
New-NetFirewallRule -DisplayName "ColdGuard Vite 5173" -Direction Inbound -Protocol TCP -LocalPort 5173 -Action Allow
```
개발 서버 실행 (**Windows PowerShell에서**, WSL 아님):
```powershell
npm run dev
```
휴대폰 Tailscale을 켜고 **휴대폰 크롬**에서 `http://<Tailscale IP>:5173` 로그인까지 되는지 먼저 확인한다.

## 3. 앱 주소 지정 → 빌드 → 설치
```powershell
npm run mobile:url -- http://<Tailscale IP>:5173
npm run mobile:apk
adb install -r android\app\build\outputs\apk\debug\app-debug.apk
```
- `mobile:url`은 주소를 android 안의 앱 설정에만 넣는다. `capacitor.config.json`(git 파일)은 그대로라서 개인 IP가 커밋되지 않는다.
- `npx cap sync`를 직접 실행하면 주소가 localhost로 돌아간다. 그 뒤에는 `mobile:url`을 다시 실행한다.
- 확인: `npm run mobile:show`
- Android Studio로 설치: `npm run mobile:open` → ▶ Run

USB 모드 (Tailscale을 못 쓸 때): `npm run mobile:usb` → 재설치 → 케이블을 연결할 때마다 `npm run mobile:forward`

## 4. 경보 테스트
앱에 로그인해 대시보드를 띄워 두고 (미디어 볼륨 켜기), 루트 폴더에서:
```powershell
docker compose exec -T db psql -U coldguard -d coldguard -c "SELECT * FROM tcm.feed_alarms(5::smallint, 1999, 2999)"
```
팝업 → 알림음 1회 → 경보음 반복. 알림 패널에서 경보별 **[끄기]**로 그 경보만 끌 수 있다.

> 앱이 백그라운드로 가거나 화면이 꺼지면 조회가 멈춰 경보음이 나지 않는다. 화면이 꺼져도 받으려면 FCM 푸시(api의 `/api/push`)가 필요하다.

## 자주 나는 오류
| 증상 | 해결 |
|---|---|
| `JAVA_HOME is not set` / Java 버전 오류 | Android Studio → Settings → Build Tools → Gradle → Gradle JDK → Download JDK **21**. 터미널 빌드는 `$env:JAVA_HOME="$env:USERPROFILE\.jdks\jbr-21"` 후 `npm run mobile:apk` |
| 휴대폰에서 접속 안 됨 | 휴대폰 Tailscale ON, 방화벽 5173 규칙, `npm run dev` 실행 중인지 |
| `Blocked request. This host is not allowed` | `vite.config.js`의 `allowedHosts` 확인 (`.ts.net` 허용) |
| 로그인 후 바로 로그인 화면으로 돌아옴 | http에서 Secure 쿠키 거부 → `tailscale serve --bg 5173` 후 `npm run mobile:url -- https://<PC>.<tailnet>.ts.net` |
| `/api` 500 오류 | API가 꺼져 있음 → 루트에서 `docker compose ps` 확인 |
| `Port 5173 is already in use` | 다른 `npm run dev` 창을 닫는다 (`strictPort`로 포트 고정) |
