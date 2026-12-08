"""v10을 판정기(worker)에 올리기 전 준비 (맥 전용, 결과는 git 밖 models/)

1) models/v10/fs_v2_state_b0.json : fs_v2 시작 상태 (직전 코일 값만, 처음엔 비어 있음)
2) models/diag/v10_gate_base.json : 게이트 비교 기준 = 모델팀 v2를 경보선 0.5로 한 번에 채점한 파일 5 성적
   (clean_v2.py --fixed 결과). 같은 모델을 판정기 방식(100코일씩)으로 채점하면 이 값과 같아야 한다
   -> 등록 때 게이트를 그대로 통과하면 어댑터(fs_v2)가 맞다는 확인도 된다

실행: docker compose --profile airflow run --rm -T airflow python /opt/coldguard/ml/prepare_v10_worker.py
"""
import json
from pathlib import Path

import fs_v2

M = Path("/srv/coldguard/models")
src = json.loads((M / "v10" / "metrics.json").read_text())
r = src["results_file5"]["v10_경보선0.5"]
name = {"reduction": "reduction", "workroll": "workroll", "bearing": "bearing", "electric": "electrical"}
# 반올림 없는 값으로 (score()는 재현율 4자리·오경보율 3자리로 반올림해 저장 → 게이트가 같은 값을 탈락시킴)
with open("/srv/coldguard/train/tcm5_dataset_5.csv") as f:
    N = sum(1 for _ in f) - 1
base = {name[t]: {"recall": r[t]["TP"] / max(r[t]["TP"] + r[t]["FN"], 1), "FN": r[t]["FN"], "FP": r[t]["FP"],
                  "false_alarm_per_1000_normal": r[t]["FP"] / max(N - r[t]["TP"] - r[t]["FN"], 1) * 1000,
                  "source": "v2 pkl + 경보선 0.5, 파일 5 한 번에 채점 (clean_v2.py --fixed)"} for t in name}
(M / "diag").mkdir(parents=True, exist_ok=True)
(M / "diag" / "v10_gate_base.json").write_text(json.dumps(base, ensure_ascii=False, indent=1))
(M / "v10" / "fs_v2_state_b0.json").write_text(json.dumps(fs_v2.initial_state(), ensure_ascii=False, indent=1))
print("■ 게이트 기준 (파일 5, 경보선 0.5):")
for d, m in base.items():
    print(f"  {d:10s} 놓침 {m['FN']:2d} 오경보 {m['FP']:2d} 재현율 {m['recall']} 1000당 {m['false_alarm_per_1000_normal']}")
print("■ 저장: models/v10/fs_v2_state_b0.json, models/diag/v10_gate_base.json")
