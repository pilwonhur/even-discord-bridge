// Multi-target routing (docs/multi-target.md). MOCK ONLY: FakeDiscord and
// mock Chris; a stubbed fetch for the real adapter's checks. Not evidence of live Discord/TF behaviour.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { correlate } from '../src/correlation.ts';
import { FakeDiscord } from '../src/discord/fake.ts';
import { RealDiscord, toIncoming } from '../src/discord/real.ts';
import type { IncomingMessage } from '../src/discord/types.ts';
import { createLogger } from '../src/log.ts';
import { autoLabel, legacyTargets, parseTargets, parseTfThreadName, targetVersion } from '../src/targets.ts';
import { TOKEN, VOICE_TOKEN, call, harness, pairDevice, transcriptFor } from './helpers.ts';
import type { Harness } from './helpers.ts';

// Mock IDs (config.ts MOCK_IDS): guild …01, Chris channel …02, relay bot …03, Chris bot …04.
const GUILD = '900000000000000001';
const CHRIS_CH = '900000000000000002';
const RELAY = '900000000000000003';
const CHRIS = '900000000000000004';
const TF_THREAD = '900000000000000010';
const TF_PARENT = '900000000000000011';
const OTHER_CH = '900000000000000012';

const REGISTRY = {
  default: 'chris-primary',
  targets: [
    { alias: 'chris-primary', label: 'Chris 기본', kind: 'channel', channel_id: CHRIS_CH },
    { alias: 'tf-demo', label: '예시 TF', kind: 'thread', channel_id: TF_THREAD, parent_id: TF_PARENT, tf_id: 'TF-2099-001' },
  ],
};

async function deviceAsk(h: Harness, d: { token: string; principalId: string }, text: string, extra: Record<string, unknown> = {}) {
  return h.ask({ transcript_id: transcriptFor(h, d.principalId, text), wait_seconds: 0, ...extra }, { token: d.token });
}

const select = (h: Harness, token: string, target: string) => call(h, '/v1/targets/select', { token, json: { target } });
const targets = (h: Harness, token: string) => call(h, '/v1/targets', { method: 'GET', token });
const postsIn = (h: Harness, channelId: string, authorId = RELAY) => h.fake.messages.filter((m) => m.channelId === channelId && m.authorId === authorId);

describe('registry (FR-01)', () => {
  const o = { defaultAlias: 'chris-primary', defaultChannelId: CHRIS_CH, requireSnowflakes: true };
  const parse = (doc: unknown) => {
    const problems: string[] = [];
    const t = parseTargets(doc, o, problems);
    return { t, problems };
  };

  it('accepts the example registry; version pins the routing fields', () => {
    const { t, problems } = parse(REGISTRY);
    assert.deepEqual(problems, []);
    assert.equal(t!.default.alias, 'chris-primary');
    assert.equal(t!.byChannel(TF_THREAD)?.alias, 'tf-demo');
    assert.equal(t!.get('tf-demo')!.version, targetVersion({ alias: 'tf-demo', kind: 'thread', channelId: TF_THREAD, parentId: TF_PARENT, tfId: 'TF-2099-001' }));
    assert.notEqual(t!.get('tf-demo')!.version, targetVersion({ alias: 'tf-demo', kind: 'thread', channelId: OTHER_CH, parentId: TF_PARENT, tfId: 'TF-2099-001' }));
  });

  it('refuses ambiguous or unsafe registries', () => {
    const base = REGISTRY.targets;
    const cases: [string, unknown][] = [
      ['duplicate alias', { ...REGISTRY, targets: [...base, { ...base[1], channel_id: OTHER_CH }] }],
      ['shared channel', { ...REGISTRY, targets: [...base, { ...base[1], alias: 'tf-dup' }] }],
      ['default not the env channel', { ...REGISTRY, targets: [{ ...base[0], channel_id: OTHER_CH }, base[1]] }],
      ['default alias differs from RELAY_TARGET_ALIAS', { default: 'tf-demo', targets: base }],
      ['default disabled', { ...REGISTRY, targets: [{ ...base[0], enabled: false }, base[1]] }],
      ['thread without parent', { ...REGISTRY, targets: [base[0], { ...base[1], parent_id: undefined }] }],
      ['unknown field (no per-target responder: Chris answers everywhere)', { ...REGISTRY, targets: [base[0], { ...base[1], responder_id: CHRIS }] }],
      ['label with markup', { ...REGISTRY, targets: [base[0], { ...base[1], label: '<@here>' }] }],
      ['non-snowflake in live', { ...REGISTRY, targets: [base[0], { ...base[1], channel_id: '123' }] }],
    ];
    for (const [name, doc] of cases) assert.ok(parse(doc).problems.length > 0, name);
  });

  it('no file = the single legacy target; a broken file fails the config', () => {
    const env = { RELAY_MODE: 'mock', RELAY_CLIENT_TOKEN: TOKEN, RELAY_PRINCIPAL_ID: 'owner' };
    const cfg = loadConfig(env);
    assert.deepEqual(cfg.targets.enabled().map((t) => [t.alias, t.channelId]), [['chris-primary', CHRIS_CH]]);
    assert.equal(cfg.targets.default.version, legacyTargets('chris-primary', CHRIS_CH).default.version);
    assert.throws(() => loadConfig({ ...env, RELAY_TARGETS_FILE: '/nonexistent/targets.json' }), /RELAY_TARGETS_FILE/);
  });
});

