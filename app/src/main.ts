// P1-05 G2 voice app for Chris (docs/p1/P1-design.md §5).
// 0.9.1: a press that ends the recording also sends it, if the sentence is the one shown while speaking (confirm.ts
// unseen(), docs/g2-direct-send.md). Everything else still asks "보낼까요?".
// 0.9: provisional text while speaking if the relay offers it (live.ts, docs/g2-live-text.md); a recording goes on when
// the iPhone is locked or another app is opened.
// 0.8: 120 s questions, up to 1,100 characters checked page by page, answers up to 240 s (docs/g2-long-voice.md).
// 0.6: idle 위로 쓸기 opens the last 10 answers (history.ts).
// 0.7: screens name the assistant that answers the current target (Chris, or e.g. Dana in its own channel; docs/responders.md).
// 0.5: conversation targets (docs/multi-target.md):
// idle 아래로 쓸기 opens the target list (Chris 기본, TF threads); the relay keeps each device's current target.
// Replies are read aloud on the iPhone only on request: 두 번 on the reply screen (owner decision 5, no on/off setting).
//   pairing → idle ⇄ targets · idle ⇄ history ⇄ reply
//           idle → listening → transcribing → (confirm →) awaiting → reply → idle   (+ error)
//           transcribing → sttfail (누르기 = same recording again) · confirm → unsure (누르기 = ask with the same key)
//           awaiting → ended (timed out, not confirmed, offline, …)
// The relay is the source of truth: only the device token and the last request ID are kept on the phone.
// Audio stays in memory until the Mac relay has recognised it (at most 10 minutes), then it is dropped.
import {
  AudioInputSource,
  CreateStartUpPageContainer,
  OsEventTypeList,
  RebuildPageContainer,
  StartUpPageCreateResult,
  TextContainerProperty,
  TextContainerUpgrade,
  waitForEvenAppBridge,
} from '@evenrealities/even_hub_sdk';
import type { EvenAppBridge, EvenHubEvent } from '@evenrealities/even_hub_sdk';
import { RELAY, RelayError, api, liveIo, uuid } from './api.ts';
import type { AskView, Transcript } from './api.ts';
import { blockedText, busyText, confirmLines, confirmPages, sendFailure, unseen } from './confirm.ts';
import type { Sentence } from './confirm.ts';
import { HISTORY_MAX, historyLines } from './history.ts';
import type { RecentItem } from './history.ts';
import { LiveCall, LiveWindow } from './live.ts';
import { paginate } from './paginate.ts';
import { MAX_RECORD_MS, MicSwitch, OLD_RELAY_RECORD_MS, Recorder } from './recorder.ts';
import { Speaker, audioSession, sessionInfo } from './speech.ts';
import { initialIndex, listLines, moveIndex, reasonText, responderName, targetTitle } from './targets.ts';
import type { TargetItem, TargetView } from './targets.ts';
import { FALLBACK_MS as WAIT_FALLBACK_MS, endText, waitForAnswer } from './wait.ts';

const VERSION = '0.9.1';
const HOLD_MS = 10 * 60_000; // an unrecognised recording is kept in memory this long for another try
const CANCEL_MS = 800; // nothing is sent sooner after the press: a double press may arrive as a press first
const PAGE_CHARS = 180; // tune on hardware (P1-06)
const K_TOKEN = 'g2relay.deviceToken';
const K_LAST = 'g2relay.lastRequestId';
const K_LIVE = 'g2relay.live'; // '0' = no live text on this phone even if the relay offers it
const K_SPEAK_OLD = 'g2relay.speak'; // 0.4.x read-aloud setting; removed in 0.5 (cleared at start)
const K_PLAYBACK = 'g2relay.speakPlayback'; // '1' = ask for the 'playback' audio session while reading (AirPods diagnosis)

// ---- phone-side log (Even app page; never sent anywhere) -------------------------------------
const $ = (id: string) => document.getElementById(id)!;
const phoneLog: string[] = [];
function log(msg: string): void {
  phoneLog.unshift(`${new Date().toLocaleTimeString('ko-KR', { hour12: false })} ${msg}`);
  phoneLog.length = Math.min(phoneLog.length, 200);
  $('log').textContent = phoneLog.join('\n');
  console.log('[g2relay]', msg);
}

// ---- state ----------------------------------------------------------------------------------
type Back = { list: RecentItem[]; index: number } | null;
/** key: one Idempotency-Key per attempt; it only changes once the relay certainly did not post the last one.
 *  target: what this screen promises; null only with an older relay that has no targets (sends to Chris). */
type Confirm = { k: 'confirm'; s: Sentence; pages: string[]; page: number; target: TargetView | null; key: string; note: string };
type State =
  | { k: 'boot' }
  | { k: 'pairing'; code: string; pairingId: string; secret: string; expiresAt: number; note: string }
  | { k: 'idle'; note: string }
  | { k: 'targets'; list: TargetItem[]; index: number; note: string; busy: boolean }
  | { k: 'history'; list: RecentItem[]; index: number; note: string; busy: boolean }
  // to: the target shown while recording; the sentence goes there or nowhere without asking.
  | { k: 'listening'; rec: Recorder; live: LiveCall<Transcript> | null; view: LiveWindow; to: TargetView | null }
  | { k: 'transcribing'; stalled: boolean; direct: boolean }
  | { k: 'sttfail'; message: string; direct: boolean }
  | Confirm
  | { k: 'unsure'; from: Confirm; message: string }
  // requestId '' until the relay has answered the send; endsAt: end of the wait on Date.now(), null = not known yet.
  // timeoutMs null: a relay before 0.8 does not say how long it waits, so no total is shown.
  | { k: 'awaiting'; requestId: string; status: string; endsAt: number | null; timeoutMs: number | null; note: string; target: TargetView | null; from: Confirm | null; back: Back }
  // The wait ended without an answer. rechecked: the one automatic look after the connection came back is used up.
  | { k: 'ended'; requestId: string; end: 'done' | 'unconfirmed' | 'offline'; status: string; target: TargetView | null; back: Back; note: string; busy: boolean; rechecked: boolean }
  // back: opened from the history list (누르기 returns there); null = from idle or a fresh answer.
  | { k: 'reply'; requestId: string; text: string; pages: string[]; page: number; late: boolean; source: TargetView | null; back: Back }
  | { k: 'error'; message: string };

