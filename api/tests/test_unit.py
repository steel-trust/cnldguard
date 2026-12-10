"""단위 테스트: DB 없이 함수 하나씩 확인한다 (빠름)"""
from types import SimpleNamespace

import pytest

from app import main
from app.judge import decide


# ---------- 판정 규칙 (B안 판정기, TDD 예시) ----------
def test_decide_prob_over_threshold_is_inspect():
    assert decide(0.9, 0.5) == 'inspect'


def test_decide_prob_under_threshold_is_normal():
    assert decide(0.1, 0.5) == 'normal'


def test_decide_boundary_equal_is_inspect():
    """경계값: 확률 = 경보선이면 점검 (베어링 경보선 0.63 그대로)"""
    assert decide(0.63, 0.63) == 'inspect'


def test_decide_new_product_is_hold():
    """처음 보는 제품은 확률이 높아도 보류"""
    assert decide(0.99, 0.5, product_is_new=True) == 'hold'


def test_decide_missing_prob_is_hold():
    assert decide(None, 0.5) == 'hold'


@pytest.mark.parametrize('prob,threshold', [(1.5, 0.5), (-0.1, 0.5), (float('nan'), 0.5), (0.5, 1.2)])
def test_decide_rejects_out_of_range(prob, threshold):
    with pytest.raises(ValueError):
        decide(prob, threshold)


# ---------- 가상 시각 ----------
def test_sim_time_starts_at_base():
    assert main.sim_time(0) == '2026-12-01T06:00:00+09:00'


def test_sim_time_two_minutes_per_coil():
    assert main.sim_time(30) == '2026-12-01T07:00:00+09:00'


def test_sim_time_none():
    assert main.sim_time(None) is None


# ---------- DB 오류 → 화면용 오류 ----------
def _pg_error(sqlstate, msg='규칙 위반'):
    return SimpleNamespace(sqlstate=sqlstate, diag=SimpleNamespace(message_primary=msg))


@pytest.mark.parametrize('sqlstate,status,code', [
    ('23505', 409, 'duplicate'),
    ('23514', 409, 'rule_violation'),
    ('23502', 409, 'rule_violation'),
    ('23503', 400, 'not_found'),
    ('XX000', 500, 'db_error'),
])
def test_db_error_mapping(sqlstate, status, code):
    e = main.db_error(_pg_error(sqlstate))
    assert (e.status, e.code) == (status, code)


def test_db_error_keeps_db_message():
    """DB 트리거 메시지가 화면까지 그대로 가야 사용자가 이유를 안다"""
    assert main.db_error(_pg_error('23514', '요청한 사람은 승인할 수 없습니다')).message == '요청한 사람은 승인할 수 없습니다'


# ---------- 재생기 ----------
@pytest.fixture
def rp(monkeypatch):
    """DB 없이 도는 재생기 (경보 생성 단계는 건너뜀) + 가짜 시계"""
    clock = {'t': 1000.0}
    monkeypatch.setattr(main.time, 'monotonic', lambda: clock['t'])
    r = main.Replay()
    monkeypatch.setattr(r, '_feed', lambda: None)
    r.clock = clock
    return r


def test_replay_starts_paused_at_start_row(rp):
    s = rp.state()
    assert s['state'] == 'paused' and s['row_num'] == main.REPLAY_START


def test_replay_paused_does_not_move(rp):
    rp.clock['t'] += 10
    assert rp.current() == main.REPLAY_START


def test_replay_speed_1_moves_one_coil_per_second(rp):
    """속도 1 = 1초에 코일 1개. 화면이 3개씩 뛰면 화면이 3초마다 묻고 있는 것"""
    rp.command('play', None, None)
    for sec in range(1, 4):
        rp.clock['t'] += 1
        assert rp.current() == main.REPLAY_START + sec


def test_replay_speed_5(rp):
    rp.command('speed', 5, None)
    rp.command('play', None, None)
    rp.clock['t'] += 2
    assert rp.current() == main.REPLAY_START + 10


def test_replay_pause_stops(rp):
    rp.command('play', None, None)
    rp.clock['t'] += 2
    rp.command('pause', None, None)
    rp.clock['t'] += 100
    assert rp.current() == main.REPLAY_START + 2


def test_replay_step_and_seek(rp):
    assert rp.command('step', 7, None)['row_num'] == main.REPLAY_START + 7
    assert rp.command('seek', None, 500)['row_num'] == 500


def test_replay_never_passes_last_row(rp):
    rp.command('seek', None, main.LAST_ROW - 2)
    assert rp.command('step', 10, None)['row_num'] == main.LAST_ROW


@pytest.mark.parametrize('cmd,value,row', [
    ('speed', 0, None), ('speed', 101, None), ('step', 5001, None),
    ('seek', None, -1), ('seek', None, main.LAST_ROW + 1), ('seek', None, None),
])
def test_replay_rejects_bad_input(rp, cmd, value, row):
    with pytest.raises(main.ApiError) as e:
        rp.command(cmd, value, row)
    assert e.value.status == 400


# ---------- 남은 코일 수(RUL) · 계정 관리 도우미 ----------
def test_rul_matches_db_formula():
    """tcm.roll_status_asof와 같은 식: (120 - 6.5) / (6.5 / 13) = 227"""
    assert main.rul_coils(14, 6.5) == 227


def test_rul_unknown_on_first_coil_or_zero_mileage():
    assert main.rul_coils(1, 0.0) is None
    assert main.rul_coils(5, 0.0) is None
    assert main.rul_coils(None, 3.0) is None


def test_rul_never_negative():
    assert main.rul_coils(10, 120.0) == 0


def test_clean_domains_all_wins_and_dedupes():
    assert main.clean_domains(['workroll', 'all']) == ['all']
    assert main.clean_domains(['bearing', 'bearing', 'electrical']) == ['bearing', 'electrical']


def test_clean_domains_rejects_empty_and_unknown():
    with pytest.raises(main.ApiError):
        main.clean_domains([])
    with pytest.raises(main.ApiError):
        main.clean_domains(['roll'])


def test_temp_password_is_alnum_with_letter_and_digit():
    pw = main.temp_password()
    assert len(pw) == 10 and pw.isalnum()
    assert any(c.isdigit() for c in pw) and any(c.isalpha() for c in pw)


# ---------- 세션 비밀값 (코드 리뷰 12/10: 비어 있거나 예시값이면 서버가 뜨지 않아야 함) ----------
@pytest.mark.parametrize('bad', [None, '', 'dev-only-change-me', 'short-secret'])
def test_session_secret_refuses_missing_or_weak(bad):
    with pytest.raises(RuntimeError):
        main.session_secret(bad)


def test_session_secret_accepts_long_random_value():
    v = 'x' * 8 + 'random-secret-value'
    assert main.session_secret(v) == v