describe('select and ask (FR-02, FR-03, AT-02, AT-07, AT-10)', () => {
  it('lists aliases only; switching to the TF sends the next question there once; the reply carries its source', async () => {
    const h = await harness({ targets: REGISTRY, chris: 'request_id' });
    try {
      const d = await pairDevice(h);
      const l = await targets(h, d.token);
      assert.equal(l.status, 200);
      assert.equal(l.json.current.alias, 'chris-primary');
      assert.deepEqual(
        l.json.targets.map((t: any) => [t.alias, t.label, t.tf_id, t.available]),
        [['chris-primary', 'Chris 기본', null, true], ['tf-demo', '예시 TF', 'TF-2099-001', true]],
      );
      assert.doesNotMatch(JSON.stringify(l.json), /\d{17,20}/, 'no Discord IDs reach the client');

      const s = await select(h, d.token, 'tf-demo');
      assert.equal(s.status, 200);
      assert.equal(s.json.current.alias, 'tf-demo');
      const a = await deviceAsk(h, d, '예시 진행 상황 알려줘', { target: 'tf-demo' });
      assert.equal(a.status, 201);
      await h.settle();
      assert.equal(postsIn(h, TF_THREAD).length, 1);
      assert.equal(postsIn(h, CHRIS_CH).length, 0);
      assert.ok(postsIn(h, TF_THREAD)[0]!.content.includes(`<@${CHRIS}>`), 'Chris is the responder in the TF too');
      const g = await h.askGet(a.json.request_id, 0, d.token);
      assert.equal(g.json.status, 'completed');
      assert.equal(g.json.target.label, '예시 TF');
      assert.equal(g.json.target.tf_id, 'TF-2099-001');
      const row = h.app.store.get(a.json.request_id)!;
      assert.equal(row.channel_id, TF_THREAD);
      assert.equal(row.target_version, h.app.config.targets.get('tf-demo')!.version);
    } finally {
      await h.close();
    }
  });

  it('the selection survives a relay restart and belongs to one device only', async () => {
    const h = await harness({ targets: REGISTRY });
    try {
      const a = await pairDevice(h);
      const b = await pairDevice(h);
      assert.equal((await select(h, a.token, 'tf-demo')).status, 200);
      await h.restart();
      assert.equal((await targets(h, a.token)).json.current.alias, 'tf-demo');
      assert.equal((await targets(h, b.token)).json.current.alias, 'chris-primary');
      // Device B cannot read device A's TF request either (principal-scoped).
      const q = await deviceAsk(h, a, '질문');
      assert.equal((await h.askGet(q.json.request_id, 0, b.token)).status, 404);
    } finally {
      await h.close();
    }
  });

  it('the app must name the target it showed; a mismatch is never sent', async () => {
    const h = await harness({ targets: REGISTRY });
    try {
      const d = await pairDevice(h);
      const r = await deviceAsk(h, d, '질문', { target: 'tf-demo' });
      assert.equal(r.status, 409);
      assert.equal(r.json.error_code, 'target_mismatch');
      assert.equal(r.json.target.alias, 'chris-primary');
      assert.equal(h.relayPosts(), 0);
      // Old app (no target field): its current target, i.e. the default.
      assert.equal((await deviceAsk(h, d, '질문')).status, 201);
      await h.settle();
      assert.equal(postsIn(h, CHRIS_CH).length, 1);
    } finally {
      await h.close();
    }
  });

  it('unknown alias / raw channel ID / Siri token: refused, current target kept', async () => {
    const h = await harness({ targets: REGISTRY });
    try {
      const d = await pairDevice(h);
      assert.equal((await select(h, d.token, 'tf-unknown')).status, 404);
      assert.equal((await select(h, d.token, TF_THREAD)).status, 404);
      assert.equal((await call(h, '/v1/targets/select', { token: d.token, json: { target: 'tf-demo', channel_id: TF_THREAD } })).json.error_code, 'unsupported_field');
      assert.equal((await targets(h, d.token)).json.current.alias, 'chris-primary');
      // The Siri voice token stays on the default target (v1) and has no target API.
      assert.equal((await targets(h, VOICE_TOKEN)).status, 403);
      const s = await h.ask({ text: '질문', target: 'tf-demo', wait_seconds: 0 });
      assert.equal(s.status, 403);
      assert.equal(s.json.error_code, 'target_not_allowed');
      assert.equal(h.relayPosts(), 0);
    } finally {
      await h.close();
    }
  });
});

