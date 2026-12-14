#!/usr/bin/env bash
# pull 방식 자동 배포 (GitOps): 서버가 스스로 GitHub main을 확인해 바뀌었으면 적용한다
# systemd 타이머가 3분마다 실행한다 (deploy/coldguard-gitops.timer, 설치: scripts/install_gitops.sh)
#
# 순서
#   0) 다른 실행이 돌고 있으면 건너뜀 (flock)
#   1) 서버에서 손으로 바꾼 파일이 있으면 멈춤 (어긋남) → 덮어쓰지 않는다              종료 2
#   2) git fetch → main이 그대로면: health만 확인, 꺼져 있으면 컨테이너를 다시 띄움   종료 0 / 4
#   3) DB 구조(db/)가 바뀌었으면 멈춤 → apply_*.sh를 손으로 돌린 뒤 ALLOW_DB_CHANGE=1 종료 5
#   4) .env.example이 바뀌었으면 경고만 (서버 .env는 git 밖)
#   5) 새 커밋으로 바꾸고 docker compose up -d --build → health 확인
#   6) health 실패면 직전 커밋으로 되돌리고 다시 띄움. 그 커밋은 기억해 두고 다시 시도하지 않음  종료 6
# 지키는 것: .env·DB 볼륨·models/는 건드리지 않는다 (git 밖). down -v 금지
# 로그: journalctl -u coldguard-gitops   ·  수동 실행: bash scripts/gitops_pull.sh
set -uo pipefail
# git reset이 이 파일 자체를 바꿔도 실행 중인 스크립트가 꼬이지 않게, 복사본으로 다시 실행한다
if [ -z "${GITOPS_COPY:-}" ]; then
    tmp="$(mktemp /tmp/gitops_pull.XXXXXX)"; cp "$0" "$tmp"
    GITOPS_COPY="$tmp" exec bash "$tmp" "$@"
fi
trap 'rm -f "$GITOPS_COPY"' EXIT
APP_DIR="${APP_DIR:-$HOME/cnldguard}"
BRANCH="${BRANCH:-main}"
HEALTH_URL="${HEALTH_URL:-http://localhost:8000/api/health}"
HEALTH_TRIES="${HEALTH_TRIES:-30}"
HEALTH_SLEEP="${HEALTH_SLEEP:-2}"
STATE_DIR="${STATE_DIR:-$HOME/.coldguard-gitops}"

log() { echo "[gitops $(date '+%m-%d %H:%M:%S')] $*"; }
healthy() {   # $1 = 시도 횟수
    local n="${1:-$HEALTH_TRIES}"
    for _ in $(seq 1 "$n"); do
        curl -fsS -m 5 "$HEALTH_URL" >/dev/null 2>&1 && return 0
        sleep "$HEALTH_SLEEP"
    done
    return 1
}

mkdir -p "$STATE_DIR"
exec 9>"$STATE_DIR/lock"
flock -n 9 || { log "이미 실행 중 → 이번은 건너뜀"; exit 0; }
cd "$APP_DIR" || { log "폴더 없음: $APP_DIR"; exit 1; }

# 1) 어긋남: git이 관리하는 파일을 서버에서 손으로 바꿨는지 (.env·models/는 git 밖이라 해당 없음)
drift="$(git status --porcelain --untracked-files=no)"
if [ -n "$drift" ]; then
    log "서버에서 손으로 바꾼 파일이 있어 배포를 멈춥니다 (git에 올리거나 되돌린 뒤 다시):"
    echo "$drift"
    exit 2
fi

# 2) 새 커밋 확인
git fetch -q origin "$BRANCH" || { log "git fetch 실패 (네트워크?)"; exit 3; }
cur="$(git rev-parse HEAD)"
new="$(git rev-parse "origin/$BRANCH")"
if [ "$cur" = "$new" ]; then
    healthy 3 && exit 0
    log "변경 없음, health 실패 → 컨테이너 다시 띄움 (서버 재시작 직후 등)"
    docker compose up -d
    if healthy; then log "다시 띄움 완료 ${cur:0:7}"; exit 0; fi
    log "다시 띄운 뒤에도 health 실패"; exit 4
fi
if [ "$(cat "$STATE_DIR/failed" 2>/dev/null)" = "$new" ]; then
    healthy 3 || { log "health 실패 → 컨테이너 다시 띄움"; docker compose up -d; }
    log "실패했던 커밋 ${new:0:7}라 다시 배포하지 않음 (고친 커밋을 main에 올리면 배포)"
    exit 0
fi
log "새 커밋 ${cur:0:7} → ${new:0:7}"

# 3) DB 구조 변경은 자동으로 하지 않는다
# 문서·빈 폴더 표시(db/README.md, db/.gitkeep 등)만 바뀐 건 DB 구조 변경이 아니므로 건너뛴다 (.sql·.sh·Dockerfile은 멈춤)
dbchg="$(git diff --name-only "$cur" "$new" -- db/ | grep -vE '(\.md|\.txt|(^|/)\.gitkeep)$' || true)"
if [ -n "$dbchg" ] && [ "${ALLOW_DB_CHANGE:-0}" != "1" ]; then
    log "DB 구조 변경이 있어 자동 배포를 멈춥니다. 해당 scripts/apply_*.sh를 실행한 뒤 ALLOW_DB_CHANGE=1 로 다시:"
    echo "$dbchg"
    exit 5
fi

# 4) .env 항목 변경 경고
if [ -n "$(git diff --name-only "$cur" "$new" -- .env.example)" ]; then
    log "경고: .env.example이 바뀌었습니다. 서버 .env에 새 항목이 필요한지 확인하세요"
fi

# 5) 적용
echo "$cur" > "$STATE_DIR/previous"
git reset -q --hard "$new"
docker compose up -d --build
if healthy; then
    echo "$new" > "$STATE_DIR/deployed"
    log "배포 완료 ${new:0:7} $(git log -1 --format=%s)"
    exit 0
fi

# 6) 되돌림
log "health 실패 → ${cur:0:7}로 되돌림"
echo "$new" > "$STATE_DIR/failed"
git reset -q --hard "$cur"
docker compose up -d --build
if healthy; then log "되돌림 완료 ${cur:0:7} (새 커밋 ${new:0:7}는 적용 안 됨)"; else log "되돌린 뒤에도 health 실패 — 직접 확인 필요"; fi
exit 6
