# downloads — 앱 설치 파일 (서버에만 둔다, git에는 올리지 않음)

`https://cold-guard.kr/downloads/` 로 그대로 나가는 폴더. web 컨테이너가 읽기 전용으로 붙인다 (docker-compose.yml).

- `coldguard.apk` : 서명된 릴리스 APK. 다운로드 페이지(`/app/`)와 짧은 주소(`/apk`)가 이 이름을 가리킨다.
- 파일만 바꾸면 바로 반영된다 (컨테이너 재시작·재빌드 필요 없음).

PC(PowerShell)에서 올리기:

```powershell
scp -i C:\keys\coldguard.pem C:\cnldguard\web\android\app\build\outputs\apk\release\app-release.apk ubuntu@13.210.156.66:~/cnldguard/downloads/coldguard.apk
```

새 버전을 올릴 때는 `web/android/app/build.gradle` 의 versionCode 를 1 올려서 빌드한다 (같은 서명 키 필수).
