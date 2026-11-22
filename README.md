# even-discord-bridge

**Even Realities G2 안경이나 iPhone Siri에서 말로 물으면, Discord에서 이미 돌고 있는 AI 비서들(OpenClaw 세션)에게 전달하고 그 답을 안경 렌즈에 보여주는(원하면 iPhone으로 읽어 주는) 중계 서비스.** 기본 비서 “Chris”의 채널, TF(과제) 스레드, 비서마다의 전용 채널 가운데 안경에서 고른 곳으로 보내고, 그곳을 맡은 비서가 답한다.

A small relay that lets you talk to existing Discord-based AI assistant sessions from Even Realities G2 smart glasses (or an iPhone Siri Shortcut): speech → text on your own Mac → a dedicated Discord relay bot posts it to the channel or thread picked on the glasses → the reply of the assistant that owns that place is correlated back and shown on the lens, and optionally read aloud on the iPhone.

- 새 AI 세션을 만들지 않는다. Discord 채널·스레드의 **기존 대화 맥락**을 그대로 이어 쓴다.
- **대화 대상을 안경에서 고른다** (0.5~0.7): 기본 채널, TF 스레드(새 TF는 자동으로 목록에 올라옴), 비서 전용 채널(그 비서가 답함). 대상 목록과 응답자는 Mac의 설정 파일에만 있고, 안경에는 별칭과 이름만 간다.
- 음성 인식은 **자기 Mac**(whisper.cpp)에서 한다. 오디오는 저장하지 않는다.
- 외부 공개 포트 없음. iPhone → Mac 접속은 **Tailscale Serve**(tailnet 안에서만)로만 한다.

```
 G2 안경 마이크 ──► Even Hub 앱(WebView, app/) ─┐
                                                 │ HTTPS (Tailscale Serve, tailnet 신원 헤더 + 기기 토큰)
 iPhone Siri 단축어 (받아쓰기) ──────────────────┤
                                                 ▼
                                  중계 서비스 (Node, 127.0.0.1:8787)
                                  ├─ /v1/transcriptions  whisper.cpp (한국어) ─ 오디오 미보관
                                  ├─ /v1/ask             문장 → 기기가 고른 대상에 게시, 답 대기
                                  ├─ /v1/targets         대상 목록·선택 (config/targets.json, TF 스레드 자동 발견)
                                  └─ SQLite: 요청·상태·답 대응·기기·기기별 대상
                                                 │ Discord REST 게시 (전용 중계 봇, 무음, 그 대상의 비서만 멘션)
                                                 ▼          ▲ Gateway MESSAGE_CREATE + 재연결 catch-up
                     Discord 대상 (기본 채널 · TF 스레드 · 비서 전용 채널)
                                  ──► 그 대상의 비서 세션 (Chris 또는 채널 비서) ──► 같은 곳에 답

 답 → 렌즈 표시 + (켜 두면) iPhone 내장 음성으로 읽기 → iPhone 스피커 / 연결된 이어폰  (G2에는 스피커 없음)
```

## 상태

| 단계 | 내용 | 결과 |
|---|---|---|
| P0 | 인증된 요청 → 중계 봇 게시 → 기존 세션의 답 회수 (모의시험 AT-01~15, 실연결 AT-16~22) | PASS |
| P1 경로 S | iPhone Siri 단축어 → `POST /v1/ask` → 답을 Siri가 읽음 | 동작 |
| P1 G2 앱 | 기기 등록 → 안경 마이크 녹음 → Mac 인식 → 확인 후 전송 → 답을 렌즈에 페이지로 표시 | 실기기 왕복 PASS (Even Hub Private build) |
| 답 음성 읽기 | 답을 iPhone(스피커·이어폰)으로 읽기. 0.5부터 켬/끔 없이 답 화면 두 번으로만 ([docs/p1/tts-design.md](docs/p1/tts-design.md)) | 스파이크 PASS(안경 입력·잠금 상태에서 시작, 읽은 뒤 마이크 정상). 0.4.1: 끔 상태 두 번 누르기 읽기 확인, 나머지 인수(자동 읽기·잠금·무음 스위치) 미실시. 이어폰 연결 중 스피커로 나올 수 있음 |
| P1 인수시험 | AT-23(구간 지연)·AT-24(5분 잠금 복귀) 정식 실행 | 미실시 |
| 다중 대상 (앱 0.5) | 안경에서 대상 고르기: 기본 채널, TF 스레드(손으로 넣은 것 + `tf_auto` 자동 목록). 답을 기다리는 동안 전환 막기, 보관·잠긴 TF 알림 ([docs/multi-target.md](docs/multi-target.md)) | 실기기 확인 |
| 지난 답 (앱 0.6) | 이 기기의 최근 질문 10개 목록에서 답 다시 보기 (`GET /v1/ask/recent`, [docs/answer-history.md](docs/answer-history.md)) | 실기기 확인 |
| 비서 채널 응답자 (앱 0.7) | 비서 전용 채널은 그 비서가 답한다. 소유자가 허용한 채널은 조회와 함께 항목 하나씩 정리까지 ([docs/responders.md](docs/responders.md)) | 실기기 확인 |

