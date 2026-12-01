import React,{useEffect,useRef,useState} from 'react';
import {Capacitor,registerPlugin} from '@capacitor/core';
import {apiFetch} from './authClient.js';
const native=Capacitor.getPlatform()==='android';
const Push=registerPlugin('PushNotifications');
export function usePushRoute(user,onAlerts){
 const pending=useRef(false), current=useRef({user,onAlerts});current.current={user,onAlerts};
 useEffect(()=>{if(!native)return;let closed=false,h;
  Push.addListener('pushNotificationActionPerformed',a=>{if(a.notification?.data?.route!=='alerts')return;pending.current=true;if(current.current.user){pending.current=false;current.current.onAlerts();}}).then(x=>{if(closed)x.remove();else h=x;}).catch(()=>{});
  return()=>{closed=true;h?.remove()};},[]);
 useEffect(()=>{if(user&&pending.current){pending.current=false;onAlerts();}},[user]);
}
export default function PushSettings({user}){
 const [status,S]=useState(null),[message,M]=useState(''),[busy,B]=useState(false);
 const handles=useRef([]),live=useRef(true),timer=useRef(null);
 async function refresh(){const r=await apiFetch('/api/push/status');if(!r.ok)throw Error('푸시 상태 조회 실패');const d=await r.json();if(live.current)S(d);}
 function clear(){clearTimeout(timer.current);handles.current.splice(0).forEach(h=>h.remove().catch(()=>{}));}
 useEffect(()=>{live.current=true;refresh().catch(()=>M('푸시 상태 조회 실패'));return()=>{live.current=false;clear()}},[user.username]);
 async function enable(){B(true);M('');clear();try{
  if(!native||!Capacitor.isPluginAvailable('PushNotifications'))throw Error('Android 푸시 플러그인 설치 및 앱 재빌드가 필요합니다.');
  const state=await Push.requestPermissions();if(state.receive!=='granted')throw Error('Android 알림 권한을 허용하세요.');
  await Push.createChannel({id:'steeltrust_alarms',name:'SteelTrust 경보',description:'작업롤 경보 및 모의 테스트',importance:4,vibration:true,visibility:0});
  handles.current.push(await Push.addListener('registration',async token=>{try{if(!live.current)return;const r=await apiFetch('/api/push/register',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token:token.value})});if(!r.ok)throw Error('서버 등록 실패 · Firebase 설정 확인');await refresh();M('등록 완료 · 실제 알림은 TEST 경보로 확인하세요.');}catch(e){M(e.message)}finally{B(false);clear()}}));
  handles.current.push(await Push.addListener('registrationError',()=>{M('Firebase 기기 등록 실패');B(false);clear()}));
  timer.current=setTimeout(()=>{M('등록 응답 없음 · Firebase 설정 확인');B(false);clear()},20000);
  await Push.register();
 }catch(e){M(e.message);B(false);clear()}}
 async function disable(){B(true);try{const r=await apiFetch('/api/push/disable',{method:'POST'});if(!r.ok)throw Error('해제 실패');await refresh();M('이 로그인 세션의 푸시 등록을 해제했습니다.');}catch(e){M(e.message)}finally{B(false)}}
 return <section className="panel cg-block"><span className="eyebrow">MOBILE · PUSH</span><h2>모바일 백그라운드 경보</h2><p className="cg-muted">{!native?'Android 앱에서 기기를 등록할 수 있습니다.':!status?.configured?'서버 Firebase 설정 필요':'Firebase 발송 모듈 활성화 · 실제 수신 확인 필요'} · 현재 세션 등록 {status?.registered??'—'}개</p><div className="ops-actions"><button className="btn primary" disabled={!native||!status?.configured||busy} onClick={enable}>이 기기 알림 등록</button><button className="btn ghost" disabled={!status?.registered||busy} onClick={disable}>알림 등록 해제</button></div><p role="status">{message}</p><p className="cg-muted">로그아웃·세션 만료 시 신규 발송 대상에서 제외됩니다. 운영체제 알림 설정과 인터넷 연결에 따라 수신이 제한될 수 있습니다.</p></section>
}
