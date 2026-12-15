"""ColdGuard AI API — MVP (A안: 미리 적재한 판정을 재생 위치까지만 보여 준다)

- 문서: /api/docs (Swagger), /api/openapi.json
- 인증: POST /api/auth/login → HttpOnly 세션 쿠키
- 미래 차단: 모든 조회는 재생 위치(row_num) 이하만 돌려준다
- 정답 라벨은 DB에 없고, 이 API도 다루지 않는다

파일 구성 (위에서 아래 순서)
  설정·공통(에러 형식, DB 연결) → 재생기 → 인증 → 상태 → 재생 → 경보 → 작업롤 → 표면 카메라
  → 판정 → 분석 리포트 → 조치 → 승인 → 판정 방법 비교 → 계정 관리 → MLOps(모델 승인·되돌리기)
업무 규칙(경보 상태 전이, 승인 권한 등)의 최종 판단은 DB 트리거·함수(db/05_logic.sql 등)가 하고,
이 API는 흔한 잘못을 먼저 걸러 알아보기 쉬운 메시지를 주는 역할이다.
"""
import hashlib
import os
import re
import secrets
import string
import threading
import time
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from typing import Literal, Optional

import psycopg
from fastapi import Depends, FastAPI, HTTPException, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from psycopg.rows import dict_row
from pydantic import BaseModel, Field
from starlette.middleware.sessions import SessionMiddleware

DB_DSN = (
    f"host={os.getenv('DB_HOST', 'db')} port={os.getenv('DB_PORT', '5432')} "
    f"dbname={os.getenv('DB_NAME', 'coldguard')} user={os.getenv('DB_USER', 'coldguard_api')} "
    f"password={os.getenv('DB_PASSWORD', '')}"
)
DATA_ID = int(os.getenv('REPLAY_DATA_ID', '5'))
REPLAY_START = int(os.getenv('REPLAY_START', '2000'))   # 앞 2,000행은 모델 학습 구간
LAST_ROW = 20004
# a = 이 API가 재생 구간의 경보를 만든다 (A안: 판정은 미리 적재)
# worker = 재생 위치만 DB(tcm.replay_state)에 쓰고, 판정·경보는 B안 판정기(worker)가 만든다
JUDGE_MODE = os.getenv('JUDGE_MODE', 'a')
if JUDGE_MODE not in ('a', 'worker'):
    raise RuntimeError("JUDGE_MODE는 a 또는 worker")
SIM_BASE = datetime(2026, 12, 1, 6, 0, tzinfo=timezone(timedelta(hours=9)))
SIM_STEP = timedelta(minutes=2)                          # 가상 시각: 코일 1개 = 2분 (원본에 시각이 없음)
ACT_ROLES = {'operator', 'engineer', 'lead', 'manager', 'admin'}   # viewer는 조회만
MILEAGE_LIMIT = 120.0                                    # 작업롤 마일리지 한계(km). DB 함수 roll_status_asof와 같은 기준
# 로그인 화면 '계정 빠른 선택'에 실제 계정 목록을 보여 줄지 (시연용 기본 on, 운영에서는 .env에 LOGIN_ACCOUNT_LIST=off)
LOGIN_ACCOUNT_LIST = os.getenv('LOGIN_ACCOUNT_LIST', 'on').lower() not in ('off', 'false', '0', 'no')

app = FastAPI(
    title='ColdGuard AI API',
    version='0.1.0-mvp',
    description='A안 MVP. 판정은 미리 적재돼 있고, 재생 위치까지만 보입니다. 시각(sim_time)은 가상 시각입니다.',
    docs_url='/api/docs',
    redoc_url=None,
    openapi_url='/api/openapi.json',
)
def session_secret(value: Optional[str]) -> str:
    """세션 쿠키 서명 키. 없거나(빈 값 포함) 예시값·짧은 값이면 서버를 띄우지 않는다 (쿠키 위조 방지)."""
    if not value or value in ('dev-only-change-me',) or len(value) < 16:
        raise RuntimeError('SESSION_SECRET이 없거나 너무 짧습니다 (.env에 16자 이상 무작위 값)')
    return value


app.add_middleware(
    SessionMiddleware,
    secret_key=session_secret(os.getenv('SESSION_SECRET')),
    session_cookie='cg_session',
    same_site='lax',
    https_only=False,
    max_age=60 * 60 * 12,
)


# ---------- 공통 ----------
class ApiError(Exception):
    """화면에 그대로 보여 줄 수 있는 API 오류 (HTTP 상태·오류 코드·한국어 메시지)"""
    def __init__(self, status: int, code: str, message: str):
        """status: HTTP 상태 코드, code: 짧은 오류 코드(예: forbidden), message: 사용자에게 보일 문장"""
        self.status, self.code, self.message = status, code, message


@app.exception_handler(ApiError)
def _api_error(_: Request, e: ApiError):
    """ApiError를 {'error': {code, message}} 모양의 JSON 응답으로 바꾼다"""
    return JSONResponse(status_code=e.status, content={'error': {'code': e.code, 'message': e.message}})


@app.exception_handler(HTTPException)
def _http_error(_: Request, e: HTTPException):
    """FastAPI 기본 HTTPException도 같은 오류 모양으로 맞춘다"""
    return JSONResponse(status_code=e.status_code, content={'error': {'code': 'http_error', 'message': str(e.detail)}})


@app.exception_handler(RequestValidationError)
def _validation_error(_: Request, e: RequestValidationError):
    """요청 값 검사(Pydantic) 실패를 422 invalid_input 오류로 돌려준다"""
    return JSONResponse(status_code=422, content={'error': {'code': 'invalid_input', 'message': '입력값을 확인하세요', 'detail': e.errors()}})


# 여러 SQL이 같이 쓰는 조각
# 계정의 담당 분야 목록(없으면 빈 배열). tcm.app_user u LEFT JOIN tcm.user_scope s 와 GROUP BY u.user_id 가 필요하다
USER_DOMAINS_SQL = "coalesce(array_agg(s.domain ORDER BY s.domain) FILTER (WHERE s.domain IS NOT NULL), '{}') AS domains"
# 담당 분야 제한: %(domains)s가 NULL(전 분야 계정)이면 제한 없음. 별칭은 경보 테이블 기준으로 {t}에 넣는다
DOMAIN_SCOPE_SQL = '(%(domains)s::text[] IS NULL OR {t}.domain = ANY(%(domains)s::text[]))'


@contextmanager
def db():
    """요청마다 짧게 여는 DB 연결. with 블록이 정상으로 끝나면 커밋, 예외면 롤백된다 (psycopg 기본 동작)"""
    with psycopg.connect(DB_DSN, row_factory=dict_row, connect_timeout=3) as conn:
        yield conn


def sim_time(row_num: Optional[int]) -> Optional[str]:
    """행 번호 → 가상 시각(ISO 문자열). 원본 데이터에 시각이 없어 코일 1개 = 2분으로 만든다"""
    return None if row_num is None else (SIM_BASE + SIM_STEP * row_num).isoformat()


def db_error(e: psycopg.Error) -> ApiError:
    """DB 규칙 위반을 화면에 그대로 보여 줄 수 있는 메시지로 바꾼다"""
    msg = (e.diag.message_primary if e.diag else None) or str(e)
    state = e.sqlstate or ''
    if state == '23505':
        return ApiError(409, 'duplicate', '이미 기록된 조치입니다')
    if state in ('23514', '23502'):
        return ApiError(409, 'rule_violation', msg)
    if state == '23503':
        return ApiError(400, 'not_found', msg)
    if state == '42501':
        return ApiError(403, 'forbidden', msg)
    if state == 'P0002':
        return ApiError(404, 'not_found', msg)
    return ApiError(500, 'db_error', msg)