describe('switching while a reply is pending (FR-03 v1, AT-05)', () => {
  it('blocked while awaiting; going back to Chris is always allowed; the late TF reply still lands on the TF request', async () => {
    const h = await harness({ targets: REGISTRY, chris: 'silent' });
    try {
      const d = await pairDevice(h);
      await select(h, d.token, 'tf-demo');
      const q = await deviceAsk(h, d, 'TF 질문');
      await h.settle();
      const id = q.json.request_id;
      assert.equal(h.app.store.get(id)!.status, 'awaiting_reply');

      // A second TF-like target would be refused while awaiting; the default is not.
      const back = await select(h, d.token, 'chris-primary');
      assert.equal(back.status, 200);
      const again = await select(h, d.token, 'tf-demo');
      assert.equal(again.status, 409);
      assert.equal(again.json.error_code, 'switch_blocked_pending');
      assert.equal(again.json.current.alias, 'chris-primary');

      // A Chris question now goes to the Chris channel...
      const c = await deviceAsk(h, d, 'Chris 질문');
      await h.settle();
      assert.equal(h.app.store.get(c.json.request_id)!.channel_id, CHRIS_CH);
      // ...and Chris's TF answer (request ID text) attaches to the TF request only.
      h.fake.post({ authorId: CHRIS, authorIsBot: true, content: `TF 답\n요청 ID: ${id}`, channelId: TF_THREAD });
      assert.equal(h.app.store.get(id)!.status, 'completed');
      assert.equal(h.app.store.get(c.json.request_id)!.status, 'awaiting_reply');
    } finally {
      await h.close();
    }
  });

  it('delivery_unknown does not lock the device to a target', async () => {
    const h = await harness({ targets: REGISTRY, chris: 'silent' });
    try {
      const d = await pairDevice(h);
      h.fake.injectFault({ kind: 'unknown_without_post' });
      const q = await deviceAsk(h, d, '질문');
      await h.settle();
      assert.equal(h.app.store.get(q.json.request_id)!.status, 'delivery_unknown');
      assert.equal((await select(h, d.token, 'tf-demo')).status, 200);
    } finally {
      await h.close();
    }
  });
});

