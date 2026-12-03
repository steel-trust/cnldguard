"""ColdGuard AI API — MVP (A안: 미리 적재한 판정을 재생 위치까지만 보여 준다)

- 문서: /api/docs (Swagger), /api/openapi.json
- 인증: POST /api/auth/login → HttpOnly 세션 쿠키
- 미래 차단: 모든 조회는 재생 위치(row_num) 이하만 돌려준다
- 정답 라벨은 DB에 없고, 이 API도 다루지 않는다
"""
import os
import re
import secrets
import string
import threading
import time
from contextlib import asynccontextmanager, contextmanager
from datetime import datetime, timedelta, timezone
from typing import Literal, Optional

import psycopg
from fastapi import Depends, FastAPI, HTTPException, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from psycopg.rows import dict_row
from psycopg_pool import ConnectionPool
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
MILEAGE_LIMIT = 120.0                                    # 작업롤 마일리지 한계(km). DB 함수 roll_status_asof와 같은 기준

@asynccontextmanager
async def lifespan(_app: FastAPI):
    """서버 시작·종료 처리 (FastAPI 권장 방식). 종료할 때 DB 연결 풀을 닫는다"""
    yield
    if _pool is not None:      # 연결 풀은 처음 DB를 쓸 때 만들어진다 (get_pool 참고)
        _pool.close()


