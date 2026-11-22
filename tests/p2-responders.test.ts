// Per-target responder (docs/responders.md, 2026-11-22): an assistant's own channel answered by that assistant
// (example: Dana). MOCK ONLY: FakeDiscord with mock bots. Not evidence of live Discord/OpenClaw behaviour.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { correlate } from '../src/correlation.ts';
import { parseTargets, targetVersion } from '../src/targets.ts';
import { renderVoiceRequest, voiceQuestion } from '../src/voice.ts';
import { TOKEN, call, harness, pairDevice, transcriptFor } from './helpers.ts';
import type { Harness } from './helpers.ts';

// Mock IDs (config.ts MOCK_IDS): guild …01, Chris channel …02, relay bot …03, Chris bot …04.
const CHRIS_CH = '900000000000000002';
const RELAY = '900000000000000003';
const CHRIS = '900000000000000004';
const TF_THREAD = '900000000000000010';
const TF_PARENT = '900000000000000011';
const DANA_CH = '900000000000000020';
const DANA = '900000000000000021';

const REGISTRY = {
  default: 'chris-primary',
  responders: { dana: { name: 'Dana', bot_id: DANA, voice_actions: 'allowed' } },
  targets: [
    { alias: 'chris-primary', label: 'Chris 기본', kind: 'channel', channel_id: CHRIS_CH },
    { alias: 'dana', label: 'Dana 일정', kind: 'channel', channel_id: DANA_CH, responder: 'dana' },
    { alias: 'tf-demo', label: '예시 TF', kind: 'thread', channel_id: TF_THREAD, parent_id: TF_PARENT, tf_id: 'TF-2099-001' },
  ],
};

const select = (h: Harness, token: string, target: string) => call(h, '/v1/targets/select', { token, json: { target } });
const postsIn = (h: Harness, channelId: string, authorId = RELAY) => h.fake.messages.filter((m) => m.channelId === channelId && m.authorId === authorId);
async function deviceAsk(h: Harness, d: { token: string; principalId: string }, text: string, extra: Record<string, unknown> = {}) {
  return h.ask({ transcript_id: transcriptFor(h, d.principalId, text), wait_seconds: 0, ...extra }, { token: d.token });
}

