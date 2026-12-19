// One recording from the glasses microphone (G2 requirements §3 A-1…A-5). No SDK or DOM here, so the root test
// suite can drive it with a fake clock and synthetic PCM. Audio is only ever held in memory.

export const MAX_RECORD_MS = 120_000;
export const MAX_PCM_BYTES = 3_840_000; // 120 s of 16 kHz s16le mono; same as the relay (src/stt.ts)
/** What relays before 0.8 accept. They do not say so; a longer recording would be refused after the fact. */
export const OLD_RELAY_RECORD_MS = 30_000;
const BYTES_PER_MS = MAX_PCM_BYTES / MAX_RECORD_MS;
/** Assumptions until measured on the glasses (PRD A-3): nothing heard after the press / audio stops midway. */
export const NO_SIGNAL_MS = 5_000;
export const STALL_MS = 3_000;
const WATCH_MS = 250;
/** How long a microphone call may take. Closing is shorter: it holds up the next recording, whose 5 s already run. */
const OPEN_REPLY_MS = 4_000;
const CLOSE_REPLY_MS = 1_500;

export type EndReason = 'press' | 'time' | 'size' | 'stall';

export interface RecorderEvents {
  /** First audio arrived: the 120 s start now. */
  onHearing(): void;
  /**
   * Recording over (called once, never after cancel). Whole samples only, at most maxMs of audio. lost: 3 s or more of
   * sound never came, at the end or earlier (a page paused in the background).
   */
  onEnd(pcm: Uint8Array<ArrayBuffer>, reason: EndReason, lost: boolean): void;
  onNoSignal(): void;
}

/**
 * The first of press / cancel / time / size / stall decides, immediately and only once; nothing waits for the
 * microphone to confirm that it closed.
 */
export class Recorder {
  private readonly ev: RecorderEvents;
  private readonly now: () => number;
  readonly maxMs: number;
  private readonly maxBytes: number;
  private chunks: Uint8Array[] = [];
  private bytes = 0;
  private over = false;
  private readonly pressedAt: number;
  private firstAt: number | null = null;
  private lastAt = 0;
  private limit: ReturnType<typeof setTimeout> | null = null;
  private readonly watch: ReturnType<typeof setInterval>;

  constructor(ev: RecorderEvents, now: () => number = () => performance.now(), maxMs = MAX_RECORD_MS) {
    this.ev = ev;
    this.now = now;
    this.maxMs = maxMs;
    this.maxBytes = maxMs * BYTES_PER_MS;
    this.pressedAt = now();
    this.watch = setInterval(() => this.check(), WATCH_MS);
  }

  get hearing(): boolean {
    return this.firstAt !== null;
  }

  /** Recorded time on the clock that also ends the recording. */
  elapsedMs(): number {
    return this.firstAt === null ? 0 : Math.min(this.maxMs, this.now() - this.firstAt);
  }

  push(pcm: Uint8Array): void {
    if (this.over || !pcm.length) return;
    const t = this.now();
    if (this.firstAt === null) {
      this.firstAt = t;
      this.limit = setTimeout(() => this.end('time'), this.maxMs);
      this.ev.onHearing();
    } else if (t - this.firstAt >= this.maxMs) return this.end('time'); // the timer was held up; this is past the limit
    this.lastAt = t;
    const part = pcm.slice(0, this.maxBytes - this.bytes); // the part that still fits, not all or nothing
    this.chunks.push(part);
    this.bytes += part.length;
    if (this.bytes >= this.maxBytes) this.end('size');
  }

  finish(): void {
    this.end('press');
  }

  cancel(): void {
    this.stop();
    this.chunks = [];
  }

  private check(): void {
    const t = this.now();
    if (this.firstAt === null) {
      if (t - this.pressedAt < NO_SIGNAL_MS) return;
      this.cancel();
      this.ev.onNoSignal();
    } else if (t - this.firstAt >= this.maxMs) this.end('time');
    else if (t - this.lastAt >= STALL_MS) this.end('stall');
  }

  private stop(): void {
    this.over = true;
    clearInterval(this.watch);
    if (this.limit !== null) clearTimeout(this.limit);
  }

  private end(reason: EndReason): void {
    if (this.over) return;
    const lost = reason === 'stall' || this.elapsedMs() - this.bytes / BYTES_PER_MS >= STALL_MS;
    this.stop();
    const pcm = new Uint8Array(this.bytes - (this.bytes % 2));
    let off = 0;
    for (const c of this.chunks) {
      const part = c.subarray(0, pcm.length - off);
      pcm.set(part, off);
      off += part.length;
    }
    this.chunks = [];
    this.ev.onEnd(pcm, reason, lost);
  }
}

/**
 * Brings the microphone to the wanted state, one bridge call at a time. An open that completes after the recording was
 * cancelled is closed again, and a call that never answers cannot block the screen or the next recording.
 */
export class MicSwitch {
  private readonly control: (on: boolean) => Promise<boolean>;
  private readonly log: (msg: string) => void;
  private want = false;
  private on = false;
  private refused = false;
  private running: Promise<void> | null = null;

  constructor(control: (on: boolean) => Promise<boolean>, log: (msg: string) => void) {
    this.control = control;
    this.log = log;
  }

  /** false: the microphone could not be opened. */
  async open(): Promise<boolean> {
    this.want = true;
    this.refused = false;
    await this.settle();
    return !this.refused;
  }

  close(): void {
    this.want = false;
    void this.settle();
  }

  private settle(): Promise<void> {
    this.running ??= this.run().then(() => {
      this.running = null;
      if (this.on !== this.want) return this.settle(); // asked for while the last call was finishing
    });
    return this.running;
  }

  private async run(): Promise<void> {
    let failures = 0;
    while (this.on !== this.want && failures < 2) {
      const target = this.want;
      const r = await this.call(target);
      this.log(`마이크 ${target ? '열기' : '닫기'} → ${r}`);
      if (r === true) {
        this.on = target;
        failures = 0;
      } else if (target) {
        // Refused, failed or unanswered: give up on opening. Unless refused it may still have opened, so close it.
        this.refused = true;
        this.want = false;
        this.on = r !== false;
      } else if (++failures === 2) this.on = false; // told it twice; nothing more can be done from here
    }
  }

  private call(target: boolean): Promise<boolean | 'timeout' | 'error'> {
    return new Promise((res) => {
      let answered = false;
      const timer = setTimeout(() => {
        answered = true;
        res('timeout');
      }, target ? OPEN_REPLY_MS : CLOSE_REPLY_MS);
      this.control(target).then(
        (ok) => {
          if (!answered) return clearTimeout(timer), res(ok !== false);
          // Opened after we gave up waiting: make sure it does not stay open.
          if (target && ok !== false && !this.want) {
            this.on = true;
            void this.settle();
          }
        },
        () => {
          if (!answered) clearTimeout(timer), res('error');
        },
      );
    });
  }
}
