// Live text on the glasses while speaking (G2 requirements §3 C-1…C-6). RELAY_LIVE_STT=0 switches it off.
// What is shown here is provisional: it has no transcript_id, is never stored, logged or sent. The sentence to confirm
// always comes from the normal recogniser over the whole recording (api/server.ts). Audio stays in memory only.
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import type { Logger } from './log.ts';
import { MAX_PCM_BYTES, SAMPLE_RATE, cleanTranscript, wav } from './stt.ts';

const BYTES_PER_S = SAMPLE_RATE * 2;
/** A pass starts once this much new audio is there and the one before is done. */
export const STEP_BYTES = BYTES_PER_S;
/** No new audio for this long: the phone went away. */
export const IDLE_MS = 15_000;
const MAX_SESSIONS = 2;

export interface Segment {
  end_s: number;
  text: string;
}
export interface LiveRecogniser {
  available(): boolean;
  /** Get ready (load the model); errors show up in segments(). */
  warm(): void;
  segments(pcm: Buffer, signal: AbortSignal): Promise<Segment[]>;
  close(): void;
}

const norm = (w: string) => w.replace(/[^\p{L}\p{N}]/gu, '');

const wordsOf = (text: string) => text.split(/\s+/).filter((w) => norm(w));

/** How many words of `words` say what `done` already says: the cut with the fewest changed letters, then the nearest length. */
function covered(done: string[], words: string[]): number {
  const a = norm(done.join(''));
  if (!a) return 0;
  let prev = Array.from({ length: a.length + 1 }, (_, i) => i); // cost of a[0..i] against the letters read so far
  let best = { cost: a.length, off: a.length, n: 0 };
  let letters = 0;
  words.forEach((w, n) => {
    for (const c of norm(w)) {
      letters++;
      const cur = [prev[0]! + 1];
      for (let i = 1; i <= a.length; i++) cur[i] = Math.min(prev[i]! + 1, cur[i - 1]! + 1, prev[i - 1]! + (a[i - 1] === c ? 0 : 1));
      prev = cur;
    }
    const cost = prev[a.length]!;
    const off = Math.abs(letters - a.length);
    if (cost < best.cost || (cost === best.cost && off < best.off)) best = { cost, off, n: n + 1 };
  });
  return best.n;
}

/** Whisper sometimes loops ("네 네 네 네 …") or returns far more words than anyone can say in that time. */
export function runaway(words: string[], windowS: number): boolean {
  if (words.length > 7 * windowS + 6) return true;
  for (let n = 1; n <= 8; n++) {
    for (let i = n, same = 0; i < words.length; i++) {
      same = norm(words[i]!) === norm(words[i - n]!) ? same + 1 : 0;
      if (same >= 3 * n) return true; // the same n words four times in a row
    }
  }
  return false;
}

/**
 * Shown text = fixed part + open part. A word is fixed once two passes in a row agree on everything up to it; fixed words
 * never change (C-4). The window moves on past finished segments, so each pass stays short.
 */
export class Stabiliser {
  fixed: string[] = [];
  open: string[] = [];
  /** Audio before this is done with. */
  startS = 0;
  /** The fixed words that are still inside the window. */
  private done: string[] = [];

  /** false: the pass was nonsense and changed nothing. */
  apply(segments: Segment[], windowS: number): boolean {
    const words = segments.flatMap((s) => wordsOf(s.text).map((w) => ({ w, end: s.end_s })));
    const plain = words.map((x) => x.w);
    if (runaway(plain, windowS)) return false;
    let k = covered(this.done, plain);
    // A window that starts at a cut may repeat the last words before it.
    if (!this.done.length) {
      for (let n = Math.min(4, plain.length, this.fixed.length); n > 0 && !k; n--) {
        if (norm(plain.slice(0, n).join('')) === norm(this.fixed.slice(-n).join(''))) k = n;
      }
    }
    const rest = plain.slice(k);
    let n = 0;
    while (n < rest.length && n < this.open.length && norm(rest[n]!) === norm(this.open[n]!)) n++;
    const ends = [...new Set(segments.map((s) => s.end_s))].slice(0, -1).reverse();
    const upTo = (end: number) => words.filter((x) => x.end <= end).length;
    // Past the last segment whose words are all fixed; a window that never settles is fixed as it stands.
    if (windowS >= 24 && ends.length && !ends.some((e) => upTo(e) <= k + n)) n = upTo(ends[0]!) - k;
    this.fixed.push(...rest.slice(0, n));
    this.done.push(...rest.slice(0, n));
    this.open = rest.slice(n);
    const cut = windowS >= 12 ? ends.find((e) => upTo(e) <= k + n) : undefined;
    if (cut !== undefined) {
      this.startS += cut;
      this.done = plain.slice(upTo(cut), k + n);
    }
    return true;
  }

