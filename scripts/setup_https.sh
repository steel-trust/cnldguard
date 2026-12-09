#!/usr/bin/env bash
# 서버에 HTTPS 붙이기 (Caddy: Let's Encrypt 인증서 자동 발급·갱신) → https://<도메인> 이 web(8080)으로 연결
# 먼저: 도메인 A 레코드를 서버 고정 IP로 연결, 보안그룹 80·443 열기
# 사용 (서버에서): bash ~/cnldguard/scripts/setup_https.sh coldguard.example.com
set -euo pipefail
DOMAIN="${1:?도메인을 함께 입력하세요. 예) bash scripts/setup_https.sh coldguard.example.com}"

if ! command -v caddy >/dev/null 2>&1; then
  sudo apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
  sudo apt-get update
  sudo apt-get install -y caddy
fi

sudo tee /etc/caddy/Caddyfile >/dev/null <<CADDY
$DOMAIN {
    encode gzip
    reverse_proxy localhost:8080
}
CADDY
sudo systemctl reload caddy || sudo systemctl restart caddy

echo "인증서 발급 대기..."
for _ in $(seq 1 30); do
  if curl -fsS "https://$DOMAIN/api/health"; then echo; echo "HTTPS 준비 완료: https://$DOMAIN"; exit 0; fi
  sleep 3
done
echo "아직 응답 없음: sudo journalctl -u caddy --no-pager -n 50 으로 확인 (DNS 연결·80/443 포트)"; exit 1
