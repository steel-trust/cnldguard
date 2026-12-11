"""표면 카메라 5대 API 테스트 (TDD: /api/surface/coils보다 먼저 씀)

  - 재생 위치까지의 코일만, 최신 코일부터 보인다
  - 코일마다 원인 스탠드와 스탠드별 판정·AI 상자를 준다
  - 표면 분야가 아닌 담당자는 볼 수 없다 (403)
  - 경보 목록에서 domain=surface 로 거를 수 있다
테스트 세계: conftest.world (파일 5, 행 90~160, 재생 시작 100). 표면 판정은 여기서 넣는다
"""
import json

import pytest

from conftest import _connect

D = 5
BOX = [{'x1': 100, 'x2': 140, 'score': 0.61}]
SCR = [{'x1': 100, 'x2': 111, 'y1': 0, 'y2': 200, 'score': 0.61, 'origin': 3, 'reused': False},
       {'x1': 130, 'x2': 142, 'y1': 0, 'y2': 200, 'score': 0.55, 'origin': 5, 'reused': True}]


def _put(conn, run, row, stand, decision, score, origin):
    conn.execute(
        """INSERT INTO tcm.judgment (run_id, domain, coil_id, stand, score, prob, decision, features)
           SELECT %s, 'surface', coil_id, %s, %s, %s, %s, %s FROM tcm.coil WHERE data_id = %s AND row_num = %s""",
        (run, stand, score, score, decision,
         json.dumps({'camera': f'surf{stand}', 't': 12.4, 'boxes': BOX if score else [], 'origin_stands': origin,
                     'scratches': SCR if origin else []}), D, row))


@pytest.fixture(scope='module')
def surface(world):
    with _connect(autocommit=True) as conn:
        if not conn.execute("SELECT 1 FROM tcm.rule WHERE rule_version = 'surface-test-api'").fetchone():
            conn.execute("""INSERT INTO tcm.rule (rule_version, domain, method, model_name, params)
                            VALUES ('surface-test-api', 'surface', 'ml', 'YOLOv8s', '{"threshold": 0.2}')""")
            run = conn.execute("""INSERT INTO tcm.model_run (rule_version, domain, data_id, is_active, note)
                                  VALUES ('surface-test-api', 'surface', %s, true, 'pytest') RETURNING run_id""",
                               (D,)).fetchone()['run_id']
            for stand, dec, sc in [(5, 'watch', 0.61), (4, 'watch', 0.55), (3, 'inspect', 0.7), (2, 'normal', 0.0)]:
                _put(conn, run, 95, stand, dec, sc, [3])
            _put(conn, run, 120, 5, 'normal', 0.0, [])
        else:   # 같은 DB에서 다시 돌 때: 꺼 둔 테스트 실행을 다시 켠다
            conn.execute("UPDATE tcm.model_run SET is_active = true WHERE rule_version = 'surface-test-api'")
    yield True
    # 다른 테스트(모델 전환 등)는 파일 5의 활성 실행이 설비 4분야뿐이라고 본다 → 끝나면 끈다
    with _connect(autocommit=True) as conn:
        conn.execute("UPDATE tcm.model_run SET is_active = false WHERE rule_version = 'surface-test-api'")


def coils(client):
    r = client.get('/api/surface/coils?limit=50')
    assert r.status_code == 200, r.text
    return r.json()


def test_only_coils_up_to_replay_row(surface, login, goto):
    goto(100)
    got = coils(login('operator01'))
    assert got['row_num'] == 100
    assert [c['row_num'] for c in got['items']] == [95]


def test_latest_coil_first(surface, login, goto):
    goto(130)
    assert [c['row_num'] for c in coils(login('operator01'))['items']] == [120, 95]


def test_coil_shape_has_origin_and_stands(surface, login, goto):
    goto(100)
    c = coils(login('operator01'))['items'][0]
    assert c['origin_stands'] == [3]
    assert c['t'] == 12.4 and c['sim_time']
    assert [s['stand'] for s in c['stands']] == [2, 3, 4, 5]
    s3 = next(s for s in c['stands'] if s['stand'] == 3)
    assert s3['decision'] == 'inspect' and s3['boxes'] == BOX and s3['judgment_id']


def test_coil_has_scratches_with_position_and_origin(surface, login, goto):
    """인접 긁힘 구별(12/11): 대시보드가 긁힘을 따로 그릴 수 있게 긁힘별 위치·원인"""
    goto(130)
    by = {c['row_num']: c for c in coils(login('operator01'))['items']}
    c95, c120 = by[95], by[120]
    assert c95['scratches'] == [{'x1': 100, 'x2': 111, 'y1': 0, 'y2': 200, 'score': 0.61, 'origin': 3, 'reused': False},
                                {'x1': 130, 'x2': 142, 'y1': 0, 'y2': 200, 'score': 0.55, 'origin': 5, 'reused': True}]
    assert c120['scratches'] == []


def test_other_domain_engineer_is_forbidden(surface, login):
    assert login('bearing01').get('/api/surface/coils').status_code == 403


def test_viewer_can_read(surface, login):
    assert login('viewer01').get('/api/surface/coils').status_code == 200


def test_alarms_accept_surface_domain(login):
    r = login('operator01').get('/api/alarms?status=all&domain=surface')
    assert r.status_code == 200, r.text
    assert all(a['domain'] == 'surface' for a in r.json()['items'])
