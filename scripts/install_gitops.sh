#!/usr/bin/env bash
# 서버에 pull 방식 자동 배포(GitOps) 타이머 설치. 여러 번 실행해도 같음
# 사용 (서버에서): bash ~/cnldguard/scripts/install_gitops.sh
# 끄기: sudo systemctl disable --now coldguard-gitops.timer
set -euo pipefail
APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
for u in coldguard-gitops.service coldguard-gitops.timer; do
  sed -e "s#__USER__#$USER#g" -e "s#__APP_DIR__#$APP_DIR#g" "$APP_DIR/deploy/$u" | sudo tee "/etc/systemd/system/$u" >/dev/null
done
sudo systemctl daemon-reload
sudo systemctl enable --now coldguard-gitops.timer
echo "설치 완료. 지금 한 번 실행:"
sudo systemctl start coldguard-gitops.service || true
journalctl -u coldguard-gitops -n 10 --no-pager
systemctl list-timers coldguard-gitops.timer --no-pager
