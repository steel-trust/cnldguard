"""판정 변환 테스트 (DB·모델 없이). 실행: cd worker && python -m pytest -q tests"""
import sys
from pathlib import Path

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "worker" / "app"), str(ROOT / "ml")]
import fs_v3 as F  # noqa: E402
from judge_v3 import STAND_MAP, to_judgment_rows, wide_from_db  # noqa: E402


def _db_rows(n=3, first_row=10):
    coils, stands = [], []
    for i in range(n):
        cid = 1000 + i
        coils.append({"coil_id": cid, "data_id": 5, "row_num": first_row + i, "tension_0": 50.0 + i,
                      "thickness_entry": 2.5, "thickness_exit": 0.7, "width": 1200.0,
                      "ys_entry": 300.0, "ys_exit": 600.0})
        for s in range(1, 6):
            row = {"coil_id": cid, "stand": s, "roll_id": 500 + s}
            for k in STAND_MAP:
                row[k] = float(s * 10 + i)
            stands.append(row)
    return coils, stands


def test_wide_from_db_makes_csv_shape():
    coils, stands = _db_rows()
    w = wide_from_db(coils, stands)
    assert list(w.row_num) == [10, 11, 12]
    # DB tension_exit → 원본 이름 tension_s, 나머지 이름은 그대로
    assert w.loc[0, "tension_3"] == 30.0 and w.loc[2, "force_5"] == 52.0
    assert w.loc[0, "roll_id_4"] == 504
    need = F.SPEC + ["tension_0"] + [f"{c}_{s}" for c in F.STAND_COLS for s in F.ST]
    assert set(need) <= set(w.columns)


def test_wide_from_db_drops_coil_missing_stand():
    coils, stands = _db_rows()
    stands = [s for s in stands if not (s["coil_id"] == 1001 and s["stand"] == 3)]
    w = wide_from_db(coils, stands)
    assert list(w.row_num) == [10, 12]


def _feat(n=2):
    f = pd.DataFrame({"data_id": 5, "row_num": range(n), "coil_id": [1000 + i for i in range(n)],
                      "known_product": 1, "input_ok": 1, "baseline_version": "b0"})
    for c in F.FEATURES:
        if c not in f:
            f[c] = 0.0
    f.loc[0, ["wr_force_cal_1", "wr_force_cal_4"]] = [1.0, 3.0]        # 코일 0: 작업롤 최대 S4
    f.loc[0, ["br_torque_cal_2"]] = [5.0]                                # 코일 0: 베어링 최대 S2
    return f


def _ml(feat, preds):
    out = feat[["data_id", "row_num", "coil_id"]].copy()
    for k, (p, y) in preds.items():
        out[f"{k}_prob"] = p
        out[f"{k}_pred"] = y
    return out


THR = {"reduction": 0.5, "workroll": 0.74, "bearing": 0.9, "electric": 0.5}


def test_stand_rule_and_counts():
    feat = _feat()
    ml = _ml(feat, {"reduction": ([0.9, 0.1], [1, 0]), "workroll": ([0.8, 0.1], [1, 0]),
                    "bearing": ([0.1, 0.1], [0, 0]), "electric": ([0.1, 0.1], [0, 0])})
    roll = pd.DataFrame({"coil_id": feat.coil_id, **{f"roll_id_{s}": [500 + s, 600 + s] for s in range(1, 6)}})
    rows = pd.DataFrame(to_judgment_rows(feat, ml, THR, roll_ids=roll))
    assert len(rows) == 2 * (1 + 5 * 3)                                  # 코일 2 × (압하 1 + 스탠드 분야 3×5)
    wr = rows[(rows.domain == "workroll") & (rows.coil_id == 1000)]
    assert list(wr[wr.decision == "inspect"].stand) == [4]               # 가장 큰 wr_force_cal 스탠드만
    assert wr.set_index("stand").loc[4, "roll_id"] == 504
    assert rows[(rows.domain == "reduction") & (rows.coil_id == 1000)].decision.item() == "inspect"
    assert rows[rows.domain == "reduction"].stand.isna().all()
    assert (rows[rows.domain != "workroll"].roll_id.isna()).all()


def test_hold_applies_to_all_stands_and_marks_new_product():
    feat = _feat()
    feat.loc[1, "known_product"] = 0
    ml = _ml(feat, {"reduction": ([0.1, np.nan], [0, -1]), "workroll": ([0.1, np.nan], [0, -1]),
                    "bearing": ([0.1, np.nan], [0, -1]), "electric": ([0.1, 0.9], [0, 1])})
    rows = pd.DataFrame(to_judgment_rows(feat, ml, THR))
    c1 = rows[rows.coil_id == 1001]
    assert set(c1[c1.domain.isin(["reduction", "workroll", "bearing"])].decision) == {"hold"}
    assert c1[c1.domain == "reduction"].prob.isna().all()                # 확률 없음 = 비움 (0 아님)
    assert c1.product_is_new.all()
    assert (c1[c1.domain == "electrical"].decision == "inspect").sum() == 1


def test_baseline_version_recorded():
    feat = _feat()
    ml = _ml(feat, {k: ([0.1, 0.1], [0, 0]) for k in THR})
    rows = to_judgment_rows(feat, ml, THR)
    assert all(r["features"]["baseline_version"] == "b0" for r in rows)



def test_learning_flag_recorded_for_new_product():
    """fs_v2n: 새 제품 학습 중(learning=1)이면 판정 기록에 남겨 화면에서 '새 제품 학습 중'으로 보이게"""
    feat = _feat()
    feat["learning"] = [0, 1]
    ml = _ml(feat, {k: ([0.1, 0.1], [0, 0]) for k in THR})
    rows = pd.DataFrame(to_judgment_rows(feat, ml, THR))
    got = rows.groupby("coil_id")["features"].apply(lambda s: {f.get("learning") for f in s})
    assert got.loc[1000] == {0} and got.loc[1001] == {1}


def test_no_learning_column_means_no_flag():
    feat = _feat()
    ml = _ml(feat, {k: ([0.1, 0.1], [0, 0]) for k in THR})
    assert all("learning" not in r["features"] for r in to_judgment_rows(feat, ml, THR))

def test_psi_detects_shift_and_ignores_same():
    import drift as D
    rng = np.random.default_rng(0)
    cols = ("force_1",)
    ref_raw = pd.DataFrame({"force_1": rng.normal(0, 1, 2000)})
    ref = D.reference(ref_raw, cols)
    same = D.psi(ref, pd.DataFrame({"force_1": rng.normal(0, 1, 500)}))["force_1"]
    moved = D.psi(ref, pd.DataFrame({"force_1": rng.normal(1.0, 1, 500)}))["force_1"]
    assert same < 0.1 < D.PSI_FLAG < moved


def test_psi_constant_column_flags_only_when_changed():
    import drift as D
    ref = D.reference(pd.DataFrame({"width": np.full(1000, 1200.0)}), ("width",))
    assert D.psi(ref, pd.DataFrame({"width": np.full(100, 1200.0)}))["width"] < 0.01
    assert D.psi(ref, pd.DataFrame({"width": np.full(100, 1000.0)}))["width"] > D.PSI_FLAG
