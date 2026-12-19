// The real app (app/src/main.ts) against the real relay over loopback HTTP: fake glasses SDK, fake DOM, mock Discord,
// synthetic PCM, injected relay clock. Shows the wiring of PRD §3 A/B; it says nothing about the glasses or the iPhone.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { back, double, down, front, net, online, press, resetRig, speak, startApp, stt, toConfirm, transcriber, until, up } from './app-rig.ts';
import { glasses } from './fixtures/even-hub-sdk.ts';
import { chrisSays, harness, pairDevice } from './helpers.ts';
import type { Harness } from './helpers.ts';

let h: Harness;
const posts = () => h.relayPosts();
const lastId = () => glasses.storage.get('g2relay.lastRequestId')!;
const answer = (text: string) => chrisSays(h, `${text}\n요청 ID: ${lastId()}`);

before(async () => {
  h = await harness({ transcriber: transcriber as any });
  await startApp({ main: new URL('../app/src/main.ts', import.meta.url).href, base: () => h.base, token: (await pairDevice(h)).token });
});

after(async () => {
  net.stop();
  await h.close();
});

beforeEach(resetRig);

describe('voice question, app and relay together', () => {
  it('a 1,100-character question: read in pages, sent whole from a later page, answered', async () => {
    const n = posts();
    const text = '가나다라 '.repeat(220).slice(0, 1099) + '끝';
    await toConfirm(text);
    assert.match(glasses.lens, /1\/\d+ · 1,100자/);
    assert.match(glasses.lens, /→ /);
    down();
    await until(/ 2\/\d+ · 1,100자/);
    up();
    await until(/ 1\/\d+ · /);
    down();
    press();
    await until('답 기다리는 중');
    assert.match(glasses.lens, /\d+초 \/ 240초/);
    assert.equal(posts(), n + 1);
    assert.ok(h.fake.postsBy(h.app.config.relayBotId).at(-1)!.content.includes(text));
    assert.deepEqual(glasses.mic, [true, false]);
    answer('준비 끝났습니다');
    await until('준비 끝났습니다');
    assert.ok(!glasses.lens.includes('늦은 답'));
    press();
  });

  it('1,101 characters: shown with the reason, a press sends nothing', async () => {
    const n = posts();
    await toConfirm('나'.repeat(1101));
    assert.match(glasses.lens, /1,101자 · 최대 1,100자 — 나눠서 다시 말해 주세요/);
    press();
    await new Promise((r) => setTimeout(r, 200));
    assert.match(glasses.lens, /보낼 수 없음/);
    assert.ok(!net.calls.some((c) => c === 'POST /v1/ask'));
    assert.equal(posts(), n);
    double();
  });

  it('cancel during recognition: the result never shows, and the next question works at once', async () => {
    let release!: () => void;
    stt.hold = new Promise((r) => (release = r));
    stt.text = '취소한 말';
    press();
    await until('마이크 준비 중');
    speak();
    press();
    await until('인식 중');
    await until(() => stt.sizes.length === 1);
    double();
    await until('취소함');
    await until(() => stt.aborted === 1);
    release();
    stt.hold = null;
    await new Promise((r) => setTimeout(r, 250));
    assert.match(glasses.lens, /취소함/);
    await toConfirm('다음 말');
    assert.match(glasses.lens, /다음 말/);
    double();
  });

  it('a microphone that never confirms closing blocks nothing', async () => {
    glasses.closeHangs = true;
    await toConfirm('닫힘 응답 없음');
    double();
  });

  it('locked or another app while recording: it goes on, one recognition of all of it, sent only by a press', async () => {
    const n = posts();
    stt.text = '잠근 동안에도 이어진 말';
    press();
    await until('마이크 준비 중');
    speak(1);
    await until('듣는 중');
    back();
    speak(2);
    assert.ok(!glasses.mic.includes(false) && !net.calls.some((c) => c.includes('transcriptions')), 'still recording');
    front();
    speak(1);
    press();
    await until('잠근 동안에도 이어진 말');
    assert.match(glasses.lens, /보낼까요/);
    await until(() => glasses.mic.at(-1) === false);
    assert.deepEqual([stt.sizes, posts()], [[128_000], n]);
    double();
    await until('누르기 = 말하기');
    assert.equal(posts(), n);
  });

  it('cancelled while in the background: still cancelled', async () => {
    press();
    await until('마이크 준비 중');
    speak();
    await until('듣는 중');
    back();
    double();
    await until('취소함');
    front();
    await until(() => glasses.mic.at(-1) === false);
    assert.equal(stt.sizes.length, 0);
  });

  it('recognition failed: the same recording again on a press, not by itself', async () => {
    stt.fail = 1;
    stt.text = '다시 인식된 말';
    press();
    await until('마이크 준비 중');
    speak(2);
    press();
    await until('인식하지 못함');
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(stt.sizes.length, 1, 'no automatic retry');
    press();
    await until('다시 인식된 말');
    assert.deepEqual(stt.sizes, [64_000, 64_000]);
    double();
  });

  it('lost answer to the send: asks before doing anything, and one post in total', async () => {
    const n = posts();
    await toConfirm('응답이 사라진 질문');
    net.loseAnswer = 1;
    press();
    await until('전송 확인 안 됨');
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(net.calls.filter((c) => c === 'POST /v1/ask').length, 1, 'no automatic resend');
    press();
    await until('답 기다리는 중');
    assert.equal(posts(), n + 1);
    answer('한 번만 게시됨');
    await until('한 번만 게시됨');
    press();
  });

  it('target busy: the sentence stays with the reason and can be sent afterwards', async () => {
    await toConfirm('첫 질문');
    press();
    await until('답 기다리는 중');
    const first = lastId();
    double();
    await until('누르기 = 말하기');
    await toConfirm('둘째 질문');
    press();
    await until(/이전 질문의 답을 기다리는 중 \(최대 \d+초\)/);
    assert.match(glasses.lens, /둘째 질문/);
    chrisSays(h, `첫 답\n요청 ID: ${first}`);
    press();
    await until('답 기다리는 중');
    answer('둘째 답');
    await until('둘째 답');
    press();
  });

  it('certainly not posted: back to the sentence, the next press posts it once', async () => {
    const n = posts();
    h.fake.injectFault({ kind: 'not_sent' });
    await toConfirm('못 올라간 질문');
    press();
    await until('전송 실패');
    assert.match(glasses.lens, /못 올라간 질문/);
    press();
    await until('답 기다리는 중');
    assert.equal(posts(), n + 1);
    answer('이제 됨');
    await until('이제 됨');
    press();
  });

  it('no answer in 240 s: 시간 초과; the late answer is in the history', async () => {
    await toConfirm('답 없는 질문');
    press();
    await until('답 기다리는 중');
    h.advance(240_000);
    await until('시간 초과');
    answer('뒤늦은 답');
    press();
    await until('누르기 = 말하기');
    up();
    await until('늦은 답');
    press();
    await until('뒤늦은 답');
    assert.match(glasses.lens, /\(늦은 답\)/);
    press(); // back to the list
    await until('지난 답');
    double();
  });

  it('offline at the deadline: not "no answer"; back online the answer that came in time is normal', async () => {
    const n = posts();
    await toConfirm('연결이 끊긴 질문');
    press();
    await until('답 기다리는 중');
    double();
    await until('누르기 = 말하기');
    h.advance(238_000);
    up();
    await until('연결이 끊긴 질문');
    press(); // reopened: the time already spent counts
    await until(/23[89]초 \/ 240초/);
    net.down = true;
    back();
    front();
    answer('끊긴 사이 도착');
    await until('확인 불가 · 연결 끊김', 8_000);
    net.down = false;
    online();
    await until('끊긴 사이 도착');
    assert.ok(!glasses.lens.includes('늦은 답'));
    assert.equal(posts(), n + 1);
    press();
    await until('지난 답'); // it was opened from the history list
    double();
  });

  it('unknown whether posted: said at once, and the app never sends it again', async () => {
    h.fake.injectFault({ kind: 'unknown_without_post' });
    const n = posts();
    await toConfirm('게시 여부를 모르는 질문');
    press();
    await until('게시 확인 불가 · Discord에서 확인');
    assert.equal(posts(), n);
    assert.equal(net.calls.filter((c) => c === 'POST /v1/ask').length, 1);
    double();
  });
});
