# web/ — 대시보드 (React) · Android 앱

현장 사용자가 경보를 보고 조치하는 화면입니다. 같은 화면을 Android 앱(Capacitor)으로도 감싸서 씁니다.

## 화면 (메뉴 11개)

역할에 따라 보이는 메뉴가 다릅니다. 주요 화면은 다음과 같습니다.

- **경보 카드**: 어느 분야(작업롤 · 베어링 · 전기 · 압하)인지, 근거 수치(정상 대비 얼마나 높은지), 원인 스탠드
- **조치**: 점검 시작 → 교체 요청 → 같은 분야 반장 승인 → 이력
- **카메라 5대**: 스탠드별 표면 영상, 긁힘 원인 스탠드, 사진으로 AI 검사
- **3D 설비 · 분석 리포트 · 작업롤 수명 · 모델 관리 · 사용자 관리 · 데이터 내보내기**

## 구성

| 경로 | 내용 |
|---|---|
| `src/MvpDashboard.jsx` | 대시보드 본체 (메뉴, 경보, 조치, 재생) |
| `src/ExtraPanels.jsx` · `src/ReportsPanel.jsx` | 추가 화면 · 분석 리포트 |
| `src/StandScene3D.jsx` | 3D 설비 화면 (필요할 때만 불러옴) |
| `src/CamAiVideo.jsx` | 카메라 영상 · AI 검사 |
| `src/authClient.js` | 로그인 세션 처리 |
| `src/useAlarmSound.js` · `src/PushSettings.jsx` | 경보음 · 알림 설정 |
| `src/*.css` | 화면 스타일 |
| `public/media/` | 카메라 5대 시뮬레이션 영상 (`cam/surface/make_cr7_inspection_video.py`로 만듦) |
| `public/sounds/` · `public/images/` | 경보음 · 이미지 |
| `public/app/` | 앱 내려받기 안내 페이지 |
| `android/` | Android 프로젝트 (Capacitor). 서명 키 설정은 `keystore.properties.example` 참고 |
| `capacitor.config.json` | 앱 이름 · 패키지 · 앱이 띄울 주소 |
| `scripts/mobile.mjs` | 앱 주소 바꾸기 · APK 빌드 도우미 |
| `nginx.conf` · `Dockerfile` | 배포용 이미지 (빌드 결과를 nginx로 내보내고 `/api`를 api로 넘김) |
| `MOBILE.md` | 휴대폰에서 보는 방법 (Tailscale · USB · 경보 시험) |

## 실행

```bash
npm install
cp .env.example .env.local      # API가 다른 PC면 VITE_API_TARGET=http://<API PC IP>:8000
npm run dev                     # http://localhost:5173
```

루트에서 `docker compose up -d --build web` 하면 http://localhost:8080 화면에도 반영됩니다.

## Android 앱

- 앱 이름 `ColdGuard Ai`, 패키지 `com.steeltrust.coldguard`, Android 7.0 이상.
- 앱은 웹 화면을 감싼 구조라 **서버 주소를 띄웁니다**(`capacitor.config.json`의 `server.url`). 지금 값은 운영 서버(cold-guard.kr)라 서버 종료 뒤에는 열리지 않습니다.
- 로컬에서 쓰려면 `npm run mobile:url -- <내 PC 주소>`로 바꾸고 `npm run mobile:apk`로 다시 빌드합니다. 자세한 건 `MOBILE.md`.
- 한계: 화면이 꺼지면 경보음이 나지 않습니다. 푸시 알림(FCM)은 연동 코드만 있고 설정 전입니다.
- 서명 키(`.jks`)와 `google-services.json`은 저장소에 올리지 않습니다.
