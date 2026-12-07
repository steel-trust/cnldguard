// 경보음 Hook
//  - active(울려야 할 새 경보가 있음)가 true가 되면: 팝업 알림음 1회 → 경보음 반복
//  - 설정(켜기·음량)은 계정별로 localStorage('cg-alarm-sound:<아이디>')에 저장
//  - 브라우저는 사용자가 화면을 누르기 전에는 소리 자동 재생을 막는다.
//    그래서 로그인 버튼을 누르는 순간(unlock) 소리 없이 한 번 재생해 '재생 권한'을 미리 얻어 둔다.
//    그래도 막히면 blocked=true → 화면에 '경보음 재생 허용' 버튼을 보여 준다.
//
// [token] 재생을 시작할 때마다 번호를 올린다. 늦게 끝난 이전 재생의 콜백이
//         현재 재생을 멈추거나 상태를 덮어쓰지 않도록, 번호가 같을 때만 반영한다.
// [mode]  지금 무엇을 재생 중인지: idle / alarm(경보 반복) / preview(미리 듣기) / unlock(권한 얻기)
import { useEffect, useRef, useState } from 'react';

const readSettings = name => {
  try {
    const s = JSON.parse(localStorage.getItem(`cg-alarm-sound:${name}`) || '{}');
    return {enabled: s.enabled !== false, volume: Number.isFinite(s.volume) ? Math.max(0, Math.min(100, s.volume)) : 70};
  } catch { return {enabled: true, volume: 70}; }
};

