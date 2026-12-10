"""표면 검사(카메라 5대) DB 규칙 테스트 (TDD: db/15_surface.sql보다 먼저 씀)

  - '표면' 분야와 스탠드별 표면 카메라 5대가 있다
  - 원인 스탠드 판정(inspect)만 경보가 된다. 묶음 = stand:<원인 스탠드>
  - 설비 경보 함수(feed_alarms)는 표면 판정을 건드리지 않는다 (판정기 두 개가 같은 경보를 두고 다투지 않게)
  - 표면 판정기 계정(coldguard_cv)은 표면 판정만 쓸 수 있다
"""
import psycopg
import pytest

D = 4


@pytest.fixture
def w(owner_db):
    owner_db.execute('SELECT test.make_world(%s::smallint)', (D,))
    owner_db.execute("""INSERT INTO tcm.rule (rule_version, domain, method, model_name, params)
                        VALUES ('surface-test-d4', 'surface', 'ml', 'YOLOv8s', '{"threshold": 0.2}')""")
    owner_db.execute("""INSERT INTO tcm.model_run (rule_version, domain, data_id, is_active, note)
                        VALUES ('surface-test-d4', 'surface', %s, true, 'pytest')""", (D,))
    return owner_db


def one(conn, sql, *args):
    return conn.execute(sql, args).fetchone()


def run_id(conn, domain='surface'):
    return one(conn, 'SELECT run_id FROM tcm.model_run WHERE data_id = %s AND domain = %s AND is_active', D, domain)['run_id']


def coil(conn, row):
    return one(conn, 'SELECT coil_id FROM tcm.coil WHERE data_id = %s AND row_num = %s', D, row)['coil_id']


def put(conn, row, stand, decision, prob=0.5):
    conn.execute("""INSERT INTO tcm.judgment (run_id, domain, coil_id, stand, score, prob, decision, features)
                    VALUES (%s, 'surface', %s, %s, %s, %s, %s, '{}')""",
                 (run_id(conn), coil(conn, row), stand, prob, prob, decision))


def surface_alarms(conn):
    return conn.execute("""SELECT group_key, stand FROM tcm.alarm WHERE data_id = %s AND domain = 'surface'
                           ORDER BY alarm_id""", (D,)).fetchall()


def test_surface_domain_and_five_cameras(owner_db):
    d = one(owner_db, "SELECT grain FROM tcm.domain WHERE domain = 'surface'")
    assert d and d['grain'] == 'stand'
    cams = owner_db.execute("""SELECT stand FROM tcm.camera WHERE params->>'kind' = 'surface' ORDER BY stand""").fetchall()
    assert [c['stand'] for c in cams] == [1, 2, 3, 4, 5]


def test_only_origin_inspect_becomes_alarm(w):
    put(w, 95, 5, 'watch'); put(w, 95, 4, 'watch'); put(w, 95, 3, 'inspect'); put(w, 95, 2, 'normal')
    r = one(w, 'SELECT * FROM tcm.feed_surface_alarms(%s::smallint, %s, %s)', D, 94, 95)
    assert r['created'] == 1
    assert [(a['group_key'], a['stand']) for a in surface_alarms(w)] == [('stand:3', 3)]


def test_same_origin_stand_groups_into_one_open_alarm(w):
    put(w, 95, 3, 'inspect'); put(w, 96, 3, 'inspect')
    w.execute('SELECT * FROM tcm.feed_surface_alarms(%s::smallint, %s, %s)', (D, 94, 96))
    assert len(surface_alarms(w)) == 1


def test_feed_surface_is_idempotent(w):
    put(w, 95, 3, 'inspect')
    w.execute('SELECT * FROM tcm.feed_surface_alarms(%s::smallint, %s, %s)', (D, 94, 95))
    r = one(w, 'SELECT * FROM tcm.feed_surface_alarms(%s::smallint, %s, %s)', D, 94, 95)
    assert (r['created'], r['updated']) == (0, 0) and len(surface_alarms(w)) == 1


def test_equipment_feed_ignores_surface(w):
    put(w, 95, 3, 'inspect')
    w.execute('SELECT * FROM tcm.feed_alarms(%s::smallint, %s, %s)', (D, 94, 95))
    assert surface_alarms(w) == []


def test_cv_role_can_write_surface_only(w):
    w.execute('SET LOCAL ROLE coldguard_cv')
    put(w, 95, 5, 'normal')                                   # 표면은 됨
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        w.execute("""INSERT INTO tcm.judgment (run_id, domain, coil_id, stand, decision)
                     VALUES (%s, 'bearing', %s, 1, 'normal')""", (run_id(w, 'bearing'), coil(w, 95)))


def test_surface_progress_per_run(w):
    rid = run_id(w)
    w.execute('INSERT INTO tcm.surface_state (run_id, judged_row) VALUES (%s, 95)', (rid,))
    assert one(w, 'SELECT judged_row FROM tcm.surface_state WHERE run_id = %s', rid)['judged_row'] == 95