let st: State = { k: 'boot' };
let bridge: EvenAppBridge | null = null;
let token = '';
let pageReady = false;
let gen = 0; // bumps on every state change; async loops stop when it moves on
let historySupported = true; // false after a 404 from an older relay: 위로 쓸기 falls back to the last answer only

// ---- conversation target (the relay is the source of truth; this is the last value it reported) -----
let target: TargetView | null = null;
/** false once the relay answered 404 to /v1/targets (pre-0.5 relay): Chris only, no list. */
let targetsSupported = true;
/** Longest recording the relay takes, as of its last answer to /v1/targets. */
let maxRecordMs = MAX_RECORD_MS;
/** The relay offers live text / it is wanted on this phone. */
let liveOffered = false;
let liveWanted = true;

// ---- read aloud on request (docs/p1/tts-design.md) ------------------------------------------------
const speaker = new Speaker({ onChange: () => render(), log });
let micClosedAt = 0;

/** Read aloud, logging what may decide AirPods vs iPhone speaker (tts-design §9). */
function readAloud(text: string): boolean {
  const since = micClosedAt ? `${((Date.now() - micClosedAt) / 1000).toFixed(0)}s` : '없음';
  log(`읽기 요청 녹음 끝 후 ${since} · 화면 ${document.visibilityState} · playback 고정 ${speaker.forcePlayback ? '켬' : '끔'}`);
  return speaker.speak(text);
}

function setPlayback(on: boolean, save = true): void {
  speaker.forcePlayback = on;
  if (save) void bridge?.setLocalStorage(K_PLAYBACK, on ? '1' : '0').catch(() => false);
  $('b-playback').textContent = `오디오 playback 고정: ${on ? '켬' : '끔'} (현재 ${sessionInfo()})`;
  if (save) log(`오디오 playback 고정 ${on ? '켬' : '끔'}`);
}

function set(next: State): void {
  // Reading belongs to the reply screen: closing it, recording, or anything else stops it (no speaker into the mic).
  if (next.k !== 'reply') speaker.stop();
  st = next;
  gen++;
  render();
}

function lensText(): string {
  switch (st.k) {
    case 'boot':
      return 'Chris\n\n시작하는 중…';
    case 'pairing':
      return ['Chris · 기기 등록', '', `등록 번호  ${st.code.slice(0, 3)} ${st.code.slice(3)}`, '', 'Mac에서:  npm run admin -- pair ' + st.code, st.note || `${Math.max(0, Math.round((st.expiresAt - Date.now()) / 1000))}초 안에 승인`, '두 번 = 새 번호'].join('\n');
    case 'idle':
      return [`${responderName(target)} · ${target ? targetTitle(target) : targetsSupported ? '대상 확인 전' : '기본 채널'}`, '', '누르기 = 말하기', historySupported ? `위로 쓸기 = 지난 답 (최근 ${HISTORY_MAX}개)` : '위로 쓸기 = 지난 답 보기', targetsSupported ? '아래로 쓸기 = 대화 대상 바꾸기' : '', '', st.note].join('\n');
    case 'history':
      return (st.busy && !st.list.length ? ['지난 답', '', st.note] : historyLines(st.list, st.index, Date.now(), st.note)).join('\n');
    case 'targets':
      return (st.busy && !st.list.length ? ['대화 대상', '', st.note] : listLines(st.list, st.index, target?.alias ?? null, st.note)).join('\n');
    case 'listening':
      if (st.live && !st.live.off && st.rec.hearing) {
        // Provisional: "임시" on every screen of it, and no way to send from here.
        return [`● 듣는 중… ${Math.floor(st.rec.elapsedMs() / 1000)}초 / ${st.rec.maxMs / 1000}초 · 임시 문장`, `→ ${targetTitle(st.to)}`, st.view.text(st.live.fixed, st.live.open) || '(말하면 여기에 나옵니다)', '', '누르기 = 보내기 · 두 번 = 취소'].join('\n');
      }
      return [responderName(st.to), st.to ? `→ ${targetTitle(st.to)}` : '', st.rec.hearing ? `● 듣는 중…  ${Math.floor(st.rec.elapsedMs() / 1000)}초` : '마이크 준비 중…', '', '누르기 = 끝 · 두 번 = 취소', `(최대 ${st.rec.maxMs / 1000}초)${st.live?.off ? ' · 실시간 표시 중단, 녹음은 계속' : ''}`].join('\n');
    case 'transcribing':
      return [responderName(target), '', st.stalled ? '소리가 끊겨 녹음을 끝냄 · 인식 중…' : st.direct ? '인식 중… 곧 보냄' : '인식 중…', '', st.direct ? '두 번 = 보내지 않음' : '두 번 = 취소'].join('\n');
    case 'sttfail':
      return ['인식하지 못함', '', st.message, '', `누르기 = 다시 인식${st.direct ? '해서 보내기' : ' (녹음 그대로)'} · 두 번 = 버리기`].join('\n');
    case 'confirm':
      return confirmLines(st.s, st.pages, st.page, st.target, st.note).join('\n');
    case 'unsure':
      return ['전송 확인 안 됨', st.from.target ? `→ ${targetTitle(st.from.target)}` : '', '', st.message, '', '누르기 = 확인 · 두 번 = 닫기'].join('\n');
    case 'awaiting': {
      const left = st.endsAt === null ? null : Math.max(0, st.endsAt - Date.now());
      const total = Math.round((st.timeoutMs ?? WAIT_FALLBACK_MS) / 1000);
      const head =
        st.status === 'delivery_unknown'
          ? '게시 확인 불가 · Discord에서 확인'
          : st.status === 'awaiting_reply' && left !== null
            ? `전송됨 · 답 기다리는 중 ${Math.min(total, Math.max(0, total - Math.ceil(left / 1000)))}초${st.timeoutMs === null ? '' : ` / ${total}초`}`
            : '보내는 중…';
      return [responderName(st.target), st.target ? `→ ${targetTitle(st.target)}` : '', '', head, st.note, '', '두 번 = 화면 닫기 (답은 위로 쓸기로 다시 보기)'].join('\n');
    }
    case 'ended': {
      const t = endText(st.end, st.status, responderName(st.target));
      return [t.title, st.target ? `→ ${targetTitle(st.target)}` : '', '', t.body, st.note, '', st.end === 'done' ? `누르기 = ${st.back ? '목록' : '닫기'}` : '누르기 = 다시 확인 · 두 번 = 닫기'].join('\n');
    }
    case 'reply': {
      const n = st.pages.length;
      const from = st.source && st.source.kind === 'thread' ? ` · ${st.source.label}` : '';
      const head = `${responderName(st.source)} 답${from}${n > 1 ? ` ${st.page + 1}/${n}` : ''}${st.late ? ' (늦은 답)' : ''}${speaker.speaking ? ' · 읽는 중' : ''}`;
      const dbl = speaker.speaking ? '멈춤' : '읽기';
      const close = st.back ? '목록' : '닫기';
      const foot = n > 1 ? `위·아래 넘기기 · 누르기 ${close} · 두 번 ${dbl}` : `누르기 = ${close} · 두 번 = ${dbl}`;
      return [head, st.pages[st.page] ?? '', '', foot].join('\n');
    }
    case 'error':
      return ['Chris', '', st.message, '', '누르기 = 처음 화면'].join('\n');
  }
}