app = FastAPI(
    lifespan=lifespan,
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


# DB 연결 풀: 요청마다 새로 접속(TCP·인증)하지 않고 열어 둔 연결을 빌려 쓴다.
# 처음 쓸 때 만든다(테스트처럼 startup 이벤트 없이 앱을 불러도 동작). 빌릴 때 연결이 살아 있는지 확인한다.
_pool: Optional[ConnectionPool] = None
_pool_lock = threading.Lock()


def get_pool() -> ConnectionPool:
    global _pool
    if _pool is None:
        with _pool_lock:
            if _pool is None:
                _pool = ConnectionPool(
                    DB_DSN,
                    min_size=int(os.getenv('DB_POOL_MIN', '1')),
                    max_size=int(os.getenv('DB_POOL_MAX', '10')),
                    kwargs={'row_factory': dict_row, 'connect_timeout': 3},
                    check=ConnectionPool.check_connection,   # DB 재시작 뒤 끊긴 연결을 걸러 낸다
                    timeout=5,                               # 빈 연결이 없거나 DB가 죽었으면 5초 뒤 오류
                    open=True,
                )
    return _pool


@contextmanager
def db():
    # 블록이 정상으로 끝나면 commit, 예외면 rollback (예전 psycopg.connect 블록과 같다)
    with get_pool().connection() as conn:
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
# 판정 수는 미리 적재한 값이라 거의 안 바뀐다 → 화면이 3초마다 불러도 매번 30만 행을 세지 않게 잠깐 기억한다
JUDGMENT_COUNT_TTL = float(os.getenv('JUDGMENT_COUNT_TTL', '60'))
_judgment_count = {'n': None, 'at': 0.0}


@app.get('/api/health', tags=['상태'], summary='API-10 서버·DB 상태')
def health():
    try:
        with db() as conn:
            cached = _judgment_count['n']
            if cached and time.monotonic() - _judgment_count['at'] < JUDGMENT_COUNT_TTL:
                conn.execute('SELECT 1')                 # DB가 살아 있는지만 확인
                n = cached
            else:
                n = conn.execute('SELECT count(*) AS n FROM tcm.judgment j JOIN tcm.model_run m USING (run_id) '
                                 'WHERE m.is_active AND j.data_id = %s', (DATA_ID,)).fetchone()['n']
                if n:                                    # 0이면 아직 적재 전일 수 있으니 기억하지 않는다
                    _judgment_count.update(n=n, at=time.monotonic())
        return {'status': 'ok', 'db': 'ok', 'judgments': n, 'replay': replay.state()}
    except psycopg.Error as e:
        return JSONResponse(status_code=503, content={'status': 'error', 'db': 'down', 'message': str(e).split('\n')[0]})


CAM_DEFAULT_THRESHOLD = 0.012   # 가동 판정 motion_ratio 기본값 (web/src/cvLite.js DEFAULT_PARAMS.threshold)


CAMERA_SQL = """
SELECT c.camera_id, c.stand, c.name, c.stream_path, (c.params->>'threshold')::float AS threshold,
       s.status, s.motion_ratio, s.changed_at
FROM tcm.camera c
LEFT JOIN LATERAL (
    SELECT status, motion_ratio, changed_at FROM tcm.camera_status
    WHERE camera_id = c.camera_id ORDER BY changed_at DESC LIMIT 1) s ON true
WHERE c.is_active AND (%(stand)s::smallint IS NULL OR c.stand = %(stand)s::smallint)
ORDER BY c.stand NULLS LAST, c.camera_id
"""


def camera_out(r: dict) -> dict:
    # 화면은 브라우저가 3D 모델로 그리고, 브라우저 CV(web/src/cvLite.js)가 판정해 POST /api/cameras/{stand}/status 로 기록한다
    return {'state': r['status'] or 'no_signal', 'camera_id': r['camera_id'], 'stand': r['stand'],
            'name': r['name'], 'motion_score': r['motion_ratio'],
            'threshold': r['threshold'] if r['threshold'] is not None else CAM_DEFAULT_THRESHOLD,
            'changed_at': r['changed_at']}


@app.get('/api/cameras', tags=['상태'], summary='스탠드 카메라 목록과 각 가동 상태 (스탠드 순)')
def cameras(user: dict = Depends(current_user)):
    with db() as conn:
        rows = conn.execute(CAMERA_SQL, {'stand': None}).fetchall()
    return {'items': [camera_out(r) for r in rows]}


class CameraStatusIn(BaseModel):
    state: Literal['running', 'stopped', 'no_signal']
    motion_ratio: Optional[float] = Field(None, ge=0, le=1)


@app.post('/api/cameras/{stand}/status', tags=['상태'],
          summary='카메라 가동 판정 기록 (브라우저 CV 결과). 직전 기록과 같으면 저장하지 않는다')
def camera_status_post(stand: int, body: CameraStatusIn, user: dict = Depends(current_user)):
    if not 1 <= stand <= 5:
        raise ApiError(400, 'invalid_input', 'stand는 1~5')
    # 같은 값(state)을 두 곳에 쓰므로 타입을 직접 적는다 (안 적으면 text/varchar 추측이 엇갈려 500)
    with db() as conn:
        row = conn.execute(
            """INSERT INTO tcm.camera_status (camera_id, status, motion_ratio)
               SELECT c.camera_id, %(state)s::varchar, %(ratio)s::real FROM tcm.camera c
               LEFT JOIN LATERAL (SELECT status FROM tcm.camera_status
                                  WHERE camera_id = c.camera_id ORDER BY changed_at DESC LIMIT 1) s ON true
               WHERE c.stand = %(stand)s AND c.is_active AND s.status IS DISTINCT FROM %(state)s::varchar
               RETURNING status_id""",
            {'state': body.state, 'ratio': body.motion_ratio, 'stand': stand}).fetchone()
    return {'saved': row is not None}


@app.get('/api/camera/status', tags=['상태'], summary='카메라 1대의 가동 상태 (stand를 주면 그 스탠드, 없으면 첫 카메라)')
def camera_status(stand: Optional[int] = Query(None, ge=1, le=5), user: dict = Depends(current_user)):
    with db() as conn:
        r = conn.execute(CAMERA_SQL + ' LIMIT 1', {'stand': stand}).fetchone()
    return camera_out(r) if r else {'state': 'no_signal'}


# ---------- 재생 ----------
class ReplayIn(BaseModel):
    command: Literal['play', 'pause', 'speed', 'step', 'seek']
    value: Optional[float] = Field(None, description='speed: 초당 코일 수(기본 1) / step: 앞으로 갈 코일 수')
    row_num: Optional[int] = Field(None, description='seek: 이동할 행 번호')


@app.get('/api/replay', tags=['재생'], summary='API-11 재생 상태 (볼 때마다 위치를 갱신하고 그 구간 경보를 만든다)')
def replay_get(user: dict = Depends(current_user)):
    replay.current()
    return replay.state()


NOW_DOMAINS = ('workroll', 'bearing', 'electrical', 'reduction')


def defect_intensity(decision: str, prob: Optional[float], threshold: Optional[float]) -> float:
    """카메라 화면에 보일 불량 강도 0~1: 점검(inspect) 판정일 때만, 확률이 기준을 넘은 만큼 0.65~1.0"""
    if decision != 'inspect':
        return 0.0
    thr = threshold if threshold is not None else 0.5
    p = prob if prob is not None else 1.0
    return round(0.65 + 0.35 * max(0.0, min(1.0, (p - thr) / max(1e-9, 1 - thr))), 3)


@app.get('/api/replay/now', tags=['재생'], summary='지금 재생 중인 코일의 스탠드별 판정 (3D·카메라 화면의 불량 표시용, 재생 위치의 코일만)')
def replay_now(user: dict = Depends(current_user)):
    upto = replay.current()
    with db() as conn:
        rows = conn.execute(
            """SELECT j.domain, j.stand, j.decision, j.prob, j.score, (r.params->>'threshold')::float AS threshold
               FROM tcm.judgment j JOIN tcm.model_run m USING (run_id) JOIN tcm.rule r USING (rule_version)
               WHERE m.is_active AND j.data_id = %(data_id)s AND j.row_num = %(row)s
                 AND (%(domains)s::text[] IS NULL OR j.domain = ANY(%(domains)s::text[]))""",
            {'data_id': DATA_ID, 'row': upto, 'domains': domain_filter(user)}).fetchall()
    stands = {f'S{s}': {d: 0.0 for d in NOW_DOMAINS} for s in range(1, 6)}
    items = []
    for r in rows:
        v = defect_intensity(r['decision'], r['prob'], r['threshold'])
        items.append({'domain': r['domain'], 'stand': r['stand'], 'decision': r['decision'],
                      'prob': r['prob'], 'score': r['score'], 'intensity': v})
        targets = [f"S{r['stand']}"] if r['stand'] else list(stands)      # 압하는 코일 단위 → 다섯 스탠드 모두
        for key in targets:
            if r['domain'] in stands[key]:
                stands[key][r['domain']] = max(stands[key][r['domain']], v)
    return {'row_num': upto, 'sim_time': sim_time(upto), 'stands': stands, 'items': items}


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
       cs.roll_campaign, cs.coils_since_install, cs.work_roll_mileage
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


def rul_coils(coils: Optional[int], mileage: Optional[float]) -> Optional[int]:
    """남은 코일 수(RUL) = (한계 마일리지 - 현재 마일리지) / 코일당 마일리지. tcm.roll_status_asof와 같은 식"""
    if coils is None or mileage is None or coils <= 1 or mileage <= 0:
        return None
    return max(int((MILEAGE_LIMIT - mileage) // (mileage / (coils - 1))), 0)


def alarm_row(r: dict) -> dict:
    return {
        'alarm_id': r['alarm_id'], 'domain': r['domain'], 'group_key': r['group_key'], 'stand': r['stand'],
        'occurrence': r['occurrence'], 'status': r['status'],
        'first': {'judgment_id': r['first_judgment_id'], 'data_id': DATA_ID, 'row_num': r['first_row'], 'sim_time': sim_time(r['first_row'])},
        'latest': {'judgment_id': r['latest_judgment_id'], 'data_id': DATA_ID, 'row_num': r['latest_row'], 'sim_time': sim_time(r['latest_row'])},
        'summary': {'score': r['score'], 'prob': r['prob'], 'decision': r['decision'],
                    'rule_version': r['rule_version'], 'model_name': r['model_name']},
        'roll': None if r['roll_id'] is None else {'roll_id': r['roll_id'], 'roll_campaign': r['roll_campaign'],
                                                   'coils_since_install': r['coils_since_install'],
                                                   'rul': rul_coils(r['coils_since_install'], r.get('work_roll_mileage'))},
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


@app.get('/api/alarms/summary', tags=['경보'], summary='미확인 경보 수 (메뉴 배지용, 내 담당 분야·재생 위치까지)')
def alarms_summary(user: dict = Depends(current_user)):
    # 목록(/api/alarms)은 100건씩 끊어 받으므로, 배지 숫자는 서버에서 따로 센다
    upto = replay.current()
    with db() as conn:
        rows = conn.execute(
            'SELECT x.domain, count(*) AS n FROM (' + ALARM_SQL + """
                AND a.status = 'open' AND (%(domains)s::text[] IS NULL OR a.domain = ANY(%(domains)s::text[]))) x
             GROUP BY x.domain""",
            {'upto': upto, 'data_id': DATA_ID, 'domains': domain_filter(user)}).fetchall()
    by_domain = {r['domain']: r['n'] for r in rows}
    return {'open': sum(by_domain.values()), 'by_domain': by_domain, 'row_num': upto}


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


TREND_POINTS = 200   # 경보 상세 추이에 보여 줄 최근 판정 수


@app.get('/api/alarms/{alarm_id}', tags=['경보'], summary='경보 상세: 묶음의 판정 추이와 조치 이력')
def alarm_detail(alarm_id: int, user: dict = Depends(current_user)):
    upto = replay.current()
    with db() as conn:
        r = get_alarm(conn, alarm_id, upto, user)
        # 조건을 '= 값' / 'IS NULL'로 나눠야 ix_judgment_group(run_id, stand, roll_id, row_num) 인덱스를 탄다.
        # (IS NOT DISTINCT FROM 이나 'NULL이면 조건 없음' 형태는 인덱스를 못 써서 판정 표 전체를 읽었다)
        # roll_id가 없는 경보는 작업롤이 아닌 분야라 그 판정의 roll_id도 항상 NULL이다 (judgment CHECK 제약)
        stand_cond = 'j.stand = %(stand)s' if r['stand'] is not None else 'j.stand IS NULL'
        roll_cond = 'j.roll_id = %(roll)s' if r['roll_id'] is not None else 'j.roll_id IS NULL'
        trend = conn.execute(
            f"""SELECT j.judgment_id, j.row_num, j.stand, j.score, j.prob, j.decision
               FROM tcm.judgment j
               WHERE j.run_id = (SELECT run_id FROM tcm.alarm WHERE alarm_id = %(id)s)
                 AND {stand_cond}
                 AND {roll_cond}
                 AND j.row_num BETWEEN %(lo)s AND %(hi)s
               ORDER BY j.row_num DESC
               LIMIT %(n)s""",
            {'id': alarm_id, 'stand': r['stand'], 'roll': r['roll_id'], 'n': TREND_POINTS,
             'lo': max(r['first_row'] - 20, 0), 'hi': upto if r['domain'] != 'reduction' else r['first_row']}).fetchall()
        acts = actions_of(conn, alarm_id)
    # 최근 TREND_POINTS개만 DB에서 가져와(최신순) 시간순으로 되돌린다. 예전엔 구간 전체(최대 1.8만 행)를 읽고 잘랐다
    trend.reverse()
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


class AckAllIn(BaseModel):
    domain: Optional[Literal['workroll', 'bearing', 'electrical', 'reduction']] = Field(None, description='비우면 내 담당 분야 전체')
    alarm_ids: Optional[list[int]] = Field(None, max_length=500, description='비우면 조건에 맞는 미확인 경보 전부')


@app.post('/api/actions/acknowledge-all', tags=['조치'], summary='미확인 경보 일괄 확인 (경보마다 확인 조치를 한 건씩 기록)')
def acknowledge_all(body: AckAllIn, user: dict = Depends(current_user)):
    if user['role'] not in ACT_ROLES:
        raise ApiError(403, 'forbidden', '조치 권한이 없습니다')
    upto = replay.current()
    # 한 문장(한 트랜잭션)으로 넣는다: 경보마다 트리거가 상태를 '확인 완료'로 바꾸고,
    # 그사이 다른 사람이 먼저 처리한 경보가 있으면 전부 취소되고 409 (화면에서 새로고침 후 다시)
    try:
        with db() as conn:
            rows = conn.execute(
                """INSERT INTO tcm.action (alarm_id, user_id, basis_judgment_id, action_type)
                   SELECT x.alarm_id, %(user_id)s, x.latest_judgment_id, 'acknowledge' FROM (""" + ALARM_SQL + """
                       AND a.status = 'open'
                       AND (%(domains)s::text[] IS NULL OR a.domain = ANY(%(domains)s::text[]))
                       AND (%(domain)s::text IS NULL OR a.domain = %(domain)s::text)
                       AND (%(ids)s::bigint[] IS NULL OR a.alarm_id = ANY(%(ids)s::bigint[]))
                       ORDER BY a.alarm_id LIMIT 500) x
                   RETURNING alarm_id""",
                {'upto': upto, 'data_id': DATA_ID, 'user_id': user['user_id'], 'domains': domain_filter(user),
                 'domain': body.domain, 'ids': body.alarm_ids}).fetchall()
    except psycopg.Error as e:
        raise db_error(e)
    return {'acknowledged': len(rows), 'alarm_ids': [r['alarm_id'] for r in rows]}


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
    upto = replay.current()
    with db() as conn:
        base = conn.execute('SELECT coil_id, domain, stand FROM tcm.judgment WHERE judgment_id = %s AND row_num <= %s',
                            (judgment_id, upto)).fetchone()
        if not base:
            raise ApiError(404, 'not_found', '판정이 없거나 아직 재생 위치에 도달하지 않았습니다')
        allowed = domain_filter(user)
        if allowed is not None and base['domain'] not in allowed:
            raise ApiError(403, 'forbidden', '담당 분야가 아닌 판정입니다')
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
                 AND (%(domains)s::text[] IS NULL OR al.domain = ANY(%(domains)s::text[]))
                 AND (%(before)s::bigint IS NULL OR p.approval_id < %(before)s::bigint)
               ORDER BY p.approval_id DESC LIMIT %(limit)s""",
            {'domains': domain_filter(user), 'before': before, 'limit': limit}).fetchall()
    return {'items': rows, 'next_before': rows[-1]['approval_id'] if len(rows) == limit else None}


# ---------- 계정 관리 (시스템 관리자: user.manage) ----------
ROLES = ('operator', 'engineer', 'lead', 'manager', 'admin', 'viewer')
SCOPES = ('all', 'workroll', 'bearing', 'electrical', 'reduction')
USERNAME_RE = re.compile(r'^[A-Za-z0-9_.-]{3,32}$')

USER_SQL = """
SELECT u.user_id, u.username, u.role, u.is_active AS active, u.must_change_password, u.created_at,
       coalesce(array_agg(s.domain ORDER BY s.domain) FILTER (WHERE s.domain IS NOT NULL), '{}') AS domains
FROM tcm.app_user u LEFT JOIN tcm.user_scope s USING (user_id)
"""


def user_out(r: dict) -> dict:
    return {**r, 'domains': list(r['domains']), 'last_login': None}   # 로그인 시각은 아직 저장하지 않음


def clean_domains(domains: list) -> list:
    picked = list(dict.fromkeys(domains))
    if not picked:
        raise ApiError(400, 'invalid_input', '담당 분야를 하나 이상 고르세요 (전 분야는 all)')
    bad = [d for d in picked if d not in SCOPES]
    if bad:
        raise ApiError(400, 'invalid_input', f'없는 분야입니다: {", ".join(bad)}')
    return ['all'] if 'all' in picked else picked


def temp_password(n: int = 10) -> str:
    alphabet = string.ascii_letters + string.digits          # 영문·숫자만 (.env 규칙과 같게)
    while True:
        pw = ''.join(secrets.choice(alphabet) for _ in range(n))
        if any(c.isdigit() for c in pw) and any(c.isalpha() for c in pw):
            return pw


def get_user(conn, user_id: int) -> dict:
    r = conn.execute(USER_SQL + ' WHERE u.user_id = %s GROUP BY u.user_id', (user_id,)).fetchone()
    if not r:
        raise ApiError(404, 'not_found', '없는 계정입니다')
    return r


class UserIn(BaseModel):
    username: str = Field(min_length=3, max_length=32)
    role: Literal['operator', 'engineer', 'lead', 'manager', 'admin', 'viewer']
    domains: list[str] = Field(default_factory=list)
    password: str = Field(min_length=8, max_length=200)


class UserPatch(BaseModel):
    role: Optional[Literal['operator', 'engineer', 'lead', 'manager', 'admin', 'viewer']] = None
    domains: Optional[list[str]] = None
    active: Optional[bool] = None


@app.get('/api/users', tags=['계정'], summary='계정 목록 (시스템 관리자)')
def users_list(user: dict = Depends(current_user)):
    with db() as conn:
        require_permission(conn, user, 'user.manage')
        rows = conn.execute(USER_SQL + ' GROUP BY u.user_id ORDER BY u.user_id').fetchall()
    return {'items': [user_out(r) for r in rows]}


@app.post('/api/users', status_code=201, tags=['계정'], summary='계정 추가 (시스템 관리자)')
def users_create(body: UserIn, user: dict = Depends(current_user)):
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
            for d in domains:
                conn.execute('INSERT INTO tcm.user_scope (user_id, domain) VALUES (%s, %s)', (uid, d))
            return user_out(get_user(conn, uid))
    except psycopg.errors.UniqueViolation:
        raise ApiError(409, 'duplicate', '이미 있는 아이디입니다')
    except psycopg.Error as e:
        raise db_error(e)


@app.patch('/api/users/{user_id}', tags=['계정'], summary='역할·담당 분야·사용 여부 변경 (시스템 관리자)')
def users_update(user_id: int, body: UserPatch, user: dict = Depends(current_user)):
    domains = None if body.domains is None else clean_domains(body.domains)
    try:
        with db() as conn:
            require_permission(conn, user, 'user.manage')
            target = get_user(conn, user_id)
            if user_id == user['user_id'] and (body.active is False or (body.role and body.role != target['role'])):
                raise ApiError(409, 'rule_violation', '내 계정의 역할 변경·사용 중지는 다른 관리자가 해야 합니다')
            if body.role is not None or body.active is not None:
                conn.execute(
                    """UPDATE tcm.app_user SET role = coalesce(%s, role), is_active = coalesce(%s, is_active)
                       WHERE user_id = %s""", (body.role, body.active, user_id))
            if domains is not None:
                conn.execute('DELETE FROM tcm.user_scope WHERE user_id = %s', (user_id,))
                for d in domains:
                    conn.execute('INSERT INTO tcm.user_scope (user_id, domain) VALUES (%s, %s)', (user_id, d))
            return user_out(get_user(conn, user_id))
    except psycopg.Error as e:
        raise db_error(e)


@app.post('/api/users/{user_id}/reset-password', tags=['계정'],
          summary='비밀번호 초기화: 임시 비밀번호를 한 번만 돌려주고, 다음 로그인 때 바꾸게 한다')
def users_reset_password(user_id: int, user: dict = Depends(current_user)):
    pw = temp_password()
    with db() as conn:
        require_permission(conn, user, 'user.manage')
        target = get_user(conn, user_id)
        conn.execute("""UPDATE tcm.app_user SET password_hash = crypt(%s, gen_salt('bf', 12)), must_change_password = true
                        WHERE user_id = %s""", (pw, user_id))
    return {'user_id': user_id, 'username': target['username'], 'temp_password': pw}


class PasswordIn(BaseModel):
    current_password: str = Field(min_length=1, max_length=200)
    new_password: str = Field(min_length=8, max_length=200)


@app.post('/api/auth/password', tags=['인증'], summary='내 비밀번호 변경 (임시 비밀번호를 받은 뒤 등)')
def change_password(body: PasswordIn, user: dict = Depends(current_user)):
    if body.current_password == body.new_password:
        raise ApiError(400, 'invalid_input', '새 비밀번호가 지금 비밀번호와 같습니다')
    with db() as conn:
        ok = conn.execute("""UPDATE tcm.app_user SET password_hash = crypt(%s, gen_salt('bf', 12)), must_change_password = false
                             WHERE user_id = %s AND is_active AND password_hash = crypt(%s, password_hash)
                             RETURNING user_id""", (body.new_password, user['user_id'], body.current_password)).fetchone()
    if not ok:
        raise ApiError(400, 'invalid_input', '지금 비밀번호가 틀렸습니다')
    return {'ok': True}
