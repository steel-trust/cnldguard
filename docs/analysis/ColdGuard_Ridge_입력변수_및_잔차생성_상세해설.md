# ColdGuard Ridge 입력변수 및 잔차생성 상세해설

기존 ColdGuard 전처리 | 작업롤 압연력 · 베어링 토크 예측

> 본 문서는 기존 ColdGuard 전처리의 Ridge 회귀 입력변수 구성, 데이터 변환, 정상 기대값 예측 및 잔차 생성 과정을 상세하게 설명하기 위한 해설 자료입니다.

> 기존 파생변수 관계도를 보완하는 참고 문서이며, Ridge(alpha=1.0) 기반의 기존 전처리 구조를 기준으로 작성되었습니다. 최신 구현 명세나 신규 학습 결과가 아닙니다.

---

## 01 무엇을 넣고 무엇을 예측했는가

| 구분 | 작업롤 Ridge | 베어링 Ridge |
| --- | --- | --- |
| X (스탠드별) | 공통 16개 | 공통 16개 + 로그 실측 압연력 1개 |
| Y (학습 대상) | ln(force_s) : 로그 압연력 | ln(torque_s) : 로그 토크 |
| 학습 방식 | StandardScaler → Ridge(alpha=1.0) | StandardScaler → Ridge(alpha=1.0) |
| 모델 수 | 스탠드별 1개 × 5 | 스탠드별 1개 × 5 |

---

## 02 원본값에서 중간 파생변수까지

s는 스탠드 번호(1~5). h는 소재 두께, r은 해당 스탠드 압하율이다. 다음 3개는 원본 센서값이 아니라 먼저 계산한 값이다.

| 중간 변수 / 한글 명칭 | 출처 및 계산식 | 다음 처리 |
| --- | --- | --- |
| h_in_s / 스탠드 입측 두께 | S1: thickness_entry<br>S2~5: 직전 스탠드 h_out | ln(h_in_s) |
| h_out_s / 스탠드 출측 두께 | h_in_s × (1 − reduction_s) | ln(h_out_s) |
| dh_s / 압하량 | h_in_s × reduction_s | ln(dh_s) |

---

## 03 마일리지의 세 가지 입력 형태

| 원본 컬럼 | 회귀 입력명 | 변환식 |
| --- | --- | --- |
| work_roll_mileage_s<br>작업롤 누적 주행거리 | mil | 원본값 m |
| 동일 원본 | mil_sqrt | √m |
| 동일 원본 | mil_log1p | ln(1 + m) |

마일리지는 3개가 서로 다른 센서값이 아니라 동일한 누적 주행거리에서 만든 3가지 표현이다. 세 값 모두 X에 포함하고 이후 표준화한다.

---

## 04 Ridge에 들어가는 전체 X값 명세

작업롤 16개는 아래 1~16번이며, 베어링은 17번 실측 압연력 로그까지 포함한다. 로그는 np.log(자연로그), log1p는 np.log1p이다.

| 번호 | Ridge 입력명 | 원본 또는 중간 컬럼 | 한글 명칭 | 변환 |
| --- | --- | --- | --- | --- |
| 1 | h_in | h_in_s | 스탠드 입측 두께 | ln(x) |
| 2 | h_out | h_out_s | 스탠드 출측 두께 | ln(x) |
| 3 | red | reduction_s | 압하율 | ln(x) |
| 4 | dh | dh_s | 압하량 | ln(x) |
| 5 | width | width | 소재 폭 | ln(x) |
| 6 | ys_in | ys_entry | 입측 항복강도 | ln(x) |
| 7 | ys_out | ys_exit | 출측 항복강도 | ln(x) |
| 8 | th_in | thickness_entry | 최초 입측 두께 | ln(x) |
| 9 | th_out | thickness_exit | 최종 출측 두께 | ln(x) |
| 10 | ten_in | tension_(s−1) | 입측 장력 | ln(x) |
| 11 | ten_out | tension_s | 출측 장력 | ln(x) |
| 12 | speed | roll_speed_s | 롤 선속도 | ln(x) |
| 13 | diam | work_roll_diam_s | 롤 직경 | ln(x) |
| 14 | mil | work_roll_mileage_s | 작업롤 누적 주행거리 | x |
| 15 | mil_sqrt | work_roll_mileage_s | 마일리지 제곱근 | √x |
| 16 | mil_log1p | work_roll_mileage_s | 마일리지 로그 | ln(1+x) |
| 17 | force | force_s | 실측 압연력 (베어링만) | ln(x) |

1·2·4번은 중간 계산 후 로그 변환. 3·5~13번은 원본 컬럼에 직접 로그 변환. 14~16번은 마일리지의 세 표현. 17번은 베어링만 사용한다.

표의 모든 X값은 StandardScaler로 학습 정상 데이터의 평균·표준편차를 기준으로 표준화한 뒤 Ridge로 전달된다. Y는 로그 변환하되 별도의 StandardScaler를 적용하지 않는다.

---

## 05 Ridge의 예측값에서 최종 파생변수까지

| 처리 단계 | 작업롤 | 베어링 |
| --- | --- | --- |
| 1. 입력 구성 | X_of(df, s, False)<br>16개 | X_of(df, s, True)<br>17개 |
| 2. 학습 Y | np.log(force_s) | np.log(torque_s) |
| 3. 정상 기대값 예측 | 로그 압연력 예측값 | 로그 토크 예측값 |
| 4. 차이 e | 실제 로그 압연력 − 예측 로그 압연력 | 실제 로그 토크 − 예측 로그 토크 |
| 5. 잔차 표준화 res | (e − 정상 학습 e 평균) / 정상 학습 e 표준편차 | 동일 방식 |
| 6. 제품·강종 보정 cal | (res − 그룹 평균) / 그룹 표준편차 | 동일 방식 |
| 7. 최종 변수 | wr_force_cal_1~5 | br_torque_cal_1~5 |

---

## 06 보정에 필요한 그룹 정보 (Ridge X에는 미포함)

| 그룹 변수 | 원본 및 생성 방식 | 사용 목적 |
| --- | --- | --- |
| product | thickness_entry, thickness_exit, width, ys_entry, ys_exit를 \| 로 연결 | 제품별 정상 잔차 통계 |
| grade | ys_entry (입측 항복강도) | 제품별 통계 부족 시 대체 |

정상 표본 30개 이상인 제품별 통계를 우선 사용하고, 부족하면 정상 표본 30개 이상인 강종별 통계로 대체한다. 둘 다 없으면 추가 보정 없이 res를 유지한다.

---

## 07 최종 분류 모델로 전달되는 값

작업롤·베어링의 스탠드별 보정 잔차 10개와 각 유형의 현재 코일 최대값(wr_max, br_max), 직전 코일 최대값(wr_max_prev, br_max_prev)이 최종 30개 특징 중 14개를 구성한다. Ridge 예측값 자체는 최종 입력이 아니다.

출처: 모델학습_전처리_예시 (1).ipynb, add_common / X_of / fit_stats / calibrate / make_features. 해당 기존 예시의 입력 구성과 계산을 정리했으며 최근 OLS 실험은 제외했다. 새 모델 학습은 수행하지 않았다.
