# even-discord-bridge

**Even Realities G2 안경이나 iPhone Siri로 물으면, Discord에서 이미 돌고 있는 AI 비서에게 전달하고 답을 안경 렌즈에 보여 주는 중계 서비스.**
안경에서 고른 채널이나 TF(과제) 스레드로 보내고, 그곳을 맡은 비서의 답을 받아 온다.

A small self-hosted relay that lets you talk to existing Discord-based AI assistants from Even Realities G2 smart glasses (or an iPhone Siri Shortcut). Speech is transcribed on your own Mac, a dedicated bot posts the sentence to the channel you picked on the glasses, and that assistant's reply is matched back and shown on the lens.

- 새 AI 세션을 만들지 않고 Discord의 **기존 대화 맥락**을 이어 쓴다.
- 음성 인식은 **자기 Mac**(whisper.cpp)에서 한다. 서버는 오디오를 보관하지 않는다.
- 공개 인터넷에 포트를 열지 않는다. iPhone → Mac은 **Tailscale Serve**(tailnet 안)로만 접속한다.

```
G2 안경 ──► Even Hub 앱 (iPhone, app/) ─┐
                                          ├─ HTTPS · Tailscale Serve ─► 중계 서버 (Mac, 127.0.0.1:8787)
iPhone Siri 단축어 ────────────────────┘                                  │  whisper.cpp · SQLite
                                                                           ▼
                        렌즈에 답 ◄── 답 대응 ◄── Discord 채널·스레드의 AI 비서
```

이 문서의 ID·주소·이름은 모두 가상값이다. `<꺾쇠>`는 자기 값으로 바꾼다. 기본 비서의 이름은 코드에 “Chris”로 되어 있다.

## 상태

앱 0.9.1 · 중계 서버 0.9.0 기능

| 기능 | 실기기(G2 + iPhone) |
|---|---|
| 질문 왕복, 대상 고르기, 지난 답 10개, 비서별 채널 | 확인 |
| 긴 질문(120초, 1,100자), 화면 잠금·앱 전환 중 녹음 유지 | 모의 Discord로 확인 |
| 말하는 동안 실시간 글자 | 확인 |
| **한 번 눌러 바로 보내기 (0.9.1)** | **미실시** (자동·브라우저 시험만 통과) |
| 답 대기 240초, 5분 잠금 후 복귀 | 미실시 |
| Siri 단축어 | 확인 |

## 필요한 것

- 상시 켜진 macOS, Node.js 24 이상 (서버의 npm 런타임 의존성 없음)
- Tailscale: Mac과 iPhone이 같은 tailnet, Serve와 HTTPS 인증서 켬
- Discord 봇 1개(Message Content Intent)와, 대상 채널에서 답하는 AI 비서
- G2용: Homebrew `whisper.cpp`(`whisper-cli`, `whisper-server`), `~/.cache/whisper/ggml-small.bin`, Even Realities 앱, Even Hub 개발자 계정

## 먼저 모의로 실행

Discord도 안경도 필요 없다.

```sh
npm ci
npm run typecheck && npm test
export RELAY_CLIENT_TOKEN="$(openssl rand -hex 24)" RELAY_PRINCIPAL_ID=owner
npm run start:mock                                # 127.0.0.1:8787
npm run client -- send connection_check --wait    # 다른 터미널, 같은 RELAY_CLIENT_TOKEN
```

## 서버 설치

**1. Discord 봇.** [docs/relay-bot-setup.md](docs/relay-bot-setup.md)대로 만든다. 비서가 이 봇의 글에 답하도록 비서 쪽 설정도 필요할 수 있다([예](docs/config-diff.md)).

**2. 설정 파일.** 저장소에 올라가지 않는 파일이다.

```sh
cp config/live.env.example config/live.env
```
```sh
# config/live.env — 아래는 가짜 값
DISCORD_GUILD_ID=100000000000000001
DISCORD_CHANNEL_ID=100000000000000002
DISCORD_RELAY_BOT_ID=100000000000000003
DISCORD_CHRIS_BOT_ID=100000000000000004
RELAY_OWNER_TITLE=사용자
```

**3. 비밀값은 macOS 키체인에만** 넣는다.

```sh
security add-generic-password -a "$USER" -s even-relay-discord-bot-token -w    # 물어보면 봇 토큰 입력
security add-generic-password -a "$USER" -s even-relay-voice-token -w "$(openssl rand -hex 24)"
```

