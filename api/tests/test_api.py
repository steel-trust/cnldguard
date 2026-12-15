"""API 시나리오 테스트: 웹 화면이 실제로 부르는 순서대로 API를 불러 본다
테스트 세계는 conftest.world (파일 5 자리, 행 90~160). 재생 시작 위치는 100
"""
import pytest

from conftest import find_alarm


def items(client, query='status=all&limit=500'):
    r = client.get(f'/api/alarms?{query}')
    assert r.status_code == 200, r.text
    return r.json()['items']


# ---------- 상태·인증 ----------
def test_health_needs_no_login(app_module, world):
    from fastapi.testclient import TestClient
    r = TestClient(app_module.app).get('/api/health')
    assert r.status_code == 200
    assert r.json()['status'] == 'ok' and r.json()['judgments'] > 0


def test_alarms_need_login(app_module, world):
    from fastapi.testclient import TestClient
    r = TestClient(app_module.app).get('/api/alarms')
    assert r.status_code == 401
    assert r.json()['error']['code'] == 'unauthorized'


def test_wrong_password_is_rejected(app_module, world):
    from fastapi.testclient import TestClient
    r = TestClient(app_module.app).post('/api/auth/login', json={'username': 'operator01', 'password': 'wrong'})
    assert r.status_code == 401


def test_me_shows_role_and_domains(login):
    r = login('bearing01').get('/api/auth/me')
    assert r.status_code == 200
    assert r.json()['role'] == 'engineer' and r.json()['domains'] == ['bearing']


# ---------- 경보 목록 ----------
def test_status_all_is_accepted(login, goto):
    """11/30 웹팀 422 오류 재발 방지: status=all, domain=all 이 200이어야 한다"""
    goto(110)
    r = login('operator01').get('/api/alarms?status=all&domain=all&limit=100')
    assert r.status_code == 200


def test_unknown_status_is_422(login):
    r = login('operator01').get('/api/alarms?status=closed')
    assert r.status_code == 422
    assert r.json()['error']['code'] == 'invalid_input'


def test_alarms_up_to_replay_row(login, goto):
    goto(110)
    got = items(login('operator01'))
    assert {(a['domain'], a['first']['row_num']) for a in got} == {
        ('bearing', 101), ('workroll', 103), ('reduction', 104), ('reduction', 105), ('electrical', 106)}


def test_future_alarm_hidden_until_replay_reaches_it(login, goto):
    """미래 차단: 행 150의 경보는 재생 위치가 150에 닿아야 보인다"""
    goto(160)
    assert find_alarm(items(login('operator01')), 'bearing', stand=4)
    goto(110)
    assert find_alarm(items(login('operator01')), 'bearing', stand=4) is None


def test_latest_judgment_capped_at_replay_row(login, goto):
    """같은 경보라도 재생 위치 뒤의 최신 판정은 보이면 안 된다"""
    goto(110)
    goto(101)
    a = find_alarm(items(login('operator01')), 'bearing', stand=2)
    assert a['latest']['row_num'] == 101
    goto(110)
    a = find_alarm(items(login('operator01')), 'bearing', stand=2)
    assert a['latest']['row_num'] == 102


def test_engineer_sees_only_own_domain(login, goto):
    goto(110)
    got = items(login('bearing01'))
    assert got and {a['domain'] for a in got} == {'bearing'}


def test_alarm_item_shape(login, goto):
    """웹이 쓰는 칸이 빠지지 않았는지 (api_samples/3_alarms.json 모양)"""
    goto(110)
    a = find_alarm(items(login('operator01')), 'workroll')
    for k in ('alarm_id', 'domain', 'group_key', 'stand', 'occurrence', 'status', 'first', 'latest', 'summary', 'roll'):
        assert k in a
    assert {'score', 'prob', 'decision', 'rule_version', 'model_name'} <= a['summary'].keys()
    assert a['roll'] and a['roll']['roll_id']
    assert a['first']['sim_time'].startswith('2026-12-')


# ---------- 경보 상세·판정 상세 ----------
def test_alarm_detail_has_trend_and_actions(login, goto):
    goto(110)
    c = login('operator01')
    a = find_alarm(items(c), 'bearing', stand=2)
    r = c.get(f"/api/alarms/{a['alarm_id']}")
    assert r.status_code == 200
    body = r.json()
    assert body['trend'] and all(t['stand'] == 2 for t in body['trend'])
    assert max(t['row_num'] for t in body['trend']) <= 110
    assert isinstance(body['actions'], list)