describe('reply matching across targets (AT-06, AT-08)', () => {
  it('request ID quoted in another channel, another bot in the TF, a forward, an unregistered channel: none attach', async () => {
    const h = await harness({ targets: REGISTRY, chris: 'silent' });
    try {
      const d = await pairDevice(h);
      await select(h, d.token, 'tf-demo');
      const q = await deviceAsk(h, d, 'TF 질문');
      await h.settle();
      const id = q.json.request_id;
      const reqMsg = h.app.store.get(id)!.discord_message_id!;

      h.fake.post({ authorId: CHRIS, authorIsBot: true, content: `요청 ID: ${id}`, channelId: CHRIS_CH }); // right author, wrong channel
      h.fake.post({ authorId: '100000000000000077', authorIsBot: true, content: `요청 ID: ${id}`, channelId: TF_THREAD }); // TF chatter by another assistant
      h.fake.post({ authorId: CHRIS, authorIsBot: true, content: '', channelId: TF_THREAD, referenceMessageId: reqMsg, referenceKind: 'forward', referenceChannelId: TF_THREAD });
      h.fake.post({ authorId: CHRIS, authorIsBot: true, content: '답', channelId: CHRIS_CH, referenceMessageId: reqMsg, referenceChannelId: TF_THREAD }); // cross-channel reference
      h.fake.post({ authorId: CHRIS, authorIsBot: true, content: `요청 ID: ${id}`, channelId: OTHER_CH }); // not a registered target
      assert.equal(h.app.store.get(id)!.status, 'awaiting_reply');
      assert.equal(h.app.store.parts(id).length, 0);

      chrisSaysIn(h, TF_THREAD, '진짜 답', reqMsg);
      assert.equal(h.app.store.get(id)!.status, 'completed');
    } finally {
      await h.close();
    }
  });

  it('pure correlate(): reference must be a same-channel reply to a request in that channel', () => {
    const ctx = {
      guildId: 'g',
      isTargetChannel: (c: string) => c === 'a' || c === 'b',
      chrisBotId: 'chris',
      relayBotId: 'relay',
      requestByDiscordMessage: (m: string, ch: string) => (m === 'm1' && ch === 'a' ? { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } : undefined),
      requestById: (i: string, ch: string) => (i === 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' && ch === 'a' ? { id: i } : undefined),
    };
    const msg = (p: Partial<IncomingMessage>): IncomingMessage => ({
      type: 'create', id: 'x', channelId: 'a', guildId: 'g', authorId: 'chris', authorIsBot: true, content: '',
      referenceMessageId: null, editedTimestamp: null, hasAttachmentsOrEmbeds: false, ...p,
    });
    assert.equal(correlate(msg({ referenceMessageId: 'm1' }), ctx).kind, 'match');
    assert.equal(correlate(msg({ referenceMessageId: 'm1', referenceKind: 'forward' }), ctx).kind, 'ambiguous');
    assert.equal(correlate(msg({ referenceMessageId: 'm1', referenceChannelId: 'b' }), ctx).kind, 'ambiguous');
    assert.equal(correlate(msg({ channelId: 'b', referenceMessageId: 'm1' }), ctx).kind, 'ambiguous');
    assert.equal(correlate(msg({ channelId: 'b', content: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }), ctx).kind, 'ambiguous');
    assert.deepEqual(correlate(msg({ channelId: 'c', content: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }), ctx), { kind: 'ignore', reason: 'other_channel' });
  });
});

function chrisSaysIn(h: Harness, channelId: string, content: string, ref: string | null = null) {
  return h.fake.post({ authorId: CHRIS, authorIsBot: true, content, channelId, referenceMessageId: ref });
}

describe('archived/locked TF, removed target (FR-05, AT-09, owner decisions 1 and 4)', () => {
  it('selecting an archived TF is refused and the current target stays', async () => {
    const h = await harness({ targets: REGISTRY });
    try {
      const d = await pairDevice(h);
      h.fake.targetState.set(TF_THREAD, { archived: true });
      const r = await select(h, d.token, 'tf-demo');
      assert.equal(r.status, 409);
      assert.equal(r.json.error_code, 'target_unavailable');
      assert.equal(r.json.reason, 'thread_archived');
      assert.equal(r.json.current.alias, 'chris-primary');
    } finally {
      await h.close();
    }
  });

  it('TF archived after selection: the question is not sent anywhere, the thread stays archived, the device is told it is back on Chris', async () => {
    const h = await harness({ targets: REGISTRY });
    try {
      const d = await pairDevice(h);
      await select(h, d.token, 'tf-demo');
      h.fake.targetState.set(TF_THREAD, { archived: true });
      const r = await deviceAsk(h, d, 'TF 질문', { target: 'tf-demo' });
      assert.equal(r.status, 409);
      assert.equal(r.json.error_code, 'target_unavailable');
      assert.equal(r.json.target.alias, 'chris-primary');
      assert.equal(r.json.notice, '예시 TF 사용 불가 → Chris 기본');
      assert.equal(h.relayPosts(), 0, 'not posted in the TF, and not silently re-sent to Chris');
      assert.equal(h.fake.targetState.get(TF_THREAD)!.archived, true, 'never unarchived');
      const l = await targets(h, d.token);
      assert.equal(l.json.current.alias, 'chris-primary');
      assert.equal(l.json.notice, null, 'the notice is given once');
    } finally {
      await h.close();
    }
  });

  it('an accepted TF request re-dispatched after a restart fails without posting if the thread was archived meanwhile', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-test-'));
    const h = await harness({ targets: REGISTRY, dir });
    try {
      const d = await pairDevice(h);
      const tf = h.app.config.targets.get('tf-demo')!;
      h.app.store.insertAccepted(
        { id: '11111111-1111-4111-8111-111111111111', principal_id: d.principalId, idempotency_key: 'k', body_hash: 'x', target: tf.alias, channel_id: tf.channelId, target_version: tf.version, template: 'free_text', rendered_text: `요청 ID: 11111111-1111-4111-8111-111111111111\n<@${CHRIS}> 질문`, nonce: 'n1' },
        h.clock.t,
      );
      h.fake.targetState.set(TF_THREAD, { archived: true });
      await h.restart();
      const row = h.app.store.get('11111111-1111-4111-8111-111111111111')!;
      assert.equal(row.status, 'failed');
      assert.equal(row.error_code, 'target_thread_archived');
      assert.equal(h.relayPosts(), 0);
      assert.equal(h.fake.targetState.get(TF_THREAD)!.archived, true);
      const v = await h.askGet(row.id, 0, d.token);
      assert.equal(v.json.reply, 'TF 스레드가 보관되어 보내지 않았습니다.');
    } finally {
      await h.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a target removed from the registry drops the stored selection back to Chris with a notice', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-test-'));
    try {
      const h1 = await harness({ targets: REGISTRY, dir });
      const d = await pairDevice(h1);
      await select(h1, d.token, 'tf-demo');
      await h1.close();
      const h2 = await harness({ targets: { ...REGISTRY, targets: [REGISTRY.targets[0]] }, dir });
      try {
        const l = await targets(h2, d.token);
        assert.equal(l.json.current.alias, 'chris-primary');
        // The registry no longer knows its label, so the notice names the alias.
        assert.equal(l.json.notice, 'tf-demo 사용 불가 → Chris 기본');
      } finally {
        await h2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('per-target readiness (one target never blocks another)', () => {
  it('TF without access: listed unavailable, Chris questions still work, /healthz ready', async () => {
    const h = await harness({ targets: REGISTRY, chris: 'request_id' });
    try {
      h.fake.targetState.set(TF_THREAD, { access: 'no_access' });
      await h.restart();
      const d = await pairDevice(h);
      const tf = (await targets(h, d.token)).json.targets.find((t: any) => t.alias === 'tf-demo');
      assert.deepEqual([tf.available, tf.reason], [false, 'no_access']);
      assert.equal((await deviceAsk(h, d, '질문')).status, 201);
      const hz = await (await fetch(`${h.base}/healthz`)).json();
      assert.equal(hz.ready, true);
    } finally {
      await h.close();
    }
  });

  it('the default target unavailable: /healthz not ready (as before the registry)', async () => {
    const h = await harness({ targets: REGISTRY });
    try {
      h.fake.targetState.set(CHRIS_CH, { access: 'no_access' });
      await h.restart();
      const hz = await (await fetch(`${h.base}/healthz`)).json();
      assert.equal(hz.ready, false);
      const r = await h.ask({ text: '질문', wait_seconds: 0 });
      assert.equal(r.status, 503);
      assert.equal(r.json.error_code, 'relay_not_ready');
      assert.equal(h.relayPosts(), 0);
    } finally {
      await h.close();
    }
  });
});

describe('real adapter: target checks and gateway filter (unit, stubbed fetch)', () => {
  const tf = parseTargets(REGISTRY, { defaultAlias: 'chris-primary', defaultChannelId: CHRIS_CH, requireSnowflakes: true }, [])!.get('tf-demo')!;
  const SEND_IN_THREADS = 1n << 38n;
  const VIEW = 1n << 10n;
  const HISTORY = 1n << 16n;

  function stub(routes: Record<string, [number, unknown]>) {
    const orig = globalThis.fetch;
    const seen: string[] = [];
    globalThis.fetch = (async (url: string) => {
      const path = String(url).replace('https://discord.com/api/v10', '');
      seen.push(path);
      const [status, body] = routes[path] ?? [404, { code: 10003 }];
      return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    return { seen, restore: () => (globalThis.fetch = orig) };
  }
  const adapter = () => new RealDiscord({ token: 'x', guildId: GUILD, isTargetChannel: (id) => [CHRIS_CH, TF_THREAD].includes(id), relayBotId: RELAY, chrisBotId: CHRIS, logger: createLogger([], () => {}) });
  const thread = (meta: Record<string, unknown>, type = 12) => [200, { id: TF_THREAD, guild_id: GUILD, type, parent_id: TF_PARENT, thread_metadata: { archived: false, locked: false, ...meta } }] as [number, unknown];
  const perms = (bits: bigint) => ({
    [`/channels/${TF_PARENT}`]: [200, { id: TF_PARENT, guild_id: GUILD, type: 0, permission_overwrites: [] }],
    [`/guilds/${GUILD}/members/${RELAY}`]: [200, { roles: [] }],
    [`/guilds/${GUILD}/roles`]: [200, [{ id: GUILD, permissions: String(bits) }]],
  }) as Record<string, [number, unknown]>;

  it('private thread: archived/locked/not a member are refused before any post; permissions come from the parent', async () => {
    const member = { [`/channels/${TF_THREAD}/thread-members/${RELAY}`]: [200, {}] } as Record<string, [number, unknown]>;
    const all = VIEW | SEND_IN_THREADS | HISTORY;
    const cases: [Record<string, [number, unknown]>, string | null][] = [
      [{ [`/channels/${TF_THREAD}`]: thread({ archived: true }), ...member, ...perms(all) }, 'thread_archived'],
      [{ [`/channels/${TF_THREAD}`]: thread({ archived: true, locked: true }), ...member, ...perms(all) }, 'thread_locked'],
      [{ [`/channels/${TF_THREAD}`]: thread({}), ...perms(all) }, 'not_thread_member'],
      [{ [`/channels/${TF_THREAD}`]: [403, { code: 50001 }] }, 'no_access'],
      [{ [`/channels/${TF_THREAD}`]: thread({}), ...member, ...perms(VIEW | HISTORY | (1n << 11n)) }, 'missing_permission_send_messages_in_threads'],
      [{ [`/channels/${TF_THREAD}`]: [200, { id: TF_THREAD, guild_id: GUILD, type: 12, parent_id: OTHER_CH, thread_metadata: {} }] }, 'parent_mismatch'],
      [{ [`/channels/${TF_THREAD}`]: thread({}), ...member, ...perms(all) }, null],
    ];
    for (const [routes, want] of cases) {
      const s = stub(routes);
      try {
        const c = await adapter().checkTarget(tf, 'full');
        assert.deepEqual(c.ok ? null : c.reason, want, JSON.stringify(want));
        assert.ok(s.seen.every((p) => !p.includes('/messages')), 'checks never post or read messages');
      } finally {
        s.restore();
      }
    }
  });

  it('a 5xx during the check is not definitive (the selection is kept)', async () => {
    const s = stub({ [`/channels/${TF_THREAD}`]: [502, {}] });
    try {
      assert.deepEqual(await adapter().checkTarget(tf, 'state'), { ok: false, reason: 'check_http_502', definitive: false });
    } finally {
      s.restore();
    }
  });

  it('gateway: registered channels and threads are delivered, anything else is dropped unread; forwards are marked', () => {
    const a = adapter() as any;
    const got: IncomingMessage[] = [];
    a.h = { onMessage: (m: IncomingMessage) => got.push(m), onConnected() {}, onDisconnected() {} };
    for (const ch of [CHRIS_CH, TF_THREAD, OTHER_CH]) a.onDispatch('MESSAGE_CREATE', { id: '1', channel_id: ch, guild_id: GUILD, author: { id: CHRIS, bot: true }, content: 'x' });
    assert.deepEqual(got.map((m) => m.channelId), [CHRIS_CH, TF_THREAD]);
    const fwd = toIncoming({ id: '2', channel_id: CHRIS_CH, author: { id: CHRIS }, content: '', message_reference: { type: 1, message_id: '9', channel_id: TF_THREAD } }, 'create', GUILD)!;
    assert.deepEqual([fwd.referenceKind, fwd.referenceChannelId], ['forward', TF_THREAD]);
    const reply = toIncoming({ id: '3', channel_id: CHRIS_CH, author: { id: CHRIS }, content: '', message_reference: { message_id: '9' } }, 'create', GUILD)!;
    assert.equal(reply.referenceKind, 'reply');
  });
});

describe('tf_auto: TFs the relay bot was added to are listed automatically (owner decision 9)', () => {
  const NEW_TF = '900000000000000020';
  const NOT_MEMBER = '900000000000000021';
  const LATER_TF = '900000000000000022';
  const AUTO = { ...REGISTRY, tf_auto: { parent_id: TF_PARENT } };
  const o = { defaultAlias: 'chris-primary', defaultChannelId: CHRIS_CH, requireSnowflakes: true };
  const newFake = (chris: 'request_id' | 'silent' = 'silent') => {
    const f = new FakeDiscord({ guildId: GUILD, channelId: CHRIS_CH, extraChannelIds: [TF_THREAD], relayBotId: RELAY, chrisBotId: CHRIS, chris: { mode: chris, delayMs: 0 } });
    f.addThread(TF_THREAD, { parentId: TF_PARENT, name: 'TF-2099-001 | 2099 예시 과제 준비·운영 계획 정리' });
    f.addThread(NEW_TF, { parentId: TF_PARENT, name: 'TF-2099-002 | 새 워크샵 <@here> 준비' });
    f.addThread(NOT_MEMBER, { parentId: TF_PARENT, name: 'TF-2099-003 | 중계 봇 없음', member: false });
    f.addThread('900000000000000023', { parentId: TF_PARENT, name: '잡담 스레드' });
    f.addThread('900000000000000024', { parentId: OTHER_CH, name: 'TF-2099-004 | 다른 채널 아래' });
    return f;
  };

  it('registry: tf_auto takes one parent channel; names and labels follow the TF name format', () => {
    const p = (doc: unknown) => {
      const problems: string[] = [];
      return { t: parseTargets(doc, o, problems), problems };
    };
    assert.equal(p(AUTO).t!.autoParentId, TF_PARENT);
    assert.equal(p({ ...AUTO, tf_auto: { parent_id: TF_PARENT, enabled: false } }).t!.autoParentId, null);
    for (const bad of [{ parent_id: '1' }, { parent_id: TF_PARENT, extra: 1 }, { parent_id: CHRIS_CH }, [], 'x']) {
      assert.ok(p({ ...AUTO, tf_auto: bad }).problems.length > 0, JSON.stringify(bad));
    }
    assert.deepEqual(parseTfThreadName('TF-2099-001 | 2099 예시 과제'), { tfId: 'TF-2099-001', title: '2099 예시 과제' });
    assert.equal(parseTfThreadName('2099 예시 과제'), null);
    assert.equal(autoLabel('2099 예시 과제 준비·운영 계획 정리', 'X'), '2099 예시 과제 준비·운영 계획…');
    assert.equal(autoLabel('새 워크샵 <@here>', 'X'), '새 워크샵 here');
    assert.equal(autoLabel(' *** ', 'TF-2099-002'), 'TF-2099-002');
  });

  it('setDiscovered: listed thread or TF ID wins, unknown names skipped, dropped TFs keep their label for old requests', () => {
    const t = parseTargets(AUTO, o, [])!;
    const r = t.setDiscovered([
      { channelId: TF_THREAD, name: 'TF-2099-001 | 예시 (already listed as tf-demo)' },
      { channelId: '900000000000000030', name: 'TF-2099-001 | same TF ID, other thread' },
      { channelId: NEW_TF, name: 'TF-2099-002 | 새 워크샵' },
      { channelId: '900000000000000031', name: 'no TF id' },
    ]);
    assert.deepEqual(r, { added: ['tf-2099-002'], removed: [] });
    assert.deepEqual(t.enabled().map((x) => x.alias), ['chris-primary', 'tf-demo', 'tf-2099-002']);
    assert.equal(t.byChannel(NEW_TF)?.auto, true);
    assert.equal(t.get('tf-2099-002')!.parentId, TF_PARENT);
    assert.deepEqual(t.setDiscovered([]), { added: [], removed: ['tf-2099-002'] });
    assert.equal(t.get('tf-2099-002'), undefined);
    assert.equal(t.byChannel(NEW_TF), undefined);
    assert.equal(t.lookup('tf-2099-002')?.label, '새 워크샵');
  });

  it('only joined TF threads under the parent are listed; a TF opened later shows up when the list is stale', async () => {
    const fake = newFake('request_id');
    const h = await harness({ targets: AUTO, fake });
    try {
      const d = await pairDevice(h);
      const l = await targets(h, d.token);
      assert.deepEqual(
        l.json.targets.map((t: any) => [t.alias, t.label, t.tf_id, t.available]),
        [['chris-primary', 'Chris 기본', null, true], ['tf-demo', '예시 TF', 'TF-2099-001', true], ['tf-2099-002', '새 워크샵 here 준비', 'TF-2099-002', true]],
      );
      assert.doesNotMatch(JSON.stringify(l.json), /\d{17,20}/);

      assert.equal((await select(h, d.token, 'tf-2099-002')).status, 200);
      const a = await deviceAsk(h, d, '새 워크샵 일정 알려줘', { target: 'tf-2099-002' });
      assert.equal(a.status, 201);
      await h.settle();
      assert.equal(postsIn(h, NEW_TF).length, 1);
      const g = await h.askGet(a.json.request_id, 0, d.token);
      assert.equal(g.json.status, 'completed', 'Chris reply in the discovered thread is matched');
      assert.equal(g.json.target.tf_id, 'TF-2099-002');

      // Chris opens TF-2099-005 and adds the relay bot.
      fake.addThread(LATER_TF, { parentId: TF_PARENT, name: 'TF-2099-005 | 신제품' });
      const calls = fake.discoveryCalls;
      assert.ok(!(await targets(h, d.token)).json.targets.some((t: any) => t.alias === 'tf-2099-005'), 'fresh list is not re-read');
      assert.equal(fake.discoveryCalls, calls);
      h.advance(61_000);
      assert.ok((await targets(h, d.token)).json.targets.some((t: any) => t.alias === 'tf-2099-005' && t.available));
      assert.equal(fake.discoveryCalls, calls + 1);
    } finally {
      await h.close();
    }
  });

  it('a TF that closes (archived) drops out: the device goes back to Chris with a notice; a failed discovery keeps the list', async () => {
    const fake = newFake();
    const h = await harness({ targets: AUTO, fake });
    try {
      const d = await pairDevice(h);
      assert.equal((await select(h, d.token, 'tf-2099-002')).status, 200);
      fake.discoveryFailures = 1;
      h.advance(61_000);
      const kept = await targets(h, d.token);
      assert.equal(kept.json.current.alias, 'tf-2099-002', 'discovery error: nothing dropped');
      assert.ok(h.logs.some((x) => x.includes('tf_discovery_failed')));

      fake.targetState.set(NEW_TF, { archived: true });
      h.advance(61_000);
      const l = await targets(h, d.token);
      assert.equal(l.json.current.alias, 'chris-primary');
      assert.equal(l.json.notice, '새 워크샵 here 준비 사용 불가 → Chris 기본');
      assert.ok(!l.json.targets.some((t: any) => t.alias === 'tf-2099-002'));
      assert.equal((await select(h, d.token, 'tf-2099-002')).status, 404);
      assert.equal(postsIn(h, NEW_TF).length, 0);
    } finally {
      await h.close();
    }
  });

  it('after a restart with Discord unreachable, a stored discovered TF is not dropped; it comes back once discovery works', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-auto-'));
    try {
      const h1 = await harness({ targets: AUTO, fake: newFake(), dir });
      const d = await pairDevice(h1);
      assert.equal((await select(h1, d.token, 'tf-2099-002')).status, 200);
      await h1.close();

      const fake = newFake();
      fake.discoveryFailures = 2; // boot + the first list call (no second try within 5 s)
      const h2 = await harness({ targets: AUTO, fake, dir });
      try {
        const l = await targets(h2, d.token);
        assert.equal(l.json.current.alias, 'chris-primary');
        assert.equal(l.json.notice, 'TF-2099-002 확인 불가 → Chris 기본');
        assert.equal(h2.app.store.deviceTarget(d.principalId)?.target_alias, 'tf-2099-002', 'stored selection kept');
        const again = await targets(h2, d.token);
        assert.equal(again.json.current.alias, 'tf-2099-002');
        assert.equal(again.json.notice, null);
      } finally {
        await h2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('real adapter: discovery reads active threads once (GET), keeps joined, unarchived threads under the parent', async () => {
    const orig = globalThis.fetch;
    const seen: string[] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      seen.push(`${init?.method ?? 'GET'} ${String(url).replace('https://discord.com/api/v10', '')}`);
      const th = (id: string, parent: string, name: string, meta = {}) => ({ id, guild_id: GUILD, type: 12, parent_id: parent, name, thread_metadata: { archived: false, locked: false, ...meta } });
      const body = {
        threads: [th(TF_THREAD, TF_PARENT, 'TF-2099-001 | 예시'), th(NEW_TF, TF_PARENT, 'TF-2099-002 | 새'), th(NOT_MEMBER, TF_PARENT, 'TF-2099-003 | 멤버 아님'), th(LATER_TF, TF_PARENT, 'TF-2099-005 | 잠김', { locked: true }), th('900000000000000025', OTHER_CH, 'TF-2099-006 | 다른 부모')],
        members: [TF_THREAD, NEW_TF, LATER_TF, '900000000000000025'].map((id) => ({ id, user_id: RELAY })),
      };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    try {
      const a = new RealDiscord({ token: 'x', guildId: GUILD, isTargetChannel: () => false, relayBotId: RELAY, chrisBotId: CHRIS, logger: createLogger([], () => {}) });
      const r = await a.discoverThreads(TF_PARENT);
      assert.deepEqual(r, { ok: true, threads: [{ channelId: TF_THREAD, name: 'TF-2099-001 | 예시' }, { channelId: NEW_TF, name: 'TF-2099-002 | 새' }] });
      assert.deepEqual(seen, [`GET /guilds/${GUILD}/threads/active`]);
    } finally {
      globalThis.fetch = orig;
    }
  });
});

describe('answer history (G2 app 0.6, GET /v1/ask/recent)', () => {
  const recent = (h: Harness, token: string | null, q = '') => call(h, `/v1/ask/recent${q}`, { method: 'GET', token });

  it('newest first, at most 10, question and source only; one device cannot see another', async () => {
    const h = await harness({ targets: REGISTRY, chris: 'request_id' });
    try {
      const a = await pairDevice(h);
      const b = await pairDevice(h);
      assert.deepEqual((await recent(h, a.token)).json, { items: [] });
      const ids: string[] = [];
      for (let i = 1; i <= 12; i++) {
        if (i === 12) assert.equal((await select(h, a.token, 'tf-demo')).status, 200);
        const r = await deviceAsk(h, a, `질문 ${i}`, i === 12 ? { target: 'tf-demo' } : {});
        assert.equal(r.status, 201, `ask ${i}: ${JSON.stringify(r.json)}`);
        ids.push(r.json.request_id);
        await h.settle();
        h.advance(61_000);
      }
      const l = await recent(h, a.token);
      assert.equal(l.status, 200);
      assert.equal(l.json.items.length, 10);
      assert.deepEqual(l.json.items.map((x: any) => x.request_id), ids.slice(2).reverse());
      const top = l.json.items[0];
      assert.equal(top.question, '질문 12');
      assert.equal(top.target.label, '예시 TF');
      assert.equal(top.done, true);
      assert.equal(top.reply_available, true);
      assert.equal(typeof top.created_at, 'number');
      assert.equal(l.json.items[1].target.alias, 'chris-primary');
      assert.equal(top.reply, undefined, 'the list carries no reply text');
      assert.doesNotMatch(JSON.stringify(l.json), /\d{17,20}/, 'no Discord IDs reach the client');
      assert.deepEqual((await recent(h, a.token, '?limit=3')).json.items.map((x: any) => x.question), ['질문 12', '질문 11', '질문 10']);
      assert.deepEqual((await recent(h, b.token)).json, { items: [] });
      for (const q of ['?limit=0', '?limit=11', '?limit=x']) assert.equal((await recent(h, a.token, q)).json.error_code, 'invalid_limit');
      assert.equal((await recent(h, null)).status, 401);
      assert.equal((await recent(h, TOKEN)).status, 403);
    } finally {
      await h.close();
    }
  });

  it('in-flight and purged rows: still listed, without the question once the text is gone', async () => {
    const h = await harness({ targets: REGISTRY, chris: 'silent' });
    try {
      const d = await pairDevice(h);
      const r = await deviceAsk(h, d, '아직 답 없는 질문');
      await h.settle();
      let top = (await recent(h, d.token)).json.items[0];
      assert.deepEqual([top.question, top.done, top.reply_available], ['아직 답 없는 질문', false, false]);
      h.app.store.update(r.json.request_id, h.clock.t, { rendered_text: null });
      top = (await recent(h, d.token)).json.items[0];
      assert.equal(top.question, null);
    } finally {
      await h.close();
    }
  });
});