let renderQueued = false;
// P1-04 displayed: report once the first reply page is actually on the lens (after textContainerUpgrade).
// Speech end = the press that stopped recording, on the phone clock; carried to the request it produced.
let speechEndAt: number | null = null;
const speechEndByRequest = new Map<string, number>();
let pendingDisplayed: string | null = null;

function reportDisplayed(): void {
  const id = pendingDisplayed;
  if (!id || st.k !== 'reply' || st.requestId !== id || st.page !== 0) return;
  pendingDisplayed = null;
  const t0 = speechEndByRequest.get(id);
  speechEndByRequest.delete(id);
  const since = t0 !== undefined ? Math.max(0, Math.round(Date.now() - t0)) : undefined;
  api
    .displayed(token, id, since !== undefined && since <= 3_600_000 ? since : undefined)
    .then(({ data }) => log(`표시 기록 ${data.recorded ? '저장' : '이미 있음'}${since !== undefined ? ` 말 끝→표시 ${(since / 1000).toFixed(1)}s` : ''}`))
    .catch((e: unknown) => log(`표시 기록 실패 ${e instanceof RelayError ? e.code : String(e)}`));
}

function render(): void {
  const text = lensText();
  $('glasses').textContent = text;
  if (!bridge || !pageReady || renderQueued) return;
  renderQueued = true;
  setTimeout(() => {
    renderQueued = false;
    const live = st.k === 'listening' ? st.live : null;
    const t0 = performance.now();
    void bridge!
      .textContainerUpgrade(new TextContainerUpgrade({ containerID: 1, containerName: 'main', content: lensText() }))
      .then((ok) => {
        live?.lensTook(performance.now() - t0);
        if (ok !== false) reportDisplayed();
      })
      .catch((e: unknown) => log(`화면 갱신 오류 ${String(e)}`));
  }, 150);
}
// Second counters (listening / awaiting / pairing).
setInterval(() => {
  if (st.k === 'listening' || st.k === 'awaiting' || st.k === 'pairing') render();
  if (st.k === 'pairing' && Date.now() > st.expiresAt) void startPairing('번호 만료 — 새 번호');
}, 1000);

function errorText(e: unknown): string {
  const code = e instanceof RelayError ? e.code : 'unknown';
  const m: Record<string, string> = {
    network: '연결 안 됨 — iPhone Tailscale 확인',
    timeout: '응답 없음 — Mac·Tailscale 확인',
    tailnet_identity_required: 'Tailscale 로그인 확인',
    channel_busy: '이전 질문의 답을 기다리는 중',
    stt_busy: '다른 인식 처리 중 — 잠시 후',
    stt_unavailable: 'Mac 음성 인식을 쓸 수 없음',
    stt_failed: '음성 인식 실패 — 다시 말해 주세요',
    relay_not_ready: '중계가 Discord에 연결 안 됨',
    rate_limited: '너무 잦음 — 잠시 후',
    transcript_expired: '시간이 지남 — 다시 말해 주세요',
    audio_too_short: '너무 짧음 — 다시 말해 주세요',
    audio_too_long: '녹음이 중계 서버 한도보다 김 — 서버 버전 확인',
    transcript_not_found: '인식된 문장이 서버에 없음 — 다시 말해 주세요',
    target_unavailable: '이 대상을 지금 쓸 수 없음',
    too_many_pairings: '등록 대기 너무 많음 — 5분 후',
    switch_blocked_pending: '답을 기다리는 중 — Chris 기본로만 바꿀 수 있음',
    target_not_found: '목록에서 빠진 대상',
  };
  return m[code] ?? `오류 (${code})`;
}

