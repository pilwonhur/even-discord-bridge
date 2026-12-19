// Released app 0.7 with the new relay: the state between the relay's deployment and the app's. Starts with a released
// relay that is replaced while a question waits. Temporary database, mock Discord. npm run test:compat
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { double, net, press, resetRig, speak, startApp, stt, toConfirm, transcriber, until, up } from '../app-rig.ts';
import { glasses } from '../fixtures/even-hub-sdk.ts';
import { harness } from '../helpers.ts';
import { unpackReleased } from './released.ts';

const released = unpackReleased();
const dir = mkdtempSync(join(tmpdir(), 'relay-compat-'));
let h: any;
const lastId = () => h.app.store.listRecent(1)[0].id as string; // the released app stores it late
const answer = (text: string) => h.fake.post({ authorId: h.app.config.chrisBotId, authorIsBot: true, content: `${text}\n요청 ID: ${lastId()}` });
const posts = () => h.relayPosts() as number;
const row = () => h.app.store.get(lastId());
/** Posted and waiting. The released app says so on the lens before the relay has even stored the question. */
const waiting = () => until(() => row()?.status === 'awaiting_reply');

before(async () => {
  const old = await import(released.url('tests/helpers.ts'));
  h = await old.harness({ transcriber: transcriber as any, dir });
  await startApp({ main: released.url('app/src/main.ts'), base: () => h.base, token: (await old.pairDevice(h)).token });
});
after(async () => {
  net.stop();
  await h.close();
  rmSync(dir, { recursive: true, force: true });
  released.remove();
});
beforeEach(async () => {
  await resetRig();
  h.advance(1_000); // questions need different creation times for lastId()
});

describe('released app, relay upgraded', () => {
  it('upgrade while a question waits: pairing, deadline and answer survive migration 4', async () => {
    await toConfirm('올리는 동안의 질문');
    press();
    await until('답 기다리는 중');
    await waiting();
    const { deadline_at } = row();
    const t = h.clock.t;
    const fake = h.fake;
    await h.close();
    h = await harness({ transcriber: transcriber as any, dir, fake });
    h.clock.t = t + 60_000;
    assert.equal(row().deadline_at, deadline_at, 'a waiting question keeps its 120 s');
    answer('올린 뒤에 온 답');
    await until('올린 뒤에 온 답', 10_000);
    assert.equal(posts(), 1);
    press();
    // From here on with the mock Discord of the same version as the relay (its injected errors are that version's).
    const t2 = h.clock.t;
    await h.close();
    h = await harness({ transcriber: transcriber as any, dir });
    h.clock.t = t2;
  });

  it('a short question and its answer', async () => {
    const n = posts();
    await toConfirm('세미나 언제야');
    press();
    await until('답 기다리는 중');
    await waiting();
    answer('세 시입니다');
    await until('세 시입니다');
    assert.equal(posts(), n + 1);
    press();
  });

  it('its 30 s recording is accepted', async () => {
    stt.text = '삼십 초 질문';
    press();
    await until('마이크 준비 중');
    speak(40);
    await until('보낼까요?');
    assert.deepEqual(stt.sizes, [960_000]);
    double();
  });

  it('waits 240 s: 239.999 s is an answer in time', async () => {
    await toConfirm('오래 걸리는 질문');
    press();
    await until('답 기다리는 중');
    await waiting();
    h.clock.t = row().sent_at + 239_999;
    answer('마감 직전 답');
    await until('마감 직전 답');
    assert.ok(!glasses.lens.includes('늦은 답'));
    press();
  });

  it('240.000 s: over, and the late answer is in the history', async () => {
    await toConfirm('답 없는 질문');
    press();
    await until('답 기다리는 중');
    await waiting();
    h.clock.t = row().sent_at + 240_000;
    await until('제한 시간 안에 답하지 않았습니다');
    answer('뒤늦은 답');
    press();
    await until('누르기 = 말하기');
    up();
    await until('늦은 답');
    double();
  });

  it('lost answer to the send: one post, and the answer is found in the history', async () => {
    const n = posts();
    await toConfirm('응답이 사라진 질문');
    net.loseAnswer = 1;
    press();
    await until('연결 안 됨');
    assert.equal(posts(), n + 1);
    press();
    await until('누르기 = 말하기');
    up();
    await until(/응답이 사라진 질문[^]*답 기다리는 중/);
    press();
    await until(/전송됨|답 기다리는 중/);
    answer('찾은 답');
    await until('찾은 답');
    press();
    await until('지난 답 (');
    double();
  });

  it('unknown delivery: keeps waiting as it always did, without flooding the relay', async () => {
    h.fake.injectFault({ kind: 'unknown_without_post' });
    await toConfirm('모르는 질문');
    const n = net.calls.length;
    press();
    await until('답 기다리는 중');
    await new Promise((r) => setTimeout(r, 1_500));
    assert.ok(net.calls.length - n <= 3, net.calls.slice(n).join(', '));
    double();
  });
});