def test_judgment_detail_has_other_stands_and_raw(login, goto):
    goto(110)
    c = login('operator01')
    a = find_alarm(items(c), 'bearing', stand=2)
    r = c.get(f"/api/judgments/{a['latest']['judgment_id']}")
    assert r.status_code == 200
    body = r.json()
    assert len(body['other_stands']) == 5 and len(body['raw']) == 5
    assert body['judgment']['threshold'] == 0.5


def test_other_domain_judgment_is_forbidden(login, goto):
    goto(110)
    a = find_alarm(items(login('operator01')), 'workroll')
    r = login('bearing01').get(f"/api/judgments/{a['latest']['judgment_id']}")
    assert r.status_code == 403


# ---------- 재생 조작 권한 ----------
def test_viewer_cannot_control_replay(login):
    r = login('viewer01').post('/api/replay', json={'command': 'play'})
    assert r.status_code == 403


@pytest.mark.parametrize('username', ['operator01', 'manager01', 'workroll_lead'])
def test_only_admin_can_control_replay(login, username):
    r = login(username).post('/api/replay', json={'command': 'pause'})
    assert r.status_code == 403
    assert login('admin01').post('/api/replay', json={'command': 'pause'}).status_code == 200


def test_viewer_can_read_replay(login):
    r = login('viewer01').get('/api/replay')
    assert r.status_code == 200 and 'row_num' in r.json()


# ---------- 조치 ----------
def test_viewer_cannot_act(login, goto):
    goto(110)
    a = find_alarm(items(login('operator01')), 'electrical')
    r = login('viewer01').post('/api/actions', json={'alarm_id': a['alarm_id'], 'action_type': 'acknowledge'})
    assert r.status_code == 403


def test_false_alarm_needs_reason(login, goto):
    goto(110)
    c = login('operator01')
    a = find_alarm(items(c), 'electrical')
    r = c.post('/api/actions', json={'alarm_id': a['alarm_id'], 'action_type': 'false_alarm'})
    assert r.status_code == 400


def test_acknowledge_then_rules(login, goto):
    """확인 → 같은 조치 다시 하면 거부 → 점검 없이 완료하면 거부"""
    goto(110)
    c = login('operator01')
    a = find_alarm(items(c), 'reduction', group_key='coil:104')
    r = c.post('/api/actions', json={'alarm_id': a['alarm_id'], 'action_type': 'acknowledge'})
    assert r.status_code == 201 and r.json()['alarm_status'] == 'acknowledged'
    r = c.post('/api/actions', json={'alarm_id': a['alarm_id'], 'action_type': 'acknowledge'})
    assert r.status_code == 409
    r = c.post('/api/actions', json={'alarm_id': a['alarm_id'], 'action_type': 'resolve', 'memo': '확인함'})
    assert r.status_code == 409 and r.json()['error']['code'] == 'rule_violation'


def test_false_alarm_closes_alarm(login, goto):
    goto(110)
    c = login('operator01')
    a = find_alarm(items(c), 'reduction', group_key='coil:105')
    r = c.post('/api/actions', json={'alarm_id': a['alarm_id'], 'action_type': 'false_alarm', 'reason': '센서 튐'})
    assert r.status_code == 201 and r.json()['alarm_status'] == 'done'
    assert find_alarm(items(c, 'status=open&limit=500'), 'reduction', group_key='coil:105') is None


