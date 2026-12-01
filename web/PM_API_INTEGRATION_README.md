# SteelTrust 프론트엔드 통합본

## 적용 기준
- 백업 ZIP을 프로젝트 기반으로 사용했습니다.
- PM 공유 DB용 ColdGuard API 대시보드를 첫 화면으로 설정했습니다.
- PM 인증은 HttpOnly 세션 쿠키 방식(`credentials: include`)을 사용합니다.
- Vite 개발 서버의 `/api` 요청은 `http://192.168.10.55:8000`으로 전달합니다.
- 기존 백업의 3D 설비, 과거 분석, 작업롤 수명주기, 운영, 사용자 관리, 데이터 내보내기 등 소스 파일은 보존했습니다.

## PM API 연결
- `POST /api/auth/login`
- `GET /api/auth/me`
- `POST /api/auth/logout`
- `GET /api/health`
- `GET /api/replay`
- `POST /api/replay`
- `GET /api/alarms`
- `GET /api/alarms/{alarm_id}`
- `GET /api/judgments/{judgment_id}`
- `POST /api/actions`
- `GET /api/approvals/pending`
- `POST /api/actions/{action_id}/approval`

경보 상세는 `{ alarm, trend, actions }` 응답 구조를 사용하고, 판정 상세는 `{ judgment, other_stands, raw }` 응답 구조를 사용합니다.

## 기존 기능 관련 주의
백업의 일부 화면은 이전 Windows API(`/api/history`, `/api/operations`, `/api/admin` 등)를 호출합니다. 현재 제공된 PM OpenAPI에는 해당 경로가 없으므로, 해당 화면 소스는 보존했지만 PM 공유 DB에서 실제 데이터가 표시되거나 저장된다고 보장하지 않습니다. 이 기능들을 PM API에 연결하려면 PM 서버에 대응 API를 추가하거나 별도 호환 API가 필요합니다. 현재 PM API에 없는 기능을 가짜 데이터로 대체하지 않았습니다.

## 실행
```powershell
cd frontend
npm install
npm run dev
```

프로덕션 빌드:
```powershell
npm run build
```

## 네트워크
현재 `vite.config.js`의 PM 서버 주소는 `192.168.10.55:8000`입니다. PM Mac의 IP가 바뀌면 해당 주소를 수정해야 합니다.
