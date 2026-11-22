// Conversation targets (docs/multi-target.md). The operator-approved
// registry is the only set of places the relay may post to or read replies from. Clients name a target
// by alias; a raw channel ID never comes from a client. Targets are answered by Chris (owner decision
// 2026-11-21) unless the file names another responder for a channel (2026-11-22: an assistant's own
// channel, e.g. Dana's, answered by that assistant; docs/responders.md).
//
// RELAY_TARGETS_FILE (JSON, untracked: real IDs stay off the public repository):
//   { "default": "chris-primary",
//     "targets": [ { "alias": "chris-primary", "label": "Chris 기본", "kind": "channel", "channel_id": "…" },
//                  { "alias": "tf-demo", "label": "예시 TF", "kind": "thread", "channel_id": "<thread id>",
//                    "parent_id": "…", "tf_id": "TF-2099-001", "enabled": true } ] }
//     "tf_auto": { "parent_id": "<TF parent channel>" },            (optional, owner decision 9)
//     "responders": { "dana": { "name": "Dana", "bot_id": "…", "voice_actions": "allowed" } } }  (optional)
//   A target with "responder": "dana" is posted to with Dana mentioned, and only Dana's bot is read as
//   its answer. "chris" is built in (DISCORD_CHRIS_BOT_ID) and is the default; TF threads are always Chris.
//   voice_actions "confirm" (default): the post asks to confirm any real action in Discord first.
//   "allowed": the post lets the responder change its own records by voice, with the guard rules in voice.ts.
// Without the file the registry is the single legacy target (RELAY_TARGET_ALIAS → DISCORD_CHANNEL_ID).
// Listed targets change on restart only; there is no API that adds or edits a target.
//
// tf_auto: the operator approves one TF parent channel. Every active thread under it whose name is
// "TF-YYYY-NNN | title" and that the relay bot is a member of becomes a target
// (alias tf-yyyy-nnn). Membership is the approval: whoever opens the thread adds the relay bot.
// Archived/locked threads (closed or auto-archived TFs) drop out. A listed target for the same thread
// or TF ID wins over the discovered one (its label is kept).
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export type TargetKind = 'channel' | 'thread';

export type VoiceActions = 'confirm' | 'allowed';

/** Who answers a target. botId null = Chris (DISCORD_CHRIS_BOT_ID, resolved by the service). */
export interface Responder {
  key: string;
  /** Shown on the glasses ("Dana 답"). */
  name: string;
  botId: string | null;
  voiceActions: VoiceActions;
}

export const CHRIS: Responder = Object.freeze({ key: 'chris', name: 'Chris', botId: null, voiceActions: 'confirm' as const });

export interface Target {
  alias: string;
  /** Shown on the glasses. */
  label: string;
  kind: TargetKind;
  /** Discord channel to post in. For a thread this is the thread's own ID. */
  channelId: string;
  /** Threads: expected parent channel (checked against Discord at readiness). */
  parentId: string | null;
  /** TF registry ID shown next to the label, e.g. TF-2099-001. */
  tfId: string | null;
  enabled: boolean;
  /** Hash of the routing fields; a stored selection with another version is no longer valid. */
  version: string;
  /** Found under tf_auto (not listed in the file). */
  auto?: boolean;
  /** Who answers here. Optional in literals: absent = Chris. */
  responder?: Responder;
}

/** An active thread under the tf_auto parent that the relay bot has joined (adapter discovery). */
export interface DiscoveredThread {
  channelId: string;
  name: string;
}

/** What clients see. No Discord IDs. */
export interface TargetView {
  alias: string;
  label: string;
  kind: TargetKind;
  tf_id: string | null;
  /** Assistant that answers this target ("Chris", "Dana"). */
  responder: string;
}