export function useAlarmSound(user, active) {
  const [settings, setSettings] = useState({enabled: true, volume: 70});
  const [blocked, setBlocked] = useState(false);       // 브라우저가 자동 재생을 막았는지
  const [previewing, setPreviewing] = useState(false);
  const audio = useRef(null), notifyAudio = useRef(null), timer = useRef(null), mode = useRef('idle'), token = useRef(0);
  // account: 설정을 저장할 계정 / latest: 콜백 안에서 읽을 최신 값 (state는 콜백 안에서 옛 값일 수 있음)
  const account = useRef(null), latest = useRef({active: false, enabled: true, volume: 70});
  latest.current = {active, ...settings};

  // 오디오 객체는 처음 필요할 때 한 번만 만든다
  const getAudio = () => {
    if (!audio.current) { audio.current = new Audio(`${import.meta.env.BASE_URL}sounds/alarm.mp3`); audio.current.preload = 'auto'; }
    return audio.current;
  };
  // 새 불량 감지 시 먼저 한 번 울리는 팝업 알림음 (끝나면 경보음 반복으로 이어짐)
  const getNotify = () => {
    if (!notifyAudio.current) { notifyAudio.current = new Audio(`${import.meta.env.BASE_URL}sounds/notify.mp3`); notifyAudio.current.preload = 'auto'; }
    return notifyAudio.current;
  };

  // 모든 소리 정지 + 진행 중인 재생 콜백 무효화(token++)
  const stop = () => {
    token.current++; clearTimeout(timer.current); mode.current = 'idle';
    for (const el of [audio.current, notifyAudio.current]) {
      if (!el) continue;
      el.pause(); el.onended = null;
      try { el.currentTime = 0; } catch { /* 아직 로드 전이면 무시 */ }
      el.muted = false;
    }
    setPreviewing(false);
  };

  // kind: 'alarm'(팝업음 → 경보음 반복) / 'preview'(경보음 5초)
  const play = (kind, volume = latest.current.volume) => {
    stop();
    const a = getAudio(), id = token.current;
    mode.current = kind;
    a.volume = volume / 100; a.muted = false; a.loop = kind === 'alarm';
    if (kind === 'preview') setPreviewing(true);
    const fail = () => { if (token.current === id) { stop(); setBlocked(true); } };
    if (kind === 'alarm') {
      // 팝업 알림음 1회 → 끝나면 경보음 반복. 팝업음 파일이 없거나 재생 실패하면 바로 경보음.
      const n = getNotify(); n.volume = volume / 100; n.muted = false; n.loop = false;
      const startLoop = () => {
        if (token.current !== id) return;
        n.onended = null;
        Promise.resolve(a.play()).then(() => { if (token.current === id) setBlocked(false); }).catch(fail);
      };
      n.onended = startLoop;
      Promise.resolve(n.play()).then(() => { if (token.current === id) setBlocked(false); }).catch(err => {
        if (err && err.name === 'NotAllowedError') fail();   // 자동 재생 차단
        else startLoop();                                     // 파일 문제 등 → 경보음으로 바로
      });
      return;
    }
    Promise.resolve(a.play()).then(() => {
      if (token.current !== id) return;
      setBlocked(false);
      if (kind === 'preview') timer.current = setTimeout(stop, 5000);
    }).catch(() => { if (token.current === id) { stop(); setBlocked(true); } });
  };

  // 사용자 동작(로그인·화면 클릭) 안에서 불러 재생 권한을 얻는다. 계정이 바뀌면 그 계정 설정을 읽는다.
  const unlock = name => {
    // Invoked directly by login or explicit user gesture, not a background effect.
    if (account.current !== name) { account.current = name; const saved = readSettings(name); latest.current = {active: false, ...saved}; setSettings(saved); }
    if (!latest.current.enabled) { setBlocked(false); return; }
    if (latest.current.active) { play('alarm'); return; }   // 이미 울려야 할 경보가 있으면 바로 재생
    // 소리 없이(muted) 한 번 재생 → 성공하면 이후 자동 재생이 허용됨
    stop();
    const a = getAudio(), n = getNotify(), id = token.current;
    mode.current = 'unlock'; a.muted = true; a.loop = false; n.muted = true;
    Promise.resolve(n.play()).catch(() => {});
    Promise.resolve(a.play()).then(() => {
      if (token.current !== id) return;
      stop(); setBlocked(false);
      if (latest.current.active && latest.current.enabled) play('alarm');
    }).catch(() => { if (token.current === id) { stop(); setBlocked(true); } });
  };

  // 설정 변경 → 저장. 끄면 즉시 정지, 다시 켜면 권한부터 확인
  const update = patch => {
    const next = {...settings, ...patch};
    latest.current = {active, ...next}; setSettings(next);
    try { if (account.current) localStorage.setItem(`cg-alarm-sound:${account.current}`, JSON.stringify(next)); } catch { /* 저장 실패 무시 */ }
    if (!next.enabled) { stop(); setBlocked(false); }
    else if (patch.enabled === true) { unlock(account.current); }
  };

  // active가 켜지면 경보 시작, 꺼지면(모두 확인·소리 끄기) 경보만 정지 (미리 듣기는 유지)
  useEffect(() => {
    if (!user || !settings.enabled) { stop(); return; }
    if (active) { if (mode.current !== 'alarm' && mode.current !== 'unlock') play('alarm'); }
    else if (mode.current === 'alarm') stop();
  }, [user, active, settings.enabled]);
  // 음량은 재생 중에도 바로 반영
  useEffect(() => { for (const el of [audio.current, notifyAudio.current]) if (el) el.volume = settings.volume / 100; }, [settings.volume]);
  // 화면을 떠나면 소리 정지
  useEffect(() => () => { clearTimeout(timer.current); token.current++; audio.current?.pause(); notifyAudio.current?.pause(); }, []);

  return {
    ...settings, blocked, previewing, unlock, stop,
    setEnabled: v => update({enabled: v}),
    setVolume: v => update({volume: v}),
    // 미리 듣기: 경보가 울리는 중에는 무시, 다시 누르면 멈춤
    preview: () => { if (!settings.enabled || active) return; if (mode.current === 'preview') stop(); else play('preview'); },
  };
}
