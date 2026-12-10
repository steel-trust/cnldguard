import { defineConfig, loadEnv } from 'vite';

// 개발 서버(npm run dev)가 /api 요청을 넘길 API 주소
// - 기본: 내 PC의 docker compose API (http://127.0.0.1:8000)
// - 다른 PC의 API를 쓰려면 web/.env.local 에  VITE_API_TARGET=http://192.168.10.55:8000  (git에 올리지 않음)
//
// 모바일 앱(Capacitor)은 이 개발 서버(5173) 화면을 그대로 띄운다 (web/MOBILE.md 참고).
// 화면과 /api 가 같은 주소로 나가므로 쿠키 로그인이 유지되고 CORS 설정이 필요 없다.
export default defineConfig(({ mode }) => {
    const env = loadEnv(mode, process.cwd(), '');
    const target = env.VITE_API_TARGET || 'http://127.0.0.1:8000';
    // API 가 Set-Cookie 에 Domain 을 붙여도 휴대폰이 접속한 주소 기준으로 저장되도록 제거
    const proxyTo = { target, changeOrigin: true, cookieDomainRewrite: '' };
    return {
        server: {
            host: '0.0.0.0',
            port: 5173,
            // 앱이 5173 포트를 바라보므로 다른 포트로 넘어가지 않게 고정
            strictPort: true,
            // Tailscale 주소(https://xxx.ts.net)로 접속할 때 Vite 의 Host 차단 방지 (IP 접속은 원래 허용)
            allowedHosts: ['localhost', '.ts.net'],
            proxy: {
                // CAM-AI(선형 긁힘 추론)는 별도 컨테이너(8100). '/api' 보다 먼저 와야 한다
                '/api/cam-ai': { target: env.VITE_CAM_AI_TARGET || 'http://127.0.0.1:8100', changeOrigin: true },
                '/api': proxyTo,
                '/cam': proxyTo,
            },
        },
    };
});
