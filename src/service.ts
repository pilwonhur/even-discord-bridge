// Relay core: request lifecycle, Discord dispatch, reply correlation, timeouts,
// restart recovery and bounded catch-up (02_TECHNICAL_DESIGN §4–5).
import { createHash, randomUUID } from 'node:crypto';
import type { RelayConfig } from './config.ts';
import { correlate } from './correlation.ts';
import { dueAt, postedAt, timeoutOf } from './deadline.ts';
import type { Correlation } from './correlation.ts';
import { SendError } from './discord/types.ts';
import type { DiscordAdapter, IncomingMessage, TargetCheck } from './discord/types.ts';
import type { Logger } from './log.ts';
import { BusyError, IN_FLIGHT, Store } from './store/store.ts';
import type { RequestRow, RequestStatus } from './store/store.ts';
import { responderOf, unknownView, viewOf } from './targets.ts';
import type { Target, Targets, TargetView } from './targets.ts';
import { isTemplateName, renderRequest, requestMarker } from './templates.ts';
import type { TemplateName } from './templates.ts';
import { DISCORD_MAX_CHARS, cleanReply, renderVoiceRequest, statusMessage, voiceQuestion } from './voice.ts';

export interface ServiceDeps {
  config: RelayConfig;
  store: Store;
  adapter: DiscordAdapter;
  logger: Logger;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  newId?: () => string;
  /** Sweep interval for timeouts; 0 disables the timer (tests call sweep()). */
  sweepIntervalMs?: number;
  /** tf_auto re-discovery interval (default 5 min); 0 disables the timer. */
  discoveryIntervalMs?: number;
}

export type SubmitResult =
  | { kind: 'created'; request: RequestRow }
  | { kind: 'replayed'; request: RequestRow }
  | { kind: 'idempotency_conflict' }
  /** remainingMs: at most this long until the other question's wait ends; null = unknown (an operator must look). */
  | { kind: 'busy'; inFlightStatus: RequestStatus | null; remainingMs: number | null }
  /** The assembled post would not fit into one Discord message; nothing was stored or sent. */
  | { kind: 'too_long' }
  | { kind: 'not_ready'; problems: string[] };

export interface RequestView {
  request_id: string;
  status: RequestStatus;
  target_label: string;
  template: string;
  created_at: string;
  sent_at: string | null;
  first_reply_at: string | null;
  completed_at: string | null;
  timed_out_at: string | null;
  discord_request_message_id: string | null;
  reply_parts: { discord_message_id: string; text: string | null; edited_at: string | null; part_index: number; match_basis: string; late: boolean }[];
  error_code: string | null;
  late_reply_available: boolean;
  multipart_detected: boolean;
  /** P0: "completed" means a correlated reply message was received, not that the OpenClaw run finished. */
  completion_basis: 'first_correlated_message' | null;
  run_completion: 'unverified';
}

/** P1: what a free-text request records in the `template` column. Not a valid template name. */
export const FREE_TEXT = 'free_text';
/** P1: identical text from the same principal without an Idempotency-Key within this window is the same request
 *  (Even AI reportedly sends every request twice ~5 ms apart; Shortcuts may retry). */
export const DEDUP_WINDOW_MS = 30_000;

export interface AskView {
  request_id: string;
  status: RequestStatus;
  /** false while the request is still in flight; poll GET /v1/ask/{id}?wait=… */
  done: boolean;
  reply_available: boolean;
  /** Display text: Chris's reply without the echoed request ID and markdown, or a Korean status line. */
  reply: string;
  late_reply: boolean;
  error_code: string | null;
  /** Where the question went (pinned at acceptance): the source label for the reply. */
  target: TargetView;
  /** Is the question on Discord? null = not known (being sent, or the outcome was lost). */
  posted: boolean | null;
  /** How long this request waits for an answer in total, and how much of it is left (null once done). Relative on
   *  purpose: the phone's clock may differ. While the post time is unknown this counts from the start of the send. */
  timeout_ms: number;
  remaining_ms: number | null;
}

/** A question from a paired G2 device: the transcript it sends (posted at most once). */
export interface DeviceAsk {
  transcriptId: string;
}

/** One row of the G2 app's answer history (GET /v1/ask/recent). The reply itself comes from GET /v1/ask/{id}. */
export interface RecentAsk {
  request_id: string;
  /** Acceptance time, epoch ms. */
  created_at: number;
  /** What was asked (the recognised sentence), or null once the relay's text retention cleared it. */
  question: string | null;
  status: RequestStatus;
  done: boolean;
  reply_available: boolean;
  late_reply: boolean;
  target: TargetView;
}

export const RECENT_MAX = 10;

/** The device's current target as the relay will use it. `notice`: the stored one was dropped just now. */
export interface CurrentTarget {
  target: Target;
  notice: string | null;
}

export type SelectResult = { ok: true; target: Target } | { ok: false; code: 'target_not_found' | 'switch_blocked_pending' | 'target_unavailable'; reason?: string };

