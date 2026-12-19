// Live text while speaking (docs/g2-live-text.md): new audio goes to the Mac once a second, provisional text comes back.
// The recorder keeps the whole recording, so whatever goes wrong here only ends the live text: the question is then
// recognised in one go at the end, as before. No SDK or DOM here, so the root tests can drive it.

const PIECE_BYTES = 32_000; // 1 s
const MAX_PIECE_BYTES = 160_000; // when catching up after a slow moment
/** This much audio not yet taken by the Mac: the connection is too slow for live text. */
const MAX_BEHIND_BYTES = 480_000;
const POLL_TRIES = 2;

export interface LiveText {
  rev: number;
  fixed: string;
  open: string;
  batch_only: string | null;
}
/** T: what the final recognition returns (api.ts Transcript). */
export interface LiveIo<T> {
  start(signal: AbortSignal): Promise<string>;
  audio(id: string, seq: number, pcm: Uint8Array<ArrayBuffer>, signal: AbortSignal): Promise<{ batch_only: string | null }>;
  text(id: string, rev: number, signal: AbortSignal): Promise<LiveText>;
  finish(id: string, bytes: number, stats: Record<string, number>, signal: AbortSignal): Promise<T>;
  cancel(id: string): Promise<unknown>;
}

const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 0;

export class LiveCall<T> {
  fixed = '';
  open = '';
  /** Why there is no more live text; the recording itself goes on. */
  off: string | null = null;
  private readonly io: LiveIo<T>;
  private readonly onChange: () => void;
  private readonly log: (msg: string) => void;
  private readonly now: () => number;
  private readonly ctl = new AbortController();
  private id: string | null = null;
  private queue: Uint8Array[] = [];
  private queued = 0;
  private seq = 0;
  private ended = false;
  private pumping: Promise<void>;
  private wake: () => void = () => {};
  // Measured for the device test; numbers only.
  private firstAt: number | null = null;
  private lastAt = 0;
  private firstTextMs: number | null = null;
  private updates = 0;
  private maxGap = 0;
  private gaps = 0;
  private hiddenCount = 0;
  private uploads: number[] = [];
  private lens: number[] = [];

  constructor(io: LiveIo<T>, o: { onChange: () => void; log: (msg: string) => void; now?: () => number }) {
    this.io = io;
    this.onChange = o.onChange;
    this.log = o.log;
    this.now = o.now ?? (() => performance.now());
    this.pumping = this.pump();
  }

  push(pcm: Uint8Array): void {
    const t = this.now();
    if (this.firstAt === null) this.firstAt = t;
    else {
      this.maxGap = Math.max(this.maxGap, t - this.lastAt);
      if (t - this.lastAt >= 200) this.gaps++;
    }
    this.lastAt = t;
    if (this.off || this.ended) return;
    this.queue.push(pcm.slice());
    this.queued += pcm.length;
    if (this.queued > MAX_BEHIND_BYTES) return this.giveUp('too_slow');
    if (this.queued >= PIECE_BYTES) this.wake();
  }

  /** How long the lens took to accept a text (the glasses connection carries sound as well). */
  lensTook(ms: number): void {
    this.lens.push(ms);
  }
  hidden(): void {
    this.hiddenCount++;
  }

  /** The final sentence from the audio that is already on the Mac; null = upload the whole recording instead. */
  async finish(bytes: number, signal: AbortSignal): Promise<T | null> {
    this.ended = true;
    signal.addEventListener('abort', () => this.cancel(), { once: true });
    this.wake();
    await this.pumping;
    if (this.off || !this.id) return null;
    try {
      return await this.io.finish(this.id, bytes, this.stats(), signal);
    } catch (e) {
      if (!this.off) this.giveUp(`finish_${(e as { code?: string }).code ?? 'failed'}`);
      return null;
    } finally {
      this.ctl.abort(); // the text poll
    }
  }

  cancel(): void {
    if (!this.off) this.giveUp('cancelled');
  }

