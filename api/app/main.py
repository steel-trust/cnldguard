"""ColdGuard AI API — MVP (A안: 미리 적재한 판정을 재생 위치까지만 보여 준다)

- 문서: /api/docs (Swagger), /api/openapi.json
- 인증: POST /api/auth/login → HttpOnly 세션 쿠키
- 미래 차단: 모든 조회는 재생 위치(row_num) 이하만 돌려준다
- 정답 라벨은 DB에 없고, 이 API도 다루지 않는다
"""
import os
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
SIM_BASE = datetime(2026, 12, 1, 6, 0, tzinfo=timezone(timedelta(hours=9)))
SIM_STEP = timedelta(minutes=2)                          # 가상 시각: 코일 1개 = 2분 (원본에 시각이 없음)
ACT_ROLES = {'operator', 'engineer', 'lead', 'manager', 'admin'}   # viewer는 조회만

app = FastAPI(
    title='ColdGuard AI API',
    version='0.1.0-mvp',
    description='A안 MVP. 판정은 미리 적재돼 있고, 재생 위치까지만 보입니다. 시각(sim_time)은 가상 시각입니다.',
    docs_url='/api/docs',
    redoc_url=None,
    openapi_url='/api/openapi.json',
)
app.add_middleware(
    SessionMiddleware,
    secret_key=os.getenv('SESSION_SECRET', 'dev-only-change-me'),
    session_cookie='cg_session',
    same_site='lax',
    https_only=False,
    max_age=60 * 60 * 12,
)


# ---------- 공통 ----------
class ApiError(Exception):
    def __init__(self, status: int, code: str, message: str):
        self.status, self.code, self.message = status, code, message


@app.exception_handler(ApiError)
def _api_error(_: Request, e: ApiError):
    return JSONResponse(status_code=e.status, content={'error': {'code': e.code, 'message': e.message}})


@app.exception_handler(HTTPException)
def _http_error(_: Request, e: HTTPException):
    return JSONResponse(status_code=e.status_code, content={'error': {'code': 'http_error', 'message': str(e.detail)}})


@app.exception_handler(RequestValidationError)
def _validation_error(_: Request, e: RequestValidationError):
    return JSONResponse(status_code=422, content={'error': {'code': 'invalid_input', 'message': '입력값을 확인하세요', 'detail': e.errors()}})


@contextmanager
def db():
    with psycopg.connect(DB_DSN, row_factory=dict_row, connect_timeout=3) as conn:
        yield conn


def sim_time(row_num: Optional[int]) -> Optional[str]:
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
    return ApiError(500, 'db_error', msg)


# ---------- 재생기 (메모리 상태, 서버 1개 기준) ----------
class Replay:
    def __init__(self):
        self.lock = threading.Lock()
        self.row = REPLAY_START          # 현재 재생 위치 (이 행까지 보임)
        self.fed = REPLAY_START          # 경보를 만든 위치
        self.playing = False
        self.speed = 1.0                 # 초당 코일 수
        self.t0 = time.monotonic()

    def _advance(self):
        if self.playing:
            now = time.monotonic()
            step = int((now - self.t0) * self.speed)
            if step > 0:
                self.row = min(self.row + step, LAST_ROW)
                self.t0 += step / self.speed
            if self.row >= LAST_ROW:
                self.playing = False

    def _feed(self):
        if self.row > self.fed:
            with db() as conn:
                conn.execute('SELECT * FROM tcm.feed_alarms(%s::smallint, %s, %s)', (DATA_ID, self.fed, self.row))
            self.fed = self.row

    def current(self) -> int:
        with self.lock:
            self._advance()
            self._feed()
            return self.row

    def command(self, cmd: str, value: Optional[float], row_num: Optional[int]):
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
        return {'state': 'playing' if self.playing else 'paused', 'data_id': DATA_ID, 'row_num': self.row,
                'sim_time': sim_time(self.row), 'speed': self.speed,
                'start_row': REPLAY_START, 'last_row': LAST_ROW}


replay = Replay()


