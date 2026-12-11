"""모델팀 ColdGuard_feature_builder.py 의 피처 부분 (판정기용)

원본: '버전2 재현' 폴더 ColdGuard_feature_builder.py (sha256 c09b4de793cb5100…)
바꾼 것: 정답 라벨을 다루는 ANOMALY_COLUMNS, make_labels 두 개만 뺐다 (CI 규칙: 운영 코드에 라벨 이름 금지)
나머지 피처 계산은 원본과 한 글자도 다르지 않다. 라벨이 필요한 평가·학습(clean_v2·ct_weekly)은 원본(models/v2r)을 쓴다
"""
import numpy as np
import pandas as pd
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler
from sklearn.linear_model import Ridge

ST = [1, 2, 3, 4, 5]
SPEC = ['thickness_entry', 'thickness_exit', 'width', 'ys_entry', 'ys_exit']
MIN_COILS = 30

FEATURES = (
    [f'red_z_{s}' for s in ST]
    + ['red_t2', 'red_dev', 'red_ratio12_z']
    + [f'wr_force_cal_{s}' for s in ST]
    + [f'br_torque_cal_{s}' for s in ST]
    + [f'el_power_ratio_{s}' for s in ST]
    + ['wr_max', 'br_max', 'el_max', 'wr_max_prev', 'br_max_prev', 'el_max_prev', 'known_product']
)
TYPES = ['reduction', 'workroll', 'bearing', 'electric']
TARGETS = ['y_' + t for t in TYPES]
KEYS = ['data_id', 'row_num', 'coil_id']
# (라벨 컬럼 목록 ANOMALY_COLUMNS 제거: 운영 판정 코드에 정답 라벨 이름을 두지 않음)


def add_common(df):
    """스탠드별 입·출측 두께와 두께 감소량(dh)을 공통 컬럼으로 더한다"""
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
    """스탠드 s의 정상 예측식 입력(로그 변환한 운전 조건, 베어링은 실측 압연력 추가)"""
    X = pd.DataFrame({
        'h_in': np.log(df[f'h_in_{s}']), 'h_out': np.log(df[f'h_out_{s}']),
        'red': np.log(df[f'reduction_{s}']), 'dh': np.log(df[f'dh_{s}']),
        'width': np.log(df['width']), 'ys_in': np.log(df['ys_entry']), 'ys_out': np.log(df['ys_exit']),
        'th_in': np.log(df['thickness_entry']), 'th_out': np.log(df['thickness_exit']),
        'ten_in': np.log(df[f'tension_{s-1}']), 'ten_out': np.log(df[f'tension_{s}']),
        'speed': np.log(df[f'roll_speed_{s}']), 'diam': np.log(df[f'work_roll_diam_{s}']),
        'mil': df[f'work_roll_mileage_{s}'], 'mil_sqrt': np.sqrt(df[f'work_roll_mileage_{s}']),
        'mil_log1p': np.log1p(df[f'work_roll_mileage_{s}'])
    })
    if with_force:
        X['force'] = np.log(df[f'force_{s}'])
    return X


def group_stats(values, keys):
    """그룹별 평균·표준편차·개수"""
    return values.groupby(keys).agg(['mean', 'std', 'count'])


def red_z(df, S):
    """스탠드별 압하율이 정상 예측값에서 벗어난 정도(z 점수)"""
    rcols = [f'reduction_{s}' for s in ST]
    expected = S['red_model'].predict(df[SPEC])
    e = df[rcols].to_numpy() - expected
    z = (e - S['red_e_mean']) / S['red_e_std']
    return pd.DataFrame(z, index=df.index, columns=[f'red_z_{s}' for s in ST])


