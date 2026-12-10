#!/usr/bin/env bash
# 표면 판정 모델(CV 팀 YOLO, 선형 긁힘)을 등록하고 운영으로 올린다. 여러 번 실행해도 같음
# 사용 (서버, 저장소 폴더): bash scripts/register_surface_model.sh [onnx 경로]
#   기본 onnx: models/cv/yolo_best.onnx  (git 밖. 없으면 경로를 인자로)
# 순서
#   1. onnx를 models/cv/yolo_best.onnx 로 두고 sha256 계산 (이미 있는데 내용이 다르면 거부: 덮어쓰기 금지)
#   2. 규칙 surface-yolo-v1 (기준값 0.20) + 모델 버전 candidate 등록
#      지표는 CV 팀 시험셋(91장) 결과, 게이트 = 서버 지연 p95 275ms < 500ms (RT-DETR 992ms 탈락)
#   3. 관리자 승인(promote_version) → active, 파일 5 표면 운영 실행(model_run) 켜기
# 판정기(cv-worker)는 active 버전 + sha256 일치 + 모델 저장소 안 파일만 쓴다
set -euo pipefail
cd "$(dirname "$0")/.."
SRC="${1:-models/cv/yolo_best.onnx}"
DST="models/cv/yolo_best.onnx"
[ -f "$SRC" ] || { echo "onnx 파일이 없습니다: $SRC" >&2; exit 1; }
mkdir -p models/cv
if [ "$(realpath "$SRC")" != "$(realpath -m "$DST")" ]; then
  if [ -e "$DST" ] && ! cmp -s "$SRC" "$DST"; then
    echo "$DST 가 이미 있고 내용이 다릅니다. 덮어쓰지 않습니다" >&2; exit 1
  fi
  cp -n "$SRC" "$DST"
fi
if command -v sha256sum >/dev/null; then SHA=$(sha256sum "$DST" | cut -d' ' -f1)
else SHA=$(shasum -a 256 "$DST" | cut -d' ' -f1); fi
echo "모델 파일: $DST  sha256: $SHA"
for s in 1 2 3 4 5; do
  [ -f "models/cv/videos/cam_s$s.mp4" ] || echo "경고: models/cv/videos/cam_s$s.mp4 없음 (판정기가 멈춤)" >&2
done

docker compose exec -T db sh -c 'psql -v ON_ERROR_STOP=1 -q -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v sha="'"$SHA"'"' <<'SQL'
SELECT to_regclass('tcm.surface_state') IS NOT NULL AS ok \gset
\if :ok
\else
  \echo 'DB에 표면 구조가 없습니다. 먼저: bash scripts/apply_surface_db.sh'
  \quit
\endif
BEGIN;
INSERT INTO tcm.rule (rule_version, domain, method, model_name, description, params)
VALUES ('surface-yolo-v1', 'surface', 'ml', 'YOLOv8 선형 긁힘',
        'CV 팀 CR7-DET 선형 긁힘 검출. S5 2장(0.2초) 같은 자리면 확정, S4→S1 거슬러 원인 스탠드',
        '{"model_kind": "yolo", "threshold": 0.2, "frames": 2, "frame_gap_s": 0.2}')
ON CONFLICT (rule_version) DO NOTHING;

INSERT INTO tcm.model_version (rule_version, domain, status, artifact_path, sha256, train_data, test_data,
                               params, metrics, gate)
SELECT 'surface-yolo-v1', 'surface', 'candidate', '/srv/coldguard/models/cv/yolo_best.onnx', :'sha', '{7}', 8,
       '{"model_kind": "yolo", "threshold": 0.2, "imgsz": 640}',
       '{"recall": 0.792, "precision": 0.610, "n_test_images": 91, "server_p95_ms": 275,
         "source": "CV 팀 시험셋 평가 (CR7-DET test)"}',
       '{"passed": true, "rule": "서버 CPU 지연 p95 < 500ms",
         "result": "YOLO 275ms 통과, RT-DETR 992ms 탈락 (m7i-flex.large)"}'
WHERE NOT EXISTS (SELECT 1 FROM tcm.model_version WHERE rule_version = 'surface-yolo-v1');

SELECT status = 'candidate' AS need_promote FROM tcm.model_version WHERE rule_version = 'surface-yolo-v1' \gset
\if :need_promote
SELECT version_id, status FROM tcm.promote_version(
    (SELECT version_id FROM tcm.model_version WHERE rule_version = 'surface-yolo-v1'),
    (SELECT user_id FROM tcm.app_user WHERE role = 'admin' AND is_active ORDER BY user_id LIMIT 1));
\endif

UPDATE tcm.model_run SET is_active = false
 WHERE data_id = 5 AND domain = 'surface' AND is_active AND rule_version <> 'surface-yolo-v1';
INSERT INTO tcm.model_run (rule_version, domain, data_id, is_active, note)
SELECT 'surface-yolo-v1', 'surface', 5, true, '표면 카메라 5대 B안 (시뮬레이션 영상)'
WHERE NOT EXISTS (SELECT 1 FROM tcm.model_run WHERE data_id = 5 AND domain = 'surface' AND is_active);
COMMIT;

SELECT v.rule_version, v.status, left(v.sha256, 12) AS sha, r.run_id, r.is_active
FROM tcm.model_version v JOIN tcm.model_run r USING (rule_version)
WHERE v.rule_version = 'surface-yolo-v1' AND r.data_id = 5;
SQL
echo "등록 끝. 판정기 켜기: docker compose --profile cam up -d --build cv-worker  ·  로그: docker compose logs -f cv-worker"
