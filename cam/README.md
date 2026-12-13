# cam/ — 표면 판정 (CV)

카메라 5대(스탠드마다 1대, 시뮬레이션) 영상에서 선형 긁힘을 찾고, **긁힘이 처음 보인 스탠드**를 원인으로 판정합니다.

## 방법

1. 출측(S5) 카메라에서 0.2초 간격 두 장 모두 같은 가로 위치에 긁힘이 잡히면 확정
2. S4 → S1로 거슬러 같은 자리에 긁힘이 있는지 확인
3. 처음 보인 카메라 = 원인 스탠드(점검), 그 뒤 스탠드는 관찰로 기록하고 경보
4. 바로 앞 코일과 같은 긁힘이면 앞에서 찾은 원인을 재사용

결과: 원인 일치 84%(125/148), 긁힘 없는 헛경보 0건, 코일당 1.04초.

## 폴더

| 폴더 | 내용 | 실행 |
|---|---|---|
| `worker/` | 표면 판정기(cv-worker). `surface_rules.py`는 모델과 무관한 순수 규칙이라 단독 테스트 가능. 테스트 29개 | `docker compose --profile cam` |
| `detector/` | CAM-AI: ONNX 긁힘 검출 API. 대시보드의 '사진으로 AI 검사'가 씀. 로그인한 사용자만 | `docker compose --profile cam` |
| `surface/` | 오프라인 도구: ONNX 추론(`linear_infer.py`), 영상에 AI 판정 붙이기(`surface_ai.py`), CR7-DET 사진으로 카메라 시뮬레이션 영상 만들기(`make_cr7_inspection_video.py`) | 직접 실행 |

## 모델

- 운영: YOLOv8s ONNX, 기준값 0.20, 서버 CPU 지연 p95 275ms
- 비교: RT-DETR-L이 조금 더 정확했지만 p95 992ms로 기준(500ms) 초과
- 학습 데이터: 공개 데이터 CR7-DET의 선형 긁힘 605장 (시험 91장은 마지막 1회만)
- 학습 과정 문서: `docs/cv/`

## 필요한 것

`models/cv/yolo_best.onnx`와 `models/cv/videos/`(git 밖). 저장소에 있는 `web/public/media/` 영상은 화면 재생용입니다.