# ---------- 교체 요청 → 승인 ----------
def test_replace_request_approval_flow(login, goto):
    goto(110)
    eng = login('workroll01')
    a = find_alarm(items(eng), 'workroll')
    r = eng.post('/api/actions', json={'alarm_id': a['alarm_id'], 'action_type': 'inspect_start'})
    assert r.status_code == 201 and r.json()['alarm_status'] == 'in_progress'
    r = eng.post('/api/actions', json={'alarm_id': a['alarm_id'], 'action_type': 'replace_request', 'memo': '롤 교체 필요'})
    assert r.status_code == 201
    action_id = r.json()['action_id']

    lead = login('workroll_lead')
    pending = lead.get('/api/approvals/pending').json()['items']
    assert any(p['action_id'] == action_id for p in pending)

    # 다른 분야 반장 → 거부, 요청자 본인(작업자) → 거부, 공장 관리자 → 거부 (반장만 승인)
    assert login('bearing_lead').post(f'/api/actions/{action_id}/approval', json={'result': 'approved'}).status_code == 403
    assert eng.post(f'/api/actions/{action_id}/approval', json={'result': 'approved'}).status_code == 403
    assert login('manager01').post(f'/api/actions/{action_id}/approval', json={'result': 'approved'}).status_code == 403

    r = lead.post(f'/api/actions/{action_id}/approval', json={'result': 'approved'})
    assert r.status_code == 201 and r.json()['alarm_status'] == 'done'
    # 이미 결정한 요청을 다시 누르면 409, 없는 요청은 404
    assert lead.post(f'/api/actions/{action_id}/approval', json={'result': 'rejected'}).status_code == 409
    assert lead.post('/api/actions/999999/approval', json={'result': 'approved'}).status_code == 404


# ---------- 남은 코일 수(RUL) ----------
def test_workroll_alarm_has_rul(login, goto):
    """테스트 세계: S3 롤은 코일당 0.5 km → 행 103(장착 후 14코일, 6.5 km)에서 RUL 227"""
    goto(110)
    a = find_alarm(items(login('operator01')), 'workroll')
    assert a['roll']['coils_since_install'] == 14
    assert a['roll']['rul'] == 227


def test_rolls_current_has_rul_for_every_stand(login, goto):
    """경보가 없는 스탠드·작업롤 담당이 아닌 계정도 스탠드별 RUL을 본다.
    경보의 RUL은 그 경보 판정 시점(행 103) 값이지만, 이건 재생 위치(행 110) 값:
    장착 후 21코일, 10 km, 코일당 0.5 km → (120 - 10) / 0.5 = 220"""
    goto(110)
    r = login('bearing01').get('/api/rolls/current')
    assert r.status_code == 200, r.text
    body = r.json()
    assert body['row_num'] == 110
    assert [x['stand'] for x in body['items']] == [1, 2, 3, 4, 5]
    s3 = body['items'][2]
    assert s3['coils_since_install'] == 21 and s3['rul'] == 220


def test_rolls_current_needs_login(app_module, world):
    from fastapi.testclient import TestClient
    assert TestClient(app_module.app).get('/api/rolls/current').status_code == 401


# ---------- 판정 방법 비교 ----------
def test_judgment_methods_lists_same_coil_and_stand(login, goto):
    goto(110)
    c = login('operator01')
    a = find_alarm(items(c), 'bearing', stand=2)
    r = c.get(f"/api/judgments/{a['latest']['judgment_id']}/methods")
    assert r.status_code == 200, r.text
    body = r.json()
    assert body['domain'] == 'bearing' and body['stand'] == 2
    m = body['items'][0]
    assert m['method'] == 'model' and m['is_active'] and m['alarm'] is True and m['threshold'] == 0.5


def test_judgment_methods_respects_domain_scope(login, goto):
    goto(110)
    a = find_alarm(items(login('operator01')), 'workroll')
    assert login('bearing01').get(f"/api/judgments/{a['latest']['judgment_id']}/methods").status_code == 403


# ---------- 승인 이력 ----------
def test_approval_history_after_decision(login, goto):
    """test_replace_request_approval_flow 뒤에 돈다 (파일 순서). 그 승인이 이력에 보여야 한다"""
    goto(110)
    r = login('workroll_lead').get('/api/approvals/history')
    assert r.status_code == 200, r.text
    got = r.json()['items']
    assert got and got[0]['decision'] == 'approved' and got[0]['decided_by'] == 'workroll_lead'
    assert got[0]['requested_by'] == 'workroll01' and got[0]['domain'] == 'workroll'


def test_approval_history_scoped_and_forbidden(login):
    assert login('bearing_lead').get('/api/approvals/history').json()['items'] == []   # 다른 분야 반장
    assert login('operator01').get('/api/approvals/history').status_code == 403         # 승인·보고 권한 없음


