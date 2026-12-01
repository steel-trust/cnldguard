import { defineConfig, loadEnv } from 'vite';

// 개발 서버(npm run dev)가 /api 요청을 넘길 API 주소
// - 기본: 내 PC의 docker compose API (http://127.0.0.1:8000)
// - 다른 PC의 API를 쓰려면 web/.env.local 에  VITE_API_TARGET=http://192.168.10.55:8000  (git에 올리지 않음)
export default defineConfig(({ mode }) => {
    const env = loadEnv(mode, process.cwd(), '');
    const target = env.VITE_API_TARGET || 'http://127.0.0.1:8000';
    return {
        server: {
            host: '0.0.0.0',
            port: 5173,
            proxy: {
                '/api': { target, changeOrigin: true },
                '/cam': { target, changeOrigin: true },
            },
        },
    };
});