/** Requests that block switching to another target (FR-03 v1). delivery_unknown can last until an operator
 *  decides, so it does not lock the device to a target; going back to the default is always allowed. */
const SWITCH_BLOCKING: readonly RequestStatus[] = ['accepted', 'sending', 'awaiting_reply'];

const MAX_429_RETRIES = 5;
const CATCHUP_LIMIT = 100;
/** Late answers missed while disconnected: how far back, and for how many questions, a reconnect looks. */
const LATE_CATCHUP_MS = 24 * 3_600_000;
const LATE_CATCHUP_MAX = 5;
/** The glasses list (GET /v1/targets) re-discovers TFs when the last discovery is older than this. */
const DISCOVERY_STALE_MS = 60_000;
/** While no discovery has succeeded yet, a stored TF selection retries at most this often. */
const DISCOVERY_RETRY_MS = 5_000;
const RECOVERY_SCAN_LIMIT = 50;

export function bodyHash(target: string, template: string): string {
  return createHash('sha256').update(JSON.stringify({ target, template, arguments: {} })).digest('hex');
}

export function textHash(target: string, text: string): string {
  return createHash('sha256').update(JSON.stringify({ target, kind: FREE_TEXT, text })).digest('hex');
}

const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());

export class RelayService {
  private readonly cfg: RelayConfig;
  private readonly store: Store;
  private readonly adapter: DiscordAdapter;
  private readonly log: Logger;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly newId: () => string;
  private readonly sweepIntervalMs: number;
  private readonly targets: Targets;
  /** Last Discord check per target alias (startup/reconnect, selection, before thread sends). */
  private readonly targetStatus = new Map<string, TargetCheck>();
  private readinessProblems: string[] = ['not_started'];
  private pending = new Set<Promise<unknown>>();
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private readonly discoveryIntervalMs: number;
  private discoveryTimer: ReturnType<typeof setInterval> | null = null;
  private discovering: Promise<void> | null = null;
  /** Time of the last successful tf_auto discovery (null: none yet since start). */
  private discoveredAt: number | null = null;
  private discoveryTriedAt: number | null = null;
  private stopped = false;
  private started = false;
  private waitsAborted = false;

  constructor(d: ServiceDeps) {
    this.cfg = d.config;
    this.store = d.store;
    this.adapter = d.adapter;
    this.log = d.logger;
    this.now = d.now ?? Date.now;
    this.sleep = d.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.newId = d.newId ?? randomUUID;
    this.sweepIntervalMs = d.sweepIntervalMs ?? 1000;
    this.discoveryIntervalMs = d.discoveryIntervalMs ?? 300_000;
    this.targets = d.config.targets;
  }

  // ---- lifecycle ------------------------------------------------------------

  async start(): Promise<void> {
    const r = await this.adapter.checkReadiness();
    this.readinessProblems = r.problems;
    if (!r.ready) this.log.warn('readiness_failed', { problems: r.problems });
    await this.discoverTargets({ check: false });
    await this.refreshTargets();
    // Waits that ended while the relay was down end first; a reply fetched by catch-up below is then late (PRD B-3).
    this.sweep();
    await this.adapter.start({
      onMessage: (m) => this.handleMessage(m),
      onConnected: () => {
        this.log.info('discord_connected');
        this.track(this.catchUp());
        // A check that failed at boot (network not up yet) gets another chance once Discord is reachable.
        if (this.started) this.track(this.discoverTargets({ check: false }).then(() => this.refreshTargets()));
      },
      onDisconnected: (reason) => this.log.warn('discord_disconnected', { reason }),
    });
    this.started = true;
    this.recoverOnStart();
    if (this.sweepIntervalMs > 0) {
      this.sweepTimer = setInterval(() => this.sweep(), this.sweepIntervalMs);
      this.sweepTimer.unref();
    }
    if (this.targets.autoParentId && this.discoveryIntervalMs > 0) {
      this.discoveryTimer = setInterval(() => this.track(this.discoverTargets()), this.discoveryIntervalMs);
      this.discoveryTimer.unref();
    }
    this.log.info('relay_started', { mode: this.cfg.mode, ready: this.isReady() });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    if (this.discoveryTimer) clearInterval(this.discoveryTimer);
    await this.idle();
    await this.adapter.stop();
    this.log.info('relay_stopped');
  }

  /** Target-independent readiness (token, intents, Chris membership, gateway). Each target is checked on its own,
   *  so one unavailable TF never blocks the others. */
  isReady(): boolean {
    return this.readinessProblems.length === 0 && this.adapter.isConnected();
  }

  /** /healthz `ready` also needs the default (Chris) target, as before the registry. */
  readiness(): { ready: boolean; problems: string[]; connected: boolean } {
    const targetProblems = this.targets
      .enabled()
      .map((t) => [t, this.targetStatus.get(t.alias)] as const)
      .filter(([, c]) => !c || !c.ok)
      .map(([t, c]) => `target_${t.alias}:${c && !c.ok ? c.reason : 'unchecked'}`);
    const defaultOk = this.targetStatus.get(this.targets.defaultAlias)?.ok === true;
    return { ready: this.isReady() && defaultOk, problems: [...this.readinessProblems, ...targetProblems], connected: this.adapter.isConnected() };
  }