/** 401/403 on a device call → token gone or revoked → back to pairing. */
async function handleAuthError(e: unknown): Promise<boolean> {
  if (e instanceof RelayError && (e.code === 'unauthenticated' || e.code === 'device_revoked')) {
    token = '';
    await bridge?.setLocalStorage(K_TOKEN, '');
    log(`기기 인증 끊김 (${e.code}) → 다시 등록`);
    void startPairing(e.code === 'device_revoked' ? '이 기기 등록이 취소됨 — 다시 등록' : '');
    return true;
  }
  return false;
}

// ---- pairing (P1-02) ---------------------------------------------------------------------------
async function startPairing(note = ''): Promise<void> {
  try {
    const { data } = await api.pairingStart();
    set({ k: 'pairing', code: data.code, pairingId: data.pairing_id, secret: data.claim_secret, expiresAt: Date.parse(data.expires_at), note });
    log(`등록 번호 발급 ${data.code}`);
    void pollClaim(gen);
  } catch (e) {
    set({ k: 'error', message: `등록 시작 실패: ${errorText(e)}` });
  }
}

async function pollClaim(myGen: number): Promise<void> {
  while (gen === myGen && st.k === 'pairing') {
    await new Promise((r) => setTimeout(r, 2000));
    if (gen !== myGen || st.k !== 'pairing') return;
    try {
      const { data } = await api.pairingClaim(st.pairingId, st.secret);
      if (data.status === 'approved' && data.device_token) {
        token = data.device_token;
        await bridge?.setLocalStorage(K_TOKEN, token);
        log(`등록 완료 (기기 ${data.device_id})`);
        void idleWithTarget('등록 완료');
        return;
      }
    } catch (e) {
      if (gen !== myGen) return;
      if (e instanceof RelayError && (e.code === 'pairing_expired' || e.code === 'not_found' || e.code === 'already_claimed')) return void startPairing('번호 만료 — 새 번호');
      log(`등록 확인 오류 ${(e as RelayError).code ?? e}`);
    }
  }
}

// ---- listening (G2 microphone; limits and endings in recorder.ts) --------------------------------------
const mic = new MicSwitch((on) => (on ? bridge!.audioControl(true, AudioInputSource.Glasses) : bridge!.audioControl(false)), log);

async function startListening(): Promise<void> {
  if (!bridge) return;
  dropHeld();
  const live = liveOffered && liveWanted ? new LiveCall(liveIo(token), { onChange: () => st.k === 'listening' && st.live === live && render(), log }) : null;
  const to = target;
  const rec = new Recorder({
    onHearing: () => render(), // the first ~0.5 s after opening is lost (P1-01 S3); "듣는 중" only once audio really flows
    onEnd: (pcm, reason, lost) => {
      closeMic();
      log(`녹음 ${(pcm.length / 32000).toFixed(1)}초 (${reason}) → 인식 요청`);
      speechEndAt = Date.now();
      // Only a press means "send it". Time up, sound lost or no live text at the end: the user looks at it first.
      const why = lost ? '녹음이 중간에 끊김' : reason !== 'press' ? `녹음 한도 ${rec.maxMs / 1000}초에 끝남` : live?.off ? '실시간 표시가 중단됨' : '';
      hold(pcm, { stalled: reason === 'stall', to, why, seen: live ? `${live.fixed} ${live.open}` : null });
      void transcribeHeld(live);
    },
    onNoSignal: () => {
      live?.cancel();
      closeMic();
      set({ k: 'error', message: '마이크 신호 없음 — 안경 연결 확인' });
    },
  }, undefined, maxRecordMs);
  set({ k: 'listening', rec, live, view: new LiveWindow(), to });
  const myGen = gen;
  if (!(await mic.open()) && gen === myGen) {
    rec.cancel();
    live?.cancel();
    set({ k: 'error', message: '안경 마이크를 열 수 없음' });
  }
}

function closeMic(): void {
  mic.close();
  micClosedAt = Date.now();
}

function onAudio(pcm: Uint8Array): void {
  if (st.k !== 'listening') return;
  st.live?.push(pcm); // first: the recorder may end the recording with this very frame
  st.rec.push(pcm);
}

function cancelListening(note = '취소함'): void {
  if (st.k !== 'listening') return;
  st.rec.cancel();
  st.live?.cancel();
  closeMic();
  set({ k: 'idle', note });
}

// ---- recognition. A recording that ended normally stays in memory until it is recognised or dropped (PRD A-7). -----
interface Recorded {
  stalled: boolean;
  to: TargetView | null;
  /** Why it is not to be sent without asking, as known when the recording ended; '' = the user ended it. */
  why: string;
  /** The live text at that moment; null = there was none (switched off on the phone or not offered). */
  seen: string | null;
}
let held: (Recorded & { pcm: Uint8Array<ArrayBuffer>; endedAt: number; timer: ReturnType<typeof setTimeout> }) | null = null;
let sttAbort: AbortController | null = null;

function hold(pcm: Uint8Array<ArrayBuffer>, about: Recorded): void {
  dropHeld();
  const timer = setTimeout(() => {
    dropHeld();
    if (st.k === 'sttfail') set({ k: 'idle', note: '녹음 보관 시간이 지남' });
  }, HOLD_MS);
  held = { ...about, pcm, endedAt: Date.now(), timer };
}

function dropHeld(): void {
  if (held) clearTimeout(held.timer);
  held = null;
}

function cancelTranscribing(note = '취소함'): void {
  sttAbort?.abort(); // the relay stops whisper when the call goes away
  dropHeld();
  set({ k: 'idle', note });
}

