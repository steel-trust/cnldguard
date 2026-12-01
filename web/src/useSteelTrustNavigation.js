import {useState,useEffect,useRef,useCallback} from 'react';
import {HOME,readRoute,normalizeRoute,writeRoute,sameRoute,initialRoute} from './navigationHistory.mjs';

function storedTab(){try{return sessionStorage.getItem('steeltrust_active_tab');}catch{return null;}}

export default function useSteelTrustNavigation(user,authChecking){
  const [route,setRoute]=useState(()=>initialRoute(window.location.hash,storedTab()));
  const account=useRef(user);account.current=user;
  const publish=useCallback(r=>setRoute(old=>sameRoute(old,r)?old:r),[]);
  const sync=useCallback(()=>{
    const u=account.current;
    const next=initialRoute(window.location.hash,storedTab(),u?u.isAdmin===true:true);
    if(u)writeRoute(window,next,true);
    publish(next);
  },[publish]);
  useEffect(()=>{
    window.addEventListener('popstate',sync);window.addEventListener('hashchange',sync);
    return()=>{window.removeEventListener('popstate',sync);window.removeEventListener('hashchange',sync);};
  },[sync]);
  useEffect(()=>{if(user&&!authChecking)sync();},[user,authChecking,sync]);
  const setTab=useCallback(tab=>{
    const u=account.current;if(!u)return;
    const current=initialRoute(window.location.hash,storedTab(),u.isAdmin===true);
    const next=normalizeRoute({tab,operationTab:tab===current.tab?current.operationTab:'quality'},u.isAdmin===true);
    if(!sameRoute(current,next))writeRoute(window,next);
    else writeRoute(window,next,true);
    publish(next);
  },[publish]);
  const setOperationTab=useCallback(operationTab=>{
    const u=account.current;if(!u)return;
    const current=initialRoute(window.location.hash,storedTab(),u.isAdmin===true);
    if(current.tab!=='operations')return;
    const next=normalizeRoute({tab:'operations',operationTab},u.isAdmin===true);
    if(!sameRoute(current,next))writeRoute(window,next);
    publish(next);
  },[publish]);
  const resetNavigation=useCallback(()=>{try{sessionStorage.removeItem('steeltrust_active_tab');}catch{}writeRoute(window,HOME,true);publish(HOME);},[publish]);
  const safe=normalizeRoute(route,user?user.isAdmin===true:true);
  return {...safe,setTab,setOperationTab,resetNavigation};
}
