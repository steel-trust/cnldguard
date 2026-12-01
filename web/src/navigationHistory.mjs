// URL-only navigation. No persistent user activity log or server requests.
const PUBLIC = new Set(['dashboard','sensors','historical','alerts','rul','reports','settings','export','rollLifecycle','operations']);
const ADMIN = new Set(['data','health','users']);
const OPERATIONS = new Set(['quality','orders','handover']);
export const HOME = Object.freeze({tab:'dashboard',operationTab:'quality'});
export function normalizeRoute(route, isAdmin=true){
  if (!PUBLIC.has(route?.tab) && !(isAdmin && ADMIN.has(route?.tab))) return {...HOME};
  return {tab:route.tab,operationTab:route.tab==='operations'&&OPERATIONS.has(route.operationTab)?route.operationTab:'quality'};
}
export function readRoute(hash,isAdmin=true){
  const match=/^#st\/([^/]+)(?:\/([^/]+))?$/.exec(hash||'');
  return normalizeRoute(match?{tab:match[1],operationTab:match[2]}:HOME,isAdmin);
}
// On first migration from sessionStorage, restore the last allowed menu only if no URL route exists.
export function initialRoute(hash,storedTab,isAdmin=true){
  return hash ? readRoute(hash,isAdmin) : normalizeRoute({tab:storedTab},isAdmin);
}
export function routeHash(route){
  const r=normalizeRoute(route);
  return '#st/'+r.tab+(r.tab==='operations'?'/'+r.operationTab:'');
}
export function sameRoute(a,b){return a.tab===b.tab&&a.operationTab===b.operationTab;}
export function writeRoute(browser, route, replace=false){
  const hash=routeHash(route);
  if(browser.location.hash===hash)return false;
  // A relative hash preserves path, query, origin and existing history state.
  browser.history[replace?'replaceState':'pushState'](browser.history.state,'',hash);
  return true;
}
