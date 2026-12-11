"""ColdGuard feature builder — 신규 코일 대응 Ridge 개선 실험판.
출처: ColdGuard_Ridge_전처리_전용(20261210-011237).ipynb, 셀 7~8.
운영 ml/fs_v* 대체용으로 승인된 파일이 아님. 정상 학습 데이터만 fit에 전달한다.
입력은 원본 센서 단위 그대로, data_id/row_num은 생산 순서 식별자.
"""
import numpy as np
import pandas as pd
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler
from sklearn.linear_model import Ridge

ST = [1, 2, 3, 4, 5]
SPEC = ['thickness_entry', 'thickness_exit', 'width', 'ys_entry', 'ys_exit']
MIN_COILS = 30
FEATURES = ([f'red_z_{s}' for s in ST] + ['red_t2', 'red_dev', 'red_ratio12_z']
            + [f'wr_force_cal_{s}' for s in ST] + [f'br_torque_cal_{s}' for s in ST]
            + [f'el_power_ratio_{s}' for s in ST]
            + ['wr_max', 'br_max', 'el_max', 'wr_max_prev', 'br_max_prev', 'el_max_prev', 'known_product'])

def add_common(df):
    """스탠드별 입·출측 두께와 두께 감소량(dh)을 계산해 공통 컬럼으로 더한다"""
    df = df.copy()
    h = df['thickness_entry']
    for s in ST:
        df[f'h_in_{s}'] = h
        df[f'dh_{s}'] = h * df[f'reduction_{s}']
        h = h * (1 - df[f'reduction_{s}'])
        df[f'h_out_{s}'] = h
        df[f'omega_{s}'] = df[f'roll_speed_{s}'] / (df[f'work_roll_diam_{s}'] / 2000)
    df['product'] = df[SPEC].apply(lambda r: '|'.join(f'{v:g}' for v in r), axis=1)
    df['grade'] = df['ys_entry']
    return df

def X_of(df, s, with_force=False):
    # 정상 예측식의 입력 16개 (+ 베어링은 실측 압연력 1개 추가)
    # 이름: red = 압하율, ys = 항복강도, th = 판 두께, ten = 장력, diam = 롤 지름, mil = 롤 주행거리(mileage)
    """스탠드 s의 정상 예측식 입력(로그 변환한 운전 조건 16개, 베어링은 실측 압연력 1개 추가)"""
    X = pd.DataFrame({
        'h_in': np.log(df[f'h_in_{s}']), 'h_out': np.log(df[f'h_out_{s}']),
        'red': np.log(df[f'reduction_{s}']), 'dh': np.log(df[f'dh_{s}']),
        'width': np.log(df['width']), 'ys_in': np.log(df['ys_entry']), 'ys_out': np.log(df['ys_exit']),
        'th_in': np.log(df['thickness_entry']), 'th_out': np.log(df['thickness_exit']),
        'ten_in': np.log(df[f'tension_{s-1}']), 'ten_out': np.log(df[f'tension_{s}']),
        'speed': np.log(df[f'roll_speed_{s}']), 'diam': np.log(df[f'work_roll_diam_{s}']),
        'mil': df[f'work_roll_mileage_{s}'], 'mil_sqrt': np.sqrt(df[f'work_roll_mileage_{s}']),
        'mil_log1p': np.log1p(df[f'work_roll_mileage_{s}'])})
    if with_force:
        X['force'] = np.log(df[f'force_{s}'])
    return X

def group_stats(values, keys):
    # 그룹별 평균(mean)·표준편차(std)·개수(count)
    """그룹별 평균·표준편차·개수"""
    return values.groupby(keys).agg(['mean', 'std', 'count'])