**4. 대화 대상 (선택).** 없으면 기본 채널 하나만 쓴다. `cp config/targets.example.json config/targets.json` 후 채운다.

```json
{
  "default": "chris-primary",
  "targets": [
    { "alias": "chris-primary", "label": "Chris 기본", "kind": "channel", "channel_id": "100000000000000002" },
    { "alias": "dana", "label": "Dana 일정", "kind": "channel", "channel_id": "100000000000000005", "responder": "dana" }
  ],
  "responders": { "dana": { "name": "Dana", "bot_id": "100000000000000006", "voice_actions": "confirm" } }
}
```
TF 스레드 자동 목록(`tf_auto`)은 [docs/multi-target.md](docs/multi-target.md), 비서별 채널과 `voice_actions`는 [docs/responders.md](docs/responders.md).

**5. 접속과 상시 실행.**

```sh
tailscale serve --bg --https=8443 http://127.0.0.1:8787    # Funnel은 쓰지 않는다
scripts/relay-service.sh install                           # 로그인 시 시작. start | stop | restart | status
```
자세히: [Tailscale Serve](docs/access-tailscale-serve.md) · [운영·복구·롤백](OPERATIONS.md) · [Siri 단축어](docs/p1/siri-shortcut.md)

## G2 앱 설치

```sh
cd app && npm ci
cp app.json.example app.json       # whitelist에 자기 relay 주소
echo 'VITE_RELAY_ORIGIN=https://<mac>.<tailnet>.ts.net:8443' > .env.local
npm run pack                       # build/g2-chris.ehpk
npx evenhub login                  # 한 번
npx evenhub create build/g2-chris.ehpk --name "G2 Chris"     # 처음. 이후에는 evenhub upload
```

1. `package_id`는 자기 것으로 바꾼다.
2. Even 앱 → Even Hub → Me → Apps → Private builds → Install.
3. 앱을 열면 렌즈에 6자리 번호가 나온다. Mac에서 5분 안에 `npm run admin -- pair <번호>`.
4. 서버 로그에 사전요청 403이 보이면 `data/allowed-origins.txt`에 `http://127.0.0.1:*`를 넣고 재시작한다(설치형 앱은 실행마다 포트가 바뀐다).

개발 중에는 `scripts/app-dev.sh start`와 `scripts/app-dev.sh qr`로 설치 없이 열 수 있다.

## 사용법

| 하고 싶은 것 | 조작 |
|---|---|
| 질문하기 | 누르기 → 말하기 → **누르기 = 바로 전송** |
| 취소 | **두 번 누르기.** 녹음 중과 “인식 중… 곧 보냄” 동안 가능. 이미 전송된 글은 취소되지 않는다 |
| 대상 바꾸기 | 첫 화면에서 아래로 쓸기 → 고르기 → 누르기 |
| 지난 답 10개 | 첫 화면에서 위로 쓸기 → 고르기 → 누르기 |
| 답 넘기기 / 닫기 | 위·아래로 쓸기 / 누르기 |
| 답 소리로 듣기 | 답 화면에서 두 번 누르기(iPhone 스피커나 이어폰) |

### 바로 보내지 않고 “보낼까요?”로 묻는 경우

누르기 = 전송, 두 번 = 취소. 화면에 이유가 나온다.

- 120초 한도로 녹음이 저절로 끝났거나, 소리가 3초 이상 빠졌다.
- 말하는 동안 글자가 거의 나오지 않았거나 중간에 끊겼다(소음, “네”처럼 아주 짧은 말).
- 최종 문장이 화면에서 본 글자와 다르다.
- 녹음 중 대상이 바뀌었거나 대상을 확인하지 못했다. 또는 그 대상이 이전 답을 기다리는 중이다.
- 휴대폰 화면의 “말하는 동안 글자 보기”를 껐다. **항상 확인하고 싶으면 이 버튼을 끈다.**

1,100자를 넘으면 전송이 막힌다.

> **주의:** 최종 문장은 녹음 전체를 다시 인식한 것이다. 이름이나 숫자 하나가 틀린 정도는 걸러지지 않고 그대로 전송된다. 기준과 측정은 [docs/g2-direct-send.md](docs/g2-direct-send.md).

## 검증