  // ---- targets (multi-target FR-01..FR-03) ----------------------------------------

  private async refreshTargets(): Promise<void> {
    for (const t of this.targets.enabled()) {
      const c = await this.checkTarget(t, 'full');
      if (!c.ok) this.log.warn('target_unavailable', { target: t.alias, reason: c.reason, definitive: c.definitive });
    }
  }

  /**
   * tf_auto (owner decision 9): TF threads under the approved parent that the relay bot has joined become
   * targets. A failed discovery keeps the previous list. New TFs get a full check so the list shows
   * whether they are usable; TFs that dropped out (archived, closed, relay removed) lose their status.
   */
  async discoverTargets(o: { check?: boolean } = {}): Promise<void> {
    const parent = this.targets.autoParentId;
    if (!parent || this.stopped) return;
    if (this.discovering) return this.discovering;
    this.discovering = (async () => {
      this.discoveryTriedAt = this.now();
      let r: Awaited<ReturnType<DiscordAdapter['discoverThreads']>>;
      try {
        r = await this.adapter.discoverThreads(parent);
      } catch (e) {
        r = { ok: false, reason: `discovery_error_${(e as Error).name}` };
      }
      if (!r.ok) {
        this.log.warn('tf_discovery_failed', { reason: r.reason });
        return;
      }
      this.discoveredAt = this.now();
      const { added, removed } = this.targets.setDiscovered(r.threads);
      for (const a of removed) this.targetStatus.delete(a);
      if (added.length || removed.length) this.log.info('tf_discovery_changed', { added, removed });
      if (o.check !== false) {
        for (const a of added) {
          const t = this.targets.get(a);
          if (!t) continue;
          const c = await this.checkTarget(t, 'full');
          if (!c.ok) this.log.warn('target_unavailable', { target: t.alias, reason: c.reason, definitive: c.definitive });
        }
      }
    })().finally(() => (this.discovering = null));
    return this.discovering;
  }

  /** Before showing the glasses list: re-discover if the last discovery is stale. */
  async refreshListIfStale(): Promise<void> {
    if (!this.targets.autoParentId) return;
    if (this.discoveredAt === null || this.now() - this.discoveredAt >= DISCOVERY_STALE_MS) await this.discoverTargets();
  }

  private async checkTarget(t: Target, depth: 'state' | 'full'): Promise<TargetCheck> {
    let c: TargetCheck;
    try {
      c = await this.adapter.checkTarget(t, depth);
    } catch (e) {
      c = { ok: false, reason: `check_error_${(e as Error).name}`, definitive: false };
    }
    this.targetStatus.set(t.alias, c);
    return c;
  }

  /** Enabled targets with their last known availability (no Discord IDs). */
  listTargets(): (TargetView & { available: boolean; reason: string | null })[] {
    return this.targets.enabled().map((t) => {
      const c = this.targetStatus.get(t.alias);
      return { ...viewOf(t), available: c?.ok === true, reason: c && !c.ok ? c.reason : c ? null : 'unchecked' };
    });
  }

  get defaultTarget(): Target {
    return this.targets.default;
  }

  /**
   * The device's current target ("last opened", default Chris). A stored target that is no longer usable —
   * removed or disabled in the registry, re-pointed (version change), or definitively unavailable on
   * Discord (archived/locked TF, access lost) — is dropped back to the default WITH a notice for the
   * glasses: never a silent switch (FR-04). `fresh`: re-check a thread on Discord first.
   */
  async currentTarget(principalId: string, o: { fresh?: boolean } = {}): Promise<CurrentTarget> {
    const row = this.store.deviceTarget(principalId);
    const def = this.targets.default;
    if (!row || row.target_alias === def.alias) return { target: def, notice: null };
    let t = this.targets.get(row.target_alias);
    // A discovered TF is not known until discovery has run once (e.g. Discord unreachable at boot): try again,
    // and if discovery still fails, use the default for now without dropping the stored selection.
    if (!t && this.targets.autoParentId && this.discoveredAt === null) {
      if (this.discoveryTriedAt === null || this.now() - this.discoveryTriedAt >= DISCOVERY_RETRY_MS) await this.discoverTargets();
      t = this.targets.get(row.target_alias);
      if (!t && this.discoveredAt === null) return { target: def, notice: `${row.target_alias.toUpperCase()} 확인 불가 → ${def.label}` };
    }
    const label = this.targets.lookup(row.target_alias)?.label ?? (/^tf-\d{4}-\d{3}$/.test(row.target_alias) ? row.target_alias.toUpperCase() : row.target_alias);
    let reason: string | null = null;
    if (!t) reason = 'removed';
    else if (t.version !== row.target_version) reason = 'changed';
    else if (t.alias !== def.alias) {
      const c = o.fresh && t.kind === 'thread' ? await this.checkTarget(t, 'state') : this.targetStatus.get(t.alias);
      if (c && !c.ok && c.definitive) reason = c.reason;
    }
    if (!reason) return { target: t!, notice: null };
    this.store.setDeviceTarget(principalId, def.alias, def.version, this.now());
    this.log.warn('target_reverted', { principal_id: principalId, target: row.target_alias, reason });
    return { target: def, notice: `${label} 사용 불가 → ${def.label}` };
  }

