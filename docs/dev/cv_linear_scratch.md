# CV 선형 긁힘 모델 연동 가이드 (CAM-01 표면검사)

CV 파트 전달 꾸러미(`CV_handover.zip`, 2026.12.09)의 선형 긁힘 검출 모델을 대시보드에 붙인 방법과 쓰는 법.

## 1. 모델 요약

| 항목 | 내용 |
|---|---|
| 최종 모델 | `rtdetr_best.onnx` (RT-DETR-L, 129MB), 기준값 **0.50** |
| 예비 모델 | `yolo_best.onnx` (YOLOv8s, 45MB), 기준값 **0.20**. 서버 CPU가 느릴 때 |
| 찾는 것 | **선형 긁힘 1종** (클래스 0). 다른 결함(개재물·덴트·피트 등)은 찾지 않음 |
| 입력 | BGR 사진 1장. 흑백이면 3채널로 읽기. 640 크기 조정은 함수 안에서 |
| 출력 | `[[x1, y1, x2, y2, score], ...]` 원래 사진 픽셀 좌표, 점수 높은 순 |
| 학습 배율 | CR7-DET 400×400 사진. **같은 배율(1px=1px)로 넣어야 잘 잡음** |
| 방향 | **세로(압연 방향) 긁힘**으로 학습. 가로로 돌린 영상은 거의 못 잡음 |
| 성능 (test 91장) | RT-DETR 재현율 0.800 · 정밀도 0.721 (전달 모델 fold 0), YOLO 재현율 0.792 · 정밀도 0.610 |
| 속도 (CPU) | RT-DETR 약 250~480ms/장, YOLO 약 70~120ms/장 |

> 위 test 수치는 이 저장소에서 `linear_infer.py`로 다시 돌려 같은 값이 나오는 것을 확인함 (IoU 0.5 기준).
> test 91장은 최종 평가에 이미 썼으므로 이 사진으로 기준값을 다시 조정하지 않는다.

모델 파일은 저장소에 넣지 않는다 (`*.onnx`는 .gitignore). 서버·PC의 `models/cv/`에 둔다.

```
models/cv/rtdetr_best.onnx
models/cv/yolo_best.onnx      (선택)
```

## 2. 연동 구조

```
[A] 시뮬레이션 영상에 AI 판정 굽기 (서버 부담 0)
    CR7-DET 사진 ──make_cr7_inspection_video.py --ai-model──► cam01_surface.mp4 (노란 상자 = AI)
                                                         └─► cam01_surface_events.json  "ai": 이벤트·요약
    대시보드 카메라 패널: 영상 재생 시각에 맞춰 'AI 감지 · 선형 긁힘' 목록, 라벨 일치 여부, AI 배지

[B] 실시간 추론 API (compose 프로필 cam)
    브라우저 ──/api/cam-ai/detect (사진)──► nginx ──► cam-ai 컨테이너 (ONNX) ──► 상자 목록
                                                     └─ 로그인 확인: api /api/auth/me
    대시보드 카메라 화면 아래 '사진으로 AI 검사'
```

### A. 영상 속 AI 판정 (`cam/surface/surface_ai.py`)

실제 표면검사기처럼 **검사선 주변 띠만** 본다.

1. 0.5초마다 검사선 위아래 400px 띠를 판 폭 방향 400×400 조각 2장(겹침 56px)으로 잘라 추론. 화면 글자·상자가 없는 깨끗한 판 화면만 넣는다
2. 상자를 강판 좌표(판이 흘러도 변하지 않는 좌표)로 바꿔 같은 자리끼리 묶음. 띠에 잘려 조각으로 잡힌 긴 긁힘은 같은 줄이면 이어 붙임
3. 같은 자리에서 **연속 2번 이상** 잡혀야 확정 감지 (CV 파트 권장: 한 장 판정이라 헛경보를 줄이는 규칙)
4. 확정된 긁힘은 노란 굵은 상자 + 점수로 그리고, 이벤트 파일 `ai.events`에 시각·점수·라벨 일치 여부를 적음
5. 반복 재생 영상이므로 0초에 이미 화면에 있는 긁힘도 '앞 바퀴에서 본 것'으로 이어지게 미리 돌려 둠

