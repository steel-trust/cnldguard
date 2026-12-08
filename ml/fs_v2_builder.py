"""Feature engineering copied from the supplied ColdGuard Ridge preprocessing notebook."""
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
ANOMALY_COLUMNS = (
    ['Anomaly_Reduction']
    + [f'Anomaly_WorkRoll_{s}' for s in ST]
    + [f'Anomaly_Bearing_{s}' for s in ST]
    + [f'Anomaly_Electric_{s}' for s in ST]
)


def add_common(df):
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
    return values.groupby(keys).agg(['mean', 'std', 'count'])


def red_z(df, S):
    rcols = [f'reduction_{s}' for s in ST]
    expected = S['red_model'].predict(df[SPEC])
    e = df[rcols].to_numpy() - expected
    z = (e - S['red_e_mean']) / S['red_e_std']
    return pd.DataFrame(z, index=df.index, columns=[f'red_z_{s}' for s in ST])


def fit_stats(df):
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
    P = st['prod'][st['prod']['count'] >= MIN_COILS]
    G = st['grade'][st['grade']['count'] >= MIN_COILS]
    mean = df['product'].map(P['mean']).fillna(df['grade'].map(G['mean'])).fillna(0)
    std = df['product'].map(P['std'].replace(0, np.nan)).fillna(df['grade'].map(G['std'].replace(0, np.nan))).fillna(1)
    return (res - mean) / std


def make_features(df, S):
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


def make_labels(raw):
    missing = [c for c in ANOMALY_COLUMNS if c not in raw.columns]
    if missing:
        raise KeyError(f'라벨 컬럼 누락: {missing}')
    label = raw[KEYS + ANOMALY_COLUMNS].copy()
    for c in ANOMALY_COLUMNS:
        v = label[c].astype(str).str.strip().str.lower().map({'true': 1, 'false': 0, '1': 1, '0': 0, '1.0': 1, '0.0': 0})
        if v.isna().any():
            raise ValueError(f'라벨 확인 필요: {c}')
        label[c] = v.astype(int)
    label['n_labels'] = label[ANOMALY_COLUMNS].sum(axis=1)
    label['y_reduction'] = label['Anomaly_Reduction'].astype(int)
    for typ, short in [('WorkRoll', 'wr'), ('Bearing', 'br'), ('Electric', 'el')]:
        cols = [f'Anomaly_{typ}_{s}' for s in ST]
        label[f'y_{typ.lower()}'] = label[cols].any(axis=1).astype(int)
        n_st = label[cols].sum(axis=1)
        label[f'y_{short}_stand'] = np.where(n_st == 0, 0, np.where(n_st > 1, -1, label[cols].values.argmax(axis=1) + 1))
    return label
