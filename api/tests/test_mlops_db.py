"""MLOps DB 규칙 테스트: 모델 레지스트리·승격·롤백·드리프트·재학습 작업 (db/09_mlops.sql, 10_mlops_roles.sh)
각 테스트는 끝나면 전부 되돌린다(rollback)
"""
import psycopg
import pytest

SHA_A, SHA_B = 'a' * 64, 'b' * 64


def one(conn, sql, *args):
    return conn.execute(sql, args).fetchone()


def user_id(conn, role):
    return one(conn, 'SELECT user_id FROM tcm.app_user WHERE role = %s AND is_active ORDER BY user_id LIMIT 1', role)['user_id']


def new_version(conn, rule, domain='workroll', passed=True, sha=SHA_A, train=(3, 4), test=5, status=None):
    conn.execute("INSERT INTO tcm.rule (rule_version, domain, method) VALUES (%s, %s, 'ml') ON CONFLICT DO NOTHING",
                 (rule, domain))
    cols = ['rule_version', 'domain', 'artifact_path', 'sha256', 'train_data', 'test_data', 'gate']
    vals = [rule, domain, f'/srv/coldguard/models/{rule}.pkl', sha, list(train), test,
            psycopg.types.json.Jsonb({'passed': passed})]
    if status:
        cols.append('status')
        vals.append(status)
    sql = f"INSERT INTO tcm.model_version ({', '.join(cols)}) VALUES ({', '.join(['%s'] * len(cols))}) RETURNING version_id"
    return conn.execute(sql, vals).fetchone()['version_id']


def status_of(conn, vid):
    return one(conn, 'SELECT status FROM tcm.model_version WHERE version_id = %s', vid)['status']


def promote(conn, vid, uid, as_role='coldguard_api'):
    conn.execute(f'SET ROLE {as_role}')
    try:
        with conn.transaction():
            return one(conn, 'SELECT * FROM tcm.promote_version(%s, %s)', vid, uid)
    finally:
        conn.execute('RESET ROLE')


def test_promote_replaces_active_and_keeps_one_per_domain(owner_db):
    admin = user_id(owner_db, 'admin')
    v2, v3 = new_version(owner_db, 'wr-t-v2'), new_version(owner_db, 'wr-t-v3', sha=SHA_B)
    promote(owner_db, v2, admin)
    promote(owner_db, v3, admin)
    assert (status_of(owner_db, v2), status_of(owner_db, v3)) == ('retired', 'active')
    assert one(owner_db, "SELECT count(*) AS n FROM tcm.model_version WHERE domain = 'workroll' AND status = 'active'")['n'] == 1


def test_only_admin_can_promote(owner_db):
    vid = new_version(owner_db, 'wr-t-v2')
    with pytest.raises(psycopg.errors.InsufficientPrivilege), owner_db.transaction():
        promote(owner_db, vid, user_id(owner_db, 'operator'))
    assert status_of(owner_db, vid) == 'candidate'


def test_api_cannot_change_registry_directly(owner_db):
    vid = new_version(owner_db, 'wr-t-v2')
    owner_db.execute('SET ROLE coldguard_api')
    with pytest.raises(psycopg.errors.InsufficientPrivilege), owner_db.transaction():
        owner_db.execute("UPDATE tcm.model_version SET status = 'active' WHERE version_id = %s", (vid,))
    owner_db.execute('RESET ROLE')


def test_new_version_cannot_start_active(owner_db):
    with pytest.raises(psycopg.errors.CheckViolation), owner_db.transaction():
        new_version(owner_db, 'wr-t-v2', status='active')


def test_gate_result_decides_candidate_or_rejected(owner_db):
    with pytest.raises(psycopg.errors.CheckViolation), owner_db.transaction():
        new_version(owner_db, 'wr-t-bad', passed=False)                 # 탈락인데 candidate
    vid = new_version(owner_db, 'wr-t-bad2', passed=False, status='rejected')
    with pytest.raises(psycopg.errors.CheckViolation), owner_db.transaction():
        promote(owner_db, vid, user_id(owner_db, 'admin'))              # 탈락 모델은 운영 불가


def test_file6_is_blocked_everywhere(owner_db):
    for kw in ({'train': (3, 6)}, {'test': 6}):
        with pytest.raises(psycopg.errors.CheckViolation), owner_db.transaction():
            new_version(owner_db, 'wr-t-f6', **kw)
    vid = new_version(owner_db, 'wr-t-v2')
    with pytest.raises(psycopg.errors.CheckViolation), owner_db.transaction():
        owner_db.execute("""INSERT INTO tcm.drift_check (version_id, data_id, from_row, to_row, feature, psi, flagged)
                            VALUES (%s, 6, 1, 10, 'wr_max', 0.1, false)""", (vid,))


def test_rule_domain_must_match(owner_db):
    owner_db.execute("INSERT INTO tcm.rule (rule_version, domain, method) VALUES ('br-t-v2', 'bearing', 'ml')")
    with pytest.raises(psycopg.errors.CheckViolation), owner_db.transaction():
        owner_db.execute("""INSERT INTO tcm.model_version (rule_version, domain, artifact_path, sha256, train_data, test_data, gate)
                            VALUES ('br-t-v2', 'workroll', '/x', %s, '{3,4}', 5, '{"passed": true}')""", (SHA_A,))


def test_record_columns_are_immutable(owner_db):
    vid = new_version(owner_db, 'wr-t-v2')
    with pytest.raises(psycopg.errors.CheckViolation), owner_db.transaction():
        owner_db.execute('UPDATE tcm.model_version SET sha256 = %s WHERE version_id = %s', (SHA_B, vid))


def test_rollback_restores_previous_version(owner_db):
    admin = user_id(owner_db, 'admin')
    v2, v3 = new_version(owner_db, 'wr-t-v2'), new_version(owner_db, 'wr-t-v3', sha=SHA_B)
    promote(owner_db, v2, admin)
    promote(owner_db, v3, admin)
    owner_db.execute('SET ROLE coldguard_api')
    back = one(owner_db, "SELECT * FROM tcm.rollback_domain('workroll', %s)", admin)
    owner_db.execute('RESET ROLE')
    assert back['version_id'] == v2
    assert (status_of(owner_db, v2), status_of(owner_db, v3)) == ('active', 'retired')


def test_ml_role_can_register_but_not_promote(owner_db):
    owner_db.execute('SET ROLE coldguard_ml')
    vid = new_version(owner_db, 'wr-t-ml', passed=False, status='rejected')
    with pytest.raises(psycopg.errors.InsufficientPrivilege), owner_db.transaction():
        owner_db.execute("UPDATE tcm.model_version SET status = 'active' WHERE version_id = %s", (vid,))
    with pytest.raises(psycopg.errors.InsufficientPrivilege), owner_db.transaction():
        owner_db.execute('SELECT tcm.promote_version(%s, 1)', (vid,))
    owner_db.execute('RESET ROLE')


def test_one_running_retrain_job_per_domain(owner_db):
    owner_db.execute("INSERT INTO tcm.retrain_job (domain, trigger_type) VALUES ('bearing', 'drift')")
    with pytest.raises(psycopg.errors.UniqueViolation), owner_db.transaction():
        owner_db.execute("INSERT INTO tcm.retrain_job (domain, trigger_type) VALUES ('bearing', 'manual')")
    with pytest.raises(psycopg.errors.CheckViolation), owner_db.transaction():
        owner_db.execute("UPDATE tcm.retrain_job SET status = 'succeeded' WHERE domain = 'bearing'")   # 끝난 시각 없음