const SNOWFLAKE = /^\d{17,20}$/;
const ALIAS = /^[a-z0-9][a-z0-9-]{0,31}$/;
const LABEL = /^[^\n<>@`*_~|#]{1,20}$/;
const TF_ID = /^[A-Za-z0-9-]{1,32}$/;
const FIELDS = new Set(['alias', 'label', 'kind', 'channel_id', 'parent_id', 'tf_id', 'enabled', 'responder']);
const DOC_FIELDS = new Set(['default', 'targets', 'tf_auto', 'responders']);
const RESPONDER_KEY = /^[a-z][a-z0-9-]{0,23}$/;
const RESPONDER_NAME = /^[^\n<>@`*_~|#]{1,12}$/;
const MAX_RESPONDERS = 12;
/** TF thread name: "TF-2099-001 | 2099 예시 과제 준비·운영 계획 정리". */
const TF_THREAD_NAME = /^\s*(TF-\d{4}-\d{3})\s*\|\s*(.*?)\s*$/;
const MAX_AUTO = 30;

export function parseTfThreadName(name: string): { tfId: string; title: string } | null {
  const m = TF_THREAD_NAME.exec(name);
  return m ? { tfId: m[1]!, title: m[2]! } : null;
}

/** Glasses label from a thread title: markup removed, at most 20 characters. */
export function autoLabel(title: string, fallback: string): string {
  const clean = title.replace(/[\n<>@`*_~|#]/g, ' ').replace(/\s+/g, ' ').trim();
  const chars = Array.from(clean);
  if (!chars.length) return fallback;
  return chars.length <= 20 ? clean : chars.slice(0, 19).join('') + '…';
}

export function targetVersion(t: Pick<Target, 'alias' | 'kind' | 'channelId' | 'parentId' | 'tfId' | 'responder'>): string {
  // A Chris target keeps the version it had before responders existed (stored selections stay valid).
  const r = t.responder && t.responder.key !== CHRIS.key ? [t.responder.key, t.responder.botId] : [];
  const canon = JSON.stringify([t.alias, t.kind, t.channelId, t.parentId, t.tfId, ...r]);
  return createHash('sha256').update(canon).digest('hex').slice(0, 16);
}

export function viewOf(t: Target): TargetView {
  return { alias: t.alias, label: t.label, kind: t.kind, tf_id: t.tfId, responder: responderOf(t).name };
}

/** A request's target that is no longer registered: its alias only (responder unknown → ''). */
export function unknownView(alias: string): TargetView {
  return { alias, label: alias, kind: 'channel', tf_id: null, responder: '' };
}

export function responderOf(t: Pick<Target, 'responder'>): Responder {
  return t.responder ?? CHRIS;
}

export class Targets {
  readonly defaultAlias: string;
  /** tf_auto parent channel, or null when discovery is off. */
  readonly autoParentId: string | null;
  private readonly listed: readonly Target[];
  private discovered: Target[] = [];
  /** Discovered targets that dropped out (labels for old requests and the revert notice). */
  private readonly retired = new Map<string, Target>();
  private byAlias = new Map<string, Target>();
  private byChannelId = new Map<string, Target>();

  constructor(defaultAlias: string, listed: Target[], autoParentId: string | null = null) {
    this.defaultAlias = defaultAlias;
    this.listed = listed;
    this.autoParentId = autoParentId;
    this.index();
  }

  private index(): void {
    const all = this.all;
    this.byAlias = new Map(all.map((t) => [t.alias, t]));
    this.byChannelId = new Map(all.filter((t) => t.enabled).map((t) => [t.channelId, t]));
  }

  /** Listed targets first (file order), then discovered TFs by TF ID. */
  get all(): readonly Target[] {
    return [...this.listed, ...this.discovered];
  }

  /**
   * Replaces the discovered TFs with a fresh discovery result. Names that are not TF names,
   * threads or TF IDs already listed in the file, and duplicates are skipped. Returns alias changes.
   */
  setDiscovered(found: readonly DiscoveredThread[]): { added: string[]; removed: string[] } {
    if (!this.autoParentId) return { added: [], removed: [] };
    const listedChannels = new Set(this.listed.map((t) => t.channelId));
    const listedTf = new Set(this.listed.filter((t) => t.tfId).map((t) => t.tfId!.toUpperCase()));
    const listedAliases = new Set(this.listed.map((t) => t.alias));
    const next = new Map<string, Target>();
    const sorted = [...found].sort((a, b) => a.name.localeCompare(b.name) || a.channelId.localeCompare(b.channelId));
    for (const th of sorted) {
      const p = parseTfThreadName(th.name);
      if (!p || !/^\d{1,20}$/.test(th.channelId)) continue;
      const alias = p.tfId.toLowerCase();
      if (listedChannels.has(th.channelId) || listedTf.has(p.tfId.toUpperCase()) || listedAliases.has(alias) || next.has(alias)) continue;
      const t = { alias, label: autoLabel(p.title, p.tfId), kind: 'thread' as const, channelId: th.channelId, parentId: this.autoParentId, tfId: p.tfId, enabled: true };
      next.set(alias, { ...t, version: targetVersion(t), auto: true });
      if (next.size >= MAX_AUTO) break;
    }
    const before = new Map(this.discovered.map((t) => [t.alias, t]));
    const added = [...next.keys()].filter((a) => !before.has(a) || before.get(a)!.version !== next.get(a)!.version);
    const removed = [...before.keys()].filter((a) => !next.has(a));
    for (const a of removed) this.retired.set(a, before.get(a)!);
    for (const a of next.keys()) this.retired.delete(a);
    this.discovered = [...next.values()].sort((a, b) => a.tfId!.localeCompare(b.tfId!));
    this.index();
    return { added, removed };
  }

  get default(): Target {
    return this.byAlias.get(this.defaultAlias)!;
  }

  /** Enabled target by alias; disabled and unknown aliases look the same. */
  get(alias: string): Target | undefined {
    const t = this.byAlias.get(alias);
    return t?.enabled ? t : undefined;
  }

  /** Any registered alias, enabled or not, including TFs that dropped out of discovery (labels for old requests). */
  lookup(alias: string): Target | undefined {
    return this.byAlias.get(alias) ?? this.retired.get(alias);
  }

  enabled(): Target[] {
    return this.all.filter((t) => t.enabled);
  }

  /** Enabled target whose Discord channel (or thread) is this one. */
  byChannel(channelId: string): Target | undefined {
    return this.byChannelId.get(channelId);
  }

  channelIds(): Set<string> {
    return new Set(this.byChannelId.keys());
  }

  /** Bot IDs of the responders other than Chris named by any target (fake adapter, config checks). */
  responderBotIds(): string[] {
    return [...new Set(this.all.map((t) => responderOf(t).botId).filter((b): b is string => b !== null))];
  }
}

/** Single legacy target: what the relay did before the registry existed. */
export function legacyTargets(alias: string, channelId: string, label = 'Chris 기본'): Targets {
  const t = { alias, label, kind: 'channel' as const, channelId, parentId: null, tfId: null, enabled: true };
  return new Targets(alias, [{ ...t, version: targetVersion(t) }]);
}

/**
 * Validates a registry document. The default target must be the legacy one (same alias as
 * RELAY_TARGET_ALIAS, same channel as DISCORD_CHANNEL_ID) so env and file cannot drift apart.
 */
export function parseTargets(raw: unknown, o: { defaultAlias: string; defaultChannelId: string; requireSnowflakes: boolean }, problems: string[]): Targets | undefined {
  const bad = (m: string) => {
    problems.push(`RELAY_TARGETS_FILE: ${m}`);
    return undefined;
  };
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return bad('must be a JSON object');
  const doc = raw as { default?: unknown; targets?: unknown; tf_auto?: unknown; responders?: unknown };
  if (Object.keys(doc).some((k) => !DOC_FIELDS.has(k))) return bad('only "default", "targets", "tf_auto" and "responders" are allowed');
  const responders = parseResponders(doc.responders, o.requireSnowflakes, bad);
  if (!responders) return undefined;
  if (!Array.isArray(doc.targets) || doc.targets.length === 0 || doc.targets.length > 20) return bad('"targets" must be a list of 1..20 entries');
  const before = problems.length;
  const list: Target[] = [];
  for (const [i, e] of doc.targets.entries()) {
    const where = `targets[${i}]`;
    if (typeof e !== 'object' || e === null || Array.isArray(e)) {
      bad(`${where} must be an object`);
      continue;
    }
    const x = e as Record<string, unknown>;
    const unknown = Object.keys(x).filter((k) => !FIELDS.has(k));
    if (unknown.length) bad(`${where} unsupported fields: ${unknown.join(', ')}`);
    const alias = x.alias;
    const label = x.label;
    const kind = x.kind;
    const channelId = x.channel_id;
    const parentId = x.parent_id ?? null;
    const tfId = x.tf_id ?? null;
    const enabled = x.enabled ?? true;
    const responderKey = x.responder ?? CHRIS.key;
    const id = (v: unknown) => typeof v === 'string' && (o.requireSnowflakes ? SNOWFLAKE.test(v) : /^\d{1,20}$/.test(v));
    if (typeof alias !== 'string' || !ALIAS.test(alias)) bad(`${where}.alias must match ${ALIAS}`);
    if (typeof label !== 'string' || !LABEL.test(label)) bad(`${where}.label must be 1..20 characters without newlines or Discord markup`);
    if (kind !== 'channel' && kind !== 'thread') bad(`${where}.kind must be "channel" or "thread"`);
    if (!id(channelId)) bad(`${where}.channel_id must be a Discord snowflake`);
    if (kind === 'thread' && !id(parentId)) bad(`${where}.parent_id must be the parent channel's snowflake (required for a thread)`);
    if (kind === 'channel' && parentId !== null) bad(`${where}.parent_id is only for threads`);
    if (tfId !== null && (typeof tfId !== 'string' || !TF_ID.test(tfId))) bad(`${where}.tf_id must match ${TF_ID}`);
    if (typeof enabled !== 'boolean') bad(`${where}.enabled must be true or false`);
    const responder = typeof responderKey === 'string' ? responders.get(responderKey) : undefined;
    if (!responder) bad(`${where}.responder must be "chris" or a key of "responders"`);
    else if (responder.key !== CHRIS.key && kind !== 'channel') bad(`${where}: only a channel can have another responder (TF threads are Chris)`);
    if (problems.length > before) continue;
    const t = { alias: alias as string, label: label as string, kind: kind as TargetKind, channelId: channelId as string, parentId: parentId as string | null, tfId: tfId as string | null, enabled: enabled as boolean, responder: responder! };
    list.push({ ...t, version: targetVersion(t) });
  }
  if (problems.length > before) return undefined;
  const aliases = new Set<string>();
  const channels = new Set<string>();
  for (const t of list) {
    if (aliases.has(t.alias)) bad(`duplicate alias ${t.alias}`);
    if (channels.has(t.channelId)) bad(`two targets share the channel of ${t.alias}`);
    aliases.add(t.alias);
    channels.add(t.channelId);
  }
  const def = list.find((t) => t.alias === doc.default);
  if (typeof doc.default !== 'string' || !def) bad('"default" must name one of the targets');
  else {
    if (def.alias !== o.defaultAlias) bad(`"default" must be RELAY_TARGET_ALIAS (${o.defaultAlias})`);
    if (def.channelId !== o.defaultChannelId) bad('the default target must use DISCORD_CHANNEL_ID');
    if (!def.enabled) bad('the default target cannot be disabled');
    if (def.kind !== 'channel') bad('the default target must be a channel');
    if (responderOf(def).key !== CHRIS.key) bad('the default target is answered by Chris');
  }
  let autoParentId: string | null = null;
  if (doc.tf_auto !== undefined) {
    const a = doc.tf_auto as Record<string, unknown> | null;
    const okId = (v: unknown) => typeof v === 'string' && (o.requireSnowflakes ? SNOWFLAKE.test(v) : /^\d{1,20}$/.test(v));
    if (typeof a !== 'object' || a === null || Array.isArray(a)) bad('"tf_auto" must be an object');
    else if (Object.keys(a).some((k) => k !== 'parent_id' && k !== 'enabled')) bad('"tf_auto" allows only parent_id and enabled');
    else if (!okId(a.parent_id)) bad('tf_auto.parent_id must be the TF parent channel\'s snowflake');
    else if (a.enabled !== undefined && typeof a.enabled !== 'boolean') bad('tf_auto.enabled must be true or false');
    else if (a.parent_id === def!.channelId) bad('tf_auto.parent_id cannot be the default channel');
    else if (a.enabled !== false) autoParentId = a.parent_id as string;
  }
  if (problems.length > before) return undefined;
  return new Targets(def!.alias, list, autoParentId);
}

/** "responders": {key: {name, bot_id, voice_actions?}}. Returns the map including the built-in Chris, or undefined. */
function parseResponders(raw: unknown, requireSnowflakes: boolean, bad: (m: string) => undefined): Map<string, Responder> | undefined {
  const out = new Map<string, Responder>([[CHRIS.key, CHRIS]]);
  if (raw === undefined) return out;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return bad('"responders" must be an object');
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_RESPONDERS) return bad(`"responders" allows at most ${MAX_RESPONDERS} entries`);
  const bots = new Set<string>();
  let ok = true;
  for (const [key, v] of entries) {
    const where = `responders.${key}`;
    const fail = (m: string) => {
      bad(`${where} ${m}`);
      ok = false;
    };
    if (!RESPONDER_KEY.test(key)) fail(`: key must match ${RESPONDER_KEY}`);
    else if (key === CHRIS.key) fail(': "chris" is built in (DISCORD_CHRIS_BOT_ID)');
    if (typeof v !== 'object' || v === null || Array.isArray(v)) {
      fail('must be an object');
      continue;
    }
    const x = v as Record<string, unknown>;
    const extra = Object.keys(x).filter((k) => k !== 'name' && k !== 'bot_id' && k !== 'voice_actions');
    if (extra.length) fail(`unsupported fields: ${extra.join(', ')}`);
    const idOk = typeof x.bot_id === 'string' && (requireSnowflakes ? SNOWFLAKE.test(x.bot_id) : /^\d{1,20}$/.test(x.bot_id));
    if (typeof x.name !== 'string' || !RESPONDER_NAME.test(x.name)) fail('.name must be 1..12 characters without newlines or Discord markup');
    if (!idOk) fail('.bot_id must be the assistant bot\'s snowflake');
    else if (bots.has(x.bot_id as string)) fail('.bot_id is used by another responder');
    const va = x.voice_actions ?? 'confirm';
    if (va !== 'confirm' && va !== 'allowed') fail('.voice_actions must be "confirm" or "allowed"');
    if (!ok) continue;
    bots.add(x.bot_id as string);
    out.set(key, Object.freeze({ key, name: x.name as string, botId: x.bot_id as string, voiceActions: va as VoiceActions }));
  }
  return ok ? out : undefined;
}

export function loadTargetsFile(path: string, o: Parameters<typeof parseTargets>[1], problems: string[]): Targets | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    problems.push(`RELAY_TARGETS_FILE unreadable or not JSON (${(e as NodeJS.ErrnoException).code ?? 'parse_error'})`);
    return undefined;
  }
  return parseTargets(raw, o, problems);
}
