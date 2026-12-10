"""판정기 안전장치 단위 테스트 (DB 없이)

판정기는 운영 모델 파일을 열기 전에 반드시 확인한다:
  - 승인(active)된 모델 버전만, 등록된 sha256과 같은 파일만, 모델 저장소 안의 파일만
  - 4개 분야가 같은 모델 파일·피처 세트를 써야 함
하나라도 어기면 StopWorker로 멈춘다 (잘못된 모델로 판정하느니 멈추는 게 안전).
"""
import hashlib
import sys
from pathlib import Path

import joblib
import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "worker" / "app"), str(ROOT / "ml")]
import main as W  # noqa: E402


@pytest.fixture
def store(tmp_path, monkeypatch):
    root = tmp_path / "models"
    (root / "v10a").mkdir(parents=True)
    pkl = root / "v10a" / "model.pkl"
    joblib.dump({"models": {}, "thresholds": {}, "baseline_file": "b0.json"}, pkl)
    (root / "v10a" / "b0.json").write_text("{}")
    monkeypatch.setattr(W, "MODEL_ROOT", root.resolve())
    sha = hashlib.sha256(pkl.read_bytes()).hexdigest()
    return pkl, sha


def runs(pkl, sha, **over):
    base = {"artifact_path": str(pkl), "sha256": sha, "version_id": 1, "version_status": "active",
            "params": {"feature_set": "fs_v2", "threshold": 0.5}}
    out = []
    for d in ["reduction", "workroll", "bearing", "electrical"]:
        r = {**base, "domain": d, "params": dict(base["params"])}
        r.update(over.get(d, {}))
        out.append(r)
    return out


def test_loads_when_everything_matches(store):
    pkl, sha = store
    bundle, got_sha, fset, thr, base = W.ModelCache().get(runs(pkl, sha))
    assert got_sha == sha and fset == "fs_v2" and base.name == "b0.json"
    assert set(thr.values()) == {0.5}


def test_stops_on_sha_mismatch(store):
    pkl, _ = store
    with pytest.raises(W.StopWorker, match="sha256"):
        W.ModelCache().get(runs(pkl, "0" * 64))


def test_stops_when_version_not_approved(store):
    pkl, sha = store
    with pytest.raises(W.StopWorker, match="active"):
        W.ModelCache().get(runs(pkl, sha, workroll={"version_status": "candidate"}))


def test_stops_when_file_outside_model_store(store, tmp_path):
    _, _ = store
    out = tmp_path / "evil.pkl"
    joblib.dump({}, out)
    sha = hashlib.sha256(out.read_bytes()).hexdigest()
    with pytest.raises(W.StopWorker, match="저장소 밖"):
        W.ModelCache().get(runs(out, sha))


def test_stops_when_domains_use_different_files(store):
    pkl, sha = store
    with pytest.raises(W.StopWorker, match="하나가 아닙니다"):
        W.ModelCache().get(runs(pkl, sha, bearing={"sha256": "1" * 64}))


def test_stops_on_unknown_feature_set(store):
    pkl, sha = store
    r = runs(pkl, sha)
    for x in r:
        x["params"]["feature_set"] = "fs_v99"
    with pytest.raises(W.StopWorker, match="피처 세트"):
        W.ModelCache().get(r)


# ---------- 피처 세트별 process_batch 인자 (TDD: batch_kwargs를 먼저 테스트로 정의) ----------
def test_batch_kwargs_fs_v2_gets_bundle():
    b = {"models": "M", "stats": "S"}
    kw = W.batch_kwargs(W.FEATURE_SETS["fs_v2"], b, {"workroll": 0.5})
    assert kw["bundle"] is b            # 고정 기준선(Ridge)이 pkl 안에 있으므로 묶음째 넘겨야 한다


def test_batch_kwargs_fs_v4_gets_models_and_thresholds():
    kw = W.batch_kwargs(W.FEATURE_SETS["fs_v4"], {"models": "M"}, {"workroll": 0.5})
    assert kw == {"models": "M", "thresholds": {"workroll": 0.5}}


def test_batch_kwargs_fs_v3_gets_nothing_extra():
    assert W.batch_kwargs(W.FEATURE_SETS["fs_v3"], {"models": "M"}, {}) == {}


def test_batch_kwargs_fs_v2n_gets_bundle():
    b = {"models": "M", "stats": "S"}
    assert W.batch_kwargs(W.FEATURE_SETS["fs_v2n"], b, {})["bundle"] is b
