// 모바일(Android 앱, Capacitor) 백그라운드 푸시 알림
//  - usePushRoute   : 푸시 알림을 눌러 앱이 열리면 '경보 및 조치 이력' 탭으로 이동
//  - PushSettings   : 이 기기를 푸시 수신 대상으로 등록·해제하는 설정 카드
// 웹 브라우저에서는 등록 버튼이 꺼진 채 안내만 보인다 (native === false).
// 서버 API: GET /api/push/status · POST /api/push/register · POST /api/push/disable
import React, {useEffect, useRef, useState} from 'react';
import {Capacitor, registerPlugin} from '@capacitor/core';
import {apiFetch} from './authClient.js';

const native = Capacitor.getPlatform() === 'android';   // Android 앱 안에서 실행 중인지
const Push = registerPlugin('PushNotifications');        // Capacitor 푸시 플러그인

/**
 * 푸시 알림(data.route === 'alerts')을 눌러 앱이 열렸을 때 onAlerts()를 부른다.
 * 로그인 전에 눌렸으면 기억해 두었다가(pending) 로그인되는 순간 이동한다.
 */
export function usePushRoute(user, onAlerts) {
  const pending = useRef(false);
  const current = useRef({user, onAlerts});
  current.current = {user, onAlerts};   // 리스너는 한 번만 등록하므로 최신 값은 ref로 읽는다

  useEffect(() => {
    if (!native) return undefined;
    let closed = false, handle;
    Push.addListener('pushNotificationActionPerformed', action => {
      if (action.notification?.data?.route !== 'alerts') return;
      pending.current = true;
      if (current.current.user) {
        pending.current = false;
        current.current.onAlerts();
      }
    })
      .then(h => { if (closed) h.remove(); else handle = h; })   // 등록이 끝나기 전에 화면이 닫혔으면 바로 해제
      .catch(() => {});
    return () => { closed = true; handle?.remove(); };
  }, []);

  // 로그인 직후: 대기 중인 알림 이동이 있으면 실행
  useEffect(() => {
    if (user && pending.current) {
      pending.current = false;
      onAlerts();
    }
  }, [user]);
}

/**
 * 푸시 등록 카드
 * 등록 순서: 알림 권한 요청 → 알림 채널 생성 → 'registration' 리스너 → Push.register()
 *          → Firebase 토큰을 받으면 서버(/api/push/register)에 저장
 * 20초 안에 응답이 없으면 실패로 처리한다.
 */
export default function PushSettings({user}) {
  const [status, setStatus] = useState(null);     // 서버 상태 {configured, registered}
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const handles = useRef([]);    // 등록 중에 붙인 리스너들 (끝나면 모두 해제)
  const live = useRef(true);     // 화면이 아직 떠 있는지 (닫힌 뒤 setState 방지)
  const timer = useRef(null);    // 등록 응답 대기 타이머

  async function refresh() {
    const r = await apiFetch('/api/push/status');
    if (!r.ok) throw Error('푸시 상태 조회 실패');
    const d = await r.json();
    if (live.current) setStatus(d);
  }

  // 대기 타이머와 임시 리스너를 모두 정리
  function clear() {
    clearTimeout(timer.current);
    handles.current.splice(0).forEach(h => h.remove().catch(() => {}));
  }

  useEffect(() => {
    live.current = true;
    refresh().catch(() => setMessage('푸시 상태 조회 실패'));
    return () => { live.current = false; clear(); };
  }, [user.username]);

  async function enable() {
    setBusy(true);
    setMessage('');
    clear();
    try {
      if (!native || !Capacitor.isPluginAvailable('PushNotifications')) throw Error('Android 푸시 플러그인 설치 및 앱 재빌드가 필요합니다.');
      const state = await Push.requestPermissions();
      if (state.receive !== 'granted') throw Error('Android 알림 권한을 허용하세요.');
      // importance 4 = 높음(소리·헤드업 알림), visibility 0 = 잠금 화면에서 내용 숨김
      await Push.createChannel({id: 'steeltrust_alarms', name: 'SteelTrust 경보', description: '작업롤 경보 및 모의 테스트', importance: 4, vibration: true, visibility: 0});

      // Firebase가 기기 토큰을 주면 서버에 등록
      handles.current.push(await Push.addListener('registration', async token => {
        try {
          if (!live.current) return;
          const r = await apiFetch('/api/push/register', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({token: token.value})});
          if (!r.ok) throw Error('서버 등록 실패 · Firebase 설정 확인');
          await refresh();
          setMessage('등록 완료 · 실제 알림은 TEST 경보로 확인하세요.');
        } catch (e) {
          setMessage(e.message);
        } finally {
          setBusy(false);
          clear();
        }
      }));
      handles.current.push(await Push.addListener('registrationError', () => {
        setMessage('Firebase 기기 등록 실패');
        setBusy(false);
        clear();
      }));
      timer.current = setTimeout(() => {
        setMessage('등록 응답 없음 · Firebase 설정 확인');
        setBusy(false);
        clear();
      }, 20000);
      await Push.register();
    } catch (e) {
      setMessage(e.message);
      setBusy(false);
      clear();
    }
  }

  // 이 로그인 세션의 푸시 등록 해제
  async function disable() {
    setBusy(true);
    try {
      const r = await apiFetch('/api/push/disable', {method: 'POST'});
      if (!r.ok) throw Error('해제 실패');
      await refresh();
      setMessage('이 로그인 세션의 푸시 등록을 해제했습니다.');
    } catch (e) {
      setMessage(e.message);
    } finally {
      setBusy(false);
    }
  }

  const summary = !native ? 'Android 앱에서 기기를 등록할 수 있습니다.'
    : !status?.configured ? '서버 Firebase 설정 필요'
    : 'Firebase 발송 모듈 활성화 · 실제 수신 확인 필요';

  return <section className="panel cg-block">
    <span className="eyebrow">MOBILE · PUSH</span>
    <h2>모바일 백그라운드 경보</h2>
    <p className="cg-muted">{summary} · 현재 세션 등록 {status?.registered ?? '—'}개</p>
    <div className="ops-actions">
      <button className="btn primary" disabled={!native || !status?.configured || busy} onClick={enable}>이 기기 알림 등록</button>
      <button className="btn ghost" disabled={!status?.registered || busy} onClick={disable}>알림 등록 해제</button>
    </div>
    <p role="status">{message}</p>
    <p className="cg-muted">로그아웃·세션 만료 시 신규 발송 대상에서 제외됩니다. 운영체제 알림 설정과 인터넷 연결에 따라 수신이 제한될 수 있습니다.</p>
  </section>;
}