G2에서 음성 인식과 게시는 각각 1초 안팎, 비서 답은 10초 안팎, 답 → 렌즈는 1초 안이다. 지연의 대부분은 비서가 답을 만드는 시간이다. 자세한 기록: [docs/p1/device-test-plan.md](docs/p1/device-test-plan.md), [docs/test-report.md](docs/test-report.md).

## 보안 모델

- **두 겹의 접근 제어:** Tailscale Serve가 붙이는 tailnet 신원(`Tailscale-User-Login`)이 허용 목록에 있어야 하고, 그 위에 Bearer 토큰이 필요하다. CORS는 보조 수단일 뿐 인증이 아니다.
- **토큰 종류별 범위:** CLI(정해진 템플릿만), 음성(`/v1/ask` 자유 문장만), G2 기기(서버가 인식한 `transcript_id`만 보낼 수 있고 임의 문장은 거절). 기기 토큰은 6자리 코드 페어링(Mac에서 운영자 승인, 5분·1회용)으로만 발급되며 서버에는 SHA-256만 저장한다. `admin revoke-device`로 즉시 폐기.
- **음성 읽기는 휴대폰 안에서:** 답 문장은 이미 휴대폰에 온 것을 iPhone 내장 음성으로 읽는다. 새로 밖으로 나가는 데이터와 서버 변경은 없다.
- **앱에 비밀 없음:** Even Hub 패키지(.ehpk)는 Even 서버에 올라가므로 토큰을 넣지 않는다. 기기 토큰은 페어링 후 Even 앱 저장소에만 있다.
- **비밀은 macOS 키체인에서만** 읽어 환경변수로 넘긴다(`scripts/start-live.sh`). 로그에 토큰·질문 문장·답 본문을 남기지 않는다(글자 수·지연만).
- **Discord 쪽:** 전용 중계 봇은 서버 관리자가 허락한 대상 채널과 멤버로 넣은 TF 스레드에서만 보고 쓴다. 중계 봇이 스스로 권한을 바꾸거나 스레드에 들어가지 않는다. 게시물은 그 대상의 비서 한 명만 멘션할 수 있게 막고(`allowed_mentions`), 무음(`SUPPRESS_NOTIFICATIONS`)으로 올린다. 사용자 계정 토큰은 쓰지 않는다.
- **대상은 별칭으로만:** Discord ID는 Mac의 `config/targets.json`에만 있다. 앱과 API는 별칭·표시 이름만 주고받고, 서버가 모르는 대상이나 기기에 저장된 것과 다른 대상으로는 보내지 않는다(`target_mismatch`).
- **답 대응:** 대상마다 한 번에 한 요청. 비서에게 요청 ID를 마지막 줄에 쓰게 하고, **그 대상의 응답자 봇**·그 채널·요청 ID가 맞는 글만 답으로 받는다. 다른 비서가 끼어든 글은 무시한다. 모호하면 `ambiguous_response`로 남기고 추측하지 않는다.
- **음성 요청의 처리 범위:** 게시문 첫 줄에 범위를 적는다. 기본은 `대화 전용`(실행·발송·설정 변경은 하지 않고 Discord에서 확인받겠다고 답함). 소유자가 허용한 비서 채널만 `처리 허용`이다. 이 경우에도 대상이 하나로 분명할 때만 바꾸고, 바꾼 내용과 되돌리는 말을 답에 적는다. "전부" 같은 범위 변경은 다음 음성의 "진행해"를 받은 뒤에 하고, 외부 발송·설정 변경은 하지 않는다. 비서 쪽에서도 채널 허용 목록과 채널 지침으로 이 형식의 중계 봇 글만 소유자 요청으로 받는다.