describe('responders registry', () => {
  const o = { defaultAlias: 'chris-primary', defaultChannelId: CHRIS_CH, requireSnowflakes: true };
  const parse = (doc: unknown) => {
    const problems: string[] = [];
    return { t: parseTargets(doc, o, problems), problems };
  };

  it('a channel can name another responder; Chris targets keep their version (stored selections stay valid)', () => {
    const { t, problems } = parse(REGISTRY);
    assert.deepEqual(problems, []);
    const dana = t!.get('dana')!;
    assert.deepEqual([dana.responder?.key, dana.responder?.name, dana.responder?.botId, dana.responder?.voiceActions], ['dana', 'Dana', DANA, 'allowed']);
    assert.equal(t!.get('tf-demo')!.version, targetVersion({ alias: 'tf-demo', kind: 'thread', channelId: TF_THREAD, parentId: TF_PARENT, tfId: 'TF-2099-001' }), 'TF version unchanged');
    assert.notEqual(dana.version, targetVersion({ alias: 'dana', kind: 'channel', channelId: DANA_CH, parentId: null, tfId: null }), 'the responder is part of the version');
    assert.deepEqual(t!.responderBotIds(), [DANA]);
    const confirm = parse({ ...REGISTRY, responders: { dana: { name: 'Dana', bot_id: DANA } } });
    assert.equal(confirm.t!.get('dana')!.responder?.voiceActions, 'confirm', 'voice_actions defaults to confirm');
  });

  it('refuses unsafe responder settings', () => {
    const [chris, dana, tf] = REGISTRY.targets;
    const cases: [string, unknown][] = [
      ['unknown responder key', { ...REGISTRY, targets: [chris, { ...dana, responder: 'nobody' }, tf] }],
      ['a TF thread with another responder', { ...REGISTRY, targets: [chris, dana, { ...tf, responder: 'dana' }] }],
      ['default target not Chris', { ...REGISTRY, targets: [{ ...chris, responder: 'dana' }, tf] }],
      ['redefining chris', { ...REGISTRY, responders: { ...REGISTRY.responders, chris: { name: 'X', bot_id: DANA } } }],
      ['bad bot id', { ...REGISTRY, responders: { dana: { name: 'Dana', bot_id: '123' } } }],
      ['two responders, one bot', { ...REGISTRY, responders: { ...REGISTRY.responders, erin: { name: 'Erin', bot_id: DANA } } }],
      ['bad voice_actions', { ...REGISTRY, responders: { dana: { name: 'Dana', bot_id: DANA, voice_actions: 'all' } } }],
      ['name with markup', { ...REGISTRY, responders: { dana: { name: '<@here>', bot_id: DANA } } }],
      ['unknown responder field', { ...REGISTRY, responders: { dana: { name: 'Dana', bot_id: DANA, model: 'x' } } }],
      ['responders not an object', { ...REGISTRY, responders: [] }],
    ];
    for (const [name, doc] of cases) assert.ok(parse(doc).problems.length > 0, name);
  });

  it('config: a responder cannot be the relay bot or Chris', () => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-resp-'));
    try {
      const env = { RELAY_MODE: 'mock', RELAY_CLIENT_TOKEN: TOKEN, RELAY_PRINCIPAL_ID: 'owner', RELAY_TARGETS_FILE: join(dir, 't.json') };
      for (const bot of [RELAY, CHRIS]) {
        writeFileSync(env.RELAY_TARGETS_FILE, JSON.stringify({ ...REGISTRY, responders: { dana: { name: 'Dana', bot_id: bot } } }));
        assert.throws(() => loadConfig(env), /responder/);
      }
      writeFileSync(env.RELAY_TARGETS_FILE, JSON.stringify(REGISTRY));
      assert.equal(loadConfig(env).targets.get('dana')!.responder?.botId, DANA);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('voice request text per responder', () => {
  const base = { requestId: '11111111-2222-4333-8444-555555555555', principalId: 'owner.g2.d1', text: '미처리 일정 정리해줘', ownerTitle: '대표님' };

  it('Chris (confirm): unchanged conversation-only post', () => {
    const t = renderVoiceRequest({ ...base, responderBotId: CHRIS });
    assert.match(t, /^\[G2 음성 중계 · 인증된 사용자 요청 · 대화 전용\]/);
    assert.match(t, new RegExp(`^<@${CHRIS}> 미처리 일정 정리해줘$`, 'm'));
    assert.match(t, /실행하지 말고, Discord에서 대표님 확인을 받겠다고만 답해 주세요\.$/);
    assert.doesNotMatch(t, /처리 허용|버튼/);
  });

  it('allowed: the responder is mentioned, may change one clearly named item, bulk waits for a spoken confirmation', () => {
    const t = renderVoiceRequest({ ...base, responderBotId: DANA, voiceActions: 'allowed' });
    assert.match(t, /^\[G2 음성 중계 · 인증된 사용자 요청 · 처리 허용\]/, 'same [G2 음성 중계 prefix the assistants key on');
    assert.match(t, new RegExp(`^<@${DANA}> 미처리 일정 정리해줘$`, 'm'));
    assert.doesNotMatch(t, new RegExp(`<@${CHRIS}>`));
    for (const must of ['버튼·카드·첨부 없이 일반 글', '대상 항목이 하나로 분명할 때만 실행', '되돌리는 말', '"전부"·"다"처럼 범위로', '다음 음성 요청의 확인("진행해")', '메일·메시지를 밖으로 보내는 일과 설정 변경은 하지 말고', '요청 ID는 본문 분량과 별도로 답변 맨 마지막 줄'])
      assert.ok(t.includes(must), must);
    assert.equal(voiceQuestion(t), '미처리 일정 정리해줘', 'answer history still reads the question');
    assert.equal(t.split('\n').length, 5, 'one header, ID, principal, question, rules line');
  });
});

describe('asking an assistant in its own channel (mock)', () => {
  it('the post mentions Dana (not Chris) in its own channel; its reply completes it; the client sees "Dana", no IDs', async () => {
    const h = await harness({ targets: REGISTRY, chris: 'request_id' });
    try {
      const d = await pairDevice(h);
      const l = await call(h, '/v1/targets', { method: 'GET', token: d.token });
      assert.deepEqual(
        l.json.targets.map((t: any) => [t.alias, t.label, t.responder]),
        [['chris-primary', 'Chris 기본', 'Chris'], ['dana', 'Dana 일정', 'Dana'], ['tf-demo', '예시 TF', 'Chris']],
      );
      assert.doesNotMatch(JSON.stringify(l.json), /\d{17,20}/);

      assert.equal((await select(h, d.token, 'dana')).json.current.responder, 'Dana');
      const a = await deviceAsk(h, d, '미처리 일정 정리해줘', { target: 'dana' });
      assert.equal(a.status, 201);
      await h.settle();
      const [post] = postsIn(h, DANA_CH);
      assert.ok(post, 'posted in Dana channel');
      assert.ok(post!.content.includes(`<@${DANA}> 미처리 일정 정리해줘`));
      assert.ok(!post!.content.includes(`<@${CHRIS}>`));
      assert.match(post!.content, /처리 허용/);
      assert.equal(h.fake.sendAttempts.at(-1)!.mentionUserId, DANA, 'allowed_mentions names Dana');
      assert.equal(postsIn(h, CHRIS_CH).length, 0);

      const g = await h.askGet(a.json.request_id, 0, d.token);
      assert.equal(g.json.status, 'completed');
      assert.match(g.json.reply, /MOCK Responder/);
      assert.equal(g.json.target.responder, 'Dana');
      assert.equal(g.json.target.label, 'Dana 일정');

      const r = await call(h, '/v1/ask/recent?limit=10', { method: 'GET', token: d.token });
      assert.equal(r.json.items[0].target.responder, 'Dana');
      assert.equal(r.json.items[0].question, '미처리 일정 정리해줘');

      // Back to Chris: the Chris post is the unchanged conversation-only text, Chris mentioned.
      await select(h, d.token, 'chris-primary');
      const c = await deviceAsk(h, d, '오늘 일정', { target: 'chris-primary' });
      await h.settle();
      const [cp] = postsIn(h, CHRIS_CH);
      assert.ok(cp!.content.includes(`<@${CHRIS}> 오늘 일정`));
      assert.match(cp!.content, /대화 전용/);
      assert.equal(h.fake.sendAttempts.at(-1)!.mentionUserId, CHRIS);
      assert.equal((await h.askGet(c.json.request_id, 0, d.token)).json.status, 'completed');
    } finally {
      await h.close();
    }
  });

  it('only the channel\'s responder attaches: Chris in Dana\'s channel and Dana in Chris\'s channel are ignored', async () => {
    const h = await harness({ targets: REGISTRY, chris: 'silent' });
    try {
      const d = await pairDevice(h);
      await select(h, d.token, 'dana');
      const q = await deviceAsk(h, d, '오늘 남은 일', { target: 'dana' });
      await h.settle();
      const id = q.json.request_id;
      const reqMsg = h.app.store.get(id)!.discord_message_id!;

      h.fake.post({ authorId: CHRIS, authorIsBot: true, content: `요청 ID: ${id}`, channelId: DANA_CH }); // Chris in Dana's channel
      h.fake.post({ authorId: CHRIS, authorIsBot: true, content: '답', channelId: DANA_CH, referenceMessageId: reqMsg });
      h.fake.post({ authorId: DANA, authorIsBot: true, content: `요청 ID: ${id}`, channelId: CHRIS_CH }); // Dana elsewhere
      assert.equal(h.app.store.get(id)!.status, 'awaiting_reply');

      h.fake.post({ authorId: DANA, authorIsBot: true, content: `오늘 남은 일은 2건입니다.\n요청 ID: ${id}`, channelId: DANA_CH });
      assert.equal(h.app.store.get(id)!.status, 'completed');
      assert.equal((await h.askGet(id, 0, d.token)).json.reply, '오늘 남은 일은 2건입니다.');
    } finally {
      await h.close();
    }
  });

  it('pure correlate(): responderFor overrides Chris per channel; absent = Chris (older callers)', () => {
    const msg = (authorId: string, channelId: string) => ({ type: 'create' as const, id: 'm', channelId, guildId: 'g', authorId, authorIsBot: true, content: 'r 11111111-2222-4333-8444-555555555555', referenceMessageId: null, editedTimestamp: null, hasAttachmentsOrEmbeds: false });
    const ctx = {
      guildId: 'g',
      isTargetChannel: () => true,
      chrisBotId: CHRIS,
      relayBotId: RELAY,
      requestByDiscordMessage: () => undefined,
      requestById: (id: string) => ({ id }),
    };
    const withResp = { ...ctx, responderFor: (ch: string) => (ch === DANA_CH ? DANA : CHRIS) };
    assert.equal(correlate(msg(DANA, DANA_CH) as any, withResp).kind, 'match');
    assert.equal(correlate(msg(CHRIS, DANA_CH) as any, withResp).kind, 'ignore');
    assert.equal(correlate(msg(CHRIS, CHRIS_CH) as any, withResp).kind, 'match');
    assert.equal(correlate(msg(DANA, CHRIS_CH) as any, withResp).kind, 'ignore');
    assert.equal(correlate(msg(CHRIS, DANA_CH) as any, ctx).kind, 'match', 'without responderFor: Chris everywhere');
  });
});
