// The real app with live text switched on against the real relay (loopback, fake glasses, mock Discord, fake recognisers).
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { Segment } from '../src/live.ts';
import { back, double, down, front, net, press, resetRig, speak, startApp, stt, transcriber, until } from './app-rig.ts';
import { glasses } from './fixtures/even-hub-sdk.ts';
import { call, harness, pairDevice } from './helpers.ts';
import type { Harness } from './helpers.ts';

let h: Harness, token: string;
const live = { text: '', fail: false, seconds: [] as number[] };
const calls = (path: string) => net.calls.filter((c) => c === `POST ${path}`).length;

before(async () => {
  h = await harness({
    targets: {
      default: 'chris-primary',
      targets: [
        { alias: 'chris-primary', label: '기본 채널', kind: 'channel', channel_id: '900000000000000002' },
        { alias: 'other', label: '다른 방', kind: 'channel', channel_id: '900000000000000012' },
      ],
    },
    transcriber: transcriber as any,
    live: {
      available: () => true,
      warm() {},
      close() {},
      segments: async (pcm): Promise<Segment[]> => {
        live.seconds.push(pcm.length / 32_000);
        if (live.fail) throw new Error('down');
        return [{ end_s: 1, text: live.text }];
      },
    },
  });
  token = (await pairDevice(h)).token;
  await startApp({ main: new URL('../app/src/main.ts', import.meta.url).href, base: () => h.base, token });
});
after(async () => {
  net.stop();
  await h.close();
});
beforeEach(async () => {
  await resetRig();
  Object.assign(live, { fail: false, seconds: [] });
});

/** Speaks until `shown` is on the lens; live and final text are the same sentence unless `final` differs. */
async function say(text: string, o: { final?: string; seconds?: number } = {}): Promise<void> {
  live.text = text;
  stt.text = o.final ?? text;
  press();
  await until('마이크 준비 중');
  speak(o.seconds ?? 2);
  await until(new RegExp(`임시 문장[^]*${text.split(' ')[0]}`));
}
const asks = () => calls('/v1/ask');
const answer = async () => {
  h.fake.post({ authorId: h.app.config.chrisBotId, authorIsBot: true, content: `답\n요청 ID: ${glasses.storage.get('g2relay.lastRequestId')}` });
  await until('Chris 답');
  press();
  await until('누르기 = 말하기');
};
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('one press ends the recording and sends it', () => {
  it('the sentence that was on the lens goes to the target shown while recording, once, whatever else is pressed', async () => {
    const n = h.relayPosts();
    await say('세미나 준비 상황 알려 줘', { final: '세미나 준비 상황 알려줘.' });
    assert.match(glasses.lens, /→ 기본 채널[^]*누르기 = 보내기 · 두 번 = 취소/);
    const lenses: string[] = [];
    const watch = setInterval(() => lenses.push(glasses.lens), 2);
    for (let i = 0; i < 4; i++) press(); // repeated events of one press
    await until('답 기다리는 중');
    for (let i = 0; i < 3; i++) press();
    await pause(150);
    clearInterval(watch);
    assert.ok(!lenses.some((l) => l.includes('보낼까요')));
    assert.deepEqual([asks(), h.relayPosts(), stt.sizes], [1, n + 1, [64_000]]);
    const post = h.fake.postsBy(h.app.config.relayBotId).at(-1)!;
    assert.ok(post.content.includes('세미나 준비 상황 알려줘.'), 'the final sentence, not the live text');
    await answer();
  });

  it('a double press that arrives as press + double press sends nothing', async () => {
    const n = h.relayPosts();
    await say('보내지 않을 말 입니다 지금');
    press();
    await pause(400); // recognised long ago with these fakes
    assert.match(glasses.lens, /곧 보냄[^]*두 번 = 보내지 않음/);
    double();
    await until('취소함');
    await pause(700);
    assert.deepEqual([asks(), h.relayPosts()], [0, n]);
  });

  it('time or size limit: asks, even though the sentence is the one shown; a press then sends it', async () => {
    const n = h.relayPosts();
    await say('한도까지 이어진 긴 말 입니다');
    speak(119);
    await until(/보낼까요[^]*녹음 한도 120초에 끝남/);
    await pause(900);
    assert.deepEqual([asks(), h.relayPosts(), stt.sizes], [0, n, [3_840_000]]);
    press();
    await until('답 기다리는 중');
    assert.equal(h.relayPosts(), n + 1);
    await answer();
  });

  it('nothing said: no question; a made-up sentence from noise: asks', async () => {
    const n = h.relayPosts();
    for (const [made, lens] of [['', '말씀을 듣지 못했습니다'], ['(끝)', /보낼까요[^]*말소리가 아닐 수 있음/], ['시청해 주셔서 감사합니다.', /보낼까요[^]*글자가 나오지 않음/]] as const) {
      live.text = '';
      stt.text = made;
      press();
      await until('마이크 준비 중');
      speak(2);
      await until('(말하면 여기에 나옵니다)');
      press();
      await until(lens);
      await pause(900);
      if (made) double();
      await until('누르기 = 말하기');
    }
    assert.deepEqual([asks(), h.relayPosts()], [0, n]);
  });

  it('target changed while recording: not sent to either, the new one is shown and needs a press', async () => {
    const n = h.relayPosts();
    await say('어디로 가는지 중요한 말');
    assert.equal((await call(h, '/v1/targets/select', { token, json: { target: 'other' } })).status, 200);
    press();
    await until(/보낼까요[^]*→ 다른 방[^]*대화 대상이 바뀜/);
    await pause(900);
    assert.deepEqual([asks(), h.relayPosts()], [0, n]);
    double();
    await until('보내지 않음');
    assert.equal((await call(h, '/v1/targets/select', { token, json: { target: 'chris-primary' } })).status, 200);
    down(); // the list reloads the target on the app's side too
    await until('기본 채널');
    double();
    await until('누르기 = 말하기');
  });

  it('recognition fails: nothing sent, one press recognises the same recording again and sends it once', async () => {
    const n = h.relayPosts();
    stt.fail = 2; // the finish and the upload after it
    await say('다시 해서 보낼 말 입니다');
    press();
    await until(/인식하지 못함[^]*다시 인식해서 보내기/);
    await pause(900);
    assert.deepEqual([asks(), h.relayPosts()], [0, n]);
    press();
    await until('답 기다리는 중');
    assert.deepEqual([asks(), h.relayPosts()], [1, n + 1]);
    await answer();
  });

  it('target busy or the answer to the send lost: never sent again by itself', async () => {
    const n = h.relayPosts();
    await say('먼저 보낸 질문 하나 입니다');
    press();
    await until('답 기다리는 중');
    const first = glasses.storage.get('g2relay.lastRequestId');
    double(); // close the waiting screen; the question goes on
    await until('누르기 = 말하기');
    await say('아직 못 보내는 질문 입니다');
    press();
    await until(/보낼까요[^]*이전 질문/);
    await pause(900);
    assert.deepEqual([asks(), h.relayPosts()], [2, n + 1]);
    h.fake.post({ authorId: h.app.config.chrisBotId, authorIsBot: true, content: `답\n요청 ID: ${first}` });
    await until(() => h.app.store.get(first!)!.status === 'completed');
    double();
    await until('보내지 않음');
    net.loseAnswer = 1;
    await say('응답이 사라진 질문 하나 입니다');
    press();
    await until('전송 확인 안 됨');
    await pause(900);
    assert.deepEqual([asks(), h.relayPosts()], [3, n + 2]);
    press();
    await until('답 기다리는 중');
    assert.equal(h.relayPosts(), n + 2);
    await answer();
  });
});