## 요구 환경

- macOS (상시 켜진 Mac), Node.js ≥ 24 (개발: v26, TypeScript 타입 제거 실행, `node:sqlite`) — 서버 런타임 의존성 없음
- Tailscale (Mac과 iPhone이 같은 tailnet, Serve + HTTPS 인증서)
- Discord 봇 1개 (Message Content Intent), 대상 채널에 답하는 AI 비서
- G2 경로: `whisper-cli`(whisper.cpp, Homebrew) + `~/.cache/whisper/ggml-small.bin`, Even Realities 앱 + Even Hub 개발자 계정

## 빠른 시작 (모의, Discord 없음)

```sh
npm ci
npm run typecheck && npm test          # 모의시험 (FakeDiscord, FakeTranscriber)
export RELAY_CLIENT_TOKEN="$(openssl rand -hex 24)" RELAY_PRINCIPAL_ID=owner
npm run start:mock                     # 127.0.0.1:8787
npm run client -- send connection_check --wait   # 다른 터미널
```

## 실제 연결 설정

1. **Discord 중계 봇**: [docs/relay-bot-setup.md](docs/relay-bot-setup.md). 비서가 이 봇의 글에 답하도록 비서 쪽 채널 설정에 봇을 추가해야 할 수 있다([docs/config-diff.md](docs/config-diff.md), OpenClaw 예).
2. **서버 설정 파일** (저장소 밖, 직접 만든다):
   ```sh
   cp config/live.env.example config/live.env     # guild·채널·중계 봇·비서 봇 ID, (선택) RELAY_OWNER_TITLE = 게시문에서 부를 호칭
   security add-generic-password -a "$USER" -s even-relay-discord-bot-token -w   # 봇 토큰
   security add-generic-password -a "$USER" -s even-relay-voice-token -w "$(openssl rand -hex 24)"
   ```
3. **대화 대상** (선택, 0.5+): `cp config/targets.example.json config/targets.json` 후 자기 ID로 채운다. 없으면 `live.env`의 채널 하나(기본 채널)만 쓴다.
   - `targets`: 채널·TF 스레드 대상(별칭·안경 표시 이름·Discord ID). `default`는 저장된 선택이 없는 기기의 시작 대상
   - `tf_auto`: TF 부모 채널을 적어 두면, 중계 봇이 멤버인 그 아래 활성 TF 스레드를 자동으로 목록에 올린다(시작·재연결·5분마다·안경이 목록을 열 때). 새 TF는 재시작 없이 들어온다
   - `responders`: 비서 전용 채널의 응답자(이름·봇 ID·`voice_actions`: `confirm` 대화 전용 / `allowed` 처리 허용). 기본 대상과 TF 스레드는 늘 기본 비서
   - 파일을 바꾸면 재시작(`scripts/relay-service.sh restart`)해야 반영된다. 시작할 때 형식을 검사하고, 문제가 있으면 서버가 시작하지 않고 이유를 알린다. 비서 쪽 설정 예: [docs/responders.md](docs/responders.md)
4. **Tailscale Serve**: `tailscale serve --bg --https=8443 http://127.0.0.1:8787` — [docs/access-tailscale-serve.md](docs/access-tailscale-serve.md)
5. **상시 실행** (사용자 LaunchAgent, 로그인 시 시작·비정상 종료 시 재시작):
   ```sh
   scripts/relay-service.sh install      # start | stop | restart | status
   ```
   로그: `data/relay-live.log` (JSON 줄, 비밀·본문 없음)
6. **Siri 단축어** (선택): [docs/p1/siri-shortcut.md](docs/p1/siri-shortcut.md)

## G2 앱 (`app/`)

```sh
cd app && npm ci
cp app.json.example app.json                       # network whitelist에 자기 relay 주소
echo 'VITE_RELAY_ORIGIN=https://<mac>.<tailnet>.ts.net:8443' > .env.local
```