# ---------- 재생기 (메모리 상태, 서버 1개 기준) ----------
class Replay:
    """재생 위치(지금 몇 번째 코일까지 보이는지)를 메모리에 들고 있는 시계.

    타이머 스레드 없이, 누군가 API를 부를 때마다 _advance()가 지난 시간만큼 위치를 한 번에 당긴다.
    위치가 앞으로 가면 _feed()가 그 구간의 경보를 만든다(A안) 또는 위치를 DB에 알린다(B안).
    서버 프로세스 1개를 전제로 한다 (여러 개를 띄우면 각자 다른 위치를 갖게 됨)."""

    def __init__(self):
        """처음에는 재생 시작 행(REPLAY_START)에 멈춘 상태로 만든다"""
        self.lock = threading.Lock()
        self.row = REPLAY_START          # 현재 재생 위치 (이 행까지 보임)
        self.fed = REPLAY_START if JUDGE_MODE == 'a' else -1   # A안: 경보를 만든 위치 / B안: DB에 알린 위치
        self.playing = False
        self.speed = 1.0                 # 초당 코일 수
        self.t0 = time.monotonic()

    def _advance(self):
        """재생 중이면 마지막으로 계산한 뒤 흐른 시간 × 속도만큼 위치를 옮긴다 (남는 소수 시간은 t0에 남겨 둠)"""
        if self.playing:
            now = time.monotonic()
            step = int((now - self.t0) * self.speed)
            if step > 0:
                self.row = min(self.row + step, LAST_ROW)
                self.t0 += step / self.speed
            if self.row >= LAST_ROW:
                self.playing = False

    def _feed(self):
        """새로 보이게 된 구간 (fed, row]의 경보를 만든다. 이미 만든 구간은 다시 하지 않아 매 요청 비용이 작다"""
        if JUDGE_MODE == 'worker':
            # B안: 위치만 알린다. 판정기가 이 위치까지 판정하고 경보를 만든다
            if self.row != self.fed:
                with db() as conn:
                    conn.execute('''INSERT INTO tcm.replay_state (data_id, row_num) VALUES (%s, %s)
                                    ON CONFLICT (data_id) DO UPDATE SET row_num = EXCLUDED.row_num, updated_at = now()''',
                                 (DATA_ID, self.row))
                self.fed = self.row
            return
        if self.row > self.fed:
            with db() as conn:
                conn.execute('SELECT * FROM tcm.feed_alarms(%s::smallint, %s, %s)', (DATA_ID, self.fed, self.row))
            self.fed = self.row

    def reset_feed(self):
        """운영 모델이 바뀌면 경보를 새 실행 기준으로 다시 만든다 (이미 만든 경보는 feed_alarms가 건너뜀)"""
        with self.lock:
            self.fed = REPLAY_START if JUDGE_MODE == 'a' else -1
            self._feed()

    def current(self) -> int:
        """지금 재생 위치. 조회 API는 모두 이 값 이하의 행만 돌려준다 (미래 차단)"""
        with self.lock:
            self._advance()
            self._feed()
            return self.row

    def command(self, cmd: str, value: Optional[float], row_num: Optional[int]):
        """재생 조작: play·pause·speed(초당 코일 수)·step(앞으로 n코일)·seek(행으로 이동)"""
        with self.lock:
            self._advance()
            if cmd == 'play':
                self.playing, self.t0 = True, time.monotonic()
            elif cmd == 'pause':
                self.playing = False
            elif cmd == 'speed':
                if not value or value <= 0 or value > 100:
                    raise ApiError(400, 'invalid_input', 'speed는 0보다 크고 100 이하')
                self.speed, self.t0 = float(value), time.monotonic()
            elif cmd == 'step':
                n = int(value or 1)
                if n < 1 or n > 5000:
                    raise ApiError(400, 'invalid_input', 'step은 1~5000')
                self.row = min(self.row + n, LAST_ROW)
            elif cmd == 'seek':
                if row_num is None or not (0 <= row_num <= LAST_ROW):
                    raise ApiError(400, 'invalid_input', f'row_num은 0~{LAST_ROW}')
                self.row = row_num
                if row_num < self.fed:       # 뒤로 가면 경보 생성 기준도 같이 되돌림 (이미 만든 경보는 유지)
                    self.fed = row_num
            self._feed()
            return self.state()

    def state(self):
        """화면에 보여 줄 재생 상태 (재생/멈춤, 현재 행, 가상 시각, 속도, 시작·끝 행)"""
        return {'state': 'playing' if self.playing else 'paused', 'data_id': DATA_ID, 'row_num': self.row,
                'sim_time': sim_time(self.row), 'speed': self.speed,
                'start_row': REPLAY_START, 'last_row': LAST_ROW}


replay = Replay()


# ---------- 인증 ----------
# 로그인·세션 확인에 쓰는 계정 조회 (담당 분야 포함). WHERE 조건만 바꿔 쓴다
AUTH_USER_SQL = f"""
SELECT u.user_id, u.username, u.role, u.must_change_password, u.password_hash, {USER_DOMAINS_SQL}
FROM tcm.app_user u LEFT JOIN tcm.user_scope s USING (user_id)
WHERE u.is_active AND {{where}}
GROUP BY u.user_id"""
SESSION_USER_SQL = AUTH_USER_SQL.replace('{where}', 'u.user_id = %s')
LOGIN_SQL = AUTH_USER_SQL.replace('{where}', 'u.username = %s AND u.password_hash = crypt(%s, u.password_hash)')


def pw_version(password_hash: str) -> str:
    """비밀번호가 바뀌었는지 알아보는 표식 (해시의 해시 앞 16자, 원래 해시는 쿠키에 넣지 않는다)"""
    return hashlib.sha256(password_hash.encode()).hexdigest()[:16]


def session_user(row: dict) -> dict:
    """세션 쿠키에 넣는 사용자 정보 (비밀번호 해시는 넣지 않는다)"""
    return {'user_id': row['user_id'], 'username': row['username'], 'role': row['role'], 'domains': list(row['domains'])}


def set_session_user(request: Request, row: dict) -> dict:
    """로그인한 사용자 정보를 세션 쿠키에 넣는다. 비밀번호가 바뀌면 세션이 끊기도록 비밀번호 버전도 함께 저장"""
    user = session_user(row)
    request.session['user'] = user
    request.session['pwv'] = pw_version(row['password_hash'])
    return user


def current_user(request: Request) -> dict:
    """요청마다 DB에서 계정을 다시 읽는다 → 관리자가 바꾼 아이디·역할·분야가 바로 반영되고,
    사용 중지되거나 비밀번호가 바뀐 계정의 기존 로그인은 끊긴다"""
    u = request.session.get('user')
    if not u:
        raise ApiError(401, 'unauthorized', '로그인이 필요합니다')
    with db() as conn:
        row = conn.execute(SESSION_USER_SQL, (u['user_id'],)).fetchone()
    if not row or request.session.get('pwv') != pw_version(row['password_hash']):
        request.session.clear()
        raise ApiError(401, 'unauthorized', '계정 정보가 바뀌어 다시 로그인해야 합니다')
    fresh = session_user(row)
    if fresh != u:                      # 바뀐 게 있을 때만 쿠키를 다시 쓴다
        request.session['user'] = fresh
    return fresh


def domain_filter(user: dict) -> Optional[list]:
    """SQL 담당 분야 제한에 넘길 값: 전 분야('all') 계정이면 None(제한 없음), 아니면 분야 목록"""
    return None if 'all' in user['domains'] else user['domains']


def check_domain(user: dict, domain: Optional[str], what: str) -> None:
    """담당 분야가 아닌 데이터를 열면 403. what은 메시지에 들어갈 대상 이름 (예: '경보', '판정')"""
    allowed = domain_filter(user)
    if allowed is not None and domain not in allowed:
        raise ApiError(403, 'forbidden', f'담당 분야가 아닌 {what}입니다')


class LoginIn(BaseModel):
    """로그인 요청 (아이디·비밀번호)"""
    username: str = Field(min_length=1, max_length=50)
    password: str = Field(min_length=1, max_length=200)


@app.post('/api/auth/login', tags=['인증'], summary='API-17 로그인 (세션 쿠키 발급)')
def login(body: LoginIn, request: Request):
    """API-17 로그인: DB의 bcrypt 해시(crypt)로 비밀번호를 확인하고 세션 쿠키를 발급한다"""
    with db() as conn:
        # 비밀번호 비교는 DB(pgcrypto crypt)에서 한다: 해시를 앱으로 꺼내 비교하지 않음
        u = conn.execute(LOGIN_SQL, (body.username, body.password)).fetchone()
    if not u:
        raise ApiError(401, 'login_failed', '아이디 또는 비밀번호가 틀렸습니다')
    user = set_session_user(request, u)
    return {**user, 'must_change_password': u['must_change_password']}


@app.get('/api/auth/accounts', tags=['인증'], summary='로그인 화면 계정 빠른 선택: 사용 중인 계정 목록 (LOGIN_ACCOUNT_LIST=off면 404)')
def login_accounts():
    """로그인 화면의 계정 빠른 선택 목록. 운영 서버는 LOGIN_ACCOUNT_LIST=off로 숨긴다(404)"""
    if not LOGIN_ACCOUNT_LIST:
        raise ApiError(404, 'not_found', '계정 목록을 공개하지 않습니다')
    with db() as conn:
        rows = conn.execute(f"""SELECT u.username, u.role, {USER_DOMAINS_SQL}
                                 FROM tcm.app_user u LEFT JOIN tcm.user_scope s USING (user_id)
                                 WHERE u.is_active GROUP BY u.user_id ORDER BY u.user_id""").fetchall()
    return {'items': [{'username': r['username'], 'role': r['role'], 'domains': list(r['domains'])} for r in rows]}


@app.get('/api/auth/me', tags=['인증'], summary='API-17 내 정보')
def me(user: dict = Depends(current_user)):
    """API-17 내 정보 (세션에 든 사용자)"""
    return user


@app.post('/api/auth/logout', tags=['인증'], summary='API-17 로그아웃')
def logout(request: Request):
    """API-17 로그아웃: 세션을 비운다"""
    request.session.clear()
    return {'ok': True}


# ---------- 상태 ----------
@app.get('/api/health', tags=['상태'], summary='API-10 서버·DB 상태')
def health():
    """API-10 서버·DB 상태 (로그인 불필요). 판정 수, 판정기 진행 위치, 운영 모델을 함께 보여 준다. DB가 안 되면 503"""
    try:
        with db() as conn:
            n = conn.execute('SELECT count(*) AS n FROM tcm.judgment j JOIN tcm.model_run m USING (run_id) '
                             'WHERE m.is_active AND j.data_id = %s', (DATA_ID,)).fetchone()['n']
            worker = None
            if JUDGE_MODE == 'worker':
                worker = conn.execute('''SELECT b.feature_set, b.baseline_version, b.last_row AS judged_row,
                                                r.fed_row, b.updated_at
                                         FROM tcm.replay_state r
                                         LEFT JOIN tcm.feature_baseline b ON b.data_id = r.data_id AND b.is_current
                                         WHERE r.data_id = %s ORDER BY b.updated_at DESC NULLS LAST LIMIT 1''',
                                      (DATA_ID,)).fetchone()
        return {'status': 'ok', 'db': 'ok', 'judgments': n, 'replay': replay.state(),
                'judge_mode': JUDGE_MODE, 'worker': worker}
    except psycopg.Error as e:
        return JSONResponse(status_code=503, content={'status': 'error', 'db': 'down', 'message': str(e).split('\n')[0]})


# ---------- 재생 ----------
class ReplayIn(BaseModel):
    """재생 조작 요청 (command와 필요한 값)"""
    command: Literal['play', 'pause', 'speed', 'step', 'seek']
    value: Optional[float] = Field(None, description='speed: 초당 코일 수(기본 1) / step: 앞으로 갈 코일 수')
    row_num: Optional[int] = Field(None, description='seek: 이동할 행 번호')