  /** Nothing but silence in the window so far: skip it, whisper invents or drops words around long silences. */
  skipSilence(toS: number): void {
    if (!this.done.length && !this.open.length && toS > this.startS) this.startS = toS;
  }
}

/** Seconds of quiet at the start of `pcm` (50 ms frames below `minRms`); its whole length if nothing is louder. */
export function leadingSilenceS(pcm: Buffer, minRms: number): number {
  const frame = BYTES_PER_S / 20;
  for (let o = 0; o + frame <= pcm.length; o += frame) {
    let sum = 0;
    for (let i = o; i < o + frame; i += 2) sum += pcm.readInt16LE(i) ** 2;
    if (Math.sqrt(sum / (frame / 2)) >= minRms) return o / BYTES_PER_S;
  }
  return pcm.length / BYTES_PER_S;
}

/** The newest word changes with almost every pass, so it is held back until the next one (a first single word is shown). */
export function shown(t: Stabiliser): string[] {
  return [...t.fixed, ...(t.fixed.length + t.open.length > 1 ? t.open.slice(0, -1) : t.open)];
}

export interface LiveView {
  rev: number;
  fixed: string;
  open: string;
  /** Why there will be no more live text; the app then sends the whole recording as before. */
  batch_only: string | null;
}

interface Session {
  id: string;
  owner: string;
  chunks: Buffer[];
  bytes: number;
  nextSeq: number;
  text: Stabiliser;
  rev: number;
  off: string | null;
  job: AbortController | null;
  passedBytes: number;
  idle: ReturnType<typeof setTimeout> | null;
  passMs: number[];
  rewrites: number;
  dropped: number;
}

export const quantile = (xs: number[], q: number): number | null => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil(q * xs.length) - 1)]! : null);

export class LiveHub {
  private readonly rec: LiveRecogniser;
  private readonly minRms: number;
  private readonly log: Logger;
  private readonly sessions = new Map<string, Session>();
  private finals = 0;

  constructor(d: { recogniser: LiveRecogniser; minRms: number; logger: Logger }) {
    this.rec = d.recogniser;
    this.minRms = d.minRms;
    this.log = d.logger;
  }

  available(): boolean {
    return this.rec.available();
  }

  /** One recording per device: a new one replaces the old. null = too many devices at once. */
  start(owner: string): string | null {
    for (const s of this.sessions.values()) if (s.owner === owner) this.end(s, 'replaced');
    if (this.sessions.size >= MAX_SESSIONS) return null;
    const s: Session = { id: randomUUID(), owner, chunks: [], bytes: 0, nextSeq: 0, text: new Stabiliser(), rev: 0, off: null, job: null, passedBytes: 0, idle: null, passMs: [], rewrites: 0, dropped: 0 };
    this.sessions.set(s.id, s);
    this.touch(s);
    this.rec.warm();
    return s.id;
  }

  private get(owner: string, id: string): Session | undefined {
    const s = this.sessions.get(id);
    return s?.owner === owner ? s : undefined;
  }

  /** Only new audio, numbered from 0 (C-1). A gap ends the live text; a piece sent again is ignored (C-2). */
  push(owner: string, id: string, seq: number, pcm: Buffer): LiveView | undefined {
    const s = this.get(owner, id);
    if (!s) return undefined;
    this.touch(s);
    if (!s.off && seq >= s.nextSeq) {
      if (seq > s.nextSeq) this.giveUp(s, 'gap');
      else if (s.bytes + pcm.length > MAX_PCM_BYTES + BYTES_PER_S) this.giveUp(s, 'too_long'); // the app may be a frame over its own limit
      else {
        s.nextSeq++;
        s.bytes += pcm.length;
        s.chunks.push(pcm);
        void this.pass(s);
      }
    }
    return this.view(s);
  }

