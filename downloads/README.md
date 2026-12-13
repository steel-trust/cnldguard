# downloads/ — Android 설치 파일 자리 (git 밖)

web 컨테이너가 읽기 전용으로 붙여 `/downloads/`로 내보내는 폴더입니다(`docker-compose.yml`). APK는 git에 올리지 않습니다.

- `coldguard.apk`: 서명된 릴리스 APK. 내려받기 페이지(`/app/`)와 짧은 주소(`/apk`)가 이 이름을 가리킵니다.
- 파일만 바꾸면 바로 반영됩니다 (재시작 필요 없음).
- 새 버전은 `web/android/app/build.gradle`의 `versionCode`를 1 올리고 **같은 서명 키**로 빌드합니다.
- 빌드: `cd web && npm run mobile:release` → `web/android/app/build/outputs/apk/release/app-release.apk`를 이 폴더에 `coldguard.apk`로 복사

서버에 올리는 방법과 서버 주소는 저장소에 두지 않습니다.
