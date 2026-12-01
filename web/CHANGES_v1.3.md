# ColdGuard Ai v1.3 프론트엔드 변경 사항

## 교체할 파일
- `src/MvpDashboard.jsx`
- `src/coldguard.css`
- `index.html` (파비콘 추가)
- `public/steeltrust_mark.png` (새 파일: steeltrust_l2.png 에서 S 심볼만 잘라낸 투명 PNG, 라이트 모드용)
- `public/steeltrust_mark_dark.png` (새 파일: 같은 심볼을 밝게 보정한 투명 PNG, 다크 모드용)

`public/steeltrust_l2.png` 는 기존 파일을 그대로 사용합니다 (카메라 대기 화면, 심볼 로드 실패 시 대체 이미지).

## 로그인 유지 문제 — vite.config.js 에 한 줄 추가 필요
로그인 정보는 백엔드 세션 쿠키에 저장되므로 Vite 개발 서버를 재시작해도 남아 있습니다.
`npm run dev` 를 새로 실행할 때마다 다시 로그인하게 하려면 vite.config.js 에 `define` 을 추가하세요.

```js
export default defineConfig({
  // ...기존 plugins, server.proxy 설정은 그대로
  define: {
    __CG_BOOT_ID__: JSON.stringify(Date.now().toString(36)),
  },
});
```

- 개발 서버를 시작할 때마다 값이 바뀌므로 이전 세션은 자동으로 로그아웃됩니다.
- 배포 빌드에서는 빌드할 때마다 바뀌므로 새 버전을 배포하면 모두 한 번 다시 로그인합니다.
- `define` 을 추가하지 않으면 이전과 동일하게 동작합니다 (오류 없음).

## 3D 모델 크기
`src/coldguard.css` 의 `.cg-scene-zoom { --cg-scene-zoom: 1.32; }` 값으로 조절합니다 (1 = 원래 크기).
