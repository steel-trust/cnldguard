import { useEffect, useRef, useState } from 'react';

const readSettings = name => {
  try {
    const s = JSON.parse(localStorage.getItem(`cg-alarm-sound:${name}`) || '{}');
    return {enabled:s.enabled !== false, volume:Number.isFinite(s.volume)?Math.max(0,Math.min(100,s.volume)):70};
  } catch { return {enabled:true,volume:70}; }
};
export function useAlarmSound(user, active) {
  const [settings,setSettings]=useState({enabled:true,volume:70});
  const [blocked,setBlocked]=useState(false);
  const [previewing,setPreviewing]=useState(false);
  const audio=useRef(null), notifyAudio=useRef(null), timer=useRef(null), mode=useRef('idle'), token=useRef(0);
  const account=useRef(null), latest=useRef({active:false,enabled:true,volume:70});
  latest.current={active,...settings};
  const getAudio=()=>{
    if(!audio.current){audio.current=new Audio(`${import.meta.env.BASE_URL}sounds/alarm.mp3`);audio.current.preload='auto';}
    return audio.current;
  };
  // 새 불량 감지 시 먼저 한 번 울리는 팝업 알림음 (끝나면 경보음 반복으로 이어짐)
  const getNotify=()=>{
    if(!notifyAudio.current){notifyAudio.current=new Audio(`${import.meta.env.BASE_URL}sounds/notify.mp3`);notifyAudio.current.preload='auto';}
    return notifyAudio.current;
  };
  const stop=()=>{
    token.current++;clearTimeout(timer.current);mode.current='idle';
    for(const el of [audio.current,notifyAudio.current]){if(!el)continue;el.pause();el.onended=null;try{el.currentTime=0;}catch{}el.muted=false;}
    setPreviewing(false);
  };
  const play=(kind, volume=latest.current.volume)=>{
    stop();const a=getAudio(), id=token.current;mode.current=kind;
    a.volume=volume/100;a.muted=false;a.loop=kind==='alarm';
    if(kind==='preview')setPreviewing(true);
    const fail=()=>{if(token.current===id){stop();setBlocked(true);}};
    if(kind==='alarm'){
      // 팝업 알림음 1회 → 끝나면 경보음 반복. 팝업음 파일이 없거나 재생 실패하면 바로 경보음.
      const n=getNotify();n.volume=volume/100;n.muted=false;n.loop=false;
      const startLoop=()=>{if(token.current!==id)return;n.onended=null;Promise.resolve(a.play()).then(()=>{if(token.current===id)setBlocked(false);}).catch(fail);};
      n.onended=startLoop;
      Promise.resolve(n.play()).then(()=>{if(token.current===id)setBlocked(false);}).catch(err=>{
        if(err&&err.name==='NotAllowedError')fail();else startLoop();
      });
      return;
    }
    Promise.resolve(a.play()).then(()=>{
      if(token.current!==id)return;
      setBlocked(false);
      if(kind==='preview')timer.current=setTimeout(stop,5000);
    }).catch(()=>{if(token.current===id){stop();setBlocked(true);}});
  };
  const unlock=name=>{
    // Invoked directly by login or explicit user gesture, not a background effect.
    if(account.current!==name){account.current=name;const saved=readSettings(name);latest.current={active:false,...saved};setSettings(saved);}
    if(!latest.current.enabled){setBlocked(false);return;}
    if(latest.current.active){play('alarm');return;}
    stop();const a=getAudio(), n=getNotify(), id=token.current;mode.current='unlock';a.muted=true;a.loop=false;n.muted=true;
    Promise.resolve(n.play()).catch(()=>{});
    Promise.resolve(a.play()).then(()=>{if(token.current!==id)return;stop();setBlocked(false);if(latest.current.active&&latest.current.enabled)play('alarm');}).catch(()=>{if(token.current===id){stop();setBlocked(true);}});
  };
  const update=patch=>{
    const next={...settings,...patch};latest.current={active,...next};setSettings(next);
    try{if(account.current)localStorage.setItem(`cg-alarm-sound:${account.current}`,JSON.stringify(next));}catch{}
    if(!next.enabled){stop();setBlocked(false);}else if(patch.enabled===true){unlock(account.current);}
  };
  useEffect(()=>{
    if(!user||!settings.enabled){stop();return;}
    // 로그인 직후 재생 권한 확인(unlock)이 끝나지 않았어도 경보가 오면 바로 울린다
    // (모바일 WebView에서는 unlock 확인이 늦게 끝나, 그 사이 들어온 경보가 소리 없이 지나가던 문제)
    if(active){if(mode.current!=='alarm')play('alarm');}
    else if(mode.current==='alarm')stop();
  },[user,active,settings.enabled]);
  useEffect(()=>{for(const el of [audio.current,notifyAudio.current])if(el)el.volume=settings.volume/100;},[settings.volume]);
  useEffect(()=>()=>{clearTimeout(timer.current);token.current++;audio.current?.pause();notifyAudio.current?.pause();},[]);
  return { ...settings,blocked,previewing,unlock,stop,setEnabled:v=>update({enabled:v}),setVolume:v=>update({volume:v}),preview:()=>{if(!settings.enabled||active)return;if(mode.current==='preview')stop();else play('preview');} };
}
