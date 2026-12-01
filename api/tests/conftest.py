"""공통 준비물 (pytest fixture)

- 테스트는 시연 DB가 아니라 docker-compose.test.yml의 일회용 테스트 DB에서만 돈다
- 실행: bash scripts/run_tests.sh   (저장소 폴더에서)
- 테스트 데이터: tests/world.sql (코일 71개, 행 90~160)
"""
import os
import time
from pathlib import Path

import psycopg
import pytest
from psycopg.rows import dict_row

OWNER_DSN = (
    f"host={os.getenv('DB_HOST', 'test-db')} port={os.getenv('DB_PORT', '5432')} dbname={os.getenv('DB_NAME', 'coldguard')} "
    f"user={os.getenv('TEST_OWNER_USER', 'coldguard')} password={os.getenv('TEST_OWNER_PASSWORD', '')}"
)
SEED_PW = os.getenv('SEED_USER_PASSWORD', '')
VIEWER_PW = 'viewer-test-pw'
WORLD_SQL = (Path(__file__).parent / 'world.sql').read_text(encoding='utf-8')


def _connect(**kw):
    """DB가 막 뜬 직후일 수 있어서 몇 번 다시 시도한다"""
    last = None
    for _ in range(30):
        try:
            return psycopg.connect(OWNER_DSN, row_factory=dict_row, **kw)
        except psycopg.OperationalError as e:
            last = e
            time.sleep(1)
    raise last


@pytest.fixture(scope='session')
def world():
    """파일 5 자리에 작은 테스트 세계를 한 번 만든다 (API 테스트용, 커밋됨)"""
    with _connect(autocommit=True) as conn:
        conn.execute(WORLD_SQL)
        if not conn.execute("SELECT 1 FROM tcm.coil WHERE data_id = 5 LIMIT 1").fetchone():
            conn.execute("SELECT test.make_world(5::smallint)")
        if not conn.execute("SELECT 1 FROM tcm.app_user WHERE username = 'viewer01'").fetchone():
            conn.execute("""INSERT INTO tcm.app_user (username, password_hash, role)
                            VALUES ('viewer01', crypt(%s, gen_salt('bf', 4)), 'viewer')""", (VIEWER_PW,))
            conn.execute("""INSERT INTO tcm.user_scope (user_id, domain)
                            SELECT user_id, 'all' FROM tcm.app_user WHERE username = 'viewer01'""")
    return True


@pytest.fixture
def owner_db():
    """DB 규칙 테스트용: 한 테스트가 끝나면 전부 되돌린다(rollback) → 서로 영향 없음"""
    conn = _connect()
    conn.execute(WORLD_SQL)
    try:
        yield conn
    finally:
        conn.rollback()
        conn.close()


@pytest.fixture(scope='session')
def app_module(world):
    from app import main
    return main


@pytest.fixture(scope='session')
def login(app_module):
    """login('operator01') → 로그인된 클라이언트 (같은 계정은 한 번만 로그인)"""
    from fastapi.testclient import TestClient
    cache = {}

    def _login(username: str):
        if username not in cache:
            c = TestClient(app_module.app)
            pw = VIEWER_PW if username == 'viewer01' else SEED_PW
            r = c.post('/api/auth/login', json={'username': username, 'password': pw})
            assert r.status_code == 200, r.text
            cache[username] = c
        return cache[username]
    return _login


@pytest.fixture
def goto(login):
    """재생 위치를 row로 옮긴다 (그 구간의 경보가 만들어짐)"""
    def _goto(row: int):
        r = login('operator01').post('/api/replay', json={'command': 'seek', 'row_num': row})
        assert r.status_code == 200, r.text
        return r.json()
    return _goto


def find_alarm(items, domain, stand=None, group_key=None):
    for a in items:
        if a['domain'] == domain and (stand is None or a['stand'] == stand) \
                and (group_key is None or a['group_key'] == group_key):
            return a
    return None
