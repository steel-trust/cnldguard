#!/bin/bash
# 07_seed_demo.sh — 시연용 계정 11개 + 카메라 1대
# 비밀번호는 .env의 SEED_USER_PASSWORD 하나만 쓰고, DB에는 bcrypt 해시만 저장한다 (원문은 어디에도 남지 않음)
set -e

if [ -z "$SEED_USER_PASSWORD" ]; then
  echo "SEED_USER_PASSWORD가 비어 있습니다 (.env 확인)" >&2
  exit 1
fi

psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v pw="$SEED_USER_PASSWORD" <<'SQL'
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 계정: 아이디, 역할, 담당 분야
CREATE TEMP TABLE seed (username TEXT, role TEXT, domain TEXT);
INSERT INTO seed VALUES
  ('operator01',      'operator', 'all'),
  ('workroll01',      'engineer', 'workroll'),
  ('bearing01',       'engineer', 'bearing'),
  ('electrical01',    'engineer', 'electrical'),
  ('reduction01',     'engineer', 'reduction'),
  ('workroll_lead',   'lead',     'workroll'),
  ('bearing_lead',    'lead',     'bearing'),
  ('electrical_lead', 'lead',     'electrical'),
  ('reduction_lead',  'lead',     'reduction'),
  ('manager01',       'manager',  'all'),
  ('admin01',         'admin',    'all');

INSERT INTO tcm.app_user (username, password_hash, role)
SELECT username, crypt(:'pw', gen_salt('bf', 12)), role FROM seed;

INSERT INTO tcm.user_scope (user_id, domain)
SELECT u.user_id, s.domain FROM seed s JOIN tcm.app_user u USING (username);

-- 카메라: 모의 영상 1대 (S3 스탠드, mediamtx 경로 s3)
INSERT INTO tcm.camera (stand, name, stream_path) VALUES (3, 'S3 스탠드 카메라 (모의 영상)', 's3');
SQL

echo "시연 계정 11개, 카메라 1대 등록 완료"