# ---------- 계정 관리 ----------
def test_users_only_for_user_manage(login):
    assert login('operator01').get('/api/users').status_code == 403
    r = login('admin01').get('/api/users')
    assert r.status_code == 200
    u = next(x for x in r.json()['items'] if x['username'] == 'bearing01')
    assert u['role'] == 'engineer' and u['domains'] == ['bearing'] and u['active'] is True


def test_user_create_update_reset_and_login(app_module, login):
    from fastapi.testclient import TestClient
    admin = login('admin01')
    r = admin.post('/api/users', json={'username': 'pytest_eng', 'role': 'engineer', 'domains': ['bearing'], 'password': 'pytest-pw-1'})
    assert r.status_code == 201, r.text
    uid = r.json()['user_id']
    assert r.json()['must_change_password'] is True
    assert admin.post('/api/users', json={'username': 'pytest_eng', 'role': 'viewer', 'domains': ['all'], 'password': 'pytest-pw-1'}).status_code == 409

    r = admin.patch(f'/api/users/{uid}', json={'role': 'lead', 'domains': ['bearing', 'electrical']})
    assert r.status_code == 200 and r.json()['role'] == 'lead' and r.json()['domains'] == ['bearing', 'electrical']

    temp = admin.post(f'/api/users/{uid}/reset-password').json()['temp_password']
    c = TestClient(app_module.app)
    r = c.post('/api/auth/login', json={'username': 'pytest_eng', 'password': temp})
    assert r.status_code == 200 and r.json()['must_change_password'] is True
    assert c.post('/api/auth/password', json={'current_password': temp, 'new_password': 'pytest-pw-2'}).status_code == 200

    assert admin.patch(f'/api/users/{uid}', json={'active': False}).json()['active'] is False
    assert TestClient(app_module.app).post('/api/auth/login', json={'username': 'pytest_eng', 'password': 'pytest-pw-2'}).status_code == 401


def test_admin_cannot_lock_self_out(login):
    admin = login('admin01')
    me = admin.get('/api/auth/me').json()
    assert admin.patch(f"/api/users/{me['user_id']}", json={'active': False}).status_code == 409
    assert admin.patch(f"/api/users/{me['user_id']}", json={'role': 'viewer'}).status_code == 409


def test_user_create_validates_input(login):
    admin = login('admin01')
    assert admin.post('/api/users', json={'username': 'x', 'role': 'viewer', 'domains': ['all'], 'password': 'pytest-pw-1'}).status_code == 422
    assert admin.post('/api/users', json={'username': 'pytest_bad', 'role': 'viewer', 'domains': [], 'password': 'pytest-pw-1'}).status_code == 400
    assert admin.post('/api/users', json={'username': 'pytest_bad', 'role': 'viewer', 'domains': ['roll'], 'password': 'pytest-pw-1'}).status_code == 400


def test_admin_changes_username_and_password(app_module, login):
    from fastapi.testclient import TestClient
    admin = login('admin01')
    uid = admin.post('/api/users', json={'username': 'pytest_rename', 'role': 'engineer', 'domains': ['workroll'],
                                         'password': 'pytest-pw-1'}).json()['user_id']
    # 아이디 변경 → 새 아이디로만 로그인
    r = admin.patch(f'/api/users/{uid}', json={'username': 'pytest_renamed'})
    assert r.status_code == 200 and r.json()['username'] == 'pytest_renamed'
    assert admin.patch(f'/api/users/{uid}', json={'username': 'bearing01'}).status_code == 409      # 중복
    assert admin.patch(f'/api/users/{uid}', json={'username': 'bad name!'}).status_code == 400      # 형식
    # 비밀번호 직접 변경 (다음 로그인 때 변경 요구 안 함)
    r = admin.post(f'/api/users/{uid}/password', json={'new_password': 'pytest-pw-9'})
    assert r.status_code == 200 and r.json()['must_change_password'] is False
    assert admin.post(f'/api/users/{uid}/password', json={'new_password': 'onlyletters'}).status_code == 400
    c = TestClient(app_module.app)
    assert c.post('/api/auth/login', json={'username': 'pytest_rename', 'password': 'pytest-pw-9'}).status_code == 401
    r = c.post('/api/auth/login', json={'username': 'pytest_renamed', 'password': 'pytest-pw-9'})
    assert r.status_code == 200 and r.json()['must_change_password'] is False
    # 관리자가 아니면 못 바꾼다
    assert login('operator01').post(f'/api/users/{uid}/password', json={'new_password': 'pytest-pw-8'}).status_code == 403
    assert login('operator01').patch(f'/api/users/{uid}', json={'username': 'pytest_x'}).status_code == 403


