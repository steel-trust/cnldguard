# 데이터팀 EDA 산출물 (이상 유형별)

현장 암묵지로 세운 연구가설(H0/H1)을 tcm5_dataset_3으로 검정하고(파일 4로 재현), 채택된 가설로 유형별 EDA를 한 결과임.
여기서 정한 판정 변수가 파생변수 30개의 근거임.

## 이 폴더에 있는 것

| 유형 | EDA 리포트 | 판정 품질점검 보고서 |
|---|---|---|
| Reduction (압하) | [Reduction_EDA_리포트.docx](Reduction/Reduction_EDA_리포트.docx) | [Reduction_판정_품질점검_보고서.docx](Reduction/Reduction_판정_품질점검_보고서.docx) |
| WorkRoll (작업롤) | [WorkRoll_EDA_리포트.docx](WorkRoll/WorkRoll_EDA_리포트.docx) | [WorkRoll_판정_품질점검_보고서.docx](WorkRoll/WorkRoll_판정_품질점검_보고서.docx) |
| Bearing (베어링) | [Bearing_EDA_리포트.docx](Bearing/Bearing_EDA_리포트.docx) | [Bearing_판정_품질점검_보고서.docx](Bearing/Bearing_판정_품질점검_보고서.docx) |
| Electric (전기) | [Electric_EDA_리포트.docx](Electric/Electric_EDA_리포트.docx) | [Electric_판정_품질점검_보고서.docx](Electric/Electric_판정_품질점검_보고서.docx) |

## 드라이브에만 두는 것 (저장소 규칙상 올리지 않음)

- **연구가설 검정결과 (.xlsx)**: CI가 `.xlsx`를 데이터 파일로 차단함
- **가설검정 p값 도출과정 (.ipynb)**: 정답 라벨 컬럼 이름이 들어 있어 CI 라벨 검사에 걸리고, `notebooks/`는 1인 1파일 규칙임

| 유형 | 검정결과 엑셀 | p값 도출 노트북 |
|---|---|---|
| Reduction | [Reduction_이상_연구가설_검정결과.xlsx](https://drive.google.com/file/d/1VYyoN94UVd-hiCKP_V1vljx43OKOL78Q/view) | [Reduction_가설검정_p값_도출과정.ipynb](https://colab.research.google.com/drive/15j5OIP4BER2FZ3sR_jshj1mGIguHDghg) |
| WorkRoll | [WorkRoll_이상_연구가설_검정결과.xlsx](https://drive.google.com/file/d/1RgxPjp5BDWyQCMK_1voD4ikWHoqtEv5V/view) | [WorkRoll_가설검정_p값_도출과정.ipynb](https://colab.research.google.com/drive/1yh74Ni94_ccFx7tWsB2x-L3TSF_qQWYm) |
| Bearing | [Bearing_이상_연구가설_검정결과.xlsx](https://drive.google.com/file/d/1mfgs_Ad5WRkH_oWA9wHiON_rYXVsjhFd/view) | [Bearing_가설검정_p값_도출과정.ipynb](https://colab.research.google.com/drive/1IebOSWjEUQz_XQr0UmEkAuPK0-v5LZye) |
| Electric | [Electric_이상_연구가설_검정결과.xlsx](https://drive.google.com/file/d/1yru7JL6iohn_gd6UV3nkZr7cY6X7Vqjy/view) | [Electric_가설검정_p값_도출과정.ipynb](https://colab.research.google.com/drive/1iEjUuBDoRYnb8iZDmLssc-A6WQtPx2X2) |

전체 폴더: [26/11/28_작업물](https://drive.google.com/drive/folders/1VkCDzZ2sH6do2AwsnS7TWGeEIfwjOGUe) (드라이브 공유 권한이 있어야 열림)

## 참고

- 사용 데이터: tcm5_dataset_3 (검정·EDA), tcm5_dataset_4 (재현). 파일 6(시험용)은 쓰지 않음.
- 시뮬레이션 데이터 기준 결과이며 실제 공장 성능이 아님.
