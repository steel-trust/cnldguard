"""분석 리포트 집계 API (/api/reports/summary): 경보 목록 API와 같은 미래 차단·담당 분야 제한을 지키는지"""
from conftest import find_alarm


def summary(client, query=''):
    r = client.get(f'/api/reports/summary?{query}')
    assert r.status_code == 200, r.text
    return r.json()


def alarm_ids(client):
    r = client.get('/api/alarms?status=all&limit=500')
    assert r.status_code == 200, r.text
    return {a['alarm_id'] for a in r.json()['items']}


def test_report_needs_login(app_module, world):
    from fastapi.testclient import TestClient
    assert TestClient(app_module.app).get('/api/reports/summary').status_code == 401


def test_report_matches_alarm_list(login, goto):
    """기간을 비우면 재생 시작~현재 위치: 경보 목록 API와 같은 경보가 나와야 한다"""
    goto(160)
    c = login('operator01')
    s = summary(c)
    assert {a['alarm_id'] for a in s['alarms']} == alarm_ids(c)
    assert s['range']['from_row'] == 100 and s['range']['to_row'] == 160 and s['range']['coils'] == 61
    assert not s['truncated']
    for a in s['alarms']:
        assert a['latest']['row_num'] <= 160 and 'report' in a and 'threshold' in a['summary']


def test_report_hides_future(login, goto):
    goto(160)
    c = login('operator01')
    assert find_alarm(summary(c)['alarms'], 'bearing', stand=4)
    goto(110)
    s = summary(c, 'to_row=160')
    assert s['range']['to_row'] == 110          # 재생 위치를 넘는 끝 행은 잘린다
    assert find_alarm(s['alarms'], 'bearing', stand=4) is None
    assert all(a['first']['row_num'] <= 110 for a in s['alarms'])


def test_report_domain_scope_and_filters(login, goto):
    goto(160)
    s = summary(login('bearing01'))
    assert s['alarms'] and {a['domain'] for a in s['alarms']} == {'bearing'}
    assert {m['domain'] for m in s['models']} == {'bearing'}
    s = summary(login('operator01'), 'domain=bearing&stand=4')
    assert s['alarms'] and all(a['domain'] == 'bearing' and a['stand'] == 4 for a in s['alarms'])


def test_report_range_and_previous_period(login, goto):
    goto(160)
    c = login('operator01')
    s = summary(c, 'from_row=131&to_row=160')
    assert all(131 <= a['first']['row_num'] <= 160 for a in s['alarms'])
    p = s['previous']
    assert p and p['from_row'] == 101 and p['to_row'] == 130 and p['coils'] == 30
    whole = summary(c, 'from_row=101&to_row=130&compare=false')
    assert whole['previous'] is None
    assert sum(d['count'] for d in p['by_domain'].values()) == len(whole['alarms'])
    # 직전 기간이 재생 시작보다 앞이면 비교하지 않는다
    assert summary(c, 'from_row=110&to_row=160')['previous'] is None
    r = c.get('/api/reports/summary?from_row=150&to_row=120')
    assert r.status_code == 400


def test_report_actions_and_flags(login, goto):
    """오판 처리한 경보는 report.false_alarm·사유가 채워지고 조치 목록에도 나온다"""
    goto(160)
    c = login('operator01')
    a = find_alarm(summary(c)['alarms'], 'electrical')
    if a['status'] != 'done':
        r = c.post('/api/actions', json={'alarm_id': a['alarm_id'], 'action_type': 'false_alarm', 'reason': '리포트 테스트'})
        assert r.status_code == 201, r.text
    s = summary(c)
    a = next(x for x in s['alarms'] if x['alarm_id'] == a['alarm_id'])
    assert a['report']['action_count'] >= 1 and a['report']['ack_min'] is not None
    assert any(x['alarm_id'] == a['alarm_id'] for x in s['actions'])
    fa = [x for x in s['alarms'] if x['report']['false_alarm']]
    assert fa and all(x['report']['false_reason'] for x in fa)
    total = sum(m['false_alarm'] for m in s['models'] if m['is_active'])
    assert total == len(fa)


def test_report_scatter_and_rolls(login, goto):
    goto(160)
    s = summary(login('operator01'))
    assert s['scatter'] and all(p['force'] is not None and p['torque'] is not None for p in s['scatter'])
    assert any(p['focus'] for p in s['scatter'])
    roll_alarms = [a for a in s['alarms'] if a['roll']]
    if roll_alarms:
        ids = {r['roll_id'] for r in s['rolls']}
        assert {a['roll']['roll_id'] for a in roll_alarms} == ids
        assert all(r['last_row'] <= 160 and r['alarms'] >= 1 for r in s['rolls'])