def fit_stats(df):
    # df = 학습 정상 코일만 넣는다. S = stats(통계 묶음)
    """학습 정상 코일로 정상 기준(통계 묶음 S)을 만든다: 압하율 예측식, 제품·강종별 잔차 통계, 등록 제품(정상 30코일 이상)"""
    n = df['product'].value_counts()
    S = {'products': set(n[n >= MIN_COILS].index)}     # 정상 코일 30개 이상인 제품 = known_product 1

    # (1) Reduction: 정상 코일 규격 5개 -> 스탠드별 정상 압하율 5개
    rcols = [f'reduction_{s}' for s in ST]
    model = make_pipeline(StandardScaler(), Ridge(alpha=1.0)).fit(df[SPEC], df[rcols])
    expected = pd.DataFrame(model.predict(df[SPEC]), index=df.index, columns=rcols)
    e = df[rcols] - expected
    S['red_model'] = model
    S['red_e_mean'] = e.mean().to_numpy()
    S['red_e_std'] = e.std().to_numpy()
    if not np.isfinite(S['red_e_std']).all() or (S['red_e_std'] <= 0).any():
        raise ValueError('압하율 정상 잔차 표준편차 확인')
    # 실제 S1/S2 비율과 예측 S1/S2 비율의 차이
    ratio_e = df.reduction_1 / df.reduction_2 - expected.reduction_1 / expected.reduction_2
    S['ratio_e_mean'], S['ratio_e_std'] = ratio_e.mean(), ratio_e.std()
    if not np.isfinite(ratio_e).all() or not np.isfinite(S['ratio_e_std']) or S['ratio_e_std'] <= 0:
        raise ValueError('압하율 비율 잔차 확인')
    Z = red_z(df, S).iloc[:, :4]
    S['z_mean'] = Z.mean().to_numpy()
    S['z_inv_cov'] = np.linalg.pinv(Z.cov().to_numpy())

    # (2) 작업롤·베어링: 정상 예측식 + 차이의 평균·표준편차 + 제품별/강종별 보정값
    for name, y_col, with_force in [('wr', 'force', False), ('br', 'torque', True)]:
        for s in ST:
            X, y = X_of(df, s, with_force), np.log(df[f'{y_col}_{s}'])
            model = make_pipeline(StandardScaler(), Ridge(alpha=1.0)).fit(X, y)
            e = y - model.predict(X)                      # e = 실제 − 예측 (차이)
            res = (e - e.mean()) / e.std()                # res = residual(잔차), 정상 흔들림 크기로 나눈 값
            S[f'{name}_{s}'] = dict(model=model, e_mean=e.mean(), e_std=e.std(),
                                    prod=group_stats(res, df['product']), grade=group_stats(res, df['grade']))
    return S

def red_z(df, S):
    """스탠드별 압하율이 정상 예측값에서 벗어난 정도(z 점수)"""
    rcols = [f'reduction_{s}' for s in ST]
    expected = S['red_model'].predict(df[SPEC])
    e = df[rcols].to_numpy() - expected
    z = (e - S['red_e_mean']) / S['red_e_std']
    return pd.DataFrame(z, index=df.index, columns=[f'red_z_{s}' for s in ST])

def calibrate(res, df, st):
    # cal = calibrated(보정된 값). 제품별 보정(P) → 없으면 강종(ys_entry)별(G) → 그것도 없으면 보정 없음
    """잔차를 제품별 통계로 보정한다. 제품 통계가 없으면 강종별, 그것도 없으면 보정 없이"""
    P = st['prod'][st['prod']['count'] >= MIN_COILS]
    G = st['grade'][st['grade']['count'] >= MIN_COILS]
    mean = df['product'].map(P['mean']).fillna(df['grade'].map(G['mean'])).fillna(0)
    std = df['product'].map(P['std'].replace(0, np.nan)).fillna(df['grade'].map(G['std'].replace(0, np.nan))).fillna(1)
    return (res - mean) / std