/** live: the audio is (nearly) all on the Mac already. Any trouble there → the whole recording is uploaded, as without it. */
async function transcribeHeld(live: LiveCall<Transcript> | null = null): Promise<void> {
  if (!held) return set({ k: 'idle', note: '녹음 보관 시간이 지남' });
  const { pcm, stalled, to, why, seen, endedAt } = held;
  const direct = !why && seen !== null;
  set({ k: 'transcribing', stalled, direct });
  const myGen = gen;
  const ctl = (sttAbort = new AbortController());
  try {
    const early = live && !live.off ? await live.finish(pcm.length, ctl.signal) : null;
    if (gen !== myGen) return;
    if (early) log(`실시간 ${JSON.stringify(live!.stats())}`);
    const data = early ?? (await api.transcribe(token, pcm, ctl.signal)).data;
    if (gen !== myGen) return;
    dropHeld();
    log(`인식 ${data.stt_ms}ms rms ${data.max_rms} ${data.no_speech ? '말 없음' : `${[...data.text].length}자`}`);
    if (data.no_speech || !data.transcript_id) return set({ k: 'idle', note: '말씀을 듣지 못했습니다' });
    // Ask the relay where this would go right now, so the confirm screen names the real target. If that
    // check fails, keep the transcript and show the last known target: the relay re-checks it on send (409).
    let t: Awaited<ReturnType<typeof loadTargets>> = null;
    const notes = why ? [why] : [];
    const doubt = direct ? unseen(seen, data.text) : '';
    if (doubt) notes.push(doubt);
    try {
      t = await loadTargets();
      if (t?.notice) notes.push(t.notice);
    } catch (e) {
      if (gen !== myGen || (await handleAuthError(e))) return;
      notes.push(`대상 확인 실패 (${e instanceof RelayError ? e.code : 'unknown'}) — 마지막 값`);
    }
    if (gen !== myGen) return;
    const chars = data.chars ?? [...data.text].length;
    // Relays before 0.8 say nothing about length and refuse more than 500 characters.
    const sendError = data.send_error ?? (data.max_chars === undefined && chars > 500 ? 'text_too_long' : null);
    const s: Sentence = { transcriptId: data.transcript_id, text: data.text, chars, maxChars: data.max_chars ?? null, sendError };
    const now = t ? t.current : target;
    if (now?.alias !== to?.alias && !t?.notice) notes.push(to ? '대화 대상이 바뀜' : '보낼 대상 확인');
    const c: Confirm = { k: 'confirm', s, pages: confirmPages(s.text), page: 0, target: now, key: uuid(), note: notes.join(' · ') };
    // Any note is a reason to ask. The relay checks the target once more and takes one question per sentence.
    if (!direct || notes.length || blockedText(s)) {
      log(`보내기 전 확인: ${notes.join(' · ') || blockedText(s) || '실시간 글자 없음'}`);
      return set(c);
    }
    const wait = endedAt + CANCEL_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    if (gen === myGen) await send(c);
  } catch (e) {
    if (gen !== myGen) return;
    const code = e instanceof RelayError ? e.code : 'unknown';
    log(`인식 실패 ${code}`);
    // The same audio would be refused again.
    if (code === 'audio_too_short' || code === 'audio_too_long' || code === 'audio_invalid') {
      dropHeld();
      return set({ k: 'error', message: errorText(e) });
    }
    if (await handleAuthError(e)) return dropHeld();
    set({ k: 'sttfail', message: errorText(e), direct });
  }
}

// ---- send and wait -----------------------------------------------------------------------------
async function send(c: Confirm): Promise<void> {
  if (blockedText(c.s)) return log('보낼 수 없는 문장');
  set({ k: 'awaiting', requestId: '', status: 'accepted', endsAt: null, timeoutMs: null, note: '', target: c.target, from: c, back: null });
  const myGen = gen;
  try {
    const { data } = await api.ask(token, c.s.transcriptId, c.key, c.target?.alias);
    void bridge?.setLocalStorage(K_LAST, data.request_id).catch(() => false); // also when the screen was closed meanwhile
    log(`전송 ${data.request_id.slice(0, 8)} ${data.status}`);
    if (speechEndAt !== null) speechEndByRequest.set(data.request_id, speechEndAt);
    speechEndAt = null;
    if (gen !== myGen) return;
    await follow(data.request_id, data);
  } catch (e) {
    if (gen !== myGen || (await handleAuthError(e))) return;
    const code = e instanceof RelayError ? e.code : 'unknown';
    const again = (change: Partial<Confirm>): void => set({ ...c, page: 0, key: uuid(), ...change });
    log(`전송 안 됨 ${code}`);
    // The target changed between the confirm screen and the send (TF archived, switched elsewhere):
    // nothing was sent. Show the confirm screen again with the real target; never send it silently.
    if (e instanceof RelayError && (code === 'target_mismatch' || code === 'target_unavailable')) {
      const cur = e.data.target as TargetView | undefined;
      if (cur) target = cur;
      const notice = typeof e.data.notice === 'string' ? e.data.notice : '대상이 바뀜';
      return again({ target: cur ?? null, note: `${notice} — 확인 후 누르기` });
    }
    switch (sendFailure(e instanceof RelayError ? e.status : 0, code)) {
      case 'stay':
        return again({ note: code === 'channel_busy' ? busyText((e as RelayError).data.busy_remaining_ms) : errorText(e) });
      case 'blocked':
        return again({ s: { ...c.s, sendError: code }, note: '' });
      case 'respeak':
        return set({ k: 'error', message: `보내지 않음 · ${errorText(e)}` });
      case 'unsure':
        return set({ k: 'unsure', from: c, message: errorText(e) });
    }
  }
}