방향: 이 저장소의 영상 생성기는 사진을 돌리지 않고(상하·좌우 뒤집기만) 판이 위→아래로 흐르므로 긁힘이 **세로 그대로** 들어간다. 모델 학습 방향과 맞아 추가로 돌릴 필요 없음.

### B. 실시간 추론 API (`cam/detector/app.py`)

| 주소 | 설명 |
|---|---|
| `GET /api/cam-ai/health` | 모델 이름·기준값·준비 여부 |
| `POST /api/cam-ai/detect` | multipart `image` 1장 → `{boxes:[{x1,y1,x2,y2,score}], width, height, ms, model}` |
| `GET /api/cam-ai/docs` | Swagger |

- 로그인한 사용자만 (받은 쿠키로 api의 `/api/auth/me` 확인)
- 400×400보다 큰 사진은 400 조각으로 나눠 추론 후 합침 (조각 16장 넘으면 줄여서)
- 한 번에 한 장씩만 추론 (CPU 독점 방지), 사진 8MB 이하

## 3. 쓰는 법

### A. AI 판정이 들어간 시뮬레이션 영상 만들기 (Windows PowerShell, 저장소 폴더)

```powershell
pip install opencv-python numpy pillow onnxruntime     # ffmpeg 필요
python cam/surface/make_cr7_inspection_video.py --cr7 D:\data\CR7-DET `
  --ai-model C:\CV_handover\models\rtdetr_best.onnx `
  --linear-split C:\CV_handover\split.csv `
  --linear-share 0.4
```

| 옵션 | 뜻 |
|---|---|
| `--ai-model` | ONNX 경로. 파일 이름에 yolo가 있으면 YOLO 방식으로 읽음 |
| `--ai-conf` | 기준값. 기본 RT-DETR 0.50 / YOLO 0.20 |
| `--ai-min-hits` | 같은 자리에서 몇 번 잡혀야 확정할지 (기본 2) |
| `--ai-every` | 추론 간격(초, 기본 0.5) |
| `--linear-split` | `split.csv`를 주면 선형 긁힘 칸은 **test 사진만** 씀 (모델이 외운 train 사진 제외 → 공정한 시연) |
| `--linear-share` | 결함 칸 중 선형 긁힘 비율 (0~1). 7종이 한 번씩 나온 뒤부터 적용 |

60초 영상 기준 RT-DETR로 약 2~3분 걸림 (영상 만들 때 한 번만). 끝나면 요약이 찍힌다.

```
AI 판정: RT-DETR-L · conf 0.5 · 연속 2회 · 0.5초마다 · 조각 2장
AI 요약: 라벨 긁힘 상자 22개 중 22개 감지 · AI 확정 29건 중 라벨 일치 22건
```

결과 `web/public/media/cam01_surface.mp4`, `cam01_surface_events.json`을 커밋하면 대시보드가 바로 읽는다 (영상 mp4는 이 폴더만 커밋 허용). `ai` 항목이 없는 예전 이벤트 파일이면 AI 칸은 안 보이고 기존대로 동작한다.

#### 스탠드별 카메라 5대 (S1~S5)

대시보드는 스탠드마다 출측 표면검사 카메라 1대씩, `cam01_surface` ~ `cam05_surface` 5개 영상을 한꺼번에 보여 준다
(설비 카메라 화면, 통합 모니터링 '카메라' 보기. '함께 보기'에서는 고른 스탠드 1대만 크게).
스탠드마다 `--seed`를 달리해 사진 순서가 다른 영상을 만든다. 영상 왼쪽 위 글자는 `--title`.

```powershell
foreach ($i in 1..5) {
  python cam/surface/make_cr7_inspection_video.py --cr7 D:\data\CR7-DET `
    --name "cam0${i}_surface" --title "CAM-0$i · S$i 출측 표면검사" --seed (20261208 + ($i - 1) * 101) `
    --ai-model C:\CV_handover\models\rtdetr_best.onnx --linear-split C:\CV_handover\split.csv --linear-share 0.4
}
```

어떤 스탠드 영상이 없으면 그 칸은 CAM-01 영상을 다른 위치부터 틀어 대신 보여 주고 '대체 영상'이라고 표시한다.

### B. 실시간 추론 API 켜기

```bash
# 서버(또는 PC)에 모델 두기
mkdir -p models/cv && cp CV_handover/models/rtdetr_best.onnx models/cv/
docker compose --profile cam up -d --build cam-ai web
curl http://localhost:8100/api/cam-ai/health
```

- `.env`에서 `CAM_AI_MODEL_FILE=yolo_best.onnx`로 바꾸면 예비 모델 (기준값 자동 0.20)
- `CAM_AI_THREADS`(기본 2): 서버 CPU 코어 수에 맞게
- 개발 서버(`npm run dev`)는 `/api/cam-ai`를 `http://127.0.0.1:8100`으로 넘김 (`VITE_CAM_AI_TARGET`으로 변경)
- cam-ai가 꺼져 있으면 화면에 'AI 서버가 꺼져 있습니다'만 나오고 다른 화면은 영향 없음