@app.get('/api/replay', tags=['재생'], summary='API-11 재생 상태 (볼 때마다 위치를 갱신하고 그 구간 경보를 만든다)')
def replay_get(user: dict = Depends(current_user)):
    """API-11 재생 상태 조회 (조회할 때마다 위치를 갱신한다)"""
    replay.current()
    return replay.state()


@app.post('/api/replay', tags=['재생'], summary='API-11 재생 조작 play / pause / speed / step / seek (admin 전용)')
def replay_post(body: ReplayIn, user: dict = Depends(current_user)):
    """API-11 재생 조작. 시스템 관리자(admin)만 가능 (재생은 모든 사용자 화면의 시간을 함께 움직인다)"""
    if user['role'] != 'admin':
        raise ApiError(403, 'forbidden', '재생 조작 권한이 없습니다')
    try:
        return replay.command(body.command, body.value, body.row_num)
    except psycopg.Error as e:
        raise db_error(e)


# ---------- 경보 ----------
# 경보 1건 = 같은 묶음(분야·스탠드·롤)의 연속 판정. first = 처음 경보가 난 판정, latest = 재생 위치까지 본 마지막 판정
# latest는 미래 차단 때문에 "a.latest_judgment_id가 아직 안 보이면 first"로 LATERAL에서 고른다.
# 경보 목록·상세·조치·분석 리포트가 모두 이 SELECT/FROM을 같이 쓰고, 행 범위 조건만 다르게 붙인다.
ALARM_BASE_SQL = """
SELECT a.alarm_id, a.domain, a.group_key, a.stand, a.occurrence, a.status, a.created_at, a.updated_at,
       f.judgment_id AS first_judgment_id, f.row_num AS first_row,
       l.judgment_id AS latest_judgment_id, l.row_num AS latest_row, l.coil_id AS latest_coil_id,
       l.score, l.prob, l.decision, l.roll_id, r.rule_version, r.model_name,
       (r.params->>'threshold')::float AS threshold,
       cs.roll_campaign, cs.coils_since_install, cs.work_roll_mileage,
       fcs.coils_since_install AS first_coils_since_install
FROM tcm.alarm a
JOIN tcm.model_run m ON m.run_id = a.run_id AND m.is_active
JOIN tcm.rule r ON r.rule_version = m.rule_version
JOIN tcm.judgment f ON f.judgment_id = a.first_judgment_id
JOIN LATERAL (
    SELECT j.* FROM tcm.judgment j
    WHERE j.judgment_id IN (a.first_judgment_id, a.latest_judgment_id) AND j.row_num <= %(upto)s
    ORDER BY j.row_num DESC LIMIT 1) l ON true
LEFT JOIN tcm.coil_stand cs ON cs.coil_id = l.coil_id AND cs.stand = l.stand
LEFT JOIN tcm.coil_stand fcs ON fcs.coil_id = f.coil_id AND fcs.stand = f.stand   -- 첫 판정 시점 = 장착 후 몇 코일째에 잡았나
WHERE NOT a.is_test AND a.deleted_at IS NULL AND a.data_id = %(data_id)s
"""
# 경보 목록·상세: 첫 판정이 재생 위치 이하인 경보 (뒤에 조건을 AND로 더 붙인다)
ALARM_SQL = ALARM_BASE_SQL + '  AND f.row_num <= %(upto)s\n'


