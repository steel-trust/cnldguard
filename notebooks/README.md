# notebooks/ — 데이터 분석 노트북

데이터팀의 품질 검증 · EDA · 가설검정 · 모델 실험 노트북입니다. 1인 1파일, 실행 결과를 지우고 커밋합니다. 데이터 CSV는 들어 있지 않습니다.

| 노트북 | 내용 |
|---|---|
| `tcm_01_DataQualityAssessment_Cleaning_JM.ipynb` | 데이터 품질 검증 · 정리 |
| `tcm_02_DataProcessing_JM.ipynb` | 가공 · 분석 단위(제품 ID · 롤 캠페인 ID) |
| `tcm_EDA_JM.ipynb` · `tcm_EDA_JM_Summary.ipynb` | EDA (이질성 · 의존성 · 물리 관계) |
| `tcm_가설검정_JM.ipynb` | 가설 28개 · 계획 검정 468개 |
| `롤 이상관련 변수 비교_수정본.ipynb` | 작업롤 이상 관련 변수 비교 |
| `ColdGuard_OLS_AIC_BIC_단계적변수선택.ipynb` | 정상 예측 입력 변수 선택 |
| `ColdGuard_하이퍼파라미터_변경_및_오탐미탐_원인분석.ipynb` | 하이퍼파라미터 조정, 오탐·미탐 원인 |
| `ColdGuard_DS5_임계값최적화_평가한계_실험.ipynb` | 파일 5 임계값 최적화와 평가 한계 |

결과 정리 문서는 `docs/analysis/`와 `docs/data-eda/`에 있습니다.
