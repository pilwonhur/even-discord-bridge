// App 0.8 with the released relay: the order that should not happen (relay first, then app) and a relay rolled back
// under a waiting app. Temporary database, mock Discord. npm run test:compat
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { double, down, net, press, resetRig, speak, startApp, stt, toConfirm, transcriber, until } from '../app-rig.ts';
import { glasses } from '../fixtures/even-hub-sdk.ts';
import { harness, pairDevice } from '../helpers.ts';
import { unpackReleased } from './released.ts';

const released = unpackReleased();
const dir = mkdtempSync(join(tmpdir(), 'relay-compat-'));
let old: typeof import('../helpers.ts');
let h: any;
const lastId = () => glasses.storage.get('g2relay.lastRequestId')!;
const answer = (text: string) => h.fake.post({ authorId: h.app.config.chrisBotId, authorIsBot: true, content: `${text}\n요청 ID: ${lastId()}` });
const posts = () => h.relayPosts() as number;

before(async () => {
  old = await import(released.url('tests/helpers.ts'));
  h = await harness({ transcriber: transcriber as any, dir });
  await startApp({ main: new URL('../../app/src/main.ts', import.meta.url).href, base: () => h.base, token: (await pairDevice(h)).token });
});
after(async () => {
  net.stop();
  await h.close();
  rmSync(dir, { recursive: true, force: true });
  released.remove();
});
beforeEach(resetRig);

describe('new app, relay rolled back to the released version', () => {
  it('rollback while a question waits: same database, still 240 s, the answer arrives, nothing posted twice', async () => {
    await toConfirm('되돌리는 동안의 질문');
    press();
    await until('답 기다리는 중');
    const t = h.clock.t;
    const fake = h.fake;
    await h.close();
    h = await old.harness({ transcriber: transcriber as any, dir, fake });
    h.clock.t = t + 200_000; // past the 120 s of the released version
    h.app.service.sweep();
    assert.equal(h.app.store.get(lastId()).status, 'awaiting_reply', 'the stored deadline counts');
    await until(/답 기다리는 중 \d+초/);
    answer('되돌린 뒤에 온 답');
    await until('되돌린 뒤에 온 답', 10_000);
    assert.ok(!glasses.lens.includes('늦은 답'));
    assert.equal(posts(), 1);
    press();
    // From here on with the mock Discord of the same version as the relay (its injected errors are that version's).
    const t2 = h.clock.t;
    await h.close();
    h = await old.harness({ transcriber: transcriber as any, dir });
    h.clock.t = t2;
  });

  it('a short question works; waiting shows no total the relay did not give', async () => {
    const n = posts();
    await toConfirm('세미나 언제야');
    assert.match(glasses.lens, /보낼까요\? · 7자/);
    press();
    await until('답 기다리는 중');
    assert.ok(!/초 \/ \d+초/.test(glasses.lens), glasses.lens);
    answer('세 시입니다');
    await until('세 시입니다');
    assert.equal(posts(), n + 1);
    press();
  });

  it('records 30 s only, so nothing said is thrown away', async () => {
    stt.text = '삼십 초 질문';
    press();
    await until('(최대 30초)');
    speak(40);
    await until('보낼까요?');
    assert.deepEqual(stt.sizes, [960_000]);
    double();
  });

  it('more than 500 characters: blocked with the limit of that relay, readable in full', async () => {
    const n = posts();
    await toConfirm('가'.repeat(501));
    assert.match(glasses.lens, /501자 · 최대 500자/);
    down();
    await until(/ 2\/\d · 501자/);
    press();
    assert.ok(!net.calls.includes('POST /v1/ask'));
    assert.equal(posts(), n);
    double();
    await until('보내지 않음');
    await toConfirm('나'.repeat(500));
    assert.match(glasses.lens, /보낼까요/);
    double();
  });

  it('lost answer: the press asks with the same key; one post', async () => {
    const n = posts();
    await toConfirm('응답이 사라진 질문');
    net.loseAnswer = 1;
    press();
    await until('전송 확인 안 됨');
    press();
    await until('답 기다리는 중');
    assert.equal(posts(), n + 1);
    answer('한 번만');
    await until('한 번만');
    press();
  });

  it('waits as long as that relay does: 119.999 s still waiting, 120 s over', async () => {
    await toConfirm('답 없는 질문');
    press();
    await until('답 기다리는 중');
    h.advance(119_999);
    h.app.service.sweep();
    await new Promise((r) => setTimeout(r, 400)); // two rounds of the relay's 200 ms wait loop
    assert.match(glasses.lens, /답 기다리는 중/);
    h.advance(1);
    h.app.service.sweep();
    await until('시간 초과');
    press();
  });

  it('not posted / not known: said as such, never sent by itself', async () => {
    const n = posts();
    h.fake.injectFault({ kind: 'not_sent' });
    await toConfirm('못 올라간 질문');
    press();
    await until('전송 실패');
    press();
    await until('누르기 = 말하기');
    h.fake.injectFault({ kind: 'unknown_without_post' });
    await toConfirm('모르는 질문');
    press();
    await until('게시 확인 불가');
    assert.equal(net.calls.filter((c) => c === 'POST /v1/ask').length, 2);
    assert.equal(posts(), n);
    double();
  });
});