  /** Resolves once there is something newer than `rev`, after `ms`, or when the session is over (undefined). */
  async wait(owner: string, id: string, rev: number, ms: number, aborted: () => boolean): Promise<LiveView | undefined> {
    for (const end = Date.now() + ms; ; await new Promise((r) => setTimeout(r, 40))) {
      const s = this.get(owner, id);
      if (!s) return undefined;
      if (s.rev > rev || s.off || aborted() || Date.now() >= end) return this.view(s);
    }
  }

  /** Ends the session and hands over its recording; null if it does not hold all `bytes` (the app then uploads it). */
  take(owner: string, id: string, bytes: number): Buffer | null {
    const s = this.get(owner, id);
    if (!s) return null;
    const whole = s.off || s.bytes < bytes ? null : Buffer.concat(s.chunks).subarray(0, bytes);
    this.end(s, whole ? 'finished' : (s.off ?? 'incomplete'));
    return whole;
  }

  cancel(owner: string, id: string): void {
    const s = this.get(owner, id);
    if (s) this.end(s, 'cancelled');
  }

  /** The final recognition goes first: running passes stop and none start until it is done (C-3). */
  async final<T>(work: () => Promise<T>): Promise<T> {
    this.finals++;
    for (const s of this.sessions.values()) s.job?.abort();
    try {
      return await work();
    } finally {
      this.finals--;
    }
  }

  close(): void {
    for (const s of this.sessions.values()) this.end(s, 'relay_stopped');
    this.rec.close();
  }

  get heldBytes(): number {
    return [...this.sessions.values()].reduce((n, s) => n + s.chunks.reduce((m, c) => m + c.length, 0), 0);
  }

  private view(s: Session): LiveView {
    return { rev: s.rev, fixed: s.text.fixed.join(' '), open: shown(s.text).slice(s.text.fixed.length).join(' '), batch_only: s.off };
  }

  private touch(s: Session): void {
    if (s.idle) clearTimeout(s.idle);
    s.idle = setTimeout(() => this.end(s, 'idle'), IDLE_MS);
    s.idle.unref();
  }

  /** At most one pass at a time; audio that arrives meanwhile waits for the next one, nothing queues up. */
  private async pass(s: Session): Promise<void> {
    if (s.job || s.off || this.finals || s.bytes - s.passedBytes < STEP_BYTES) return;
    const ctl = (s.job = new AbortController());
    const bytes = s.bytes;
    const arrived = Date.now();
    const all = Buffer.concat(s.chunks);
    let pcm = all.subarray(Math.floor(s.text.startS * SAMPLE_RATE) * 2);
    const quiet = leadingSilenceS(pcm, this.minRms);
    // Keep a little quiet before the first word; move on over the rest.
    if (quiet > 0.5) {
      s.text.skipSilence(s.text.startS + quiet - 0.3);
      pcm = all.subarray(Math.floor(s.text.startS * SAMPLE_RATE) * 2);
    }
    s.passedBytes = bytes;
    try {
      if (quiet * BYTES_PER_S < pcm.length - BYTES_PER_S / 20) {
        const before = shown(s.text);
        const segments = (await this.rec.segments(pcm, ctl.signal)).map((x) => ({ ...x, text: cleanTranscript(x.text) }));
        if (ctl.signal.aborted) return;
        if (!s.text.apply(segments, pcm.length / BYTES_PER_S)) s.dropped++;
        const now = shown(s.text);
        if (before.some((w, i) => w !== now[i])) s.rewrites++;
        s.passMs.push(Date.now() - arrived);
        if (before.join(' ') !== now.join(' ')) s.rev++;
      }
    } catch (e) {
      if (!ctl.signal.aborted) {
        this.log.warn('live_pass_failed', { error: String((e as Error).message).slice(0, 80) });
        this.giveUp(s, 'recogniser_failed');
      }
    } finally {
      if (s.job === ctl) s.job = null;
    }
    if (this.sessions.has(s.id)) void this.pass(s);
  }

  private giveUp(s: Session, why: string): void {
    s.off = why;
    s.job?.abort();
    s.chunks = [];
  }

