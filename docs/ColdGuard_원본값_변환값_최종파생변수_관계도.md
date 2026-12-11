# 원본값–변환값–최종 파생변수 관계도

기존 ColdGuard 모델 입력 30개 \| s = 스탠드 번호(1~5) \| 최근 OLS 실험 제외

### 01 전체 데이터 흐름

| **원본 데이터**                      | **중간 변환 및 계산**                                     | **최종 모델 입력** |
|--------------------------------------|-----------------------------------------------------------|--------------------|
| 압하율 + 제품 규격 5개               | 제품별 정상 통계 → Z-score → 다변량 편차·비율             | 압하율 8개         |
| 두께·물성·장력·속도·롤 조건 + 압연력 | 두께/압하량 계산 → 로그·마일리지 변환 → Ridge → 잔차 보정 | 작업롤 5개         |
| 작업롤과 동일한 조건 + 압연력 + 토크 | 동일 X + 로그 압연력 → Ridge 로그 토크 예측 → 잔차 보정   | 베어링 5개         |
| 속도·직경·토크·모터 전력             | 각속도 → 기계적 동력 → 전력비                             | 전기 5개           |
| 위 최종값 + 제품 규격 + 코일 순서    | 스탠드 최댓값 → 직전 코일 값 / 등록 제품 확인             | 공통 7개           |

### 02 원본값에서 생성하는 공통 중간값

| **원본값**                                 | **중간 파생변수** | **계산 관계**                                                                            |
|--------------------------------------------|-------------------|------------------------------------------------------------------------------------------|
| thickness_entry, reduction_1~5             | h_in_s, h_out_s   | h_in_1 = thickness_entry; 이후 h_in_s = h_out\_(s−1); h_out_s = h_in_s × (1−reduction_s) |
| h_in_s, reduction_s                        | dh_s              | h_in_s × reduction_s (압하량)                                                            |
| roll_speed_s, work_roll_diam_s             | omega_s           | roll_speed_s / (work_roll_diam_s / 2000)                                                 |
| thickness_entry/exit, width, ys_entry/exit | product           | 규격 5개를 문자열로 결합                                                                 |
| ys_entry                                   | grade             | 입측 항복강도 그대로 사용                                                                |

중간값은 최종 30개에 직접 포함되지 않는다. 정상 학습 통계와 회귀 입력을 만드는 재료로 사용한다.

---

## 03 작업롤·베어링 회귀 입력의 관계

작업롤 X 16개, 베어링 X 17개. 아래 변환값을 StandardScaler로 표준화한 뒤 Ridge(alpha=1.0)에 입력한다.

| **원본 또는 중간값** | **회귀 입력명** | **변환된 값**        |
|----------------------|-----------------|----------------------|
| h_in_s               | h_in            | ln(h_in_s)           |
| h_out_s              | h_out           | ln(h_out_s)          |
| reduction_s          | red             | ln(reduction_s)      |
| dh_s                 | dh              | ln(dh_s)             |
| width                | width           | ln(width)            |
| ys_entry             | ys_in           | ln(ys_entry)         |
| ys_exit              | ys_out          | ln(ys_exit)          |
| thickness_entry      | th_in           | ln(thickness_entry)  |
| thickness_exit       | th_out          | ln(thickness_exit)   |
| tension\_(s−1)       | ten_in          | ln(tension\_(s−1))   |
| tension_s            | ten_out         | ln(tension_s)        |
| roll_speed_s         | speed           | ln(roll_speed_s)     |
| work_roll_diam_s     | diam            | ln(work_roll_diam_s) |
| work_roll_mileage_s  | mil             | 원본값 유지          |
| work_roll_mileage_s  | mil_sqrt        | 제곱근(mileage)      |
| work_roll_mileage_s  | mil_log1p       | ln(1 + mileage)      |
| force_s (베어링만)   | force           | ln(force_s)          |

### 04 회귀 출력에서 최종 파생변수까지

| **대상** | **Y값 및 예측**                    | **최종 입력**     |
|----------|------------------------------------|-------------------|
| 작업롤   | Y = ln(force_s) → 예상 로그 압연력 | wr_force_cal_1~5  |
| 베어링   | Y = ln(torque_s) → 예상 로그 토크  | br_torque_cal_1~5 |

공통 계산: e = 실제 로그값 − 예측 로그값 → res = (e − 정상 e 평균) / 정상 e 표준편차 → cal = (res − 그룹별 정상 res 평균) / 그룹별 정상 res 표준편차.

보정 우선순위: 정상 표본 30개 이상 제품 → 정상 표본 30개 이상 grade → 추가 보정 없음. 원본 코드에서는 평균과 표준편차 각각 결측 대체를 수행한다.

---

## 05 나머지 최종 파생변수의 생성 관계

| **원본값 / 중간값**                                     | **변환 및 계산 과정**                                                       | **최종 변수 (개수)**                      |
|---------------------------------------------------------|-----------------------------------------------------------------------------|-------------------------------------------|
| reduction_s, product                                    | 제품별 정상 평균·표준편차로 압하율 표준화                                   | red_z_1~5 (5)                             |
| red_z_1~4                                               | 정상 Z 벡터 평균 차이 V → Vᵀ × 역공분산 × V                                 | red_t2 (1)                                |
| red_z_1~5                                               | 5개 Z 제곱합의 제곱근                                                       | red_dev (1)                               |
| reduction_1, reduction_2, product                       | S1/S2 압하율 비율 → 제품별 정상 Z-score                                     | red_ratio12_z (1)                         |
| roll_speed_s, work_roll_diam_s, torque_s, motor_power_s | omega_s → 기계적 동력 = torque_s × omega_s / 1000 → 모터 전력 / 기계적 동력 | el_power_ratio_1~5 (5)                    |
| wr_force_cal_1~5                                        | 현재 코일 5개 스탠드 중 최대 (절댓값 아님)                                  | wr_max (1)                                |
| br_torque_cal_1~5                                       | 현재 코일 5개 스탠드 중 최대                                                | br_max (1)                                |
| el_power_ratio_1~5                                      | 현재 코일 5개 스탠드 중 최대                                                | el_max (1)                                |
| wr_max, br_max, el_max, data_id                         | 데이터셋별 직전 코일 값; 결측 시 현재 값                                    | wr_max_prev, br_max_prev, el_max_prev (3) |
| product, 정상 학습 제품 목록                            | 정상 학습 표본 30개 이상 제품이면 1, 아니면 0                               | known_product (1)                         |

### 06 최종 분류 모델 입력 30개 검산

| **압하율** | **작업롤** | **베어링** | **전기** | **공통** | **합계** |
|------------|------------|------------|----------|----------|----------|
| 8          | 5          | 5          | 5        | 7        | 30       |

원본 코드의 최종 저장 단계는 FEATURES의 NaN을 0으로 채운다. 압하율 제품별 정상 표본 부족 시 발생하는 결측도 이에 포함된다. 전력 계산은 코드의 단위 변환 가정을 따른다.

출처: 모델학습_전처리_예시 (1).ipynb — add_common, X_of, fit_stats, red_z, calibrate, make_features, FEATURES. 기존 코드 관계를 재구성한 문서이며 신규 학습·성능 검증은 수행하지 않았다.
