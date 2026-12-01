// PM ColdGuard API: HttpOnly cg_session 쿠키 기반 인증
// 브라우저가 쿠키를 보관하므로 토큰을 sessionStorage나 Authorization 헤더에 저장하지 않습니다.
let expiredHandler = null;
export function setSession(_value, onExpired) { expiredHandler = onExpired || null; }
export function hasStoredSession() { return true; } // HttpOnly 쿠키는 JS에서 직접 읽을 수 없습니다.
export function setSessionExpiryHandler(handler) { expiredHandler = handler || null; }
export async function apiFetch(url, options = {}) {
  const headers = new Headers(options.headers || {});
  const response = await fetch(url, {...options, headers, credentials:'include', cache:'no-store'});
  if (response.status === 401) expiredHandler?.();
  return response;
}