# ---------- 인증 ----------
def current_user(request: Request) -> dict:
    u = request.session.get('user')
    if not u:
        raise ApiError(401, 'unauthorized', '로그인이 필요합니다')
    return u


def domain_filter(user: dict) -> Optional[list]:
    return None if 'all' in user['domains'] else user['domains']


class LoginIn(BaseModel):
    username: str = Field(min_length=1, max_length=50)
    password: str = Field(min_length=1, max_length=200)


@app.post('/api/auth/login', tags=['인증'], summary='API-17 로그인 (세션 쿠키 발급)')
def login(body: LoginIn, request: Request):
    with db() as conn:
        u = conn.execute(
            """SELECT u.user_id, u.username, u.role, u.must_change_password,
                      coalesce(array_agg(s.domain ORDER BY s.domain) FILTER (WHERE s.domain IS NOT NULL), '{}') AS domains
               FROM tcm.app_user u LEFT JOIN tcm.user_scope s USING (user_id)
               WHERE u.username = %s AND u.is_active AND u.password_hash = crypt(%s, u.password_hash)
               GROUP BY u.user_id""", (body.username, body.password)).fetchone()
    if not u:
        raise ApiError(401, 'login_failed', '아이디 또는 비밀번호가 틀렸습니다')
    user = {'user_id': u['user_id'], 'username': u['username'], 'role': u['role'], 'domains': list(u['domains'])}
    request.session['user'] = user
    return {**user, 'must_change_password': u['must_change_password']}


@app.get('/api/auth/me', tags=['인증'], summary='API-17 내 정보')
def me(user: dict = Depends(current_user)):
    return user


@app.post('/api/auth/logout', tags=['인증'], summary='API-17 로그아웃')
def logout(request: Request):
    request.session.clear()
    return {'ok': True}


# ---------- 상태 ----------
@app.get('/api/health', tags=['상태'], summary='API-10 서버·DB 상태')
def health():
    try:
        with db() as conn:
            n = conn.execute('SELECT count(*) AS n FROM tcm.judgment j JOIN tcm.model_run m USING (run_id) '
                             'WHERE m.is_active AND j.data_id = %s', (DATA_ID,)).fetchone()['n']
        return {'status': 'ok', 'db': 'ok', 'judgments': n, 'replay': replay.state()}
    except psycopg.Error as e:
        return JSONResponse(status_code=503, content={'status': 'error', 'db': 'down', 'message': str(e).split('\n')[0]})


# ---------- 재생 ----------
class ReplayIn(BaseModel):
    command: Literal['play', 'pause', 'speed', 'step', 'seek']
    value: Optional[float] = Field(None, description='speed: 초당 코일 수(기본 1) / step: 앞으로 갈 코일 수')
    row_num: Optional[int] = Field(None, description='seek: 이동할 행 번호')


@app.get('/api/replay', tags=['재생'], summary='API-11 재생 상태 (볼 때마다 위치를 갱신하고 그 구간 경보를 만든다)')
def replay_get(user: dict = Depends(current_user)):
    replay.current()
    return replay.state()


@app.post('/api/replay', tags=['재생'], summary='API-11 재생 조작 play / pause / speed / step / seek')
def replay_post(body: ReplayIn, user: dict = Depends(current_user)):
    if user['role'] not in ('admin', 'manager', 'operator'):
        raise ApiError(403, 'forbidden', '재생 조작 권한이 없습니다')
    try:
        return replay.command(body.command, body.value, body.row_num)
    except psycopg.Error as e:
        raise db_error(e)