/** Waits for the answer of the request on the awaiting screen; `first`: what the relay just said about it. */
async function follow(id: string, first: AskView | null, knownEnd: number | null = null): Promise<void> {
  if (st.k !== 'awaiting') return;
  st.requestId = id;
  const { from, back } = st;
  const myGen = gen;
  const alive = () => gen === myGen && st.k === 'awaiting';
  const end = await waitForAnswer<AskView>(
    first,
    {
      get: async (waitS, timeoutMs) => (await api.askGet(token, id, waitS, timeoutMs)).data,
      alive,
      onView: (v, endsAt) => {
        if (st.k !== 'awaiting') return;
        Object.assign(st, { status: v.status, endsAt, timeoutMs: v.timeout_ms ?? st.timeoutMs, note: '', target: v.target ?? st.target });
        render();
      },
      onRetry: (n) => {
        if (st.k !== 'awaiting') return;
        st.note = `연결 재시도 ${n}회`;
        render();
      },
      fatal: async (e) => {
        if (await handleAuthError(e)) return true;
        if (!(e instanceof RelayError && e.code === 'not_found')) return false;
        set({ k: 'idle', note: '이 질문이 서버에 없음' });
        return true;
      },
    },
    knownEnd,
  );
  if (!alive() || st.k !== 'awaiting' || end.kind === 'stopped') return;
  if (end.kind === 'done') return showDone(end.view, back, from);
  log(`기다림 끝 ${end.kind}`);
  set({ k: 'ended', requestId: id, end: end.kind, status: st.status, target: st.target, back, note: '', busy: false, rechecked: false });
}

/** A finished request: its answer, or why there is none. `from`: its confirm screen, if this app just sent it. */
function showDone(v: AskView, back: Back = null, from: Confirm | null = null): void {
  if (v.reply_available) return showReply(v, back);
  log(`답 없이 끝남 ${v.status} ${v.error_code ?? ''}`);
  // Certainly not on Discord: keep the sentence for another press instead of making the user speak again (PRD A-13).
  if (from && v.status === 'failed' && v.posted === false) return set({ ...from, page: 0, key: uuid(), note: `전송 실패 (${v.error_code ?? '?'})` });
  set({ k: 'ended', requestId: v.request_id, end: 'done', status: v.status, target: v.target ?? null, back, note: '', busy: false, rechecked: false });
}

/** Looks once more at a request whose wait ended without a verdict. Reads only; never sends (PRD B-7). */
async function recheck(): Promise<void> {
  if (st.k !== 'ended' || st.end === 'done' || st.busy) return;
  const cur = st;
  cur.busy = true;
  cur.note = '확인하는 중…';
  render();
  const myGen = gen;
  try {
    const { data } = await api.askGet(token, cur.requestId, 0);
    if (gen !== myGen) return;
    if (data.done) return showDone(data, cur.back);
    if (data.status === 'awaiting_reply') return resume(data, cur.back);
    set({ ...cur, end: 'unconfirmed', status: data.status, busy: false, note: '아직 확인 안 됨' });
  } catch (e) {
    if (gen !== myGen || (await handleAuthError(e))) return;
    cur.busy = false;
    cur.note = errorText(e);
    render();
  }
}

/** Opens the waiting screen for a request the relay is still waiting on; the time already spent counts. */
function resume(v: AskView, back: Back = null): void {
  set({ k: 'awaiting', requestId: v.request_id, status: v.status, endsAt: null, timeoutMs: v.timeout_ms ?? null, note: '', target: v.target ?? null, from: null, back });
  void follow(v.request_id, v);
}

/** Reading aloud is only on request (두 번 on this screen), never automatic (owner decision 5). */
function showReply(v: AskView, back: Back = null): void {
  log(`답 ${v.status} ${[...v.reply].length}자${v.target ? ` · ${v.target.alias}` : ''}`);
  pendingDisplayed = v.request_id;
  set({ k: 'reply', requestId: v.request_id, text: v.reply, pages: paginate(v.reply, PAGE_CHARS), page: 0, late: v.late_reply, source: v.target ?? null, back });
}

async function showLast(): Promise<void> {
  const id = await bridge?.getLocalStorage(K_LAST).catch(() => '');
  if (!id) return set({ k: 'idle', note: '지난 질문 없음' });
  try {
    const { data } = await api.askGet(token, id, 0);
    if (data.done) showDone(data);
    else resume(data);
  } catch (e) {
    if (await handleAuthError(e)) return;
    set({ k: 'idle', note: e instanceof RelayError && e.code === 'not_found' ? '지난 답이 서버에 없음' : errorText(e) });
  }
}

// ---- answer history (0.6, history.ts) ----------------------------------------------------------------

async function openHistory(): Promise<void> {
  if (!historySupported) return showLast();
  set({ k: 'history', list: [], index: 0, note: '불러오는 중…', busy: true });
  const myGen = gen;
  try {
    const { data } = await api.recent(token, HISTORY_MAX);
    if (gen !== myGen) return;
    if (!data.items.length) return set({ k: 'idle', note: '지난 질문 없음' });
    log(`지난 답 목록 ${data.items.length}개`);
    set({ k: 'history', list: data.items, index: 0, note: '', busy: false });
  } catch (e) {
    if (gen !== myGen || (await handleAuthError(e))) return;
    if (e instanceof RelayError && e.status === 404 && e.code === 'not_found') {
      historySupported = false;
      log('이 중계 서버는 지난 답 목록을 지원하지 않음 (바로 전 답만)');
      return showLast();
    }
    set({ k: 'idle', note: errorText(e) });
  }
}

async function openHistoryItem(): Promise<void> {
  if (st.k !== 'history' || st.busy) return;
  const back = { list: st.list, index: st.index };
  const item = st.list[st.index];
  if (!item) return;
  st.busy = true;
  st.note = '여는 중…';
  render();
  const myGen = gen;
  try {
    const { data } = await api.askGet(token, item.request_id, 0);
    if (gen !== myGen) return;
    if (data.done) showDone(data, back);
    else resume(data, back);
  } catch (e) {
    if (gen !== myGen || (await handleAuthError(e))) return;
    if (st.k !== 'history') return;
    st.busy = false;
    st.note = e instanceof RelayError && e.code === 'not_found' ? '이 답은 서버에 없음' : errorText(e);
    render();
  }
}

// ---- conversation targets (docs/multi-target.md) ---------------------------------------------------