  private end(s: Session, why: string): void {
    if (!this.sessions.delete(s.id)) return;
    if (s.idle) clearTimeout(s.idle);
    s.job?.abort();
    s.chunks = [];
    // Numbers only, never the text.
    this.log.info('live_session', { why, off: s.off, audio_ms: Math.round((s.bytes / BYTES_PER_S) * 1000), pieces: s.nextSeq, passes: s.passMs.length, pass_ms_median: quantile(s.passMs, 0.5), pass_ms_p95: quantile(s.passMs, 0.95), rewrites: s.rewrites, dropped: s.dropped });
  }
}

/**
 * Resident whisper-server on loopback, started with the first live recording and stopped after KEEP_MS without one. The
 * model stays loaded (about 0.7 GB). `sh` holds a pipe from the relay: if the relay is killed the pipe closes and the
 * server goes with it. Its own output is thrown away, it would print the recognised text.
 */
export class WhisperServer implements LiveRecogniser {
  private static readonly KEEP_MS = 10 * 60_000;
  private readonly bin: string;
  private readonly modelPath: string;
  private up: Promise<{ proc: ChildProcess; port: number }> | null = null;
  private keep: ReturnType<typeof setTimeout> | null = null;

  constructor(o: { bin: string; modelPath: string }) {
    this.bin = o.bin;
    this.modelPath = o.modelPath;
  }

  available(): boolean {
    return existsSync(this.bin) && existsSync(this.modelPath);
  }

  warm(): void {
    this.server().catch(() => {});
  }

  async segments(pcm: Buffer, signal: AbortSignal): Promise<Segment[]> {
    const { port } = await this.server();
    const f = new FormData();
    f.set('file', new Blob([new Uint8Array(wav(pcm))]), 'a.wav');
    f.set('response_format', 'verbose_json');
    f.set('temperature', '0');
    f.set('temperature_inc', '0'); // no second try at a higher temperature: it takes seconds, the next pass is due in one
    const res = await fetch(`http://127.0.0.1:${port}/inference`, { method: 'POST', body: f, signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]) }).catch((e: unknown) => {
      if (!signal.aborted) this.close(); // dead or stuck: the next recording starts a new one
      throw e;
    });
    if (!res.ok) throw new Error(`whisper_server_${res.status}`);
    const j = (await res.json()) as { segments?: { end: number; text: string }[] };
    return (j.segments ?? []).map((s) => ({ end_s: s.end, text: s.text }));
  }

  close(): void {
    if (this.keep) clearTimeout(this.keep);
    const up = this.up;
    this.up = null;
    up?.then(({ proc }) => proc.stdin?.end(), () => {});
  }

  get pid(): Promise<number | undefined> {
    return this.server().then((s) => s.proc.pid);
  }

  private server(): Promise<{ proc: ChildProcess; port: number }> {
    if (this.keep) clearTimeout(this.keep);
    this.keep = setTimeout(() => this.close(), WhisperServer.KEEP_MS);
    this.keep.unref();
    return (this.up ??= this.launch());
  }

  private async launch(): Promise<{ proc: ChildProcess; port: number }> {
    const port = await new Promise<number>((r, x) => {
      const s = createServer().once('error', x).listen(0, '127.0.0.1', () => {
        const p = (s.address() as { port: number }).port;
        s.close(() => r(p));
      });
    });
    const proc = spawn('/bin/sh', ['-c', '"$@" </dev/null & p=$!; (while kill -0 $p 2>/dev/null; do sleep 1; done; kill $$ 2>/dev/null) & cat >/dev/null; kill $p', 'sh', this.bin, '-m', this.modelPath, '-l', 'ko', '-t', '4', '--host', '127.0.0.1', '--port', String(port)], { stdio: ['pipe', 'ignore', 'ignore'], cwd: tmpdir() });
    proc.stdin!.on('error', () => {});
    let dead = false;
    const gone = () => {
      dead = true;
      this.up = null; // the next recording starts a new one
    };
    proc.once('exit', gone).once('error', gone);
    for (const end = Date.now() + 20_000; ; await new Promise((r) => setTimeout(r, 50))) {
      if (dead) throw new Error('whisper_server_exited');
      if (await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1_000) }).then(() => true, () => false)) return { proc, port };
      if (Date.now() > end) {
        proc.stdin!.end();
        throw new Error('whisper_server_not_ready');
      }
    }
  }
}