```sh
npm run typecheck && npm test      # 서버와 앱 모의시험
npm run test:compat                # 앞뒤 버전 혼용(git 이력 필요)
(cd app && npm run build)          # 앱 타입 검사와 빌드. .env.local 필요
npm run check:private              # 추적 파일의 개인정보·비밀값 검사
```

모의시험은 실제 Discord, 실제 안경, 사람 목소리의 인식 정확도를 증명하지 않는다. 실기기 절차와 결과는 [docs/p1/device-test-plan.md](docs/p1/device-test-plan.md).

## 보안과 개인정보

**데이터가 가는 곳**

| 데이터 | 처리 |
|---|---|
| 음성 | iPhone → 자기 Mac. 인식용 임시 파일은 바로 지운다. 앱은 다시 인식할 수 있게 최대 10분 메모리에만 둔다 |
| 실시간 글자 | 렌즈에만 표시. 전송·DB·로그에 남지 않는다 |
| 질문과 답 | **Discord에 게시된다.** Mac의 SQLite에는 글자 7일, 메타데이터 30일(기본값) |
| 로그 | 글자 수와 지연만. 문장·답·토큰은 남기지 않는다 |
| 앱 패키지(`.ehpk`) | **Even 서버에 올라간다.** 토큰은 없지만 자기 relay 주소가 들어 있다 |

**접근 제어**

- Tailscale 신원 허용 목록과 Bearer 토큰을 모두 통과해야 한다. CORS는 인증이 아니다.
- 기기 토큰은 페어링으로만 발급하고 서버에는 해시만 둔다. 분실하면 `npm run admin -- revoke-device <id>`.
- 안경 앱은 서버가 인식한 문장만 보낼 수 있다. 대상은 별칭으로만 다루고 Discord ID는 앱에 가지 않는다.
- 중계 봇은 허락된 채널에서만 쓰고, 그 대상의 비서 하나만 멘션한다. Administrator 권한은 주지 않는다.
- 기본은 대화 전용이다. 실행·발송이 필요한 일은 Discord에서 다시 확인받으라고 적어 보낸다. 실제로 지키는지는 비서 쪽 정책에 달려 있다.

**쓰기 전에 알아 둘 것**

- 옆 사람의 말도 녹음될 수 있다. 회의나 공공장소에서는 주의한다.
- 질문은 그 채널을 볼 수 있는 모두에게 보인다.
- Tailscale HTTPS 인증서를 켜면 Mac의 `*.ts.net` 이름이 공개 인증서 기록에 남는다.

**저장소에 넣지 않는 것**

`config/live.env`, `config/targets.json`, `app/.env.local`, `app/app.json`, `data/`(DB·로그), 설치 파일, 녹음, 작업·배포 기록은 `.gitignore`로 막는다.
`npm run check:private`는 추적 파일에서 Discord ID, 이메일, tailnet 주소, 개인 경로, 토큰 모양을 찾는다. 로컬 설정 파일의 실제 값과도 비교하며, 찾은 값은 출력하지 않는다.
push할 커밋 전체는 `npm run check:private -- --range origin/main..HEAD`로 검사한다.

## 구성

| 경로 | 내용 |
|---|---|
| `src/` | 중계 서버: HTTP API(`api/`), Discord 연결(`discord/`), DB(`store/`), 상태와 답 대응, 음성 인식, 대상 |
| `app/` | Even Hub 앱 (Vite + `@evenrealities/even_hub_sdk`) |
| `scripts/` | 실행·상시 실행·개발 서버·사전 점검·개인정보 검사 |
| `tests/` | `node:test` 모의시험, `tests/compat/`은 버전 혼용 |
| `config/` | 예시 설정 |

주요 문서: [상태 전이](docs/state-transitions.md) · [다중 대상](docs/multi-target.md) · [비서 채널](docs/responders.md) · [긴 질문](docs/g2-long-voice.md) · [실시간 글자](docs/g2-live-text.md) · [바로 보내기](docs/g2-direct-send.md) · [지난 답](docs/answer-history.md) · [음성 읽기](docs/p1/tts-design.md) · [초기 설계](docs/p1/P1-design.md)

API는 `src/api/server.ts` 첫머리 주석에, 운영 명령은 [OPERATIONS.md](OPERATIONS.md)에 있다.

## 라이선스

[MIT](LICENSE). Even Realities SDK·Discord·Tailscale·whisper.cpp는 각자의 약관을 따른다. 이 프로젝트는 Even Realities, Discord, Tailscale, OpenClaw와 관계없는 개인 프로젝트다.