  stats(): Record<string, number> {
    return {
      ...(this.firstTextMs === null ? {} : { first_text_ms: Math.round(this.firstTextMs) }),
      updates: this.updates,
      lens_ms_median: Math.round(median(this.lens)),
      lens_ms_max: Math.round(Math.max(0, ...this.lens)),
      max_gap_ms: Math.round(this.maxGap),
      gaps_200ms: this.gaps,
      upload_ms_median: Math.round(median(this.uploads)),
      upload_ms_max: Math.round(Math.max(0, ...this.uploads)),
      hidden: this.hiddenCount,
    };
  }

  private giveUp(why: string): void {
    this.off = why;
    this.queue = [];
    this.queued = 0;
    this.wake();
    this.ctl.abort();
    if (this.id) void this.io.cancel(this.id).catch(() => {});
    if (why !== 'cancelled') {
      this.log(`실시간 표시 중단 (${why}) — 녹음은 계속, 끝난 뒤 한 번에 인식`);
      this.onChange();
    }
  }

  /** One upload at a time, in order. */
  private async pump(): Promise<void> {
    await Promise.resolve(); // let the constructor finish
    try {
      const id = await this.io.start(this.ctl.signal);
      this.id = id;
      if (this.off) return void this.io.cancel(id).catch(() => {});
      void this.poll(id);
      for (;;) {
        if (this.off) return;
        if (this.queued < PIECE_BYTES && !(this.ended && this.queued)) {
          if (this.ended) return;
          await new Promise<void>((r) => (this.wake = r));
          continue;
        }
        const piece = this.take();
        const t0 = this.now();
        // Sent again once with the same number if the answer is lost; the Mac ignores what it already has.
        const r = await this.io.audio(id, this.seq, piece, this.ctl.signal).catch((e: unknown) => {
          if (this.off || (e as { status?: number }).status) throw e;
          return this.io.audio(id, this.seq, piece, this.ctl.signal);
        });
        this.uploads.push(this.now() - t0);
        this.seq++;
        if (r.batch_only) return this.off ? undefined : this.giveUp(r.batch_only);
      }
    } catch (e) {
      if (!this.off) this.giveUp((e as { code?: string }).code ?? 'failed');
    }
  }

  private take(): Uint8Array<ArrayBuffer> {
    const n = Math.min(this.queued - (this.queued % 2), MAX_PIECE_BYTES);
    const out = new Uint8Array(n);
    let off = 0;
    while (off < n) {
      const c = this.queue[0]!;
      const part = c.subarray(0, n - off);
      out.set(part, off);
      off += part.length;
      if (part.length === c.length) this.queue.shift();
      else this.queue[0] = c.subarray(part.length);
    }
    this.queued -= n;
    return out;
  }

  private async poll(id: string): Promise<void> {
    let rev = 0;
    for (let failed = 0; !this.off && !this.ended; ) {
      try {
        const t = await this.io.text(id, rev, this.ctl.signal);
        failed = 0;
        if (this.off || this.ended) return;
        if (t.batch_only) return this.giveUp(t.batch_only);
        if (t.rev === rev) continue;
        rev = t.rev;
        this.fixed = t.fixed;
        this.open = t.open;
        this.updates++;
        if (this.firstTextMs === null && this.firstAt !== null && (t.fixed || t.open)) this.firstTextMs = this.now() - this.firstAt;
        this.onChange();
      } catch (e) {
        if (this.off || this.ended) return;
        if (++failed >= POLL_TRIES) return this.giveUp((e as { code?: string }).code ?? 'failed');
      }
    }
  }
}

/** Letters of live text on the lens, and how many stay when it is full. */
const WINDOW = 110;
const KEEP = 40;

/**
 * The end of the live text. New words are added in place; only when the window is full does it move on, at a word
 * boundary, so that the lines do not shift with every word.
 */
export class LiveWindow {
  private from = 0;

  text(fixed: string, open: string): string {
    const all = [fixed, open].filter(Boolean).join(' ');
    if (this.from > all.length) this.from = 0;
    if (all.length - this.from > WINDOW) {
      const sp = all.indexOf(' ', all.length - KEEP);
      this.from = sp < 0 ? all.length - KEEP : sp + 1;
    }
    return (this.from ? '… ' : '') + all.slice(this.from);
  }
}
