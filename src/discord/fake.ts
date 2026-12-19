// In-memory Discord stand-in with fault injection and a MOCK Chris responder.
// Everything produced here is labelled mock; it is never evidence of a real Chris reply.
import type { Target } from '../targets.ts';
import { SendError } from './types.ts';
import type { AdapterHandlers, DiscordAdapter, Discovery, IncomingMessage, Readiness, SendParams, TargetCheck, TargetCheckDepth } from './types.ts';

export interface FakeMessage {
  id: string;
  channelId: string;
  authorId: string;
  authorIsBot: boolean;
  content: string;
  referenceMessageId: string | null;
  referenceChannelId?: string | null;
  referenceKind?: 'reply' | 'forward' | 'other';
  editedTimestamp: string | null;
  nonce: string | null;
  silent: boolean;
}

/** Simulated Discord-side state of a target channel/thread (checkTarget, send). */
export interface FakeTargetState {
  access?: 'ok' | 'no_access' | 'not_found' | 'error';
  archived?: boolean;
  locked?: boolean;
}

export type MockChrisMode = 'request_id' | 'reference' | 'none' | 'silent';

export interface FakeOptions {
  guildId: string;
  channelId: string;
  /** Further channels/threads that exist (besides channelId). */
  extraChannelIds?: string[];
  relayBotId: string;
  chrisBotId: string;
  messageContentIntent?: boolean;
  readinessProblems?: string[];
  chris?: { mode: MockChrisMode; delayMs?: number };
  /** Other assistant bots (registry responders) that answer like the mock Chris when mentioned. */
  responderBotIds?: string[];
  /** Message IDs carry this time, as real Discord IDs do. Without it they only count up. */
  now?: () => number;
}

