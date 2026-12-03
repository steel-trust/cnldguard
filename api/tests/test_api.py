"""API 시나리오 테스트: 웹 화면이 실제로 부르는 순서대로 API를 불러 본다
테스트 세계는 conftest.world (파일 5 자리, 행 90~160). 재생 시작 위치는 100
"""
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


def test_camera_status_needs_login_and_has_state(app_module, world, login):
    from fastapi.testclient import TestClient
    assert TestClient(app_module.app).get('/api/camera/status').status_code == 401
    r = login('operator01').get('/api/camera/status')
    assert r.status_code == 200
    assert r.json()['state'] in ('running', 'stopped', 'no_signal')
    assert r.json()['stand'] == 1      # stand 없이 부르면 첫 카메라(S1)
    r3 = login('operator01').get('/api/camera/status?stand=3')
    assert r3.status_code == 200 and r3.json()['stand'] == 3


def test_cameras_one_per_stand(login):
    r = login('operator01').get('/api/cameras')
    assert r.status_code == 200
    items = r.json()['items']
    assert [c['stand'] for c in items] == [1, 2, 3, 4, 5]
    assert all(c['state'] in ('running', 'stopped', 'no_signal') for c in items)


def test_replay_now_is_current_coil_only(login, goto):
    goto(110)
    r = login('operator01').get('/api/replay/now')
    assert r.status_code == 200
    body = r.json()
    assert body['row_num'] == 110 and sorted(body['stands']) == ['S1', 'S2', 'S3', 'S4', 'S5']
    assert all(0 <= v <= 1 for s in body['stands'].values() for v in s.values())
    assert all(0 < it['intensity'] for it in body['items'] if it['decision'] == 'inspect')


def test_camera_status_post_saves_only_changes(login):
    c = login('operator01')
    first = c.post('/api/cameras/2/status', json={'state': 'running', 'motion_ratio': 0.04}).json()['saved']
    again = c.post('/api/cameras/2/status', json={'state': 'running', 'motion_ratio': 0.05}).json()['saved']
    assert again is False                     # 같은 상태는 다시 쓰지 않는다
    assert c.get('/api/camera/status?stand=2').json()['state'] == 'running'
    assert c.post('/api/cameras/2/status', json={'state': 'stopped'}).json()['saved'] is True
    assert c.post('/api/cameras/9/status', json={'state': 'stopped'}).status_code == 400
    assert first in (True, False)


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


def test_alarm_detail_trend_is_recent_and_ordered(login, goto, app_module, monkeypatch):
    # 추이는 DB에서 최근 TREND_POINTS개만 가져와 시간순으로 돌려준다
    goto(160)
    c = login('operator01')
    a = find_alarm(items(c), 'bearing', stand=2)
    full = c.get(f"/api/alarms/{a['alarm_id']}").json()['trend']
    monkeypatch.setattr(app_module, 'TREND_POINTS', 5)
    short = c.get(f"/api/alarms/{a['alarm_id']}").json()['trend']
    rows = [t['row_num'] for t in short]
    assert rows == sorted(rows) and len(short) == min(5, len(full))
    assert short == full[-len(short):]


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

    # 다른 분야 반장 → 거부, 요청자 본인 → 거부
    assert login('bearing_lead').post(f'/api/actions/{action_id}/approval', json={'result': 'approved'}).status_code == 409
    assert eng.post(f'/api/actions/{action_id}/approval', json={'result': 'approved'}).status_code == 409

    r = lead.post(f'/api/actions/{action_id}/approval', json={'result': 'approved'})
    assert r.status_code == 201 and r.json()['alarm_status'] == 'done'


# ---------- 남은 코일 수(RUL) ----------
def test_workroll_alarm_has_rul(login, goto):
    """테스트 세계: S3 롤은 코일당 0.5 km → 행 103(장착 후 14코일, 6.5 km)에서 RUL 227"""
    goto(110)
    a = find_alarm(items(login('operator01')), 'workroll')
    assert a['roll']['coils_since_install'] == 14
    assert a['roll']['rul'] == 227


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


# ---------- 미확인 경보 수 · 일괄 확인 ----------
def test_alarm_summary_counts_open(login, goto):
    goto(110)
    c = login('operator01')
    s = c.get('/api/alarms/summary').json()
    assert s['open'] == len(items(c, 'status=open&limit=500')) and sum(s['by_domain'].values()) == s['open']
    b = login('bearing01').get('/api/alarms/summary').json()
    assert set(b['by_domain']) <= {'bearing'}          # 담당 분야만 센다


def test_acknowledge_all(login, goto):
    goto(110)
    c = login('operator01')
    opens = items(c, 'status=open&limit=500')
    target = find_alarm(opens, 'bearing', stand=2)
    other = find_alarm(opens, 'electrical')
    assert target and other
    # 조회자는 못 하고, 다른 분야 담당이 남의 분야 경보를 골라도 건드리지 않는다
    assert login('viewer01').post('/api/actions/acknowledge-all', json={}).status_code == 403
    r = login('bearing01').post('/api/actions/acknowledge-all', json={'alarm_ids': [other['alarm_id']]})
    assert r.status_code == 200 and r.json()['acknowledged'] == 0
    before = c.get('/api/alarms/summary').json()['open']
    r = c.post('/api/actions/acknowledge-all', json={'alarm_ids': [target['alarm_id']]})
    assert r.status_code == 200 and r.json()['alarm_ids'] == [target['alarm_id']]
    assert c.get('/api/alarms/summary').json()['open'] == before - 1
    assert c.get(f"/api/alarms/{target['alarm_id']}").json()['alarm']['status'] == 'acknowledged'