def make_features(df, S):
    """정상 기준 S로 판정 피처를 만든다 (분야별: 압하 T²·편차, 작업롤·베어링 잔차, 전기 전력비 등)"""
    f = red_z(df, S)          # f = 만들고 있는 파생 컬럼 표 (features)

    # Reduction
    V = f[[f'red_z_{s}' for s in [1, 2, 3, 4]]].values - S['z_mean']
    f['red_t2'] = np.einsum('ij,jk,ik->i', V, S['z_inv_cov'], V)        # t2 = T²: 1~4번 z가 함께 벗어난 정도
    f['red_dev'] = np.sqrt((f[[f'red_z_{s}' for s in ST]] ** 2).sum(axis=1, min_count=5))
    expected = S['red_model'].predict(df[SPEC])
    ratio_e = df.reduction_1 / df.reduction_2 - expected[:, 0] / expected[:, 1]
    f['red_ratio12_z'] = (ratio_e - S['ratio_e_mean']) / S['ratio_e_std']

    # 작업롤 (압연력) · 베어링 (압연력을 넣은 토크)
    for name, y_col, with_force, out in [('wr', 'force', False, 'wr_force_cal'), ('br', 'torque', True, 'br_torque_cal')]:
        for s in ST:
            st = S[f'{name}_{s}']
            e = np.log(df[f'{y_col}_{s}']) - st['model'].predict(X_of(df, s, with_force))
            res = (e - st['e_mean']) / st['e_std']
            f[f'{out}_{s}'] = calibrate(res, df, st)

    # 전기 (학습 통계 필요 없음)
    for s in ST:
        f[f'el_power_ratio_{s}'] = df[f'motor_power_{s}'] / (df[f'torque_{s}'] * df[f'omega_{s}'] / 1000)

    for name, out in [('wr', 'wr_force_cal'), ('br', 'br_torque_cal'), ('el', 'el_power_ratio')]:
        f[f'{name}_max'] = f[[f'{out}_{s}' for s in ST]].max(axis=1)       # max = 5개 스탠드 중 최댓값
    f['known_product'] = df['product'].isin(S['products']).astype(int)
    return f

def fit_feature_stats(normal_train):
    """정상 학습 코일 원본으로만 정상 기준을 학습한다. 호출자가 정상 여부를 확인한다."""
    if normal_train.empty:
        raise ValueError('정상 학습 데이터가 비어 있습니다.')
    data = add_common(normal_train)
    stats = fit_stats(data)
    feat = make_features(data, stats)
    stats['red_t2_thr'] = feat['red_t2'].quantile(0.998)
    stats['br_thr'] = {s: feat[f'br_torque_cal_{s}'].max() for s in ST}
    return stats


def build_model_features(raw, stats):
    """생산 순서로 정렬된 원본 코일 -> 30개 모델 입력. 데이터셋 경계에서 PREV 초기화.
    전체 배치 기준이며, 배치를 나누어 호출하면 직전 배치의 코일은 전달되지 않는다.
    """
    if not {'data_id', 'row_num'}.issubset(raw.columns):
        raise ValueError('data_id, row_num 컬럼이 필요합니다.')
    if raw[['data_id', 'row_num']].isna().any().any() or raw.duplicated(['data_id', 'row_num']).any():
        raise ValueError('코일 식별자 결측 또는 중복')
    if not raw.index.is_unique:
        raise ValueError('인덱스 중복: reset_index(drop=True) 후 호출하세요.')
    if not raw.groupby('data_id', sort=False)['row_num'].apply(lambda x: x.is_monotonic_increasing).all():
        raise ValueError('data_id별 row_num 생산 순서로 정렬하세요.')
    data = add_common(raw)
    feat = make_features(data, stats)
    for c in ['wr_max', 'br_max', 'el_max']:
        feat[f'{c}_prev'] = feat.groupby(data['data_id'])[c].shift(1).fillna(feat[c])
    result = feat[FEATURES].copy()
    if not np.isfinite(result.to_numpy()).all():
        raise ValueError('파생변수 결측/무한대: 원본 센서와 분모 확인')
    return result