  /** FR-02: switch the device's target. Unknown/disabled/unavailable → refused, the current target stays. */
  async selectTarget(principalId: string, alias: string): Promise<SelectResult> {
    this.sweep();
    const t = this.targets.get(alias);
    if (!t) return { ok: false, code: 'target_not_found' };
    if (t.alias !== this.targets.defaultAlias) {
      // Going back to the default is always allowed (recovery from a wrong switch, FR-04).
      if (this.store.requestsOf(principalId, SWITCH_BLOCKING).length) return { ok: false, code: 'switch_blocked_pending' };
      const c = await this.checkTarget(t, 'full');
      if (!c.ok) return { ok: false, code: 'target_unavailable', reason: c.reason };
    }
    this.store.setDeviceTarget(principalId, t.alias, t.version, this.now());
    this.log.info('target_selected', { principal_id: principalId, target: t.alias });
    return { ok: true, target: t };
  }

  /** Resolves when all background dispatch/catch-up work has settled (tests). */
  async idle(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  private track(p: Promise<unknown>): void {
    const q = p.catch((e) => this.log.error('background_error', { error: String(e) })).finally(() => this.pending.delete(q));
    this.pending.add(q);
  }

  // ---- API-facing -----------------------------------------------------------

  /** The bot that answers this target (mentioned in the post; the only author read as its reply). */
  private responderBotId(t: Target): string {
    return responderOf(t).botId ?? this.cfg.chrisBotId;
  }

  /** allowed_mentions for a stored request: the bot named on its posted mention line (pinned at accept), else its target's responder. */
  private mentionFor(alias: string, rendered: string | null): string {
    const pinned = /^<@!?(\d+)> /m.exec(rendered ?? '')?.[1];
    if (pinned) return pinned;
    const t = this.targets.lookup(alias);
    return t ? this.responderBotId(t) : this.cfg.chrisBotId;
  }

  /** P0 fixed templates: always the default target. */
  submit(principalId: string, idempotencyKey: string, template: TemplateName): SubmitResult {
    const target = this.targets.default;
    return this.submitCore(principalId, idempotencyKey, target, template, bodyHash(target.alias, template), null, (id) =>
      renderRequest({ requestId: id, principalId, chrisBotId: this.cfg.chrisBotId, template }),
    );
  }

  /**
   * P1 free text (already normalised by voice.ts). Without an Idempotency-Key, an identical
   * text from the same principal within DEDUP_WINDOW_MS returns the earlier request.
   */
  submitText(principalId: string, idempotencyKey: string | null, target: Target, text: string, device?: DeviceAsk): SubmitResult {
    const since = idempotencyKey ? null : this.now() - DEDUP_WINDOW_MS;
    return this.submitCore(
      principalId,
      idempotencyKey ?? `auto-${randomUUID()}`,
      target,
      FREE_TEXT,
      textHash(target.alias, text),
      since,
      (id) => renderVoiceRequest({ requestId: id, principalId, responderBotId: this.responderBotId(target), voiceActions: responderOf(target).voiceActions, text, ownerTitle: this.cfg.ownerTitle }),
      device,
    );
  }

  /**
   * A G2 question that already exists: the same Idempotency-Key, or the same transcript under another key. Looked up
   * before the transcript's age and target are checked, so a lost response can be resolved at any time (PRD A-14, A-15).
   */
  findDeviceAsk(principalId: string, idempotencyKey: string | null, transcriptId: string): RequestRow | 'conflict' | undefined {
    const byKey = idempotencyKey ? this.store.findByIdempotency(principalId, idempotencyKey) : undefined;
    if (byKey?.transcript_id) return byKey.transcript_id === transcriptId ? byKey : 'conflict';
    return this.store.findByTranscript(principalId, transcriptId);
  }

  private submitCore(
    principalId: string,
    idempotencyKey: string,
    target: Target,
    template: string,
    hash: string,
    dedupSince: number | null,
    render: (id: string) => string,
    device?: DeviceAsk,
  ): SubmitResult {
    this.sweep(); // a wait that is over no longer holds the target
    const existing = this.store.findByIdempotency(principalId, idempotencyKey);
    if (existing) return existing.body_hash === hash ? { kind: 'replayed', request: existing } : { kind: 'idempotency_conflict' };
    const recent = () => (dedupSince === null ? undefined : this.store.findRecentSame(principalId, hash, dedupSince));
    const dup = recent();
    if (dup) return { kind: 'replayed', request: dup };
    if (!this.isReady()) return { kind: 'not_ready', problems: this.readiness().problems };
    // A target Discord definitively refused (e.g. the Chris channel without permission) is not ready either,
    // as before the registry: refuse before anything is stored or posted.
    const st = this.targetStatus.get(target.alias);
    if (st && !st.ok && st.definitive) return { kind: 'not_ready', problems: [`target_${target.alias}:${st.reason}`] };

    const id = this.newId();
    const now = this.now();
    const rendered = render(id);
    if (rendered.length > DISCORD_MAX_CHARS) return { kind: 'too_long' };
    let request: RequestRow;
    try {
      request = this.store.tx(() => {
        // Re-check inside the write transaction (concurrent identical POSTs).
        const again = this.store.findByIdempotency(principalId, idempotencyKey) ?? (device ? this.store.findByTranscript(principalId, device.transcriptId) : recent());
        if (again) return again;
        return this.store.insertAccepted(
          {
            id,
            principal_id: principalId,
            idempotency_key: idempotencyKey,
            body_hash: hash,
            // FR-03: alias, channel and registry version are pinned here; dispatch, retries, recovery and
            // reply matching use these, never the device's current selection.
            target: target.alias,
            channel_id: target.channelId,
            target_version: target.version,
            template,
            rendered_text: rendered,
            nonce: id.replace(/-/g, '').slice(0, 25),
            reply_timeout_ms: device ? this.cfg.g2ReplyTimeoutMs : this.cfg.replyTimeoutMs,
            transcript_id: device?.transcriptId ?? null,
          },
          now,
        );
      });
    } catch (e) {
      if (e instanceof BusyError) {
        const inflight = this.store.listByStatus(IN_FLIGHT).find((r) => r.target === target.alias);
        // A concurrent duplicate (same principal + text, no key) lost the insert race: same request.
        if (dedupSince !== null && inflight && inflight.principal_id === principalId && inflight.body_hash === hash && inflight.created_at >= dedupSince) {
          return { kind: 'replayed', request: inflight };
        }
        return { kind: 'busy', inFlightStatus: inflight?.status ?? null, remainingMs: inflight && inflight.status !== 'delivery_unknown' ? this.remainingMs(inflight, now) : null };
      }
      throw e;
    }
    if (request.id !== id) return request.body_hash === hash || device ? { kind: 'replayed', request } : { kind: 'idempotency_conflict' };
    this.log.info('request_accepted', { request_id: id, template, target: target.alias });
    this.track(this.dispatch(id));
    return { kind: 'created', request };
  }

  /**
   * Long-poll helper: resolves when the request leaves the in-flight states, `ms` elapse, or the client goes away.
   * `phases` (G2 app): also when it goes from being sent to posted or to delivery_unknown, so the lens can say so.
   * The HTTP wait runs on real time; whether the answer is still in time is only ever judged by sweep() (this.now()).
   */
  async waitWhileInFlight(id: string, ms: number, aborted: () => boolean = () => false, phases = false): Promise<void> {
    const end = Date.now() + ms;
    const phase = (s: RequestStatus) => (s === 'accepted' ? 'sending' : s);
    let first: string | null = null;
    for (;;) {
      if (this.waitsAborted || aborted()) return;
      this.sweep();
      const r = this.store.get(id);
      if (!r || !IN_FLIGHT.includes(r.status) || Date.now() >= end) return;
      first ??= phase(r.status);
      if (phases && phase(r.status) !== first) return;
      await new Promise((res) => setTimeout(res, 200));
    }
  }

  /** Called on shutdown so pending long-polls answer immediately. */
  abortWaits(): void {
    this.waitsAborted = true;
  }

  /** Principal-scoped display view for voice clients. */
  askView(principalId: string, id: string): AskView | undefined {
    this.sweep();
    const r = this.store.get(id);
    if (!r || r.principal_id !== principalId) return undefined;
    const parts = this.store.parts(id).filter((p) => p.text);
    const text = parts.length ? cleanReply(parts.map((p) => p.text).join('\n'), r.id) : '';
    const t = this.targets.lookup(r.target);
    const target = t ? viewOf(t) : unknownView(r.target);
    const name = target.responder || 'Chris';
    const done = !IN_FLIGHT.includes(r.status);
    return {
      request_id: r.id,
      status: r.status,
      done,
      reply_available: text.length > 0,
      reply: text || statusMessage(r.status, r.error_code, name) || `${name}의 답에 표시할 내용이 없습니다. Discord에서 확인해 주세요.`,
      late_reply: parts.some((p) => p.late === 1),
      error_code: r.error_code,
      target,
      posted: r.discord_message_id !== null || r.first_reply_at !== null || parts.length > 0 ? true : r.status === 'accepted' || r.status === 'failed' ? false : null,
      timeout_ms: timeoutOf(r, this.cfg.replyTimeoutMs),
      remaining_ms: done ? null : this.remainingMs(r, this.now()),
    };
  }

  private remainingMs(r: RequestRow, now: number): number {
    return Math.max(0, dueAt(r, this.cfg.replyTimeoutMs) - now);
  }

  /** This principal's newest requests (at most RECENT_MAX), newest first. Principal-scoped like askView. */
  recentAsks(principalId: string, limit = RECENT_MAX): RecentAsk[] {
    this.sweep();
    return this.store.recentOf(principalId, Math.min(RECENT_MAX, Math.max(1, limit))).map((r) => {
      const parts = this.store.parts(r.id).filter((p) => p.text);
      const t = this.targets.lookup(r.target);
      return {
        request_id: r.id,
        created_at: r.created_at,
        question: voiceQuestion(r.rendered_text),
        status: r.status,
        done: !IN_FLIGHT.includes(r.status),
        reply_available: parts.length > 0 && cleanReply(parts.map((p) => p.text).join('\n'), r.id).length > 0,
        late_reply: parts.some((p) => p.late === 1),
        target: t ? viewOf(t) : unknownView(r.target),
      };
    });
  }

  /** Principal-scoped read. Returns undefined for unknown IDs and other principals' IDs alike. */
  view(principalId: string, id: string): RequestView | undefined {
    this.sweep();
    const r = this.store.get(id);
    if (!r || r.principal_id !== principalId) return undefined;
    const parts = this.store.parts(id);
    return {
      request_id: r.id,
      status: r.status,
      target_label: r.target,
      template: r.template,
      created_at: iso(r.created_at)!,
      sent_at: iso(r.sent_at),
      first_reply_at: iso(r.first_reply_at),
      completed_at: iso(r.completed_at),
      timed_out_at: iso(r.timed_out_at),
      discord_request_message_id: r.discord_message_id,
      reply_parts: parts.map((p) => ({
        discord_message_id: p.discord_message_id,
        text: p.text,
        edited_at: p.edited_at,
        part_index: p.part_index,
        match_basis: p.match_basis,
        late: p.late === 1,
      })),
      error_code: r.error_code,
      late_reply_available: parts.some((p) => p.late === 1),
      multipart_detected: r.multipart_detected === 1,
      completion_basis: r.status === 'completed' ? 'first_correlated_message' : null,
      run_completion: 'unverified',
    };
  }

  // ---- dispatch -------------------------------------------------------------

  private async dispatch(id: string): Promise<void> {
    const r0 = this.store.get(id);
    if (!r0 || r0.status !== 'accepted') return;
    // The pinned channel must still be an approved target (an operator may have removed it before a
    // restart re-dispatches). A thread is re-checked right before posting: a post in an archived
    // thread would unarchive it (FR-05), so an archived/locked/left thread fails without posting.
    const t = this.targets.byChannel(r0.channel_id);
    const check: TargetCheck = !t ? { ok: false, reason: 'removed', definitive: true } : t.kind === 'thread' ? await this.checkTarget(t, 'state') : { ok: true };
    if (!check.ok) {
      if (this.store.transition(id, ['accepted'], 'failed', this.now(), { error_code: `target_${check.reason}` })) {
        this.log.warn('request_failed', { request_id: id, code: `target_${check.reason}`, target: r0.target });
      }
      return;
    }
    // Stopped during the check: still "accepted" (never attempted), so a restart dispatches it once.
    if (this.stopped) return;
    // Persist "sending" BEFORE touching the network: after a crash, "sending" means
    // "maybe posted" and is never blindly re-sent.
    if (!this.store.transition(id, ['accepted'], 'sending', this.now(), { send_started_at: this.now() })) return;
    const r = this.store.get(id)!;
    for (let attempt = 0; ; attempt++) {
      if (this.stopped) {
        this.store.transition(id, ['sending'], 'delivery_unknown', this.now(), { error_code: 'stopped_during_send' });
        return;
      }
      try {
        const { messageId } = await this.adapter.send({
          channelId: r.channel_id,
          content: r.rendered_text ?? '',
          mentionUserId: this.mentionFor(r.target, r.rendered_text),
          nonce: r.nonce,
          silent: r.template === FREE_TEXT,
        });
        this.markPosted(r, messageId, ['sending', 'delivery_unknown']);
        this.log.info('request_posted', { request_id: id, discord_message_id: messageId });
        return;
      } catch (e) {
        if (e instanceof SendError && e.kind === 'rate_limited' && attempt < MAX_429_RETRIES) {
          this.store.event(id, this.now(), 'rate_limited', `retry_after_ms=${e.retryAfterMs}`);
          this.log.warn('discord_rate_limited', { request_id: id, retry_after_ms: e.retryAfterMs });
          await this.sleep(Math.max(e.retryAfterMs, 0));
          continue;
        }
        if (e instanceof SendError && e.kind === 'unknown') {
          this.store.transition(id, ['sending'], 'delivery_unknown', this.now(), { error_code: e.code });
          this.log.warn('delivery_unknown', { request_id: id, code: e.code });
          this.track(this.recoverOwnPost(id));
          return;
        }
        const code = e instanceof SendError ? e.code : 'pre_send_exception';
        this.store.transition(id, ['sending'], 'failed', this.now(), { error_code: e instanceof SendError && e.kind === 'rate_limited' ? 'rate_limit_retries_exhausted' : code });
        this.log.warn('request_failed', { request_id: id, code });
        return;
      }
    }
  }

  /** Posted: the wait runs from the moment Discord created the post, however late the relay learns of it (PRD B-1, B-2). */
  private markPosted(r: RequestRow, messageId: string, from: readonly RequestStatus[], detail?: string): void {
    const now = this.now();
    const t = postedAt(r, messageId, now);
    this.store.transition(r.id, from, 'awaiting_reply', now, { discord_message_id: messageId, sent_at: t, deadline_at: t + timeoutOf(r, this.cfg.replyTimeoutMs), error_code: null }, detail);
    this.sweep();
  }

  /**
   * Bounded scan of recent channel history for the relay bot's own post carrying
   * this request's marker. Never re-posts. If not found, the request stays
   * delivery_unknown and needs an operator decision (OPERATIONS.md).
   */
  private async recoverOwnPost(id: string): Promise<void> {
    const r = this.store.get(id);
    if (!r || r.status !== 'delivery_unknown' || !this.adapter.isConnected()) return;
    let msgs: IncomingMessage[];
    try {
      msgs = await this.adapter.fetchMessages(r.channel_id, { limit: RECOVERY_SCAN_LIMIT });
    } catch (e) {
      this.log.warn('recovery_scan_failed', { request_id: id, error: String(e) });
      return;
    }
    const own = msgs.find((m) => m.authorId === this.cfg.relayBotId && m.content.includes(requestMarker(id)));
    if (own) {
      this.markPosted(r, own.id, ['delivery_unknown'], 'recovered_own_post');
      this.log.info('delivery_confirmed_by_scan', { request_id: id, discord_message_id: own.id });
    } else {
      this.store.event(id, this.now(), 'recovery_scan_no_match');
      this.log.warn('operator_check_required', { request_id: id, reason: 'own_post_not_found' });
    }
    // Replies may already be in history (by request ID text).
    for (const m of msgs) this.handleMessage(m);
  }

  // ---- restart recovery & catch-up -----------------------------------------

  private recoverOnStart(): void {
    for (const r of this.store.listByStatus(IN_FLIGHT)) {
      if (r.status === 'accepted') {
        // Never attempted (sending is persisted before the network call).
        this.track(this.dispatch(r.id));
      } else if (r.status === 'sending') {
        this.store.transition(r.id, ['sending'], 'delivery_unknown', this.now(), { error_code: 'interrupted_during_send' }, 'restart');
        this.track(this.recoverOwnPost(r.id));
      } else if (r.status === 'delivery_unknown') {
        this.track(this.recoverOwnPost(r.id));
      }
      // awaiting_reply: kept as-is; catch-up runs on connect.
    }
  }

  /** Bounded REST catch-up for replies missed while the gateway was down. */
  private async catchUp(): Promise<void> {
    const waiting = this.store.listByStatus(['awaiting_reply', 'delivery_unknown']);
    for (const r of waiting) {
      if (r.status !== 'delivery_unknown') continue;
      await this.recoverOwnPost(r.id).catch((e) => this.log.warn('catchup_failed', { request_id: r.id, error: String(e) }));
    }
    // Waits that ended meanwhile are included: their missed answer is late but must still be readable.
    const ended = this.store.unansweredTimeouts(this.now() - LATE_CATCHUP_MS, LATE_CATCHUP_MAX);
    for (const r of [...waiting, ...ended]) {
      try {
        if (!r.discord_message_id) continue;
        const msgs = await this.adapter.fetchMessages(r.channel_id, { afterId: r.discord_message_id, limit: CATCHUP_LIMIT });
        for (const m of msgs) this.handleMessage(m);
      } catch (e) {
        this.log.warn('catchup_failed', { request_id: r.id, error: String(e) });
      }
    }
  }

  // ---- timeouts -------------------------------------------------------------

  /**
   * Ends every wait whose deadline has been reached (a reply received at the deadline is late). Besides the timer this
   * runs before anything reads or changes a request, so the outcome never depends on when the timer fired (PRD B-3).
   */
  sweep(): void {
    const now = this.now();
    for (const r of this.store.listByStatus(['awaiting_reply'])) {
      if (r.deadline_at === null || r.deadline_at > now) continue;
      if (r.ambiguous_candidates > 0) {
        this.store.transition(r.id, ['awaiting_reply'], 'ambiguous_response', now, { error_code: 'uncorrelated_reply_candidates' });
        this.log.warn('request_ambiguous', { request_id: r.id, candidates: r.ambiguous_candidates });
      } else {
        this.store.transition(r.id, ['awaiting_reply'], 'timed_out', now, { timed_out_at: now, error_code: 'reply_timeout' });
        this.log.warn('request_timed_out', { request_id: r.id });
      }
    }
  }

  // ---- inbound --------------------------------------------------------------

  handleMessage(m: IncomingMessage): void {
    this.sweep();
    const now = this.now();
    const key = m.type === 'create' ? `c:${m.id}` : `u:${m.id}:${m.editedTimestamp ?? ''}`;
    if (!this.store.markProcessed(key, now)) return; // duplicate gateway/catch-up event

    // Edits of an already-attached reply update that part only.
    if (m.type === 'update') {
      const part = this.store.part(m.id);
      if (part) {
        if (m.content) this.store.updatePartText(m.id, m.content, m.editedTimestamp);
        this.store.event(part.request_id, now, 'reply_edited', m.id);
        return;
      }
      // Fallthrough: an edit may add the request ID to a previously unmatched message.
    }

    const c = correlate(m, {
      guildId: this.cfg.guildId,
      isTargetChannel: (ch) => this.targets.byChannel(ch) !== undefined,
      chrisBotId: this.cfg.chrisBotId,
      responderFor: (ch) => {
        const t = this.targets.byChannel(ch);
        return t ? this.responderBotId(t) : undefined;
      },
      relayBotId: this.cfg.relayBotId,
      requestByDiscordMessage: (id, ch) => {
        const r = this.store.getByDiscordMessage(id);
        return r && r.channel_id === ch ? r : undefined;
      },
      requestById: (id, ch) => {
        const r = this.store.get(id);
        return r && r.channel_id === ch ? r : undefined;
      },
    });
    this.applyCorrelation(m, c, now);
  }

  private applyCorrelation(m: IncomingMessage, c: Correlation, now: number): void {
    if (c.kind === 'ignore') {
      if (c.reason !== 'self_author') this.store.recordUnmatched({ messageId: m.id, authorId: m.authorId, channelId: m.channelId, reason: c.reason }, now);
      return;
    }
    if (c.kind === 'ambiguous') {
      // Never attach. Count as a candidate against awaiting requests so a timeout
      // becomes ambiguous_response rather than a plain timeout.
      const awaiting = this.store.listByStatus(['awaiting_reply', 'delivery_unknown']).filter((r) => r.channel_id === m.channelId);
      const related = c.requestIds.length ? awaiting.filter((r) => c.requestIds.includes(r.id)) : awaiting;
      for (const r of related) this.store.update(r.id, now, { ambiguous_candidates: r.ambiguous_candidates + 1 });
      this.store.recordUnmatched({ messageId: m.id, authorId: m.authorId, channelId: m.channelId, reason: c.reason, relatedRequestId: related[0]?.id ?? null }, now);
      this.log.warn('reply_ambiguous', { discord_message_id: m.id, reason: c.reason });
      return;
    }

    const r = this.store.get(c.requestId)!;
    if (this.store.part(m.id)) return;
    const hasContent = m.content.trim().length > 0;
    const existing = this.store.parts(r.id);

    // Posted at an unknown time and answered after the provisional deadline: late as well (PRD B-5).
    if ((r.status === 'sending' || r.status === 'delivery_unknown') && dueAt(r, this.cfg.replyTimeoutMs) <= now) {
      this.store.transition(r.id, ['sending', 'delivery_unknown'], 'timed_out', now, { timed_out_at: now, error_code: 'reply_timeout' }, 'post_time_unknown');
      r.status = 'timed_out';
    }
    this.store.tx(() => {
      const late = r.status === 'timed_out' || r.status === 'ambiguous_response' || r.status === 'failed';
      this.store.insertPart({
        discord_message_id: m.id,
        request_id: r.id,
        part_index: existing.length,
        author_id: m.authorId,
        channel_id: m.channelId,
        text: hasContent ? m.content : null,
        match_basis: c.basis,
        late: late ? 1 : 0,
        received_at: now,
        edited_at: m.editedTimestamp,
      });
      if (late) {
        this.store.event(r.id, now, 'late_reply', m.id);
        return;
      }
      if (r.status === 'completed') {
        this.store.update(r.id, now, { multipart_detected: 1 });
        this.store.event(r.id, now, 'extra_part_unsupported_in_p0', m.id);
        return;
      }
      if (!hasContent) {
        // AT-10: an empty body (e.g. Message Content Intent missing) is never a success.
        this.store.transition(r.id, ['awaiting_reply', 'delivery_unknown', 'sending'], 'failed', now, { error_code: 'reply_content_unavailable', first_reply_at: now });
        return;
      }
      this.store.transition(r.id, ['awaiting_reply', 'delivery_unknown', 'sending'], 'completed', now, { completed_at: now, first_reply_at: now }, c.basis);
    });
    this.log.info('reply_correlated', { request_id: r.id, discord_message_id: m.id, basis: c.basis });
  }

  // ---- operator -------------------------------------------------------------

  purge(): { textsCleared: number; requestsDeleted: number } {
    return this.store.purge(this.now(), this.cfg.textRetentionDays, this.cfg.metadataRetentionDays);
  }
}

export { isTemplateName };