def test_admin_changes_apply_to_logged_in_user(app_module, login):
    """관리자가 바꾼 아이디·역할·분야는 이미 로그인한 사람에게 바로 반영되고, 사용 중지·비밀번호 변경이면 로그인이 끊긴다"""
    from fastapi.testclient import TestClient
    admin = login('admin01')
    uid = admin.post('/api/users', json={'username': 'pytest_live', 'role': 'engineer', 'domains': ['bearing'],
                                         'password': 'pytest-pw-1'}).json()['user_id']
    c = TestClient(app_module.app)
    assert c.post('/api/auth/login', json={'username': 'pytest_live', 'password': 'pytest-pw-1'}).status_code == 200

    admin.patch(f'/api/users/{uid}', json={'username': 'pytest_live2', 'role': 'lead', 'domains': ['workroll']})
    me = c.get('/api/auth/me').json()
    assert me['username'] == 'pytest_live2' and me['role'] == 'lead' and me['domains'] == ['workroll']

    admin.post(f'/api/users/{uid}/password', json={'new_password': 'pytest-pw-7'})
    assert c.get('/api/auth/me').status_code == 401                       # 비밀번호가 바뀌면 기존 로그인 끊김
    assert c.post('/api/auth/login', json={'username': 'pytest_live2', 'password': 'pytest-pw-7'}).status_code == 200
    assert c.post('/api/auth/password', json={'current_password': 'pytest-pw-7', 'new_password': 'pytest-pw-6'}).status_code == 200
    assert c.get('/api/auth/me').status_code == 200                       # 내가 바꾼 비밀번호면 로그인 유지

    admin.patch(f'/api/users/{uid}', json={'active': False})
    assert c.get('/api/auth/me').status_code == 401                       # 사용 중지 → 끊김


def test_login_account_list(app_module, login):
    from fastapi.testclient import TestClient
    items = TestClient(app_module.app).get('/api/auth/accounts').json()['items']   # 로그인 전에도 조회
    names = {i['username']: i for i in items}
    assert names['workroll_lead']['role'] == 'lead' and names['workroll_lead']['domains'] == ['workroll']
    assert all(set(i) == {'username', 'role', 'domains'} for i in items)          # 비밀번호 등은 내보내지 않음
    assert 'pytest_live2' not in names                                            # 사용 중지 계정은 빠짐


def test_workroll_alarm_keeps_first_detection_coil(login, goto):
    """경보가 열려 있는 동안 최신 판정이 뒤 코일로 갱신돼도, '장착 후 몇 코일째에 잡았나'는 첫 판정(행 103 = 14코일째)이어야 한다.
    (예전: 최근 판정 코일만 내려 줘서 분석 리포트의 '장착 후 2코일 내 경보'가 실제보다 낮게 나옴)"""
    from conftest import _connect
    goto(110)
    a = find_alarm(items(login('operator01')), 'workroll')
    assert a['roll']['first_coils_since_install'] == 14
    with _connect(autocommit=True) as conn:
        later = conn.execute("""SELECT j.judgment_id FROM tcm.judgment j
                                WHERE j.domain = 'workroll' AND j.data_id = 5 AND j.stand = 3 AND j.row_num = 108""").fetchone()['judgment_id']
        conn.execute("UPDATE tcm.alarm SET latest_judgment_id = %s WHERE alarm_id = %s", (later, a['alarm_id']))
        try:
            b = login('operator01').get(f"/api/alarms/{a['alarm_id']}").json()['alarm']
            assert b['latest']['row_num'] == 108 and b['roll']['coils_since_install'] == 19
            assert b['roll']['first_coils_since_install'] == 14
            s = login('operator01').get('/api/reports/summary').json()
            roll = next(r for r in s['rolls'] if r['roll_id'] == a['roll']['roll_id'])
            assert roll['first_alarm_coils'] == 14
        finally:
            conn.execute("UPDATE tcm.alarm SET latest_judgment_id = %s WHERE alarm_id = %s",
                         (a['latest']['judgment_id'], a['alarm_id']))
