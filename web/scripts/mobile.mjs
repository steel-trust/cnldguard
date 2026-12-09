#!/usr/bin/env node
// 모바일(Capacitor Android) 도우미 — web/ 폴더에서 실행 (자세한 순서는 web/MOBILE.md)
//
//   npm run mobile:url -- http://100.x.x.x:5173   앱이 바라볼 주소 지정 + cap sync
//   npm run mobile:usb                            USB 모드 (http://localhost:5173, adb reverse 필요)
//   npm run mobile:show                           현재 앱(android)에 들어간 주소 확인
//   npm run mobile:apk                            디버그 APK 빌드
//   npm run mobile:release                        서명된 릴리스 APK 빌드 (android/keystore.properties 필요)
//
// capacitor.config.json(git 에 올라가는 파일)은 바꾸지 않는다.
// 주소는 android/ 안의 앱 설정에만 들어가므로 개인 IP 가 커밋되지 않는다.
// 주의: 이후에 `npx cap sync` 를 직접 실행하면 주소가 localhost 로 돌아간다 → mobile:url 을 다시 실행.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const root = process.cwd();
const configPath = resolve(root, 'capacitor.config.json');
const appConfigPath = resolve(root, 'android/app/src/main/assets/capacitor.config.json');
const [cmd, arg] = process.argv.slice(2);

const fail = msg => { console.error(`\n[오류] ${msg}\n`); process.exit(1); };
const run = (line, cwd = root) => {
  const r = spawnSync(line, { cwd, stdio: 'inherit', shell: true });
  if (r.status !== 0) fail(`${line} 실행 실패 (위 로그 확인)`);
};

if (!existsSync(configPath)) fail('web 폴더(capacitor.config.json 이 있는 곳)에서 실행하세요.');

function syncWithUrl(url) {
  let u;
  try { u = new URL(url); } catch { fail(`주소 형식이 올바르지 않습니다: ${url}  (예: http://100.101.102.103:5173)`); }
  if (!['http:', 'https:'].includes(u.protocol)) fail('http:// 또는 https:// 주소만 사용할 수 있습니다.');
  if (!existsSync(resolve(root, 'android'))) fail('android 폴더가 없습니다. 먼저 `npx cap add android` 를 실행하세요 (web/MOBILE.md 1단계).');

  const original = readFileSync(configPath, 'utf8');
  const config = JSON.parse(original);
  config.server = { ...(config.server || {}), url: u.origin, cleartext: u.protocol === 'http:' };
  try {
    writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n', 'utf8');
    console.log(`[...] npx cap sync android  (앱 주소: ${u.origin})`);
    run('npx cap sync android');
  } finally {
    writeFileSync(configPath, original, 'utf8'); // git 에 올라가는 원본은 그대로 되돌림
  }
  console.log(`\n[OK] 앱 접속 주소 → ${u.origin}`);
  console.log('다음: Android Studio ▶ Run 또는 `npm run mobile:apk` 로 다시 설치하세요.\n');
}

switch (cmd) {
  case 'url':
    if (!arg) fail('주소를 함께 입력하세요. 예) npm run mobile:url -- http://100.101.102.103:5173');
    syncWithUrl(arg);
    break;
  case 'usb':
    syncWithUrl('http://localhost:5173');
    console.log('USB 모드: 휴대폰 연결 후 `npm run mobile:forward` (adb reverse tcp:5173 tcp:5173) 를 실행하세요.\n');
    break;
  case 'show': {
    if (!existsSync(appConfigPath)) fail('앱 설정이 없습니다. `npm run mobile:url -- <주소>` 를 먼저 실행하세요.');
    const c = JSON.parse(readFileSync(appConfigPath, 'utf8'));
    console.log('\n현재 앱 접속 주소:', c.server?.url || '(없음: dist 번들 모드)');
    console.log('http 허용(cleartext):', Boolean(c.server?.cleartext), '\n');
    break;
  }
  case 'apk': {
    const gradlew = process.platform === 'win32' ? 'gradlew.bat' : './gradlew';
    const r = spawnSync(`${gradlew} assembleDebug`, { cwd: resolve(root, 'android'), stdio: 'inherit', shell: true });
    if (r.status !== 0) {
      fail('APK 빌드 실패. JAVA_HOME 오류라면 JDK 21 을 지정하세요 (web/MOBILE.md "자주 나는 오류").');
    }
    console.log('\n[OK] APK: android/app/build/outputs/apk/debug/app-debug.apk');
    console.log('설치: adb install -r android/app/build/outputs/apk/debug/app-debug.apk\n');
    break;
  }
  case 'release': {
    if (!existsSync(resolve(root, 'android/keystore.properties'))) {
      fail('android/keystore.properties 가 없습니다. android/keystore.properties.example 을 복사해 서명 정보를 채우세요.');
    }
    const c = existsSync(appConfigPath) ? JSON.parse(readFileSync(appConfigPath, 'utf8')) : {};
    const url = c.server?.url || '';
    if (!url.startsWith('https://')) {
      fail(`앱 주소가 https 가 아닙니다 (현재: ${url || '없음'}). 먼저 npm run mobile:url -- https://<도메인> 을 실행하세요.`);
    }
    const gradlew = process.platform === 'win32' ? 'gradlew.bat' : './gradlew';
    const r = spawnSync(`${gradlew} assembleRelease`, { cwd: resolve(root, 'android'), stdio: 'inherit', shell: true });
    if (r.status !== 0) fail('릴리스 빌드 실패 (위 로그 확인). 서명 비밀번호·storeFile 경로를 확인하세요.');
    console.log(`\n[OK] 릴리스 APK (앱 주소: ${url}): android/app/build/outputs/apk/release/app-release.apk`);
    console.log('설치: adb install -r android/app/build/outputs/apk/release/app-release.apk');
    console.log('배포 전 android/app/build.gradle 의 versionCode 를 올렸는지 확인하세요.\n');
    break;
  }
  default:
    console.log('사용법: node scripts/mobile.mjs <url <주소> | usb | show | apk | release>');
    process.exit(cmd ? 1 : 0);
}
