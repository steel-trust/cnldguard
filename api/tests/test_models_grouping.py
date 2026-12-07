"""모델 버전 묶음 계산 테스트 (DB·FastAPI 없이). group_versions만 소스에서 꺼내 시험한다"""
import ast
import datetime as dt
from pathlib import Path

SRC = Path(__file__).resolve().parents[1] / "app" / "main.py"
_tree = ast.parse(SRC.read_text())
from typing import Optional
_ns: dict = {"Optional": Optional}
for node in _tree.body:
    if isinstance(node, ast.FunctionDef) and node.name in ("group_versions", "_metrics"):
        exec(compile(ast.Module([node], []), str(SRC), "exec"), _ns)
    if isinstance(node, ast.Assign) and any(getattr(t, "id", "") in ("DOMAIN_ORDER", "METRIC_KEYS") for t in node.targets):
        exec(compile(ast.Module([node], []), str(SRC), "exec"), _ns)
group_versions = _ns["group_versions"]

NOW = dt.datetime(2026, 12, 7)
DS = ["reduction", "workroll", "bearing", "electrical"]


def _v(vid, tag, d, st, eng, gate=True, manual=False, m=None):
    return dict(version_id=vid, tag=tag, domain=d, rule_version=f"{d}-x-{tag}", status=st, sha256="a" * 12,
                train_data=[3, 4], test_data=5, mlflow_run_id=None, code_commit=None, metrics=m or {},
                gate={"passed": gate, "manual": manual}, engine=eng, approved_by=None, approved_at=None,
                created_at=NOW + dt.timedelta(minutes=vid))


def _rows():
    rows = [_v(i + 1, "v2", d, "retired", "a", m={"recall": 0.99, "FN": 1, "secret": 1}) for i, d in enumerate(DS)]
    rows += [_v(i + 5, "v3", d, "active", "worker", manual=True) for i, d in enumerate(DS)]
    rows += [_v(i + 9, "v4", d, "rejected" if d == "bearing" else "candidate", "worker", gate=d != "bearing")
             for i, d in enumerate(DS)]
    return rows


def test_tags_grouped_newest_first_with_status():
    out = group_versions(_rows(), "worker")
    assert [t["tag"] for t in out["versions"]] == ["v4", "v3", "v2"]
    st = {t["tag"]: (t["status"], t["can_activate"]) for t in out["versions"]}
    assert st == {"v4": ("rejected", False), "v3": ("active", False), "v2": ("retired", True)}
    assert out["active_tag"] == "v3" and out["note"] is None


def test_domain_order_and_metric_whitelist():
    v2 = next(t for t in group_versions(_rows(), "worker")["versions"] if t["tag"] == "v2")
    assert [d["domain"] for d in v2["domains"]] == ["workroll", "bearing", "electrical", "reduction"]
    assert v2["domains"][0]["metrics"] == {"recall": 0.99, "FN": 1}        # 정해진 지표만 내보냄


def test_mode_mismatch_note():
    assert "JUDGE_MODE=worker" in group_versions(_rows(), "a")["note"]


def test_incomplete_tag_cannot_activate():
    rows = [r for r in _rows() if not (r["tag"] == "v2" and r["domain"] == "bearing")]
    v2 = next(t for t in group_versions(rows, "worker")["versions"] if t["tag"] == "v2")
    assert v2["can_activate"] is False
