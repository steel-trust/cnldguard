#!/bin/bash
# 사용법 (저장소 폴더에서): bash scripts/sample_responses.sh [아이디]
# 로그인 → 웹 연동에 필요한 API 5개를 불러서 ~/Downloads/api_samples/ 에 JSON으로 저장한다
# 비밀번호는 화면에 보이지 않게 입력받고, 파일에는 남기지 않는다
set -euo pipefail
BASE="${BASE:-http://localhost:8000}"
WHO="${1:-operator01}"
OUT="$HOME/Downloads/api_samples"; mkdir -p "$OUT"
JAR="$(mktemp)"; BODY="$(mktemp)"
trap 'rm -f "$JAR" "$BODY"' EXIT

read -r -s -p "$WHO 비밀번호: " PW; echo
PW="$PW" WHO="$WHO" python3 -c 'import json,os; print(json.dumps({"username":os.environ["WHO"],"password":os.environ["PW"]}))' > "$BODY"
unset PW

pretty() { python3 -c 'import json,sys; t=sys.stdin.read()
try: print(json.dumps(json.loads(t), ensure_ascii=False, indent=2))
except Exception: print(t)'; }
call() {  # call 이름 경로
  local code
  code=$(curl -s -b "$JAR" -o "$OUT/$1.raw" -w '%{http_code}' "$BASE$2")
  pretty < "$OUT/$1.raw" > "$OUT/$1.json"; rm -f "$OUT/$1.raw"
  echo "  $1  $2  → $code"
}
pick() { python3 -c "import json,sys; d=json.load(open('$OUT/$1.json')); print($2)" 2>/dev/null || true; }

code=$(curl -s -c "$JAR" -H 'Content-Type: application/json' --data @"$BODY" -o /dev/null -w '%{http_code}' "$BASE/api/auth/login")
[ "$code" = "200" ] || { echo "로그인 실패 ($code). 아이디·비밀번호를 확인하세요."; exit 1; }
echo "로그인 성공 ($WHO)"

call 1_auth_me  "/api/auth/me"
call 2_replay   "/api/replay"
call 3_alarms   "/api/alarms?status=all&limit=5"

AID=$(pick 3_alarms "d['items'][0]['alarm_id'] if d.get('items') else ''")
if [ -z "$AID" ]; then
  echo "경보가 아직 없습니다. Swagger에서 POST /api/replay {\"command\":\"step\",\"value\":1000} 후 다시 실행하세요."; exit 1
fi
call 4_alarm_detail "/api/alarms/$AID"

JID=$(pick 3_alarms "d['items'][0]['latest']['judgment_id']")
call 5_judgment "/api/judgments/$JID"

echo "저장 위치: $OUT"
ls -1 "$OUT"