/** GET /v1/targets. null = this relay has no targets (pre-0.5); errors other than that propagate. */
async function loadTargets(): Promise<{ current: TargetView; targets: TargetItem[]; notice: string | null } | null> {
  if (!targetsSupported) return null;
  try {
    const { data } = await api.targets(token);
    target = data.current;
    maxRecordMs = Math.min(MAX_RECORD_MS, data.max_audio_ms ?? OLD_RELAY_RECORD_MS);
    liveOffered = data.live_text === true;
    showLiveButton();
    if (data.notice) log(`대상 알림: ${data.notice}`);
    return data;
  } catch (e) {
    if (e instanceof RelayError && e.status === 404 && e.code === 'not_found') {
      targetsSupported = false;
      maxRecordMs = OLD_RELAY_RECORD_MS;
      liveOffered = false;
      target = null;
      log('이 중계 서버는 대화 대상을 지원하지 않음 (Chris 기본만)');
      return null;
    }
    throw e;
  }
}

async function openTargets(): Promise<void> {
  set({ k: 'targets', list: [], index: 0, note: '불러오는 중…', busy: true });
  const myGen = gen;
  try {
    const data = await loadTargets();
    if (gen !== myGen) return;
    if (!data) return set({ k: 'idle', note: '이 중계 서버는 대상 바꾸기를 지원하지 않음' });
    set({ k: 'targets', list: data.targets, index: initialIndex(data.targets, data.current.alias), note: data.notice ?? '', busy: false });
  } catch (e) {
    if (gen !== myGen || (await handleAuthError(e))) return;
    set({ k: 'idle', note: errorText(e) });
  }
}

async function chooseTarget(): Promise<void> {
  if (st.k !== 'targets' || st.busy) return;
  const item = st.list[st.index];
  if (!item) return;
  if (item.alias === target?.alias) return set({ k: 'idle', note: `대상 그대로: ${item.label}` });
  st.busy = true;
  st.note = '바꾸는 중…';
  render();
  const myGen = gen;
  try {
    const { data } = await api.selectTarget(token, item.alias);
    if (gen !== myGen) return;
    target = data.current;
    log(`대상 → ${data.current.alias}`);
    set({ k: 'idle', note: `대상: ${targetTitle(data.current)}` });
  } catch (e) {
    if (gen !== myGen || (await handleAuthError(e))) return;
    if (st.k !== 'targets') return;
    const cur = e instanceof RelayError ? (e.data.current as TargetView | undefined) : undefined;
    if (cur) target = cur;
    st.busy = false;
    if (e instanceof RelayError && e.code === 'target_unavailable') {
      const reason = typeof e.data.reason === 'string' ? e.data.reason : null;
      st.list[st.index] = { ...item, available: false, reason };
      st.note = `${item.label}: ${reasonText(reason)}`;
    } else st.note = errorText(e);
    log(`대상 바꾸기 실패 ${e instanceof RelayError ? e.code : String(e)}`);
    render();
  }
}

// ---- input -------------------------------------------------------------------------------------
type Input = 'click' | 'double' | 'up' | 'down';

function onInput(i: Input): void {
  log(`입력 ${i} @${st.k}`);
  switch (st.k) {
    case 'pairing':
      if (i === 'double') void startPairing();
      return;
    case 'idle':
      if (i === 'click') void startListening();
      else if (i === 'up') void openHistory();
      else if (i === 'down') {
        if (targetsSupported) void openTargets();
        else set({ k: 'idle', note: '이 중계 서버는 대상 바꾸기를 지원하지 않음' });
      }
      return;
    case 'history':
      if (i === 'click') void openHistoryItem();
      else if (i === 'double') set({ k: 'idle', note: '' });
      else if (!st.busy && st.list.length) {
        st.index = moveIndex(st.index, i === 'down' ? 1 : -1, st.list.length);
        st.note = '';
        render();
      }
      return;
    case 'targets':
      if (i === 'click') void chooseTarget();
      else if (i === 'double') set({ k: 'idle', note: '대상 그대로' });
      else if (!st.busy && st.list.length) {
        st.index = moveIndex(st.index, i === 'down' ? 1 : -1, st.list.length);
        st.note = '';
        render();
      }
      return;
    case 'listening':
      if (i === 'click') st.rec.finish();
      else if (i === 'double') cancelListening();
      return;
    case 'transcribing':
      if (i === 'double') cancelTranscribing();
      return;
    case 'sttfail':
      if (i === 'click') void transcribeHeld();
      else if (i === 'double') cancelTranscribing('녹음을 버림');
      return;
    case 'confirm':
      if (i === 'click') void send(st);
      else if (i === 'double') set({ k: 'idle', note: '보내지 않음' });
      else {
        st.page = moveIndex(st.page, i === 'down' ? 1 : -1, st.pages.length);
        render();
      }
      return;
    case 'unsure':
      // Same key and transcript: the relay answers with the question it already has, or posts it now.
      if (i === 'click') void send(st.from);
      else if (i === 'double') set({ k: 'idle', note: '보냈는지는 위로 쓸기로 확인' });
      return;
    case 'ended':
      if (st.end !== 'done' && i === 'click') void recheck();
      else if (i === 'click' || (i === 'double' && st.end !== 'done')) {
        if (st.back) set({ k: 'history', list: st.back.list, index: st.back.index, note: '', busy: false });
        else set({ k: 'idle', note: '' });
      }
      return;
    case 'awaiting':
      if (i === 'double') set({ k: 'idle', note: '답은 위로 쓸기로 다시 보기' });
      return;
    case 'reply':
      if (i === 'click') {
        if (st.back) set({ k: 'history', list: st.back.list, index: st.back.index, note: '', busy: false });
        else set({ k: 'idle', note: '' });
      }
      else if (i === 'double') {
        // Stop, or read this reply from the start (the only way to read aloud).
        if (speaker.speaking) speaker.stop();
        else if (!st.text) log('읽을 답 없음');
        else if (!readAloud(st.text)) log('읽기 불가');
      } else if (i === 'down' && st.page < st.pages.length - 1) {
        st.page++;
        render();
      } else if (i === 'up' && st.page > 0) {
        st.page--;
        render();
      }
      return;
    case 'error':
      if (i !== 'click') return;
      if (token) set({ k: 'idle', note: '' });
      else void startPairing();
      return;
    default:
      return;
  }
}