describe('live text, app and relay together', () => {
  it('provisional text while speaking; a final sentence that differs from it is shown and only a press sends it', async () => {
    const n = h.relayPosts();
    live.text = '임시로 들린 문장 입니다 끝';
    stt.text = '최종으로 확정된 문장입니다';
    press();
    await until('마이크 준비 중');
    speak(2);
    await until(/임시 문장[^]*임시로 들린/);
    assert.ok(!/전송|보낼까요/.test(glasses.lens));
    speak(1);
    press();
    await until(/보낼까요[^]*화면에 나온 글자와 다름/);
    assert.ok(glasses.lens.includes('최종으로 확정된') && !glasses.lens.includes('임시로'));
    assert.deepEqual([calls('/v1/live/finish'), calls('/v1/transcriptions'), stt.sizes], [1, 0, [96_000]]);
    assert.equal(h.relayPosts(), n);
    press();
    await until('답 기다리는 중');
    assert.equal(h.relayPosts(), n + 1);
    assert.ok(!h.fake.postsBy(h.app.config.relayBotId).at(-1)!.content.includes('임시로'));
    h.fake.post({ authorId: h.app.config.chrisBotId, authorIsBot: true, content: `답\n요청 ID: ${glasses.storage.get('g2relay.lastRequestId')}` });
    await until('Chris 답');
    press();
  });

  it('live recogniser down: the lens says so, the same recording is recognised the old way', async () => {
    live.fail = true;
    stt.text = '한 번에 인식한 문장';
    press();
    await until('마이크 준비 중');
    speak(2);
    await until('실시간 표시 중단, 녹음은 계속');
    speak(1);
    press();
    await until('한 번에 인식한 문장');
    assert.match(glasses.lens, /보낼까요[^]*실시간 표시가 중단됨/);
    assert.deepEqual([calls('/v1/live/finish'), calls('/v1/transcriptions'), stt.sizes], [0, 1, [96_000]]);
    double();
  });

  it('final recognition fails: an error and another try with the same audio, never the provisional text', async () => {
    live.text = '임시로 들린 문장 입니다 끝';
    stt.text = '다시 해서 나온 문장';
    stt.fail = 2; // the finish and the upload after it
    press();
    await until('마이크 준비 중');
    speak(2);
    await until('임시로 들린');
    press();
    await until('인식하지 못함');
    assert.ok(!glasses.lens.includes('임시로'));
    press();
    await until('다시 해서 나온 문장');
    assert.deepEqual(stt.sizes, [64_000, 64_000, 64_000]);
    double();
  });

  it('cancelled while speaking: nothing recognised, nothing posted, audio released', async () => {
    const n = h.relayPosts();
    press();
    await until('마이크 준비 중');
    speak(2);
    await until('임시 문장');
    double();
    await until(/취소/);
    await until(() => calls('/v1/live/cancel') > 0);
    assert.deepEqual([stt.sizes, h.relayPosts()], [[], n]);
  });

  it('locked or another app while speaking: recording and live text go on, nothing is sent without a press', async () => {
    const n = h.relayPosts();
    live.text = '임시로 들린 문장 입니다 끝';
    stt.text = '잠금을 지나 확정된 문장';
    press();
    await until('마이크 준비 중');
    speak(1);
    await until('임시 문장');
    back();
    speak(2);
    await until('임시로 들린');
    front();
    press();
    await until('잠금을 지나 확정된 문장');
    assert.deepEqual([calls('/v1/live/finish'), calls('/v1/live/cancel'), calls('/v1/transcriptions'), stt.sizes], [1, 0, 0, [96_000]]);
    double();
    await until('누르기 = 말하기');
    assert.equal(h.relayPosts(), n);
  });
});
