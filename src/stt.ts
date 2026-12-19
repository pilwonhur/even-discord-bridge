// P1-03 speech-to-text on this Mac (docs/p1/P1-design.md §3, §4.2). The glasses' PCM (s16le,
// 16 kHz, mono) goes to whisper.cpp through a WAV file in a private temp directory that is
// removed as soon as whisper exits. Audio never leaves the Mac and is never kept.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

export const SAMPLE_RATE = 16_000;
export const MAX_AUDIO_MS = 120_000; // owner decision 2026-12-19; the app stops at the same size (app/src/recorder.ts)
export const MAX_PCM_BYTES = (SAMPLE_RATE * 2 * MAX_AUDIO_MS) / 1000; // 3,840,000
export const MIN_PCM_BYTES = (SAMPLE_RATE * 2 * 300) / 1000; // 0.3 s

/** whisper gets this long. The app waits for this plus its upload time (app/src/api.ts TRANSCRIBE_TIMEOUT_MS).
 *  Synthetic 118 s speech took about 4.6 s with ggml-small on the relay Mac (docs/g2-long-voice.md). */
export const WHISPER_TIMEOUT_MS = 60_000;
const TEMP_PREFIX = 'relay-stt-';
/** Far longer than one recognition can run: an older folder was left behind by a killed relay. */
const STALE_AUDIO_MS = 10 * 60_000;

export interface Transcriber {
  readonly model: string;
  available(): boolean;
  /** `signal`: the caller went away (cancelled on the glasses); stop working on it. */
  transcribe(pcm: Buffer, signal?: AbortSignal): Promise<string>;
}

/** Length and loudness. maxFrameRms = RMS of the loudest 50 ms frame (speech vs. room noise). */
export function pcmStats(pcm: Buffer): { audioMs: number; maxFrameRms: number } {
  const samples = Math.floor(pcm.length / 2);
  const frame = SAMPLE_RATE / 20;
  let max = 0;
  for (let start = 0; start < samples; start += frame) {
    const end = Math.min(samples, start + frame);
    let sum = 0;
    for (let i = start; i < end; i++) {
      const s = pcm.readInt16LE(i * 2);
      sum += s * s;
    }
    max = Math.max(max, Math.sqrt(sum / (end - start)));
  }
  return { audioMs: Math.round((samples / SAMPLE_RATE) * 1000), maxFrameRms: Math.round(max) };
}

const NON_SPEECH =
  /^(?:(?:배경|잔잔한|신나는|경쾌한)?(?:음악|박수|웃음|침묵|무음|정적|잡음|소음|효과음|기침|한숨|노래)(?:소리)?(?:중|이흐른다|이나온다)?|음성없음|말없음|blankaudio|(?:upbeat|soft)?music(?:playing)?|applause|laughter|laughs|silence|noise|inaudible|coughs?|sighs?|nospeech)$/i;

/** whisper output → one plain line; drops known non-speech tags ("[음악]", "(박수)") and dialogue dashes.
 *  Anything else in brackets may be speech and stays: a long transcript must not lose words (A-8). */
export function cleanTranscript(raw: string): string {
  return raw
    .replace(/\[([^[\]]{1,24})\]|\(([^()]{1,24})\)|（([^（）]{1,24})）/g, (all, a?: string, b?: string, c?: string) => (NON_SPEECH.test((a ?? b ?? c ?? '').replace(/[\s_.♪~-]/g, '')) ? ' ' : all))
    .replace(/(^|\s)-(?!\d)\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function wav(pcm: Buffer): Buffer {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write('WAVE', 8);
  h.write('fmt ', 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(1, 22); // mono
  h.writeUInt32LE(SAMPLE_RATE, 24);
  h.writeUInt32LE(SAMPLE_RATE * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

/** Recordings a killed relay left in the temp folder (normally removed as soon as whisper exits). Returns how many. */
export async function removeStaleAudio(dir = tmpdir(), now = Date.now()): Promise<number> {
  let n = 0;
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    if (!name.startsWith(TEMP_PREFIX)) continue;
    const p = join(dir, name);
    const s = await stat(p).catch(() => null);
    if (!s?.isDirectory() || now - s.mtimeMs < STALE_AUDIO_MS) continue;
    await rm(p, { recursive: true, force: true }).then(() => n++, () => {});
  }
  return n;
}

export class WhisperCli implements Transcriber {
  readonly model: string;
  private readonly bin: string;
  private readonly modelPath: string;

  constructor(o: { bin: string; modelPath: string }) {
    this.bin = o.bin;
    this.modelPath = o.modelPath;
    this.model = basename(o.modelPath).replace(/^ggml-|\.bin$/g, '');
  }

  available(): boolean {
    return existsSync(this.bin) && existsSync(this.modelPath);
  }

  async transcribe(pcm: Buffer, signal?: AbortSignal): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), TEMP_PREFIX)); // 0700
    const file = join(dir, 'a.wav');
    try {
      await writeFile(file, wav(pcm), { mode: 0o600 });
      const out = await new Promise<string>((resolve, reject) => {
        execFile(
          this.bin,
          ['-m', this.modelPath, '-l', 'ko', '-nt', '-np', '-t', '4', '-f', file],
          { timeout: WHISPER_TIMEOUT_MS, maxBuffer: 1 << 20, encoding: 'utf8', signal },
          (err, stdout) => (err ? reject(new Error(`whisper_failed: ${err.code ?? err.signal ?? 'error'}`)) : resolve(stdout)),
        );
      });
      return cleanTranscript(out);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

/** Tests: returns a fixed sentence and counts calls. */
export class FakeTranscriber implements Transcriber {
  readonly model = 'fake';
  calls = 0;
  text: string;
  constructor(text = '다음 주 세미나 준비 상황 알려줘') {
    this.text = text;
  }
  available(): boolean {
    return true;
  }
  async transcribe(_pcm: Buffer, _signal?: AbortSignal): Promise<string> {
    this.calls++;
    return this.text;
  }
}