- **개발**: `scripts/app-dev.sh start` → `scripts/app-dev.sh qr [index.html|spike.html|tts-spike.html]` → Even 앱 Even Hub에서 QR 스캔 (Mac의 tailnet IP로만 서빙). `start`는 tts-spike의 비교용 음성 파일도 `say`로 만든다
- **설치형**: `npm run pack` → `app/build/g2-chris.ehpk` → `npx evenhub login`(한 번) → `npx evenhub create …`(처음) / `npx evenhub upload … -m "…"`(이후) → Even 앱 Me → Apps → Private builds → Install
- 설치형 앱의 WebView origin은 `http://127.0.0.1:<실행마다 바뀌는 포트>`라서, relay는 이 루프백 origin만 포트 와일드카드로 허용한다(`data/allowed-origins.txt`에 `http://127.0.0.1:*`).
- **첫 실행**: 렌즈에 6자리 번호 → Mac에서 `npm run admin -- pair <번호>` (5분 안)
- **사용**: 누르기 → “● 듣는 중”에 말하기 → 누르기 → “보낼까요?”(보낼 대상 표시)에서 누르기(전송)/두 번(취소) → 답은 위·아래로 쓸어 페이지 넘김
- **대화 대상 (0.5, 중계 서버 다중 대상 버전 필요)**: 첫 화면 제목에 지금 대상(예: `Chris · 예시 TF · TF-2099-001`). 아래로 쓸기 = 대상 목록 → 위·아래로 고르기 → 누르기 선택 / 두 번 취소. ✓ 지금 대상, ✕ 쓸 수 없음(보관·잠김 등, 커서를 올리면 이유). 대상은 기기별로 중계 서버에 저장된다. 보내기 직전에 대상이 바뀌었으면 보내지 않고 “보낼까요?” 화면을 새 대상으로 다시 보여 준다. 이전 중계 서버에서는 목록 없이 Chris 기본만 쓴다([docs/multi-target.md](docs/multi-target.md)).
- **비서 채널 (0.7, 중계 서버 응답자 버전 필요)**: 대상 목록에 비서 전용 채널(예: `Dana 일정`)이 있으면 그 비서가 답한다. 화면의 이름도 그 비서로 바뀐다(`Dana 답`). 조회와 함께 상태 변경도 허용한 비서는 항목 하나가 분명할 때만 바꾸고, "전부" 같은 범위 변경은 다음 음성의 "진행해"를 받고 한다([docs/responders.md](docs/responders.md)).
- **지난 답 (0.6, 중계 서버 지난 답 목록 버전 필요)**: 첫 화면에서 위로 쓸기 = 이 기기의 최근 질문 10개(최신이 위). 줄마다 시각과 질문 앞부분, 커서 줄 아래에 보낸 곳과 답 상태(늦은 답·답 없음·기다리는 중). 위·아래로 고르기 → 누르기 = 그 답 보기 → 답 화면에서 누르기 = 목록으로, 목록에서 두 번 = 닫기. 질문 문장은 중계 서버 보관 기간이 지나면 “(질문 보관 기간 지남)”으로 나온다. 이전 중계 서버에서는 바로 전 답만 보인다.
- **음성 읽기**: 0.5부터 켬/끔 설정은 없다. 답 화면에서 두 번 = iPhone 음성(`speechSynthesis`)으로 처음부터 읽기/멈춤, 누르기 = 닫기(읽기도 멈춤). 새 답도 자동으로 읽지 않는다. G2에는 스피커가 없어 소리는 iPhone 스피커나 연결된 이어폰으로 나오고, 경로는 iOS·Even 앱이 정한다.
  - 휴대폰 화면 **“오디오 playback 고정”**(기본 끔): 읽는 동안만 Web Audio Session을 `playback`으로 요청한다. 이어폰 연결 중 스피커로 나올 때 시험용이며, 다른 앱 음악이 멈출 수 있다. 읽을 때마다 휴대폰 로그에 녹음 끝 후 경과·오디오 상태를 남긴다([docs/p1/tts-design.md §9](docs/p1/tts-design.md)).

## API 요약

