"""모델 묶음 전환 테스트: tcm.activate_model / tcm.rollback_model (db/13_model_switch.sql) + /api/models 권한
DB 테스트는 끝나면 전부 되돌린다(rollback). API 테스트는 상태를 바꾸지 않는 요청만 보낸다
"""
import psycopg
import pytest
from psycopg.types.json import Jsonb

DOMAINS = ('workroll', 'bearing', 'electrical', 'reduction')


def one(conn, sql, *args):
    return conn.execute(sql, args).fetchone()


def uid(conn, role):
    return one(conn, 'SELECT user_id FROM tcm.app_user WHERE role = %s AND is_active ORDER BY user_id LIMIT 1', role)['user_id']


def as_api(conn, sql, *args):
    """API 계정 권한으로 실행 (실패하면 그 문장만 되돌림)"""
    conn.execute('SET ROLE coldguard_api')
    try:
        with conn.transaction():
            return conn.execute(sql, args).fetchall()
    finally:
        conn.execute('RESET ROLE')


def active_runs(conn):
    rows = conn.execute("SELECT domain, rule_version FROM tcm.model_run WHERE data_id = 5 AND is_active").fetchall()
    return {r['domain']: r['rule_version'] for r in rows}


@pytest.fixture
def registry(world, owner_db):
    """A안(test-d5, 판정 적재됨)을 운영으로, worker 태그 tw는 후보 4개, tx는 1개 탈락"""
    admin = uid(owner_db, 'admin')
    for d in DOMAINS:
        owner_db.execute("""INSERT INTO tcm.model_version (rule_version, domain, artifact_path, sha256, train_data, test_data, gate)
                            VALUES (%s, %s, '/srv/coldguard/models/v2/m.pkl', %s, '{3,4}', 5, %s)""",
                         (f'{d}-test-d5', d, 'a' * 64, Jsonb({'passed': True, 'baseline': True})))
    owner_db.execute("SELECT count(*) FROM tcm.model_version v, LATERAL tcm.promote_version(v.version_id, %s) "
                     "WHERE v.rule_version LIKE '%%-test-d5'", (admin,))
    for tag, bad in (('tw', None), ('tx', 'bearing')):
        for d in DOMAINS:
            rv = f'{d}-t-{tag}'
            owner_db.execute("""INSERT INTO tcm.rule (rule_version, domain, method, params)
                                VALUES (%s, %s, 'ml', %s)""", (rv, d, Jsonb({'engine': 'worker', 'threshold': 0.5})))
            ok = d != bad
            owner_db.execute("""INSERT INTO tcm.model_version (rule_version, domain, status, artifact_path, sha256,
                                    train_data, test_data, gate)
                                VALUES (%s, %s, %s, '/srv/coldguard/models/t/m.pkl', %s, '{3,4}', 5, %s)""",
                             (rv, d, 'candidate' if ok else 'rejected', 'b' * 64, Jsonb({'passed': ok})))
    owner_db.execute("INSERT INTO tcm.replay_state (data_id, row_num, fed_row) VALUES (5, 120, 120) "
                     "ON CONFLICT (data_id) DO UPDATE SET fed_row = 120")
    return admin


def test_activate_switches_all_four_runs_and_resets_feed(owner_db, registry):
    rows = as_api(owner_db, 'SELECT * FROM tcm.activate_model(%s, %s)', 'tw', registry)
    assert sorted(r['domain'] for r in rows) == sorted(DOMAINS) and {r['engine'] for r in rows} == {'worker'}
    assert active_runs(owner_db) == {d: f'{d}-t-tw' for d in DOMAINS}
    assert one(owner_db, "SELECT fed_row FROM tcm.replay_state WHERE data_id = 5")['fed_row'] == 0
    who = one(owner_db, "SELECT count(*) AS n FROM tcm.model_version WHERE rule_version LIKE '%%-t-tw' "
                        "AND status = 'active' AND approved_by = %s", registry)['n']
    assert who == 4                                                   # 승인 기록이 4개 분야 모두 남음


def test_rejected_member_blocks_whole_tag(owner_db, registry):
    before = active_runs(owner_db)
    with pytest.raises(psycopg.errors.CheckViolation):
        as_api(owner_db, 'SELECT * FROM tcm.activate_model(%s, %s)', 'tx', registry)
    assert active_runs(owner_db) == before                           # 하나도 안 바뀜


def test_only_admin_can_switch(owner_db, registry):
    before = active_runs(owner_db)
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        as_api(owner_db, 'SELECT * FROM tcm.activate_model(%s, %s)', 'tw', uid(owner_db, 'lead'))
    assert active_runs(owner_db) == before


def test_rollback_returns_to_preloaded_runs(owner_db, registry):
    a_runs = active_runs(owner_db)
    as_api(owner_db, 'SELECT * FROM tcm.activate_model(%s, %s)', 'tw', registry)
    rows = as_api(owner_db, 'SELECT * FROM tcm.rollback_model(%s)', registry)
    assert {r['engine'] for r in rows} == {'a'}
    assert active_runs(owner_db) == a_runs                           # 판정이 적재된 기존 실행이 다시 켜짐


def test_api_cannot_switch_runs_directly(owner_db, registry):
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        as_api(owner_db, 'UPDATE tcm.model_run SET is_active = true')


def test_models_api_permissions(login):
    assert login('manager01').get('/api/models').status_code == 200
    assert login('operator01').get('/api/models').status_code == 403
    assert login('manager01').post('/api/models/tw/activate').status_code == 403   # 승인은 관리자만
    assert login('admin01').post('/api/models/bad;tag/activate').status_code in (400, 404)
