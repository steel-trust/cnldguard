#!/usr/bin/env bash
# (맥) Airflow에서 승인한 CT 재학습 모델을 운영 서버에 올리고 전환한다
# 사용: bash scripts/publish_ct_model.sh <store> <버전>     예: bash scripts/publish_ct_model.sh ct_auto v13
#   coldguard_ct_weekly DAG의 deploy_to_server 단계가 부른다 (맥에서 손으로 불러도 됨)
# 서버로 가는 것: model.pkl, meta.json(지표 숫자·sha256), fs_v2_state_b0.json — 정답 라벨·데이터는 가지 않는다
# 필요한 환경변수
#   DEPLOY_SERVER   예: ubuntu@13.210.156.66     (비어 있으면 아무것도 안 하고 끝)
#   DEPLOY_KEY      배포 전용 키 파일 (기본: /opt/airflow/deploy-key/id, 맥에서는 ~/.ssh/coldguard_deploy)
#   DEPLOY_APP_DIR  서버 저장소 폴더 (기본: ~/cnldguard)
set -euo pipefail
STORE="${1:-}"; VER="${2:-}"
[ -n "$STORE" ] && [ -n "$VER" ] || { echo "사용: bash scripts/publish_ct_model.sh <store> <버전>" >&2; exit 1; }
if [ -z "${DEPLOY_SERVER:-}" ]; then echo "DEPLOY_SERVER가 비어 있어 서버 반영을 건너뜁니다"; exit 0; fi
HERE="$(cd "$(dirname "$0")/.." && pwd)"
MODELS="${MODEL_STORE:-$HERE/models}"
ML="${ML_PATH:-$HERE/ml}"
[ -d "$ML" ] || ML=/opt/coldguard/ml
SRC="$MODELS/$STORE/$VER"
BASE="$MODELS/v10a/fs_v2_state_b0.json"        # fs_v2 기준선 시작 상태 (v10과 같은 피처 설정)
for f in "$SRC/model.pkl" "$SRC/metrics.json" "$BASE"; do [ -f "$f" ] || { echo "$f 가 없습니다" >&2; exit 1; }; done

# ssh는 키 권한이 넓으면 거부한다 → 임시 복사본을 600으로
KEY_SRC="${DEPLOY_KEY:-/opt/airflow/deploy-key/id}"
[ -f "$KEY_SRC" ] || { echo "배포 키가 없습니다: $KEY_SRC" >&2; exit 1; }
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
install -m 600 "$KEY_SRC" "$TMP/key"
SSH=(ssh -i "$TMP/key" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile="$TMP/known_hosts" -o ConnectTimeout=15)
APP="${DEPLOY_APP_DIR:-cnldguard}"

TAG=$(python3 "$ML/ct_publish.py" "$SRC/metrics.json" "$TMP/meta.json")
echo "▶ $STORE/$VER → 서버 태그 $TAG ($DEPLOY_SERVER)"
cp "$SRC/model.pkl" "$BASE" "$TMP/"
tar -C "$TMP" -cf - model.pkl meta.json fs_v2_state_b0.json \
  | "${SSH[@]}" "$DEPLOY_SERVER" "mkdir -p $APP/models/$TAG && tar -xf - -C $APP/models/$TAG"
"${SSH[@]}" "$DEPLOY_SERVER" "cd $APP && bash scripts/register_published_model.sh $TAG"
echo "■ 서버 반영 완료: 운영 모델 $TAG (되돌리기는 Airflow·MLflow 쪽에서. 대시보드는 판정 결과로 확인)"
