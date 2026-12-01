"""DB 통합 테스트: 실제 PostgreSQL에 넣고 꺼내 보며 DB 규칙(트리거·제약·경보 생성)을 확인한다
각 테스트는 파일 4 자리에 작은 세계를 만들고, 끝나면 전부 되돌린다(rollback)
"""
import psycopg
import pytest

D = 4   # 테스트용 데이터셋 번호 (API 테스트는 5를 쓴다)


@pytest.fixture
def w(owner_db):
    owner_db.execute('SELECT test.make_world(%s::smallint)', (D,))
    return owner_db


def one(conn, sql, *args):
    return conn.execute(sql, args).fetchone()


def run_id(conn, domain):
    return one(conn, 'SELECT run_id FROM tcm.model_run WHERE data_id = %s AND domain = %s AND is_active', D, domain)['run_id']


def coil_id(conn, row):
    return one(conn, 'SELECT coil_id FROM tcm.coil WHERE data_id = %s AND row_num = %s', D, row)['coil_id']


def feed(conn, a, b):
    r = one(conn, 'SELECT * FROM tcm.feed_alarms(%s::smallint, %s, %s)', D, a, b)
    return r['created'], r['updated']


def alarms(conn):
    return conn.execute(
        """SELECT a.domain, a.group_key, f.row_num AS first_row, l.row_num AS latest_row, a.status
           FROM tcm.alarm a JOIN tcm.judgment f ON f.judgment_id = a.first_judgment_id
           JOIN tcm.judgment l ON l.judgment_id = a.latest_judgment_id
           WHERE a.data_id = %s ORDER BY a.alarm_id""", (D,)).fetchall()


# ---------- 테스트 세계 자체 ----------
def test_world_has_judgments_for_every_coil_and_stand(w):
    n = one(w, 'SELECT count(*) AS n FROM tcm.judgment WHERE data_id = %s', D)['n']
    assert n == 71 * (1 + 5 * 3)       # 코일 71개 × (압하 1 + 스탠드 5 × 3분야)


# ---------- 판정 저장 규칙 ----------
def test_judgment_domain_must_match_run(w):
    with pytest.raises(psycopg.errors.CheckViolation):
        w.execute("""INSERT INTO tcm.judgment (run_id, domain, coil_id, stand, decision)
                     VALUES (%s, 'electrical', %s, 1, 'normal')""", (run_id(w, 'bearing'), coil_id(w, 95)))


def test_reduction_judgment_has_no_stand(w):
    with pytest.raises(psycopg.errors.CheckViolation):
        w.execute("""INSERT INTO tcm.judgment (run_id, domain, coil_id, stand, decision)
                     VALUES (%s, 'reduction', %s, 1, 'normal')""", (run_id(w, 'reduction'), coil_id(w, 95)))


def test_workroll_judgment_roll_must_match_measurement(w):
    wrong_roll = one(w, 'SELECT roll_id FROM tcm.roll WHERE data_id = %s AND stand = 2', D)['roll_id']
    w.execute('DELETE FROM tcm.judgment WHERE run_id = %s AND coil_id = %s AND stand = 1',
              (run_id(w, 'workroll'), coil_id(w, 95)))
    with pytest.raises(psycopg.errors.CheckViolation):
        w.execute("""INSERT INTO tcm.judgment (run_id, domain, coil_id, stand, roll_id, decision)
                     VALUES (%s, 'workroll', %s, 1, %s, 'normal')""", (run_id(w, 'workroll'), coil_id(w, 95), wrong_roll))


def test_decision_value_is_checked(w):
    with pytest.raises(psycopg.errors.CheckViolation):
        w.execute("UPDATE tcm.judgment SET decision = 'danger' WHERE data_id = %s AND row_num = 95", (D,))


def test_only_one_active_run_per_domain(w):
    with pytest.raises(psycopg.errors.UniqueViolation):
        w.execute("""INSERT INTO tcm.model_run (rule_version, domain, data_id, is_active)
                     VALUES ('bearing-test-d4', 'bearing', %s, true)""", (D,))


# ---------- 판정 → 경보 ----------
def test_feed_makes_one_alarm_per_group(w):
    assert feed(w, 100, 110) == (5, 1)          # 경보 5개 생성, 베어링 S2는 102에서 갱신 1번
    got = {(a['domain'], a['group_key'].split(':')[0], a['first_row'], a['latest_row']) for a in alarms(w)}
    assert got == {('bearing', 'stand', 101, 102), ('workroll', 'roll', 103, 103),
                   ('reduction', 'coil', 104, 104), ('reduction', 'coil', 105, 105),
                   ('electrical', 'stand', 106, 106)}


def test_feed_twice_is_safe(w):
    """같은 구간을 두 번 불러도 경보가 늘지 않는다 (재생을 되감아도 안전)"""
    feed(w, 100, 110)
    assert feed(w, 100, 110) == (0, 0)
    assert len(alarms(w)) == 5


def test_feed_does_not_look_ahead(w):
    """재생 위치 110까지만 → 행 150의 베어링 점검은 아직 경보가 아님"""
    feed(w, 100, 110)
    assert not any(a['first_row'] == 150 for a in alarms(w))
    feed(w, 110, 160)
    assert any(a['first_row'] == 150 for a in alarms(w))


def test_feed_split_matches_feed_at_once(w):
    """1코일씩 나눠서 흘려도 한 번에 흘린 것과 결과가 같다 (실시간 = 일괄)"""
    for r in range(100, 110):
        feed(w, r, r + 1)
    assert len(alarms(w)) == 5