# ---------- 경보 ----------
ALARM_SQL = """
SELECT a.alarm_id, a.domain, a.group_key, a.stand, a.occurrence, a.status, a.created_at, a.updated_at,
       f.judgment_id AS first_judgment_id, f.row_num AS first_row,
       l.judgment_id AS latest_judgment_id, l.row_num AS latest_row,
       l.score, l.prob, l.decision, l.roll_id, r.rule_version, r.model_name,
       cs.roll_campaign, cs.coils_since_install
FROM tcm.alarm a
JOIN tcm.model_run m ON m.run_id = a.run_id AND m.is_active
JOIN tcm.rule r ON r.rule_version = m.rule_version
JOIN tcm.judgment f ON f.judgment_id = a.first_judgment_id
JOIN LATERAL (
    SELECT j.* FROM tcm.judgment j
    WHERE j.judgment_id IN (a.first_judgment_id, a.latest_judgment_id) AND j.row_num <= %(upto)s
    ORDER BY j.row_num DESC LIMIT 1) l ON true
LEFT JOIN tcm.coil_stand cs ON cs.coil_id = l.coil_id AND cs.stand = l.stand
WHERE NOT a.is_test AND a.deleted_at IS NULL AND a.data_id = %(data_id)s AND f.row_num <= %(upto)s
"""


def alarm_row(r: dict) -> dict:
    return {
        'alarm_id': r['alarm_id'], 'domain': r['domain'], 'group_key': r['group_key'], 'stand': r['stand'],
        'occurrence': r['occurrence'], 'status': r['status'],
        'first': {'judgment_id': r['first_judgment_id'], 'data_id': DATA_ID, 'row_num': r['first_row'], 'sim_time': sim_time(r['first_row'])},
        'latest': {'judgment_id': r['latest_judgment_id'], 'data_id': DATA_ID, 'row_num': r['latest_row'], 'sim_time': sim_time(r['latest_row'])},
        'summary': {'score': r['score'], 'prob': r['prob'], 'decision': r['decision'],
                    'rule_version': r['rule_version'], 'model_name': r['model_name']},
        'roll': None if r['roll_id'] is None else {'roll_id': r['roll_id'], 'roll_campaign': r['roll_campaign'],
                                                   'coils_since_install': r['coils_since_install']},
        'created_at': r['created_at'], 'updated_at': r['updated_at'],
    }