def rul_coils(coils: Optional[int], mileage: Optional[float]) -> Optional[int]:
    """남은 코일 수(RUL) = (한계 마일리지 - 현재 마일리지) / 코일당 마일리지. tcm.roll_status_asof와 같은 식"""
    if coils is None or mileage is None or coils <= 1 or mileage <= 0:
        return None
    return max(int((MILEAGE_LIMIT - mileage) // (mileage / (coils - 1))), 0)


def alarm_row(r: dict) -> dict:
    """경보 SQL 한 행 → API 응답 모양 (first/latest 판정, 요약 점수, 장착 롤과 RUL)"""
    return {
        'alarm_id': r['alarm_id'], 'domain': r['domain'], 'group_key': r['group_key'], 'stand': r['stand'],
        'occurrence': r['occurrence'], 'status': r['status'],
        'first': {'judgment_id': r['first_judgment_id'], 'data_id': DATA_ID, 'row_num': r['first_row'], 'sim_time': sim_time(r['first_row'])},
        'latest': {'judgment_id': r['latest_judgment_id'], 'data_id': DATA_ID, 'row_num': r['latest_row'], 'sim_time': sim_time(r['latest_row'])},
        'summary': {'score': r['score'], 'prob': r['prob'], 'decision': r['decision'],
                    'rule_version': r['rule_version'], 'model_name': r['model_name']},
        'roll': None if r['roll_id'] is None else {'roll_id': r['roll_id'], 'roll_campaign': r['roll_campaign'],
                                                   'coils_since_install': r['coils_since_install'],
                                                   'first_coils_since_install': r.get('first_coils_since_install'),
                                                   'rul': rul_coils(r['coils_since_install'], r.get('work_roll_mileage'))},
        'created_at': r['created_at'], 'updated_at': r['updated_at'],
    }


@app.get('/api/alarms', tags=['경보'], summary='API-02 경보 목록 (재생 위치까지, 내 담당 분야만, 최신순)')
def alarms(status: Optional[Literal['all', 'open', 'acknowledged', 'in_progress', 'done']] = Query(None, description='all 또는 비우면 전체'),
           domain: Optional[Literal['all', 'workroll', 'bearing', 'electrical', 'reduction', 'surface']] = Query(None, description='all 또는 비우면 내 담당 분야 전체'),
           limit: int = Query(50, ge=1, le=500), before: Optional[int] = Query(None, description='다음 페이지: 직전 응답의 next_before'),
           user: dict = Depends(current_user)):
    """API-02 경보 목록: 재생 위치까지, 내 담당 분야만, 최신순. before로 다음 페이지"""
    status = None if status == 'all' else status
    domain = None if domain == 'all' else domain
    upto = replay.current()
    # 조건이 비면(NULL) 그 조건을 건너뛰는 방식이라 SQL 하나로 모든 필터 조합을 처리한다.
    # 페이지 넘김은 OFFSET 대신 "직전 마지막 alarm_id보다 작은 것"(keyset)이라 뒤 페이지도 빠르다
    sql = ALARM_SQL + "  AND " + DOMAIN_SCOPE_SQL.format(t='a') + """
        AND (%(status)s::text IS NULL OR a.status = %(status)s::text)
        AND (%(domain)s::text IS NULL OR a.domain = %(domain)s::text)
        AND (%(before)s::bigint IS NULL OR a.alarm_id < %(before)s::bigint)
        ORDER BY a.alarm_id DESC LIMIT %(limit)s"""
    with db() as conn:
        rows = conn.execute(sql, {'upto': upto, 'data_id': DATA_ID, 'domains': domain_filter(user), 'status': status,
                                  'domain': domain, 'before': before, 'limit': limit}).fetchall()
    items = [alarm_row(r) for r in rows]
    return {'items': items, 'next_before': items[-1]['alarm_id'] if len(items) == limit else None, 'row_num': upto}


def get_alarm(conn, alarm_id: int, upto: int, user: dict) -> dict:
    """경보 1건 (재생 위치 전이면 404, 담당 분야가 아니면 403)"""
    r = conn.execute(ALARM_SQL + '  AND a.alarm_id = %(alarm_id)s',
                     {'upto': upto, 'data_id': DATA_ID, 'alarm_id': alarm_id}).fetchone()
    if not r:
        raise ApiError(404, 'not_found', '경보가 없거나 아직 재생 위치에 도달하지 않았습니다')
    check_domain(user, r['domain'], '경보')
    return r


def actions_of(conn, alarm_id: int) -> list:
    """경보의 조치 이력 (교체 요청이면 승인·반려 결과까지)"""
    return conn.execute(
        """SELECT a.action_id, a.action_type, u.username, a.basis_judgment_id, a.reason, a.memo, a.created_at,
                  p.result AS approval_result, pu.username AS approver, p.reason AS approval_reason, p.decided_at
           FROM tcm.action a JOIN tcm.app_user u USING (user_id)
           LEFT JOIN tcm.approval p USING (action_id) LEFT JOIN tcm.app_user pu ON pu.user_id = p.approver_id
           WHERE a.alarm_id = %s ORDER BY a.action_id""", (alarm_id,)).fetchall()


@app.get('/api/alarms/{alarm_id}', tags=['경보'], summary='경보 상세: 묶음의 판정 추이와 조치 이력')
def alarm_detail(alarm_id: int, user: dict = Depends(current_user)):
    """경보 상세: 묶인 판정의 추이(재생 위치까지)와 조치 이력"""
    upto = replay.current()
    with db() as conn:
        r = get_alarm(conn, alarm_id, upto, user)
        # 판정 추이: 같은 실행·스탠드·롤의 판정을 경보 20행 전부터. 압하(reduction)는 경보 시점까지만
        trend = conn.execute(
            """SELECT j.judgment_id, j.row_num, j.stand, j.score, j.prob, j.decision
               FROM tcm.judgment j
               WHERE j.run_id = (SELECT run_id FROM tcm.alarm WHERE alarm_id = %(id)s)
                 AND j.stand IS NOT DISTINCT FROM %(stand)s
                 AND (%(roll)s::bigint IS NULL OR j.roll_id = %(roll)s::bigint)
                 AND j.row_num BETWEEN %(lo)s AND %(hi)s
               ORDER BY j.row_num""",
            {'id': alarm_id, 'stand': r['stand'], 'roll': r['roll_id'],
             'lo': max(r['first_row'] - 20, 0), 'hi': upto if r['domain'] != 'reduction' else r['first_row']}).fetchall()
        acts = actions_of(conn, alarm_id)
    trend = trend[-200:]
    for t in trend:
        t['sim_time'] = sim_time(t['row_num'])
    return {'alarm': alarm_row(r), 'trend': trend, 'actions': acts}


# ---------- 작업롤 현재 상태 (스탠드별 RUL) ----------
@app.get('/api/rolls/current', tags=['작업롤'], summary='스탠드별 지금 장착된 작업롤과 남은 코일 수(RUL): 재생 위치의 마지막 코일 기준')
def rolls_current(user: dict = Depends(current_user)):
    """RUL은 경보가 아니라 롤의 상태다. 경보 목록(최근 N건·담당 분야)에서 읽으면 작업롤 경보가 없거나
    목록 밖으로 밀린 스탠드는 비어 보이므로, 측정값(coil_stand)에서 바로 계산한다 (tcm.roll_status_asof, 미래 차단)"""
    upto = replay.current()
    with db() as conn:
        rows = conn.execute(
            """SELECT stand, roll_id, roll_campaign, coils_since_install, mileage_km, km_per_coil, rul_coils
               FROM tcm.roll_status_asof(%s::smallint, %s) ORDER BY stand""", (DATA_ID, upto)).fetchall()
    items = [{'stand': r['stand'], 'roll_id': r['roll_id'], 'roll_campaign': r['roll_campaign'],
              'coils_since_install': r['coils_since_install'], 'mileage_km': _f(r['mileage_km']),
              'km_per_coil': _f(r['km_per_coil']), 'mileage_limit_km': MILEAGE_LIMIT, 'rul': r['rul_coils']}
             for r in rows]
    return {'row_num': upto, 'items': items}


# ---------- 표면 카메라 ----------
@app.get('/api/surface/coils', tags=['표면'], summary='표면 카메라 5대 판정: 재생 위치까지, 최신 코일부터 (원인 스탠드·스탠드별 AI 상자)')
def surface_coils(limit: int = Query(20, ge=1, le=200), user: dict = Depends(current_user)):
    """표면 카메라 5대 판정: 재생 위치까지 최신 코일부터, 코일마다 원인 스탠드와 스탠드별 AI 상자"""
    allowed = domain_filter(user)
    if allowed is not None and 'surface' not in allowed:
        raise ApiError(403, 'forbidden', '담당 분야가 아닙니다 (표면)')
    upto = replay.current()
    with db() as conn:
        # c = 재생 위치까지의 최신 코일 limit개, 그 코일들의 스탠드별 판정(카메라 5대)을 한 번에 가져온다
        rows = conn.execute(
            """WITH c AS (
                   SELECT DISTINCT j.coil_id, j.row_num FROM tcm.judgment j
                   JOIN tcm.model_run m ON m.run_id = j.run_id AND m.is_active
                   WHERE j.domain = 'surface' AND j.data_id = %(d)s AND j.row_num <= %(upto)s
                   ORDER BY j.row_num DESC LIMIT %(limit)s)
               SELECT j.judgment_id, j.coil_id, j.row_num, j.stand, j.score, j.decision, j.features
               FROM tcm.judgment j JOIN c USING (coil_id)
               JOIN tcm.model_run m ON m.run_id = j.run_id AND m.is_active
               WHERE j.domain = 'surface'
               ORDER BY j.row_num DESC, j.stand""",
            {'d': DATA_ID, 'upto': upto, 'limit': limit}).fetchall()
    # 행(코일×스탠드) → 코일별 묶음. 정렬이 최신 코일 순이라 items 순서도 최신순
    items, by_coil = [], {}
    for r in rows:
        f = r['features'] or {}
        c = by_coil.get(r['coil_id'])
        if c is None:
            c = by_coil[r['coil_id']] = {'row_num': r['row_num'], 'sim_time': sim_time(r['row_num']),
                                         't': f.get('t'), 'origin_stands': f.get('origin_stands', []), 'stands': []}
            items.append(c)
        c['stands'].append({'stand': r['stand'], 'judgment_id': r['judgment_id'], 'decision': r['decision'],
                            'score': r['score'], 'boxes': f.get('boxes', [])})
    return {'row_num': upto, 'items': items}


# ---------- 판정 ----------
@app.get('/api/judgments/{judgment_id}', tags=['판정'], summary='API-03 판정 상세 (근거 점수·모델·같은 코일의 다른 스탠드·원본 측정값)')
def judgment_detail(judgment_id: int, user: dict = Depends(current_user)):
    """API-03 판정 상세: 점수·모델·경보선, 같은 코일의 다른 스탠드 판정, 원본 측정값 (정답 라벨은 내보내지 않음)"""
    upto = replay.current()
    with db() as conn:
        j = conn.execute(
            """SELECT j.judgment_id, j.domain, j.data_id, j.row_num, j.stand, j.roll_id, j.score, j.prob,
                      j.pred_value, j.actual_value, j.decision, j.cause_hint, j.product_is_new, j.features,
                      j.run_id, r.rule_version, r.model_name, r.method, (r.params->>'threshold')::float AS threshold,
                      c.coil_id, c.product_id
               FROM tcm.judgment j JOIN tcm.model_run m USING (run_id) JOIN tcm.rule r USING (rule_version)
               JOIN tcm.coil c USING (coil_id)
               WHERE j.judgment_id = %s AND j.row_num <= %s""", (judgment_id, upto)).fetchone()
        if not j:
            raise ApiError(404, 'not_found', '판정이 없거나 아직 재생 위치에 도달하지 않았습니다')
        check_domain(user, j['domain'], '판정')
        others = conn.execute(
            """SELECT judgment_id, stand, score, prob, decision FROM tcm.judgment
               WHERE run_id = %s AND coil_id = %s ORDER BY stand NULLS FIRST""", (j['run_id'], j['coil_id'])).fetchall()
        raw = conn.execute(
            """SELECT stand, roll_id, roll_campaign, coils_since_install, work_roll_diam, work_roll_mileage,
                      reduction, tension_exit, roll_speed, force, torque, gap, motor_power
               FROM tcm.coil_stand WHERE coil_id = %s ORDER BY stand""", (j['coil_id'],)).fetchall()
    j.pop('run_id'), j.pop('coil_id')          # 조회용 열은 응답에서 뺀다
    j['sim_time'] = sim_time(j['row_num'])
    return {'judgment': j, 'other_stands': others, 'raw': raw}


# ---------- 분석 리포트 (산출물) ----------
# 예전에는 브라우저가 경보마다 상세·판정을 따로 불러(경보 200건 ≈ 요청 400번) 수십 초가 걸렸다.
# 이 API는 리포트에 필요한 값을 SQL 몇 번으로 한 번에 모아 돌려준다. 미래 차단·담당 분야 제한은 경보 목록과 같다.
REPORT_MAX_ALARMS = 5000      # 한 번에 돌려주는 경보 상한 (그 이상은 truncated=true)
REPORT_MAX_SCATTER = 1500     # 하중-토크 산점도에 쓰는 경보 수 상한 (최신순)

# 리포트 경보: 경보 목록과 같은 SELECT, 행 범위는 기간(lo~hi, hi ≤ 재생 위치)으로
REPORT_FILTER_SQL = """
  AND f.row_num BETWEEN %(lo)s AND %(hi)s
  AND """ + DOMAIN_SCOPE_SQL.format(t='a') + """
  AND (%(domain)s::text IS NULL OR a.domain = %(domain)s::text)
  AND (%(stand)s::smallint IS NULL OR a.stand = %(stand)s::smallint)
"""
REPORT_ALARM_SQL = ALARM_BASE_SQL + REPORT_FILTER_SQL + 'ORDER BY a.alarm_id DESC LIMIT %(limit)s\n'

# 분야 × 규칙 버전(모델)별 집계. 운영 중이 아닌 예전 모델의 경보까지 포함해 버전끼리 비교한다
# 조치 테이블은 경보마다 LATERAL 한 번으로 훑어 첫 조치 시각·오판 여부·교체 요청 여부를 같이 구한다
# (예전: EXISTS 2번 + LATERAL 1번 = 경보마다 tcm.action을 3번 조회)
REPORT_AGG_SQL = """
SELECT a.domain, r.rule_version, r.model_name, m.is_active,
       count(*) AS alarms,
       count(*) FILTER (WHERE a.status = 'done') AS closed,
       count(*) FILTER (WHERE fa.has_false_alarm) AS false_alarm,
       count(*) FILTER (WHERE fa.has_replace) AS replaced,
       percentile_cont(0.5) WITHIN GROUP (ORDER BY fa.ack_min) AS ack_med,
       avg(l.score) AS score_avg
FROM tcm.alarm a
JOIN tcm.model_run m ON m.run_id = a.run_id AND (m.is_active OR %(all_runs)s)
JOIN tcm.rule r ON r.rule_version = m.rule_version
JOIN tcm.judgment f ON f.judgment_id = a.first_judgment_id
JOIN LATERAL (
    SELECT j.score FROM tcm.judgment j
    WHERE j.judgment_id IN (a.first_judgment_id, a.latest_judgment_id) AND j.row_num <= %(upto)s
    ORDER BY j.row_num DESC LIMIT 1) l ON true
LEFT JOIN LATERAL (
    SELECT extract(epoch FROM min(x.created_at) - a.created_at) / 60.0 AS ack_min,
           coalesce(bool_or(x.action_type = 'false_alarm'), false) AS has_false_alarm,
           coalesce(bool_or(x.action_type = 'replace_request'), false) AS has_replace
    FROM tcm.action x WHERE x.alarm_id = a.alarm_id) fa ON true
WHERE NOT a.is_test AND a.deleted_at IS NULL AND a.data_id = %(data_id)s
""" + REPORT_FILTER_SQL + """
GROUP BY a.domain, r.rule_version, r.model_name, m.is_active
ORDER BY a.domain, m.is_active DESC, r.rule_version
"""


def _minutes(a, b) -> Optional[float]:
    """두 시각 사이 분(소수 둘째 자리). 값이 없거나 순서가 거꾸로면 None"""
    if a is None or b is None or b < a:
        return None
    return round((b - a).total_seconds() / 60.0, 2)


def _f(v) -> Optional[float]:
    """DB Decimal 등 → float (JSON에서 숫자로 나오게)"""
    return None if v is None else float(v)


@app.get('/api/reports/summary', tags=['분석 리포트'],
         summary='분석 리포트 한 번에: 기간(행 범위) 안의 경보·조치·산점도·모델 버전 비교·롤 수명·직전 기간 비교')
def report_summary(domain: Optional[Literal['all', 'workroll', 'bearing', 'electrical', 'reduction']] = Query(None),
                   stand: Optional[int] = Query(None, ge=1, le=5, description='비우면 전체 스탠드'),
                   from_row: Optional[int] = Query(None, ge=0, le=LAST_ROW, description='비우면 재생 시작 행'),
                   to_row: Optional[int] = Query(None, ge=0, le=LAST_ROW, description='비우면 현재 재생 위치 (재생 위치를 넘으면 잘림)'),
                   compare: bool = Query(True, description='같은 길이의 직전 기간 집계도 함께'),
                   user: dict = Depends(current_user)):
    # 처리 순서: ① 기간 경보 ② 그 경보들의 조치 ③ 산점도용 하중·토크 ④ 롤 사용량 ⑤ 모델 버전별 집계
    #           ⑥ 직전 같은 길이 기간 집계 → 파이썬에서 경보별 리포트 값·롤 카드로 조립
    """분석 리포트: 기간(행 범위) 안의 경보·조치·처리 시간·모델 버전 비교·롤 수명, 같은 길이 직전 기간과 비교"""
    domain = None if domain == 'all' else domain
    upto = replay.current()
    lo = REPLAY_START if from_row is None else from_row
    hi = upto if to_row is None else min(to_row, upto)
    if lo > hi:
        raise ApiError(400, 'invalid_input', '시작 행이 끝 행(또는 현재 재생 위치)보다 뒤입니다')
    base = {'upto': upto, 'data_id': DATA_ID, 'domains': domain_filter(user), 'domain': domain, 'stand': stand}
    with db() as conn:
        rows = conn.execute(REPORT_ALARM_SQL, {**base, 'lo': lo, 'hi': hi, 'limit': REPORT_MAX_ALARMS + 1}).fetchall()
        truncated = len(rows) > REPORT_MAX_ALARMS
        rows = rows[:REPORT_MAX_ALARMS]
        ids = [r['alarm_id'] for r in rows]
        acts = conn.execute(
            """SELECT a.alarm_id, a.action_id, a.action_type, u.username, a.reason, a.memo, a.created_at,
                      p.result AS approval_result, pu.username AS approver, p.decided_at
               FROM tcm.action a JOIN tcm.app_user u USING (user_id)
               LEFT JOIN tcm.approval p USING (action_id) LEFT JOIN tcm.app_user pu ON pu.user_id = p.approver_id
               WHERE a.alarm_id = ANY(%s) ORDER BY a.alarm_id, a.created_at, a.action_id""", (ids,)).fetchall() if ids else []
        # 산점도: 경보 최신 판정 코일의 스탠드별 하중·토크 (같은 코일의 다른 스탠드는 focus=false)
        sc_alarms = rows[:REPORT_MAX_SCATTER]
        coil_ids = list({r['latest_coil_id'] for r in sc_alarms if r['latest_coil_id'] is not None})
        raw = conn.execute(
            """SELECT coil_id, stand, roll_id, force, torque FROM tcm.coil_stand
               WHERE coil_id = ANY(%s) AND force IS NOT NULL AND torque IS NOT NULL""", (coil_ids,)).fetchall() if coil_ids else []
        # 롤 수명: 경보가 난 롤의 현재(재생 위치까지) 사용량
        roll_ids = list({r['roll_id'] for r in rows if r['roll_id'] is not None})
        roll_rows = conn.execute(
            """SELECT cs.roll_id, ro.stand, ro.roll_campaign, ro.first_row_num,
                      max(c.row_num) AS last_row, max(cs.coils_since_install) AS coils,
                      max(cs.work_roll_mileage) AS mileage
               FROM tcm.coil_stand cs JOIN tcm.coil c USING (coil_id) JOIN tcm.roll ro ON ro.roll_id = cs.roll_id
               WHERE cs.roll_id = ANY(%s) AND c.row_num <= %s
               GROUP BY cs.roll_id, ro.stand, ro.roll_campaign, ro.first_row_num""", (roll_ids, upto)).fetchall() if roll_ids else []
        models = conn.execute(REPORT_AGG_SQL, {**base, 'lo': lo, 'hi': hi, 'all_runs': True}).fetchall()
        previous = None
        span = hi - lo + 1
        if compare and lo - span >= REPLAY_START:
            p_lo, p_hi = lo - span, lo - 1
            prev = conn.execute(REPORT_AGG_SQL, {**base, 'lo': p_lo, 'hi': p_hi, 'all_runs': False}).fetchall()
            by = {}
            for p in prev:
                d = by.setdefault(p['domain'], {'count': 0, 'closed': 0, 'false_alarm': 0, 'replaced': 0})
                d['count'] += p['alarms']; d['closed'] += p['closed']
                d['false_alarm'] += p['false_alarm']; d['replaced'] += p['replaced']
            previous = {'from_row': p_lo, 'to_row': p_hi, 'coils': span, 'from_sim': sim_time(p_lo), 'to_sim': sim_time(p_hi), 'by_domain': by}

    # 경보별 조치 묶음 → 확인까지 걸린 시간, 종결 시간, 오판 사유 등 경보 1건의 리포트 값
    acts_by = {}
    for x in acts:
        acts_by.setdefault(x['alarm_id'], []).append(x)
    alarms_out = []
    for r in rows:
        a = alarm_row(r)
        a['summary']['threshold'] = r['threshold']
        xs = acts_by.get(r['alarm_id'], [])
        closing = next((x for x in xs if x['action_type'] in ('resolve', 'false_alarm')), None)
        fa = next((x for x in xs if x['action_type'] == 'false_alarm'), None)
        a['report'] = {
            'ack_min': _minutes(r['created_at'], xs[0]['created_at']) if xs else None,
            'close_min': _minutes(r['created_at'], closing['created_at']) if closing else None,
            'last_action': xs[-1]['action_type'] if xs else None,
            'false_alarm': fa is not None,
            'false_reason': ((fa['reason'] or fa['memo'] or '').strip() if fa else None),
            'false_by': fa['username'] if fa else None,
            'false_at': fa['created_at'] if fa else None,
            'replaced': any(x['action_type'] == 'replace_request' for x in xs),
            'action_count': len(xs),
        }
        alarms_out.append(a)

    # 산점도: 코일의 스탠드별 측정점마다 그 코일에서 난 경보를 붙인다 (경보 스탠드와 같으면 focus)
    alarm_by_coil = {}
    for r in sc_alarms:
        alarm_by_coil.setdefault(r['latest_coil_id'], []).append(r)
    scatter = []
    for p in raw:
        for r in alarm_by_coil.get(p['coil_id'], []):
            scatter.append({'alarm_id': r['alarm_id'], 'domain': r['domain'], 'stand': p['stand'], 'roll_id': p['roll_id'],
                            'row_num': r['latest_row'], 'sim_time': sim_time(r['latest_row']),
                            'force': _f(p['force']), 'torque': _f(p['torque']),
                            'focus': r['stand'] is None or r['stand'] == p['stand']})

    # 롤 카드: 롤별 경보를 먼저 묶어 둔다 (예전: 롤마다 경보 전체를 다시 훑음 = 롤 수 × 경보 수)
    alarms_by_roll = {}
    for r in rows:
        if r['roll_id'] is not None:
            alarms_by_roll.setdefault(r['roll_id'], []).append(r)
    rolls = []
    for ro in roll_rows:
        mine = alarms_by_roll.get(ro['roll_id'], [])
        reqs = [x for r in mine for x in acts_by.get(r['alarm_id'], []) if x['action_type'] == 'replace_request']
        approved = [x for x in reqs if x['approval_result'] == 'approved']
        leads = [m for m in (_minutes(x['created_at'], x['decided_at']) for x in reqs) if m is not None]
        rolls.append({'roll_id': ro['roll_id'], 'stand': ro['stand'], 'roll_campaign': ro['roll_campaign'],
                      'first_row': ro['first_row_num'], 'last_row': ro['last_row'], 'coils': ro['coils'],
                      'mileage': _f(ro['mileage']), 'rul': rul_coils(ro['coils'], _f(ro['mileage'])),
                      'alarms': len(mine), 'first_alarm_coils': min((r['first_coils_since_install'] for r in mine
                                                                     if r['first_coils_since_install'] is not None), default=None),
                      'replace_requests': len(reqs), 'approved': len(approved),
                      'approval_lead_min': round(sum(leads) / len(leads), 2) if leads else None})
    rolls.sort(key=lambda x: (-x['alarms'], x['roll_id']))

    return {
        'range': {'from_row': lo, 'to_row': hi, 'upto': upto, 'coils': hi - lo + 1,
                  'from_sim': sim_time(lo), 'to_sim': sim_time(hi), 'start_row': REPLAY_START},
        'alarms': alarms_out, 'truncated': truncated, 'max_alarms': REPORT_MAX_ALARMS,
        'actions': acts, 'scatter': scatter, 'scatter_alarms': len(sc_alarms),
        'models': [{**m, 'ack_med': _f(m['ack_med']), 'score_avg': _f(m['score_avg'])} for m in models],
        'rolls': rolls, 'previous': previous,
    }


# ---------- 조치 ----------
class ActionIn(BaseModel):
    """조치 기록 요청. 오판(false_alarm)은 사유, 조치 완료(resolve)는 메모가 필수"""
    alarm_id: int
    action_type: Literal['acknowledge', 'inspect_start', 'replace_request', 'resolve', 'false_alarm']
    basis_judgment_id: Optional[int] = Field(None, description='비우면 경보의 최신 판정')
    reason: Optional[str] = Field(None, max_length=200, description='false_alarm이면 필수')
    memo: Optional[str] = Field(None, max_length=500, description='resolve이면 필수')


@app.post('/api/actions', status_code=201, tags=['조치'], summary='API-05 조치 기록 (확인·점검 시작·교체 요청·조치 완료·오판)')
def post_action(body: ActionIn, user: dict = Depends(current_user)):
    """API-05 조치 기록 (확인·점검 시작·교체 요청·조치 완료·오판). 순서 규칙은 DB 트리거가 최종 확인"""
    if user['role'] not in ACT_ROLES:
        raise ApiError(403, 'forbidden', '조치 권한이 없습니다')
    if body.action_type == 'false_alarm' and not (body.reason or '').strip():
        raise ApiError(400, 'invalid_input', '오판은 사유(reason)가 필요합니다')
    if body.action_type == 'resolve' and not (body.memo or '').strip():
        raise ApiError(400, 'invalid_input', '조치 완료는 메모(memo)가 필요합니다')
    upto = replay.current()
    try:
        with db() as conn:
            a = get_alarm(conn, body.alarm_id, upto, user)
            basis = body.basis_judgment_id or a['latest_judgment_id']
            row = conn.execute(
                """INSERT INTO tcm.action (alarm_id, user_id, basis_judgment_id, action_type, reason, memo)
                   VALUES (%s, %s, %s, %s, %s, %s) RETURNING action_id, created_at""",
                (body.alarm_id, user['user_id'], basis, body.action_type, body.reason, body.memo)).fetchone()
            status = conn.execute('SELECT status FROM tcm.alarm WHERE alarm_id = %s', (body.alarm_id,)).fetchone()['status']
    except psycopg.Error as e:
        raise db_error(e)
    return {'action_id': row['action_id'], 'alarm_id': body.alarm_id, 'alarm_status': status, 'created_at': row['created_at']}


# ---------- 승인 ----------
@app.get('/api/approvals/pending', tags=['승인'], summary='API-06 승인 대기 교체 요청 (반장용)')
def approvals_pending(user: dict = Depends(current_user)):
    """API-06 승인 대기 교체 요청 (반장 본인 분야만, 오래된 순)"""
    with db() as conn:
        rows = conn.execute(
            """SELECT a.action_id, a.alarm_id, al.domain, al.group_key, al.stand, u.username AS requested_by,
                      a.memo, a.created_at
               FROM tcm.action a JOIN tcm.alarm al USING (alarm_id) JOIN tcm.app_user u USING (user_id)
               LEFT JOIN tcm.approval p USING (action_id)
               WHERE a.action_type = 'replace_request' AND p.action_id IS NULL
                 AND """ + DOMAIN_SCOPE_SQL.format(t='al') + """
               ORDER BY a.created_at""", {'domains': domain_filter(user)}).fetchall()
    return {'items': rows}


class ApprovalIn(BaseModel):
    """교체 요청 승인·반려 요청"""
    result: Literal['approved', 'rejected']
    reason: Optional[str] = Field(None, max_length=200)


@app.post('/api/actions/{action_id}/approval', status_code=201, tags=['승인'], summary='API-07 교체 요청 승인·반려 (같은 분야 반장만)')
def post_approval(action_id: int, body: ApprovalIn, user: dict = Depends(current_user)):
    # 최종 판단은 DB 트리거(tcm.fn_approval_apply)가 한다. 여기서는 흔한 경우를 먼저 걸러 알아보기 쉬운 메시지를 준다
    """API-07 교체 요청 승인·반려. 같은 분야 반장만, 본인 요청은 불가. 승인하면 경보가 done"""
    if user['role'] != 'lead':
        raise ApiError(403, 'forbidden', '교체 요청 승인·반려는 해당 분야 반장만 할 수 있습니다')
    try:
        with db() as conn:
            act = conn.execute(
                """SELECT a.action_type, a.alarm_id, al.domain, p.action_id IS NOT NULL AS decided
                   FROM tcm.action a JOIN tcm.alarm al USING (alarm_id)
                   LEFT JOIN tcm.approval p USING (action_id) WHERE a.action_id = %s""", (action_id,)).fetchone()
            if not act or act['action_type'] != 'replace_request':
                raise ApiError(404, 'not_found', '교체 요청을 찾을 수 없습니다')
            check_domain(user, act['domain'], '교체 요청')
            if act['decided']:
                raise ApiError(409, 'duplicate', '이미 승인·반려된 교체 요청입니다')
            row = conn.execute(
                """INSERT INTO tcm.approval (action_id, approver_id, result, reason)
                   VALUES (%s, %s, %s, %s) RETURNING approval_id, decided_at""",
                (action_id, user['user_id'], body.result, body.reason)).fetchone()
            # 승인 트리거가 바꾼 경보 상태를 다시 읽어 화면에 돌려준다
            st = conn.execute('SELECT alarm_id, status FROM tcm.alarm WHERE alarm_id = %s', (act['alarm_id'],)).fetchone()
    except psycopg.Error as e:
        raise db_error(e)
    return {'approval_id': row['approval_id'], 'alarm_id': st['alarm_id'], 'alarm_status': st['status'], 'decided_at': row['decided_at']}


# ---------- 권한 (tcm.role.permissions) ----------
def require_permission(conn, user: dict, *perms: str) -> None:
    """역할의 권한 목록에 perms 중 하나라도 있어야 한다 (역할 권한은 DB에서 바로 읽어 바뀐 값이 즉시 반영)"""
    row = conn.execute('SELECT permissions FROM tcm.role WHERE role = %s', (user['role'],)).fetchone()
    if not row or not set(perms) & set(row['permissions']):
        raise ApiError(403, 'forbidden', '이 기능을 쓸 권한이 없습니다')


# ---------- 판정 방법 비교 ----------
METHOD_KEY = {'fixed_limit': 'fixed', 'cusum': 'cusum', 'ewma': 'ewma', 'ml': 'model'}


@app.get('/api/judgments/{judgment_id}/methods', tags=['판정'],
         summary='판정 방법 비교: 같은 코일·같은 스탠드를 고정 상한값·CUSUM·제안 모델로 판정한 결과')
def judgment_methods(judgment_id: int, user: dict = Depends(current_user)):
    """판정 방법 비교: 같은 코일·스탠드를 고정 상한값·CUSUM·제안 모델로 판정한 결과를 나란히"""
    upto = replay.current()
    with db() as conn:
        base = conn.execute('SELECT coil_id, domain, stand FROM tcm.judgment WHERE judgment_id = %s AND row_num <= %s',
                            (judgment_id, upto)).fetchone()
        if not base:
            raise ApiError(404, 'not_found', '판정이 없거나 아직 재생 위치에 도달하지 않았습니다')
        check_domain(user, base['domain'], '판정')
        # 비교용 실행은 is_active=false로 적재한다 (분야마다 활성 실행은 1개라 경보·화면에는 영향 없음)
        rows = conn.execute(
            """SELECT j.judgment_id, j.decision, j.score, j.prob, r.method, r.rule_version, r.model_name,
                      (r.params->>'threshold')::float AS threshold, m.is_active
               FROM tcm.judgment j JOIN tcm.model_run m USING (run_id) JOIN tcm.rule r USING (rule_version)
               WHERE j.coil_id = %s AND j.domain = %s AND j.stand IS NOT DISTINCT FROM %s
               ORDER BY CASE r.method WHEN 'fixed_limit' THEN 1 WHEN 'cusum' THEN 2 WHEN 'ewma' THEN 3 ELSE 4 END,
                        m.is_active DESC, j.judgment_id""",
            (base['coil_id'], base['domain'], base['stand'])).fetchall()
    items = [{'method': METHOD_KEY.get(r['method'], r['method']), 'rule_version': r['rule_version'],
              'model_name': r['model_name'], 'judgment_id': r['judgment_id'], 'decision': r['decision'],
              'score': r['score'], 'prob': r['prob'], 'threshold': r['threshold'],
              'alarm': r['decision'] == 'inspect',          # tcm.feed_alarms와 같은 기준: 점검이면 경보
              'is_active': r['is_active']} for r in rows]
    return {'judgment_id': judgment_id, 'domain': base['domain'], 'stand': base['stand'], 'items': items}


# ---------- 승인 이력 ----------
@app.get('/api/approvals/history', tags=['승인'], summary='교체 요청 승인·반려 이력 (반장·관리자, 최신순)')
def approvals_history(limit: int = Query(100, ge=1, le=500),
                      before: Optional[int] = Query(None, description='다음 페이지: 직전 응답의 next_before'),
                      user: dict = Depends(current_user)):
    """교체 요청 승인·반려 이력 (반장·관리자, 최신순)"""
    with db() as conn:
        require_permission(conn, user, 'approval.decide', 'report.view')
        rows = conn.execute(
            """SELECT p.approval_id, a.action_id, a.alarm_id, al.domain, al.group_key, al.stand,
                      ru.username AS requested_by, a.created_at AS requested_at, a.memo AS request_memo,
                      p.result AS decision, pu.username AS decided_by, p.decided_at, p.reason
               FROM tcm.approval p
               JOIN tcm.action a USING (action_id)
               JOIN tcm.alarm al ON al.alarm_id = a.alarm_id
               JOIN tcm.app_user ru ON ru.user_id = a.user_id
               JOIN tcm.app_user pu ON pu.user_id = p.approver_id
               WHERE NOT al.is_test
                 AND """ + DOMAIN_SCOPE_SQL.format(t='al') + """
                 AND (%(before)s::bigint IS NULL OR p.approval_id < %(before)s::bigint)
               ORDER BY p.approval_id DESC LIMIT %(limit)s""",
            {'domains': domain_filter(user), 'before': before, 'limit': limit}).fetchall()
    return {'items': rows, 'next_before': rows[-1]['approval_id'] if len(rows) == limit else None}


# ---------- 계정 관리 (시스템 관리자: user.manage) ----------
ROLES = ('operator', 'engineer', 'lead', 'manager', 'admin', 'viewer')
SCOPES = ('all', 'workroll', 'bearing', 'electrical', 'reduction')
USERNAME_RE = re.compile(r'^[A-Za-z0-9_.-]{3,32}$')

USER_SQL = f"""
SELECT u.user_id, u.username, u.role, u.is_active AS active, u.must_change_password, u.created_at, {USER_DOMAINS_SQL}
FROM tcm.app_user u LEFT JOIN tcm.user_scope s USING (user_id)
"""


def user_out(r: dict) -> dict:
    """계정 행을 응답 모양으로 (로그인 시각은 아직 저장하지 않아 None)"""
    return {**r, 'domains': list(r['domains']), 'last_login': None}   # 로그인 시각은 아직 저장하지 않음


def clean_domains(domains: list) -> list:
    """담당 분야 입력 검사: 중복 제거(순서 유지), 없는 분야는 400, 'all'이 있으면 ['all']만"""
    picked = list(dict.fromkeys(domains))
    if not picked:
        raise ApiError(400, 'invalid_input', '담당 분야를 하나 이상 고르세요 (전 분야는 all)')
    bad = [d for d in picked if d not in SCOPES]
    if bad:
        raise ApiError(400, 'invalid_input', f'없는 분야입니다: {", ".join(bad)}')
    return ['all'] if 'all' in picked else picked


def temp_password(n: int = 10) -> str:
    """임시 비밀번호: 영문과 숫자가 둘 다 들어갈 때까지 다시 뽑는다 (secrets = 암호학적 난수)"""
    alphabet = string.ascii_letters + string.digits          # 영문·숫자만 (.env 규칙과 같게)
    while True:
        pw = ''.join(secrets.choice(alphabet) for _ in range(n))
        if any(c.isdigit() for c in pw) and any(c.isalpha() for c in pw):
            return pw


def save_scopes(conn, user_id: int, domains: list) -> None:
    """계정의 담당 분야를 domains로 통째로 바꾼다 (지우고 한 번의 INSERT로 다시 넣음)"""
    conn.execute('DELETE FROM tcm.user_scope WHERE user_id = %s', (user_id,))
    conn.execute('INSERT INTO tcm.user_scope (user_id, domain) SELECT %s, unnest(%s::text[])', (user_id, domains))


def set_password(conn, user_id: int, password: str, must_change: bool) -> dict:
    """비밀번호를 bcrypt(cost 12) 해시로 바꾸고 새 해시를 돌려준다 (내 계정이면 세션 표식 갱신에 씀)"""
    return conn.execute("""UPDATE tcm.app_user SET password_hash = crypt(%s, gen_salt('bf', 12)), must_change_password = %s
                           WHERE user_id = %s RETURNING password_hash""", (password, must_change, user_id)).fetchone()


def get_user(conn, user_id: int) -> dict:
    """계정 하나 읽기. 없으면 404"""
    r = conn.execute(USER_SQL + ' WHERE u.user_id = %s GROUP BY u.user_id', (user_id,)).fetchone()
    if not r:
        raise ApiError(404, 'not_found', '없는 계정입니다')
    return r


class UserIn(BaseModel):
    """계정 추가 요청 (아이디·역할·담당 분야·처음 비밀번호)"""
    username: str = Field(min_length=3, max_length=32)
    role: Literal['operator', 'engineer', 'lead', 'manager', 'admin', 'viewer']
    domains: list[str] = Field(default_factory=list)
    password: str = Field(min_length=8, max_length=200)


class UserPatch(BaseModel):
    """계정 수정 요청. 보낸 항목만 바뀐다"""
    username: Optional[str] = Field(None, min_length=3, max_length=32, description='아이디 변경')
    role: Optional[Literal['operator', 'engineer', 'lead', 'manager', 'admin', 'viewer']] = None
    domains: Optional[list[str]] = None
    active: Optional[bool] = None


@app.get('/api/users', tags=['계정'], summary='계정 목록 (시스템 관리자)')
def users_list(user: dict = Depends(current_user)):
    """계정 목록 (시스템 관리자)"""
    with db() as conn:
        require_permission(conn, user, 'user.manage')
        rows = conn.execute(USER_SQL + ' GROUP BY u.user_id ORDER BY u.user_id').fetchall()
    return {'items': [user_out(r) for r in rows]}


@app.post('/api/users', status_code=201, tags=['계정'], summary='계정 추가 (시스템 관리자)')
def users_create(body: UserIn, user: dict = Depends(current_user)):
    """계정 추가 (시스템 관리자). 아이디 규칙·분야를 검사하고 비밀번호는 bcrypt로 저장"""
    if not USERNAME_RE.match(body.username):
        raise ApiError(400, 'invalid_input', '아이디는 영문·숫자·_ . - 3~32자')
    domains = clean_domains(body.domains)
    try:
        with db() as conn:
            require_permission(conn, user, 'user.manage')
            uid = conn.execute(
                """INSERT INTO tcm.app_user (username, password_hash, role, must_change_password)
                   VALUES (%s, crypt(%s, gen_salt('bf', 12)), %s, true) RETURNING user_id""",
                (body.username, body.password, body.role)).fetchone()['user_id']
            save_scopes(conn, uid, domains)
            return user_out(get_user(conn, uid))
    except psycopg.errors.UniqueViolation:
        raise ApiError(409, 'duplicate', '이미 있는 아이디입니다')
    except psycopg.Error as e:
        raise db_error(e)


@app.patch('/api/users/{user_id}', tags=['계정'], summary='아이디·역할·담당 분야·사용 여부 변경 (시스템 관리자)')
def users_update(user_id: int, body: UserPatch, user: dict = Depends(current_user)):
    """아이디·역할·담당 분야·사용 여부 변경 (시스템 관리자)"""
    domains = None if body.domains is None else clean_domains(body.domains)
    new_name = None if body.username is None else body.username.strip()
    if new_name is not None and not USERNAME_RE.match(new_name):
        raise ApiError(400, 'invalid_input', '아이디는 영문·숫자·_ . - 3~32자')
    try:
        with db() as conn:
            require_permission(conn, user, 'user.manage')
            target = get_user(conn, user_id)
            if user_id == user['user_id'] and (body.active is False or (body.role and body.role != target['role'])):
                raise ApiError(409, 'rule_violation', '내 계정의 역할 변경·사용 중지는 다른 관리자가 해야 합니다')
            if new_name is not None and new_name != target['username']:
                conn.execute('UPDATE tcm.app_user SET username = %s WHERE user_id = %s', (new_name, user_id))
            if body.role is not None or body.active is not None:
                conn.execute(
                    """UPDATE tcm.app_user SET role = coalesce(%s, role), is_active = coalesce(%s, is_active)
                       WHERE user_id = %s""", (body.role, body.active, user_id))
            if domains is not None:
                save_scopes(conn, user_id, domains)
            return user_out(get_user(conn, user_id))
    except psycopg.errors.UniqueViolation:
        raise ApiError(409, 'duplicate', '이미 있는 아이디입니다')
    except psycopg.Error as e:
        raise db_error(e)


class UserPasswordIn(BaseModel):
    """관리자가 정하는 새 비밀번호 요청"""
    new_password: str = Field(min_length=8, max_length=200)
    must_change: bool = Field(False, description='true면 다음 로그인 때 본인이 비밀번호를 바꾸게 한다')


@app.post('/api/users/{user_id}/password', tags=['계정'],
          summary='비밀번호 직접 변경: 관리자가 정한 새 비밀번호로 바꾼다 (시스템 관리자)')
def users_set_password(user_id: int, body: UserPasswordIn, request: Request, user: dict = Depends(current_user)):
    """관리자가 새 비밀번호를 직접 정한다. 본인 계정이면 세션도 새 비밀번호 버전으로 갱신"""
    pw = body.new_password
    if pw.strip() != pw or not any(c.isdigit() for c in pw) or not any(c.isalpha() for c in pw):
        raise ApiError(400, 'invalid_input', '비밀번호는 8자 이상, 영문과 숫자를 함께 쓰고 앞뒤 공백 없이 입력하세요')
    with db() as conn:
        require_permission(conn, user, 'user.manage')
        target = get_user(conn, user_id)
        h = set_password(conn, user_id, pw, body.must_change)
    if user_id == user['user_id']:          # 내 비밀번호를 바꿨으면 내 로그인은 유지
        request.session['pwv'] = pw_version(h['password_hash'])
    return {'user_id': user_id, 'username': target['username'], 'must_change_password': body.must_change}


@app.post('/api/users/{user_id}/reset-password', tags=['계정'],
          summary='비밀번호 초기화: 임시 비밀번호를 한 번만 돌려주고, 다음 로그인 때 바꾸게 한다')
def users_reset_password(user_id: int, request: Request, user: dict = Depends(current_user)):
    """임시 비밀번호로 초기화하고 한 번만 돌려준다. 다음 로그인 때 바꾸게 한다"""
    pw = temp_password()
    with db() as conn:
        require_permission(conn, user, 'user.manage')
        target = get_user(conn, user_id)
        h = set_password(conn, user_id, pw, True)
    if user_id == user['user_id']:          # 내 비밀번호를 바꿨으면 내 로그인은 유지
        request.session['pwv'] = pw_version(h['password_hash'])
    return {'user_id': user_id, 'username': target['username'], 'temp_password': pw}


class PasswordIn(BaseModel):
    """내 비밀번호 변경 요청 (지금 비밀번호 + 새 비밀번호)"""
    current_password: str = Field(min_length=1, max_length=200)
    new_password: str = Field(min_length=8, max_length=200)


@app.post('/api/auth/password', tags=['인증'], summary='내 비밀번호 변경 (임시 비밀번호를 받은 뒤 등)')
def change_password(body: PasswordIn, request: Request, user: dict = Depends(current_user)):
    """내 비밀번호 변경. 지금 비밀번호가 맞아야 바뀌고, 세션은 새 버전으로 이어진다"""
    if body.current_password == body.new_password:
        raise ApiError(400, 'invalid_input', '새 비밀번호가 지금 비밀번호와 같습니다')
    with db() as conn:
        ok = conn.execute("""UPDATE tcm.app_user SET password_hash = crypt(%s, gen_salt('bf', 12)), must_change_password = false
                             WHERE user_id = %s AND is_active AND password_hash = crypt(%s, password_hash)
                             RETURNING user_id, password_hash""", (body.new_password, user['user_id'], body.current_password)).fetchone()
    if not ok:
        raise ApiError(400, 'invalid_input', '지금 비밀번호가 틀렸습니다')
    request.session['pwv'] = pw_version(ok['password_hash'])     # 내 로그인은 유지
    return {'ok': True}


# ---------- MLOps: 모델 버전 · 승인 · 되돌리기 ----------
# 모델 4개(압하·작업롤·베어링·전기)는 한 파일로 함께 움직이므로 버전 태그(v2, v3 …) 단위로 보여 주고 바꾼다
# 승인·되돌리기는 DB 함수(db/13_model_switch.sql)가 한 트랜잭션으로 한다: 관리자 확인, 분야별 잠금, 승인 기록, 실행 전환
MODEL_VIEW_ROLES = {'admin', 'manager'}
TAG_RE = re.compile(r'^[0-9A-Za-z_]{1,20}$')
DOMAIN_ORDER = ('workroll', 'bearing', 'electrical', 'reduction')
METRIC_KEYS = ('recall', 'false_alarm_per_1000_normal', 'FN', 'FP', 'hold', 'TP')


def _metrics(m: Optional[dict]) -> dict:
    """화면에 보여 줄 평가 지표만 골라낸다"""
    m = m or {}
    return {k: m[k] for k in METRIC_KEYS if k in m}


@app.get('/api/models', tags=['MLOps'],
         summary='모델 버전(태그별 4분야)·운영 모델·최근 입력 드리프트·재학습 기록 (관리자·매니저)')
def models_list(user: dict = Depends(current_user)):
    """모델 버전(태그별 4분야)·운영 모델·최근 입력 드리프트·재학습 기록 (관리자·매니저). 대시보드는 쓰지 않음"""
    if user['role'] not in MODEL_VIEW_ROLES:
        raise ApiError(403, 'forbidden', '모델 관리는 관리자·매니저만 볼 수 있습니다')
    with db() as conn:
        rows = conn.execute(
            """SELECT v.version_id, tcm.version_tag(v.rule_version) AS tag, v.domain, v.rule_version, v.status,
                      left(v.sha256, 12) AS sha256, v.train_data, v.test_data, v.mlflow_run_id, v.code_commit,
                      v.metrics, v.gate, coalesce(r.params->>'engine', 'a') AS engine,
                      u.username AS approved_by, v.approved_at, v.created_at
                 FROM tcm.model_version v JOIN tcm.rule r USING (rule_version)
                 LEFT JOIN tcm.app_user u ON u.user_id = v.approved_by
                ORDER BY v.created_at, v.version_id""").fetchall()
        active_ids = [r['version_id'] for r in rows if r['status'] == 'active']
        drift = []
        if active_ids:
            drift = conn.execute(
                """SELECT from_row, to_row, count(*) FILTER (WHERE flagged) AS flagged, count(*) AS total,
                          bool_or(is_synthetic) AS synthetic,
                          (array_agg(feature ORDER BY psi DESC))[1:3] AS top_features, max(psi) AS max_psi,
                          max(checked_at) AS checked_at
                     FROM tcm.drift_check WHERE version_id = %s
                    GROUP BY from_row, to_row ORDER BY to_row DESC LIMIT 20""", (min(active_ids),)).fetchall()
        jobs = conn.execute(
            """SELECT j.job_id, j.domain, j.trigger_type, j.status, j.dag_run_id, j.note, j.started_at, j.finished_at,
                      tcm.version_tag(c.rule_version) AS candidate_tag, c.status AS candidate_status
                 FROM tcm.retrain_job j LEFT JOIN tcm.model_version c ON c.version_id = j.candidate_version_id
                ORDER BY j.job_id DESC LIMIT 40""").fetchall()

    out = group_versions(rows, JUDGE_MODE)
    return {**out, 'drift': drift, 'drift_threshold': {'psi': 0.2, 'retrain_min_features': 3}, 'jobs': jobs}


def group_versions(rows: list, judge_mode: str) -> dict:
    """model_version 행(분야별) → 버전 태그별 묶음 + 운영 태그 + 모드 불일치 안내"""
    tags: dict = {}
    for r in rows:
        t = tags.setdefault(r['tag'], {'tag': r['tag'], 'engine': r['engine'], 'created_at': r['created_at'],
                                       'domains': {}})
        gate = r['gate'] or {}
        t['domains'][r['domain']] = {
            'version_id': r['version_id'], 'rule_version': r['rule_version'], 'status': r['status'],
            'sha256': r['sha256'], 'train_data': r['train_data'], 'test_data': r['test_data'],
            'metrics': _metrics(r['metrics']), 'gate_passed': gate.get('passed'),
            'gate_manual': bool(gate.get('manual')), 'gate_checks': gate.get('checks'),
            'mlflow_run_id': r['mlflow_run_id'], 'approved_by': r['approved_by'], 'approved_at': r['approved_at'],
        }
    versions = []
    for t in tags.values():
        st = [d['status'] for d in t['domains'].values()]
        t['status'] = ('active' if len(st) == 4 and all(s == 'active' for s in st) else
                       'rejected' if 'rejected' in st else
                       'candidate' if all(s == 'candidate' for s in st) else
                       'retired' if all(s == 'retired' for s in st) else 'mixed')
        t['can_activate'] = len(st) == 4 and all(s in ('candidate', 'retired') for s in st)
        t['domains'] = [{'domain': d, **t['domains'][d]} for d in DOMAIN_ORDER if d in t['domains']]
        versions.append(t)
    versions.sort(key=lambda t: t['created_at'], reverse=True)
    active = next((t for t in versions if t['status'] == 'active'), None)
    note = None
    if active and active['engine'] == 'worker' and judge_mode != 'worker':
        note = '운영 모델은 판정기(worker) 모델인데 API가 A안 모드입니다. .env JUDGE_MODE=worker로 바꾸고 판정기를 켜세요'
    if active and active['engine'] != 'worker' and judge_mode == 'worker':
        note = '운영 모델은 미리 적재된 판정(A안)인데 API가 worker 모드입니다. 판정기가 꺼져 있으면 경보가 만들어지지 않습니다'
    return {'judge_mode': judge_mode, 'active_tag': active['tag'] if active else None, 'note': note,
            'versions': versions}


def _switch_result(rows: list, action: str, tag: Optional[str]) -> dict:
    """모델 승인·되돌리기 응답. 운영 실행이 바뀌었으니 경보를 새 실행 기준으로 다시 만든다"""
    replay.reset_feed()
    return {'action': action, 'tag': tag or (rows[0]['rule_version'].rsplit('-', 1)[-1] if rows else None),
            'judge_mode': JUDGE_MODE,
            'domains': [{'domain': r['domain'], 'rule_version': r['rule_version'], 'version_id': r['version_id'],
                         'run_id': r['run_id'], 'engine': r['engine']} for r in rows]}


@app.post('/api/models/{tag}/activate', tags=['MLOps'],
          summary='모델 버전 승인: 그 태그의 4개 분야를 운영으로 (시스템 관리자, 4개 모두 게이트 통과여야 함)')
def models_activate(tag: str, user: dict = Depends(current_user)):
    """모델 버전 승인: 그 태그의 4개 분야를 운영으로 (시스템 관리자, 모두 게이트 통과여야 함)"""
    if user['role'] != 'admin':
        raise ApiError(403, 'forbidden', '모델 승인은 시스템 관리자만 할 수 있습니다')
    if not TAG_RE.match(tag):
        raise ApiError(400, 'invalid_input', '버전 태그 형식이 올바르지 않습니다')
    try:
        with db() as conn:
            rows = conn.execute('SELECT * FROM tcm.activate_model(%s, %s::bigint, %s::smallint)',
                                (tag, user['user_id'], DATA_ID)).fetchall()
    except psycopg.Error as e:
        raise db_error(e)
    return _switch_result(rows, 'activate', tag)


@app.post('/api/models/rollback', tags=['MLOps'],
          summary='모델 되돌리기: 4개 분야 모두 직전 운영 모델로 (시스템 관리자)')
def models_rollback(user: dict = Depends(current_user)):
    """모델 되돌리기: 4개 분야 모두 직전 운영 모델로 (시스템 관리자)"""
    if user['role'] != 'admin':
        raise ApiError(403, 'forbidden', '모델 되돌리기는 시스템 관리자만 할 수 있습니다')
    try:
        with db() as conn:
            rows = conn.execute('SELECT * FROM tcm.rollback_model(%s::bigint, %s::smallint)',
                                (user['user_id'], DATA_ID)).fetchall()
    except psycopg.Error as e:
        raise db_error(e)
    return _switch_result(rows, 'rollback', None)
