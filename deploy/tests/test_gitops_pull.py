"""scripts/gitops_pull.sh (pull 방식 자동 배포) 테스트

가짜 GitHub(원격 저장소)와 가짜 서버 폴더(clone)를 /tmp에 만들고, docker·curl을 가짜 실행 파일로 바꿔
서버에서 일어날 일을 재현한다. 실제 docker·서버·네트워크는 쓰지 않는다.
  - 가짜 docker: 받은 인자를 로그에 적는다. 'up'을 받으면 "컨테이너 꺼짐" 표시를 지운다
  - 가짜 curl(health): 서버 폴더의 현재 커밋이 '망가진 커밋'이거나 "컨테이너 꺼짐" 표시가 있으면 실패
"""
import os
import subprocess
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "gitops_pull.sh"


def sh(*args, cwd=None, env=None):
    return subprocess.run(args, cwd=cwd, env=env, capture_output=True, text=True)


def git(cwd, *args):
    r = sh("git", *args, cwd=cwd)
    assert r.returncode == 0, r.stderr
    return r.stdout.strip()


@pytest.fixture
def world(tmp_path):
    origin, work, server, stub = (tmp_path / n for n in ("origin.git", "work", "server", "stub"))
    sh("git", "init", "-q", "--bare", "-b", "main", str(origin))
    sh("git", "clone", "-q", str(origin), str(work))
    for d in (work,):
        git(d, "config", "user.email", "t@t"); git(d, "config", "user.name", "t")
    (work / "app.txt").write_text("v1\n")
    (work / "db").mkdir(); (work / "db" / "01.sql").write_text("-- v1\n")
    git(work, "add", "."); git(work, "commit", "-qm", "v1"); git(work, "push", "-q", "origin", "main")
    sh("git", "clone", "-q", str(origin), str(server))
    stub.mkdir()
    (stub / "docker").write_text('#!/bin/bash\necho "$*" >> "$STUB/docker.log"\n'
                                 'if [[ " $* " == *" up "* ]]; then rm -f "$STUB/down"; fi\n')
    (stub / "curl").write_text('#!/bin/bash\n[ -f "$STUB/down" ] && exit 7\n'
                               'head=$(git -C "$APP_DIR" rev-parse HEAD)\n'
                               '[ -f "$STUB/bad" ] && [ "$head" = "$(cat "$STUB/bad")" ] && exit 22\nexit 0\n')
    for f in ("docker", "curl"):
        (stub / f).chmod(0o755)
    env = dict(os.environ, PATH=f"{stub}:{os.environ['PATH']}", STUB=str(stub), APP_DIR=str(server),
               STATE_DIR=str(tmp_path / "state"), HEALTH_TRIES="2", HEALTH_SLEEP="0", BRANCH="main")

    def commit(path, text, msg):
        p = work / path; p.parent.mkdir(parents=True, exist_ok=True); p.write_text(text)
        git(work, "add", "."); git(work, "commit", "-qm", msg); git(work, "push", "-q", "origin", "main")
        return git(work, "rev-parse", "HEAD")

    def run(**extra):
        return sh("bash", str(SCRIPT), env=dict(env, **extra))

    def docker_calls():
        f = stub / "docker.log"
        return f.read_text().splitlines() if f.exists() else []

    w = type("W", (), {})()
    w.server, w.stub, w.state, w.commit, w.run, w.docker_calls = server, stub, tmp_path / "state", commit, run, docker_calls
    w.head = lambda: git(server, "rev-parse", "HEAD")
    return w


def test_no_change_and_healthy_does_nothing(world):
    before = world.head()
    r = world.run()
    assert r.returncode == 0, r.stdout + r.stderr
    assert world.head() == before and world.docker_calls() == []


def test_new_commit_is_deployed(world):
    new = world.commit("app.txt", "v2\n", "v2")
    r = world.run()
    assert r.returncode == 0, r.stdout + r.stderr
    assert world.head() == new
    assert any("compose up -d --build" in c for c in world.docker_calls())
    assert (world.state / "deployed").read_text().strip() == new
    assert "배포 완료" in r.stdout


def test_manual_edit_on_server_blocks_deploy(world):
    before = world.head()
    world.commit("app.txt", "v2\n", "v2")
    (world.server / "app.txt").write_text("hand edit\n")        # 서버에서 손으로 고침 = 어긋남
    r = world.run()
    assert r.returncode == 2
    assert world.head() == before and world.docker_calls() == []
    assert (world.server / "app.txt").read_text() == "hand edit\n"   # 덮어쓰지 않음
    assert "app.txt" in r.stdout


def test_db_change_needs_manual_apply(world):
    before = world.head()
    new = world.commit("db/02.sql", "-- new table\n", "db")
    r = world.run()
    assert r.returncode == 5 and world.head() == before and world.docker_calls() == []
    assert "db/02.sql" in r.stdout
    r = world.run(ALLOW_DB_CHANGE="1")                           # apply_*.sh를 손으로 돌린 뒤
    assert r.returncode == 0 and world.head() == new


def test_failed_health_rolls_back(world):
    before = world.head()
    bad = world.commit("app.txt", "broken\n", "broken")
    (world.stub / "bad").write_text(bad)
    r = world.run()
    assert r.returncode == 6
    assert world.head() == before
    ups = [c for c in world.docker_calls() if "compose up" in c]
    assert len(ups) == 2                                         # 새 버전 시도 + 되돌린 버전
    assert "되돌림 완료" in r.stdout


def test_stopped_containers_are_started_again(world):
    (world.stub / "down").write_text("")                         # 서버 재부팅 뒤 컨테이너가 꺼진 상태
    r = world.run()
    assert r.returncode == 0, r.stdout + r.stderr
    assert any("compose up -d" in c for c in world.docker_calls())
    assert "다시 띄움" in r.stdout


def test_env_example_change_warns(world):
    world.commit(".env.example", "NEW_KEY=x\n", "env")
    r = world.run()
    assert r.returncode == 0 and ".env" in r.stdout and "경고" in r.stdout


def test_second_run_waits_for_lock(world):
    world.state.mkdir(parents=True, exist_ok=True)
    holder = subprocess.Popen(["flock", str(world.state / "lock"), "sleep", "3"])
    try:
        import time; time.sleep(0.3)
        world.commit("app.txt", "v2\n", "v2")
        before = world.head()
        r = world.run()
        assert r.returncode == 0 and "이미 실행 중" in r.stdout and world.head() == before
    finally:
        holder.wait()


def test_failed_commit_is_not_retried_until_new_commit(world):
    before = world.head()
    bad = world.commit("app.txt", "broken\n", "broken")
    (world.stub / "bad").write_text(bad)
    assert world.run().returncode == 6
    n = len(world.docker_calls())
    r = world.run()                                              # 3분 뒤 타이머가 또 돌아도
    assert r.returncode == 0 and "실패했던 커밋" in r.stdout
    assert world.head() == before and len(world.docker_calls()) == n   # 다시 빌드하지 않음
    fixed = world.commit("app.txt", "v3\n", "fix")               # 고친 커밋이 오면 다시 배포
    r = world.run()
    assert r.returncode == 0 and world.head() == fixed