@app.get('/api/alarms', tags=['경보'], summary='API-02 경보 목록 (재생 위치까지, 내 담당 분야만, 최신순)')
def alarms(status: Optional[Literal['all', 'open', 'acknowledged', 'in_progress', 'done']] = Query(None, description='all 또는 비우면 전체'),
           domain: Optional[Literal['all', 'workroll', 'bearing', 'electrical', 'reduction']] = Query(None, description='all 또는 비우면 내 담당 분야 전체'),
           limit: int = Query(50, ge=1, le=500), before: Optional[int] = Query(None, description='다음 페이지: 직전 응답의 next_before'),
           user: dict = Depends(current_user)):
    status = None if status == 'all' else status
    domain = None if domain == 'all' else domain
    upto = replay.current()
    sql = ALARM_SQL + """ AND (%(domains)s::text[] IS NULL OR a.domain = ANY(%(domains)s::text[]))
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
    r = conn.execute(ALARM_SQL + ' AND a.alarm_id = %(alarm_id)s',
                     {'upto': upto, 'data_id': DATA_ID, 'alarm_id': alarm_id}).fetchone()
    if not r:
        raise ApiError(404, 'not_found', '경보가 없거나 아직 재생 위치에 도달하지 않았습니다')
    allowed = domain_filter(user)
    if allowed is not None and r['domain'] not in allowed:
        raise ApiError(403, 'forbidden', '담당 분야가 아닌 경보입니다')
    return r


def actions_of(conn, alarm_id: int) -> list:
    return conn.execute(
        """SELECT a.action_id, a.action_type, u.username, a.basis_judgment_id, a.reason, a.memo, a.created_at,
                  p.result AS approval_result, pu.username AS approver, p.reason AS approval_reason, p.decided_at
           FROM tcm.action a JOIN tcm.app_user u USING (user_id)
           LEFT JOIN tcm.approval p USING (action_id) LEFT JOIN tcm.app_user pu ON pu.user_id = p.approver_id
           WHERE a.alarm_id = %s ORDER BY a.action_id""", (alarm_id,)).fetchall()


@app.get('/api/alarms/{alarm_id}', tags=['경보'], summary='경보 상세: 묶음의 판정 추이와 조치 이력')
def alarm_detail(alarm_id: int, user: dict = Depends(current_user)):
    upto = replay.current()
    with db() as conn:
        r = get_alarm(conn, alarm_id, upto, user)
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


# ---------- 판정 ----------
@app.get('/api/judgments/{judgment_id}', tags=['판정'], summary='API-03 판정 상세 (근거 점수·모델·같은 코일의 다른 스탠드·원본 측정값)')
def judgment_detail(judgment_id: int, user: dict = Depends(current_user)):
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
        allowed = domain_filter(user)
        if allowed is not None and j['domain'] not in allowed:
            raise ApiError(403, 'forbidden', '담당 분야가 아닌 판정입니다')
        others = conn.execute(
            """SELECT judgment_id, stand, score, prob, decision FROM tcm.judgment
               WHERE run_id = %s AND coil_id = %s ORDER BY stand NULLS FIRST""", (j['run_id'], j['coil_id'])).fetchall()
        raw = conn.execute(
            """SELECT stand, roll_id, roll_campaign, coils_since_install, work_roll_diam, work_roll_mileage,
                      reduction, tension_exit, roll_speed, force, torque, gap, motor_power
               FROM tcm.coil_stand WHERE coil_id = %s ORDER BY stand""", (j['coil_id'],)).fetchall()
    run_id, coil_id = j.pop('run_id'), j.pop('coil_id')
    j['sim_time'] = sim_time(j['row_num'])
    return {'judgment': j, 'other_stands': others, 'raw': raw}


# ---------- 조치 ----------
class ActionIn(BaseModel):
    alarm_id: int
    action_type: Literal['acknowledge', 'inspect_start', 'replace_request', 'resolve', 'false_alarm']
    basis_judgment_id: Optional[int] = Field(None, description='비우면 경보의 최신 판정')
    reason: Optional[str] = Field(None, max_length=200, description='false_alarm이면 필수')
    memo: Optional[str] = Field(None, max_length=500, description='resolve이면 필수')


@app.post('/api/actions', status_code=201, tags=['조치'], summary='API-05 조치 기록 (확인·점검 시작·교체 요청·조치 완료·오판)')
def post_action(body: ActionIn, user: dict = Depends(current_user)):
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
    with db() as conn:
        rows = conn.execute(
            """SELECT a.action_id, a.alarm_id, al.domain, al.group_key, al.stand, u.username AS requested_by,
                      a.memo, a.created_at
               FROM tcm.action a JOIN tcm.alarm al USING (alarm_id) JOIN tcm.app_user u USING (user_id)
               LEFT JOIN tcm.approval p USING (action_id)
               WHERE a.action_type = 'replace_request' AND p.action_id IS NULL
                 AND (%(domains)s::text[] IS NULL OR al.domain = ANY(%(domains)s::text[]))
               ORDER BY a.created_at""", {'domains': domain_filter(user)}).fetchall()
    return {'items': rows}


class ApprovalIn(BaseModel):
    result: Literal['approved', 'rejected']
    reason: Optional[str] = Field(None, max_length=200)


@app.post('/api/actions/{action_id}/approval', status_code=201, tags=['승인'], summary='API-07 교체 요청 승인·반려 (같은 분야 반장만)')
def post_approval(action_id: int, body: ApprovalIn, user: dict = Depends(current_user)):
    try:
        with db() as conn:
            row = conn.execute(
                """INSERT INTO tcm.approval (action_id, approver_id, result, reason)
                   VALUES (%s, %s, %s, %s) RETURNING approval_id, decided_at""",
                (action_id, user['user_id'], body.result, body.reason)).fetchone()
            st = conn.execute('SELECT al.alarm_id, al.status FROM tcm.action a JOIN tcm.alarm al USING (alarm_id) '
                              'WHERE a.action_id = %s', (action_id,)).fetchone()
    except psycopg.Error as e:
        raise db_error(e)
    return {'approval_id': row['approval_id'], 'alarm_id': st['alarm_id'], 'alarm_status': st['status'], 'decided_at': row['decided_at']}
