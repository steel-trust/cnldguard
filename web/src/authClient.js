// PM ColdGuard API: HttpOnly cg_session 쿠키 기반 인증
// 브라우저가 쿠키를 보관하므로 토큰을 sessionStorage나 Authorization 헤더에 저장하지 않습니다.
// (현재 화면에서는 PushSettings만 apiFetch를 쓴다. 대시보드 본체는 MvpDashboard의 api() 사용)
let expiredHandler = null;   // 401(세션 만료)을 받았을 때 부를 함수
export function setSession(_value, onExpired) { expiredHandler = onExpired || null; }
export function hasStoredSession() { return true; } // HttpOnly 쿠키는 JS에서 직접 읽을 수 없습니다.
export function setSessionExpiryHandler(handler) { expiredHandler = handler || null; }
// fetch + 쿠키 포함 + 캐시 끔. 응답(Response)을 그대로 돌려주며, 401이면 만료 처리 함수를 부른다
export async function apiFetch(url, options = {}) {
  const headers = new Headers(options.headers || {});
  const response = await fetch(url, {...options, headers, credentials:'include', cache:'no-store'});
  if (response.status === 401) expiredHandler?.();
  return response;
}
