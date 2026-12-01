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