export type SendFault =
  | { kind: 'not_sent' }
  | { kind: 'rate_limited'; retryAfterMs: number }
  /** Discord creates the message, but the HTTP response is lost. */
  | { kind: 'lost_response' }
  /** Outcome unknown to the caller and the message was in fact NOT created. */
  | { kind: 'unknown_without_post' }
  /** Throws synchronously before any network activity. */
  | { kind: 'throw' };

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export class FakeDiscord implements DiscordAdapter {
  readonly opts: FakeOptions;
  readonly messages: FakeMessage[] = [];
  readonly sendAttempts: { at: number; nonce: string; mentionUserId?: string }[] = [];
  private handlers: AdapterHandlers | null = null;
  private connected = false;
  private faults: SendFault[] = [];
  private seq = 1_600_000_000_000_000_000n;
  private timers = new Set<ReturnType<typeof setTimeout>>();
  readonly targetState = new Map<string, FakeTargetState>();
  readonly targetChecks: { alias: string; depth: TargetCheckDepth }[] = [];
  /** Simulated threads for tf_auto discovery (state: targetState). */
  readonly threads = new Map<string, { parentId: string; name: string; member: boolean }>();
  /** Next discoverThreads() calls fail (non-definitive), e.g. a network error. */
  discoveryFailures = 0;
  discoveryCalls = 0;

  constructor(opts: FakeOptions) {
    this.opts = { messageContentIntent: true, readinessProblems: [], ...opts };
  }

  // ---- adapter interface ----------------------------------------------------

  async start(h: AdapterHandlers): Promise<void> {
    this.handlers = h;
    this.connected = true;
    h.onConnected();
  }

  async stop(): Promise<void> {
    this.connected = false;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.handlers = null;
  }

  isConnected(): boolean {
    return this.connected;
  }

  async checkReadiness(): Promise<Readiness> {
    const problems = [...(this.opts.readinessProblems ?? [])];
    if (!this.opts.messageContentIntent) problems.push('message_content_intent_missing');
    return { ready: problems.length === 0, problems };
  }

  async checkTarget(t: Target, depth: TargetCheckDepth): Promise<TargetCheck> {
    this.targetChecks.push({ alias: t.alias, depth });
    const st = this.targetState.get(t.channelId) ?? {};
    if (!this.exists(t.channelId) || st.access === 'not_found') return { ok: false, reason: 'not_found', definitive: true };
    if (st.access === 'no_access') return { ok: false, reason: 'no_access', definitive: true };
    if (st.access === 'error') return { ok: false, reason: 'check_error_fake', definitive: false };
    if (st.locked) return { ok: false, reason: 'thread_locked', definitive: true };
    if (st.archived) return { ok: false, reason: 'thread_archived', definitive: true };
    return { ok: true };
  }

  async discoverThreads(parentId: string): Promise<Discovery> {
    this.discoveryCalls++;
    if (this.discoveryFailures > 0) {
      this.discoveryFailures--;
      return { ok: false, reason: 'discovery_error_fake' };
    }
    const threads = [...this.threads.entries()]
      .filter(([id, t]) => {
        const st = this.targetState.get(id) ?? {};
        return t.parentId === parentId && t.member && !st.archived && !st.locked && (st.access ?? 'ok') === 'ok';
      })
      .map(([channelId, t]) => ({ channelId, name: t.name }));
    return { ok: true, threads };
  }

  async send(p: SendParams): Promise<{ messageId: string }> {
    this.sendAttempts.push({ at: Date.now(), nonce: p.nonce, mentionUserId: p.mentionUserId });
    const fault = this.faults.shift();
    if (fault?.kind === 'throw') throw new Error('fake: exception before send');
    if (fault?.kind === 'not_sent') throw new SendError('not_sent', 'fake_connection_refused');
    if (fault?.kind === 'rate_limited') throw new SendError('rate_limited', 'http_429', fault.retryAfterMs);
    if (fault?.kind === 'unknown_without_post') throw new SendError('unknown', 'fake_timeout');
    if (!this.exists(p.channelId)) throw new SendError('not_sent', 'fake_unknown_channel');
    const st = this.targetState.get(p.channelId);
    if (st?.access === 'no_access' || st?.access === 'not_found') throw new SendError('not_sent', 'http_403_50001');
    if (st?.locked) throw new SendError('not_sent', 'http_403_50083');
    // Discord: a post in an archived, unlocked thread unarchives it. The relay must never get here.
    if (st?.archived) st.archived = false;
    // enforce_nonce semantics: same nonce within the window returns the existing message.
    const dup = this.messages.find((m) => m.nonce === p.nonce && m.authorId === this.opts.relayBotId);
    if (dup) return { messageId: dup.id };
    const msg = this.post({ authorId: this.opts.relayBotId, authorIsBot: true, channelId: p.channelId, content: p.content, nonce: p.nonce, silent: p.silent ?? false });
    this.maybeChrisReply(msg);
    if (fault?.kind === 'lost_response') throw new SendError('unknown', 'fake_response_lost');
    return { messageId: msg.id };
  }

  async fetchMessages(channelId: string, opts: { afterId?: string; limit: number }): Promise<IncomingMessage[]> {
    let list = this.messages.filter((m) => m.channelId === channelId);
    if (opts.afterId) {
      const after = BigInt(opts.afterId);
      list = list.filter((m) => BigInt(m.id) > after).slice(0, opts.limit);
    } else {
      list = list.slice(-opts.limit);
    }
    return list.map((m) => this.toIncoming(m, 'create'));
  }

  // ---- test controls --------------------------------------------------------

  /** A thread under a parent (a TF opened by Chris). member: the relay bot was added to it. */
  addThread(channelId: string, o: { parentId: string; name: string; member?: boolean }): void {
    this.threads.set(channelId, { parentId: o.parentId, name: o.name, member: o.member ?? true });
  }

  injectFault(f: SendFault): void {
    this.faults.push(f);
  }

  setChrisMode(mode: MockChrisMode, delayMs = 0): void {
    this.opts.chris = { mode, delayMs };
  }

  /** Gateway drop: events posted while disconnected are not delivered, only fetchable. */
  disconnect(reason = 'fake_disconnect'): void {
    this.connected = false;
    this.handlers?.onDisconnected(reason);
  }

  reconnect(): void {
    this.connected = true;
    this.handlers?.onConnected();
  }

  /** Posts a message as any author and delivers MESSAGE_CREATE if connected. */
  post(m: {
    authorId: string;
    authorIsBot?: boolean;
    content: string;
    referenceMessageId?: string | null;
    referenceChannelId?: string | null;
    referenceKind?: 'reply' | 'forward' | 'other';
    channelId?: string;
    nonce?: string | null;
    silent?: boolean;
  }): FakeMessage {
    const msg: FakeMessage = {
      id: this.nextId(),
      channelId: m.channelId ?? this.opts.channelId,
      authorId: m.authorId,
      authorIsBot: m.authorIsBot ?? false,
      content: m.content,
      referenceMessageId: m.referenceMessageId ?? null,
      referenceChannelId: m.referenceChannelId ?? null,
      referenceKind: m.referenceKind ?? (m.referenceMessageId ? 'reply' : undefined),
      editedTimestamp: null,
      nonce: m.nonce ?? null,
      silent: m.silent ?? false,
    };
    this.messages.push(msg);
    this.deliver(msg, 'create');
    return msg;
  }

  edit(messageId: string, content: string): void {
    const msg = this.messages.find((m) => m.id === messageId);
    if (!msg) throw new Error('no such message');
    msg.content = content;
    msg.editedTimestamp = new Date().toISOString();
    this.deliver(msg, 'update');
  }

  /** Re-delivers an existing message event (duplicate gateway dispatch). */
  redeliver(messageId: string, type: 'create' | 'update' = 'create'): void {
    const msg = this.messages.find((m) => m.id === messageId);
    if (msg) this.deliver(msg, type);
  }

  postsBy(authorId: string): FakeMessage[] {
    return this.messages.filter((m) => m.authorId === authorId);
  }

  // ---- internals ------------------------------------------------------------

  private nextId(): string {
    const t = this.opts.now ? BigInt(this.opts.now() - 1_420_070_400_000) << 22n : 0n;
    this.seq = (t > this.seq || (this.opts.now && this.messages.length === 0) ? t : this.seq) + 1n;
    return String(this.seq);
  }

  private exists(channelId: string): boolean {
    return channelId === this.opts.channelId || (this.opts.extraChannelIds ?? []).includes(channelId) || this.threads.has(channelId);
  }

  private deliver(msg: FakeMessage, type: 'create' | 'update'): void {
    if (this.connected && this.handlers) this.handlers.onMessage(this.toIncoming(msg, type));
  }

  private toIncoming(m: FakeMessage, type: 'create' | 'update'): IncomingMessage {
    // Without the Message Content Intent Discord delivers other users' messages with empty content.
    const hidden = !this.opts.messageContentIntent && m.authorId !== this.opts.relayBotId;
    return {
      type,
      id: m.id,
      channelId: m.channelId,
      guildId: this.opts.guildId,
      authorId: m.authorId,
      authorIsBot: m.authorIsBot,
      content: hidden ? '' : m.content,
      referenceMessageId: m.referenceMessageId,
      referenceChannelId: m.referenceChannelId ?? null,
      referenceKind: m.referenceKind,
      editedTimestamp: m.editedTimestamp,
      hasAttachmentsOrEmbeds: false,
    };
  }

  private maybeChrisReply(req: FakeMessage): void {
    const chris = this.opts.chris;
    if (!chris || chris.mode === 'silent') return;
    // The mentioned bot answers: Chris, or a registry responder (e.g. Dana in its own channel).
    const bots = [this.opts.chrisBotId, ...(this.opts.responderBotIds ?? [])];
    const author = bots.find((b) => req.content.includes(`<@${b}>`));
    if (!author) return;
    const name = author === this.opts.chrisBotId ? 'Chris' : 'Responder';
    const id = UUID.exec(req.content)?.[0];
    const text = chris.mode === 'none' ? `[MOCK ${name}] 연결 확인` : `요청 ID: ${id}\n[MOCK ${name}] 연결 확인`;
    const t = setTimeout(() => {
      this.timers.delete(t);
      this.post({
        authorId: author,
        authorIsBot: true,
        content: text,
        channelId: req.channelId,
        referenceMessageId: chris.mode === 'reference' ? req.id : null,
      });
    }, chris.delayMs ?? 0);
    this.timers.add(t);
  }
}