로컬에서 로그인 없이 시험 (`CAM_AI_AUTH_URL`을 비우면 로그인 검사 생략, 시험용만):

```bash
pip install -r cam/detector/requirements.txt
CAM_AI_MODEL=CV_handover/models/rtdetr_best.onnx CAM_AI_AUTH_URL= uvicorn --app-dir cam/detector app:app --port 8100
curl -F image=@CV_handover/test_images/linear104.jpg http://localhost:8100/api/cam-ai/detect
```

### C. 영상 파일로 직접 검사 (대시보드 '영상으로 AI 검사')

카메라 화면(설비 카메라 탭) 아래 **영상으로 AI 검사**에서 내 PC의 영상 파일을 고른다. 영상은 서버에 올리지 않고, 브라우저가 프레임만 JPG로 잘라 cam-ai에 보낸다.

- **실시간 검사**: 재생하면서 서버가 응답하는 대로 계속 검사 (RT-DETR 약 0.3초/장). 흐르는 영상이라 같은 긁힘이 여러 번 셀 수 있다
- **간격 검사**: 처음부터 끝까지 '간격(초)'마다 멈춰 1장씩 검사 → 장마다 긁힘 개수 표, CSV 저장. 표의 줄을 누르면 그 프레임과 상자를 다시 보여 준다
- 400×400 사진을 2초에 1장씩 흘린 검수 영상이면 **간격 2 · 시작 0**으로 두면 사진 1장당 정확히 1번 검사된다

## 4. 한계·주의

- **선형 긁힘만** 찾는다. 개재물·덴트 등은 여전히 라벨 상자(색 상자)로만 보인다
- 학습·평가 모두 긁힘이 있는 사진만 썼다. 깨끗한 판이나 다른 결함을 긁힘으로 잡는 정도(헛경보)는 확인되지 않았다. 영상 요약의 '라벨 없음' 건수가 그 참고값이다
- train 514장은 모델이 학습한 사진이라 그걸로 만든 영상에서는 실제보다 잘 잡는 것처럼 보인다 → 시연·성능 영상은 `--linear-split`으로 test 사진만
- 사진 배율이 다르면 성능이 떨어진다. 실제 카메라를 붙일 땐 판 폭 방향 해상도를 CR7-DET(400px)와 비슷하게 맞추거나 조각 크기를 조정하고, 정답 상자와 한 번 비교할 것
- 서버 CPU에서 RT-DETR가 500ms/장을 넘으면 YOLO로 전환하거나 1~2초에 한 장만 추론

## 5. 다음 단계 (선택)

- AI 확정 긁힘을 `tcm.feed_alarms`에 '표면 품질' 경보로 넣기 (도메인 추가·DB 트리거 수정이 필요해 별도 PR로)
- 실제 카메라가 생기면 cam-ai에 프레임 읽기 루프를 붙여 `/api/camera/status`에 감지 결과를 함께 내보내기
- 출처: CR7-DET, Zenodo DOI 10.5281/zenodo.14263276, CC BY 4.0
