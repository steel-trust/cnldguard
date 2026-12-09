#!/usr/bin/env bash
# AWS(Ubuntu 24.04) 서버 최초 1회 준비: Docker 설치 → 코드 받기 → 운영용 .env → 첫 실행 → health 확인
# 사용 (서버에서):
#   curl -fsSL https://raw.githubusercontent.com/steel-trust/cnldguard/main/scripts/server_setup.sh -o server_setup.sh
#   bash server_setup.sh
# 다시 실행해도 안전하다: 이미 있는 .env 와 DB 볼륨은 건드리지 않는다.
set -euo pipefail
REPO_URL=https://github.com/steel-trust/cnldguard.git
APP_DIR="$HOME/cnldguard"   # deploy.yml 이 이 경로를 쓴다

echo "== 1) Docker 설치"
if ! command -v docker >/dev/null 2>&1; then
  sudo apt-get update
  sudo apt-get install -y ca-certificates curl git openssl
  sudo install -m 0755 -d /etc/apt/keyrings
  sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
    | sudo tee /etc/apt/sources.list.d/docker.list >/dev/null
  sudo apt-get update
  sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  sudo usermod -aG docker "$USER"
else
  echo "이미 설치됨: $(docker --version)"
fi
DOCKER="docker"; docker ps >/dev/null 2>&1 || DOCKER="sudo docker"   # 그룹 적용 전이면 sudo

echo "== 2) 코드 받기 ($APP_DIR)"
if [ -d "$APP_DIR/.git" ]; then
  git -C "$APP_DIR" fetch origin main && git -C "$APP_DIR" reset --hard origin/main
else
  git clone "$REPO_URL" "$APP_DIR"
fi
cd "$APP_DIR"

echo "== 3) 운영용 .env"
if [ -f .env ]; then
  echo ".env 가 이미 있어서 그대로 둔다 (DB 비밀번호를 바꾸면 기존 DB에 접속이 안 됨)"
else
  cp .env.example .env
  for k in POSTGRES_PASSWORD API_DB_PASSWORD CAM_DB_PASSWORD SEED_USER_PASSWORD ML_DB_PASSWORD \
           AIRFLOW_DB_PASSWORD MLFLOW_DB_PASSWORD WORKER_DB_PASSWORD; do
    sed -i "s/^$k=.*/$k=$(openssl rand -hex 12)/" .env
  done
  sed -i "s/^SESSION_SECRET=.*/SESSION_SECRET=$(openssl rand -hex 32)/" .env
  if grep -q '^LOGIN_ACCOUNT_LIST=' .env; then
    sed -i 's/^LOGIN_ACCOUNT_LIST=.*/LOGIN_ACCOUNT_LIST=off/' .env
  else
    echo 'LOGIN_ACCOUNT_LIST=off' >> .env
  fi
  chmod 600 .env
  echo "새 비밀번호로 .env 를 만들었다. 데모 계정 첫 로그인 비밀번호:"
  grep '^SEED_USER_PASSWORD=' .env
  echo "→ 이 값을 팀 비밀 저장소에 적어 두고, 로그인 후 관리자 화면에서 계정별로 바꾼다."
fi

echo "== 4) 실행 (첫 실행은 데이터 다운로드·적재로 오래 걸린다)"
$DOCKER compose up -d --build
echo "init(데이터 적재) 끝날 때까지 대기..."
cid=$($DOCKER compose ps -a -q init || true)
if [ -n "$cid" ]; then
  code=$($DOCKER wait "$cid")
  [ "$code" = "0" ] || { echo "init 실패 (exit $code)"; $DOCKER compose logs init --tail 50; exit 1; }
fi

echo "== 5) health 확인"
for _ in $(seq 1 30); do
  if curl -fsS localhost:8000/api/health; then echo; echo "서버 준비 완료: health ok"; $DOCKER compose ps; exit 0; fi
  sleep 2
done
echo "health 확인 실패"; $DOCKER compose logs api --tail 50; exit 1