def fit_stats(df):
    """학습 정상 코일로 정상 기준(통계 묶음 S)을 만든다 (모델팀 원본 피처 코드)"""
    n = df['product'].value_counts()
    S = {'products': set(n[n >= MIN_COILS].index)}

    rcols = [f'reduction_{s}' for s in ST]
    model = make_pipeline(StandardScaler(), Ridge(alpha=1.0)).fit(df[SPEC], df[rcols])
    expected = pd.DataFrame(model.predict(df[SPEC]), index=df.index, columns=rcols)
    e = df[rcols] - expected
    S['red_model'] = model
    S['red_e_mean'] = e.mean().to_numpy()
    S['red_e_std'] = e.std().to_numpy()
    if not np.isfinite(S['red_e_std']).all() or (S['red_e_std'] <= 0).any():
        raise ValueError('압하율 정상 잔차 표준편차 확인')

    ratio_e = df.reduction_1 / df.reduction_2 - expected.reduction_1 / expected.reduction_2
    S['ratio_e_mean'], S['ratio_e_std'] = ratio_e.mean(), ratio_e.std()
    if not np.isfinite(ratio_e).all() or not np.isfinite(S['ratio_e_std']) or S['ratio_e_std'] <= 0:
        raise ValueError('압하율 비율 잔차 확인')
    Z = red_z(df, S).iloc[:, :4]
    S['z_mean'] = Z.mean().to_numpy()
    S['z_inv_cov'] = np.linalg.pinv(Z.cov().to_numpy())

    for name, y_col, with_force in [('wr', 'force', False), ('br', 'torque', True)]:
        for s in ST:
            X, y = X_of(df, s, with_force), np.log(df[f'{y_col}_{s}'])
            model = make_pipeline(StandardScaler(), Ridge(alpha=1.0)).fit(X, y)
            e = y - model.predict(X)
            res = (e - e.mean()) / e.std()
            S[f'{name}_{s}'] = dict(
                model=model, e_mean=e.mean(), e_std=e.std(),
                prod=group_stats(res, df['product']),
                grade=group_stats(res, df['grade'])
            )
    return S


def calibrate(res, df, st):
    """잔차를 제품별 통계로 보정 (없으면 강종별, 그것도 없으면 보정 없음)"""
    P = st['prod'][st['prod']['count'] >= MIN_COILS]
    G = st['grade'][st['grade']['count'] >= MIN_COILS]
    mean = df['product'].map(P['mean']).fillna(df['grade'].map(G['mean'])).fillna(0)
    std = df['product'].map(P['std'].replace(0, np.nan)).fillna(df['grade'].map(G['std'].replace(0, np.nan))).fillna(1)
    return (res - mean) / std


def make_features(df, S):
    """정상 기준 S로 분야별 판정 피처를 만든다 (모델팀 원본 피처 코드)"""
    f = red_z(df, S)
    V = f[[f'red_z_{s}' for s in [1, 2, 3, 4]]].values - S['z_mean']
    f['red_t2'] = np.einsum('ij,jk,ik->i', V, S['z_inv_cov'], V)
    f['red_dev'] = np.sqrt((f[[f'red_z_{s}' for s in ST]] ** 2).sum(axis=1, min_count=5))
    expected = S['red_model'].predict(df[SPEC])
    ratio_e = df.reduction_1 / df.reduction_2 - expected[:, 0] / expected[:, 1]
    f['red_ratio12_z'] = (ratio_e - S['ratio_e_mean']) / S['ratio_e_std']

    for name, y_col, with_force, out in [('wr', 'force', False, 'wr_force_cal'), ('br', 'torque', True, 'br_torque_cal')]:
        for s in ST:
            st = S[f'{name}_{s}']
            e = np.log(df[f'{y_col}_{s}']) - st['model'].predict(X_of(df, s, with_force))
            res = (e - st['e_mean']) / st['e_std']
            f[f'{out}_{s}'] = calibrate(res, df, st)

    for s in ST:
        f[f'el_power_ratio_{s}'] = df[f'motor_power_{s}'] / (df[f'torque_{s}'] * df[f'omega_{s}'] / 1000)

    for name, out in [('wr', 'wr_force_cal'), ('br', 'br_torque_cal'), ('el', 'el_power_ratio')]:
        f[f'{name}_max'] = f[[f'{out}_{s}' for s in ST]].max(axis=1)
    f['known_product'] = df['product'].isin(S['products']).astype(int)
    return f


def build_model_features(df, stats):
    """입력 원본 행에 notebook의 공통 파생변수와 30개 피처를 생성."""
    data = add_common(df)
    feat = make_features(data, stats)
    for c in ['wr_max', 'br_max', 'el_max']:
        feat[f'{c}_prev'] = feat.groupby(data['data_id'])[c].shift(1).fillna(feat[c])
    master = pd.concat([data[KEYS].reset_index(drop=True), feat[FEATURES].reset_index(drop=True)], axis=1)
    if len(master) != len(df):
        raise AssertionError('피처 행 수가 원본과 다름')
    if not np.isfinite(master[FEATURES].to_numpy()).all():
        raise ValueError('파생변수 결측/무한대: 원본 센서와 분모 확인')
    return data, feat, master