/** The connection may be back: one automatic look at a wait that ended offline. */
function recheckOnce(): void {
  if (st.k !== 'ended' || st.end !== 'offline' || st.rechecked) return;
  st.rechecked = true;
  void recheck();
}

function onHubEvent(ev: EvenHubEvent): void {
  if (ev.audioEvent) return onAudio(ev.audioEvent.audioPcm);
  const sys = ev.sysEvent;
  const txt = ev.textEvent;
  if (!sys && !txt && !ev.listEvent) return;
  // Protobuf omits 0, so CLICK (0) can arrive with eventType undefined.
  const t = sys?.eventType ?? txt?.eventType ?? ev.listEvent?.eventType ?? OsEventTypeList.CLICK_EVENT;
  switch (t) {
    case OsEventTypeList.CLICK_EVENT:
      return onInput('click');
    case OsEventTypeList.DOUBLE_CLICK_EVENT:
      return onInput('double');
    case OsEventTypeList.SCROLL_TOP_EVENT:
      return onInput('up');
    case OsEventTypeList.SCROLL_BOTTOM_EVENT:
      return onInput('down');
    case OsEventTypeList.FOREGROUND_EXIT_EVENT:
      // A recording goes on (owner decision 2026-12-20; sound kept coming through lock and app switch on the glasses).
      // If the sound stops after all, the recorder ends it and what was heard is recognised; sending still needs a press.
      return log('앱 뒤로');
    case OsEventTypeList.FOREGROUND_ENTER_EVENT:
      log('앱 앞으로');
      // Resume a wait that may have been cut while away; the relay kept the request going.
      if (st.k === 'awaiting' && st.requestId) {
        gen++;
        void follow(st.requestId, null, st.endsAt);
      }
      recheckOnce();
      return;
    default:
      return;
  }
}

// Phone page buttons mirror the glasses inputs (handy in the simulator and for checking on the phone).
for (const [id, i] of [['b-click', 'click'], ['b-double', 'double'], ['b-up', 'up'], ['b-down', 'down']] as const) {
  $(id).addEventListener('click', () => onInput(i));
}
function showLiveButton(): void {
  $('b-live').textContent = `말하는 동안 글자 보기: ${!liveOffered ? '서버가 지원하지 않음' : liveWanted ? '켬' : '끔 (보내기 전에 확인)'}`;
}
$('b-live').addEventListener('click', () => {
  liveWanted = !liveWanted;
  void bridge?.setLocalStorage(K_LIVE, liveWanted ? '1' : '0').catch(() => false);
  showLiveButton();
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && st.k === 'listening') st.live?.hidden();
});
$('b-playback').addEventListener('click', () => setPlayback(!speaker.forcePlayback));
window.addEventListener('online', recheckOnce);
audioSession()?.addEventListener('statechange', () => log(`오디오 상태 ${sessionInfo()}`));
$('b-unpair').addEventListener('click', async () => {
  token = '';
  await bridge?.setLocalStorage(K_TOKEN, '');
  log('이 휴대폰의 기기 토큰을 지움 (서버 쪽 폐기는 Mac에서 admin revoke-device)');
  void startPairing();
});

async function main(): Promise<void> {
  log(`시작 ${VERSION} relay=${RELAY}`);
  render();
  bridge = await waitForEvenAppBridge();
  bridge.onEvenHubEvent(onHubEvent);
  const page = () => ({
    containerTotalNum: 1,
    textObject: [new TextContainerProperty({ xPosition: 0, yPosition: 0, width: 576, height: 288, containerID: 1, containerName: 'main', content: lensText(), isEventCapture: 1 })],
  });
  const result = await bridge.createStartUpPageContainer(new CreateStartUpPageContainer(page()));
  pageReady = result === StartUpPageCreateResult.success;
  // A WebView reload (dev server, re-scan) finds the startup page already there → "invalid"; rebuild it instead.
  if (result === StartUpPageCreateResult.invalid) pageReady = await bridge.rebuildPageContainer(new RebuildPageContainer(page())).catch(() => false);
  log(`화면 생성 → ${result}${result === StartUpPageCreateResult.invalid ? ` (다시 만들기 ${pageReady})` : ''}`);
  if (await bridge.getLocalStorage(K_SPEAK_OLD).catch(() => '')) void bridge.setLocalStorage(K_SPEAK_OLD, '').catch(() => false);
  setPlayback((await bridge.getLocalStorage(K_PLAYBACK).catch(() => '')) === '1', false);
  log(`읽기는 답 화면 두 번으로만 · playback 고정 ${speaker.forcePlayback ? '켬' : '끔'} · 오디오 ${sessionInfo()}`);
  liveWanted = (await bridge.getLocalStorage(K_LIVE).catch(() => '')) !== '0';
  token = (await bridge.getLocalStorage(K_TOKEN).catch(() => '')) || '';
  if (!token) return void startPairing();
  await idleWithTarget('');
}

/** Idle after start/pairing: ask the relay for this device's current target (last used, else Chris 기본). */
async function idleWithTarget(note: string): Promise<void> {
  set({ k: 'idle', note });
  const myGen = gen;
  try {
    const t = await loadTargets();
    if (gen !== myGen || st.k !== 'idle') return;
    set({ k: 'idle', note: t?.notice ?? note });
  } catch (e) {
    if (gen !== myGen || (await handleAuthError(e))) return;
    if (st.k === 'idle') set({ k: 'idle', note: `대상 확인 실패: ${errorText(e)}` });
  }
}

main().catch((e) => log(`시작 오류 ${String(e)}`));