```
POST /v1/requests            CLI 토큰. 정해진 템플릿만 (P0)
GET  /v1/requests/{id}
POST /v1/ask                 음성 토큰 {"text"} | 기기 토큰 {"transcript_id", target?}(기기의 현재 대상으로); Idempotency-Key; wait_seconds ≤ 25
GET  /v1/ask/{id}?wait=25    대기형 조회
GET  /v1/ask/recent?limit=10 이 주체(기기)의 최근 질문 ≤ 10개, 최신 먼저: 질문 문장·보낸 곳·상태(답 본문 없음)
GET  /v1/targets             기기: {current, targets:[{alias,label,kind,tf_id,responder,available,reason}]} (Discord ID 없음)
POST /v1/targets/select      기기: {target} → 409 switch_blocked_pending(답 기다리는 중) | target_unavailable, 404 target_not_found
POST /v1/ask/{id}/displayed  기기: 첫 페이지가 렌즈에 그려진 시각(지연 기록)
POST /v1/transcriptions      기기: PCM s16le 16 kHz mono, 0.3–30 s → {transcript_id, text, no_speech, max_rms}
POST /v1/pairing/start       tailnet 신원만 → {pairing_id, code, claim_secret}
POST /v1/pairing/claim       202 대기 | 200 {device_token} 1회
GET  /healthz                {ready, connected}
```

## 운영 도구

```sh
npm run admin -- list | show <request_id>          # 요청 메타데이터·타임라인 (본문 없음)
npm run admin -- pair <code> | devices | revoke-device <id>
npm run admin -- rms [n]                           # 최근 녹음 소리 크기와 추천 무음 기준
npm run admin -- set-rms <n>                       # 무음 기준 저장 + relay 재시작
npm run admin -- resolve-failed <id> | confirm-posted <id> <message_id> | purge
```
실행·중지·복구·롤백: [OPERATIONS.md](OPERATIONS.md)

## 구성

| 경로 | 내용 |
|---|---|
| `src/api/` | HTTP API, 인증(토큰 범위·tailnet 신원·기기), CORS |
| `src/store/` | SQLite 스키마·마이그레이션, idempotency, 채널당 1건 잠금, 보존 기간 정리 |
| `src/discord/` | 어댑터 인터페이스, `real.ts`(REST + Gateway), `fake.ts`(장애 주입·모의 비서) |
| `src/service.ts`, `src/correlation.ts` | 상태 전이, 대상별 응답자 답 대응, timeout, 재시작 복구, catch-up |
| `src/targets.ts` | 대상 목록 파일 검사(채널·스레드·`tf_auto`·`responders`), TF 스레드 자동 발견, 기기에 주는 대상 보기 |
| `src/voice.ts`, `src/stt.ts`, `src/devices.ts`, `src/calibrate.ts` | 음성 문장 정리, whisper.cpp, 기기 페어링, 무음 기준 보정 |
| `src/cli.ts`, `src/admin.ts` | 시험 클라이언트, 운영자 도구 |
| `app/` | Even Hub 앱 (Vite + `@evenrealities/even_hub_sdk`). `spike.html`·`tts-spike.html`은 실기기 점검용(빌드 제외) |
| `scripts/` | `start-live.sh`(키체인 → 환경변수), `relay-service.sh`(LaunchAgent), `app-dev.sh` |
| `tests/` | `node:test` 모의시험 114개: 다중 대상·TF 자동 목록·지난 답·응답자 포함 (실제 Discord·Even·whisper 정확도의 증거는 아님) |
| `docs/` | 상태 전이, 접속 경로, 봇 설정, P1 설계·실기기 시험 기록, 음성 읽기 설계(`docs/p1/tts-design.md`), 다중 대상(`multi-target.md`), 지난 답(`answer-history.md`), 비서 채널 응답자(`responders.md`) |

## 저장소에 넣지 않은 것

실제 서버 ID·tailnet 주소·Discord/OpenClaw 기록이 담긴 파일은 이 Mac에만 둔다(`.gitignore`): `config/live.env`, `config/targets.json`, `app/.env.local`, `app/app.json`, `app/spike-assets/`(시험용 합성 음성), `data/`(DB·로그), 작업 일지, 배포 기록·설정 패치(`ops/`), 실연결 증거, 원 요구 명세 패키지. 문서 속 `<GUILD_ID>`, `<mac>.<tailnet>.ts.net` 같은 꺾쇠 표기는 자기 값으로 바꿔 읽으면 된다.

## 라이선스

[MIT](LICENSE). Even Realities SDK·Discord·Tailscale·whisper.cpp는 각자의 약관을 따른다. 이 프로젝트는 Even Realities, Discord, Tailscale, OpenClaw와 관계없는 개인 프로젝트다.
