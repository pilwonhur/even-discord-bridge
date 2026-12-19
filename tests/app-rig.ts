// Runs an app/src/main.ts in Node: fake glasses SDK, fake DOM, HTTP to a relay started by the test. One app per process,
// because main.ts keeps its state in the module. Shared by g2-long-e2e and tests/compat.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { glasses } from './fixtures/even-hub-sdk.ts';

const APP = 'http://app.invalid';
const real = globalThis.fetch;

export const net = {
  down: false,
  /** Answers to POST /v1/ask that never reach the app (the relay has handled the call). */
  loseAnswer: 0,
  calls: [] as string[],
  stop: () => void (globalThis.fetch = real),
};
export const stt = { text: '', fail: 0, hold: null as Promise<void> | null, sizes: [] as number[], aborted: 0 };
export const transcriber = {
  model: 'fake',
  available: async () => true,
  async transcribe(pcm: Buffer, signal?: AbortSignal): Promise<string> {
    stt.sizes.push(pcm.length);
    signal?.addEventListener('abort', () => stt.aborted++);
    if (stt.hold) await stt.hold;
    if (stt.fail > 0) throw (stt.fail--, new Error('fake failure'));
    return stt.text;
  },
};

export async function until(what: string | RegExp | (() => boolean), ms = 5_000): Promise<void> {
  const ok = () => (typeof what === 'function' ? what() : typeof what === 'string' ? glasses.lens.includes(what) : what.test(glasses.lens));
  for (const end = Date.now() + ms; !ok(); await new Promise((r) => setTimeout(r, 5))) assert.ok(Date.now() < end, `waiting for ${what}; lens:\n${glasses.lens}`);
}
export const press = () => glasses.emit({ sysEvent: {} }); // CLICK = 0 arrives without a type
const event = (eventType: number) => () => glasses.emit({ sysEvent: { eventType } });
export const up = event(1);
export const down = event(2);
export const double = event(3);
export const front = event(4);
export const back = event(5);
const listeners = new Map<string, () => void>();
export const online = () => listeners.get('online')?.();

/** `seconds` of sound in 50 ms frames, all at once (the app's own clock hardly moves). */
export function speak(seconds = 1): void {
  for (let i = 0; i < seconds * 20; i++) {
    const b = Buffer.alloc(1_600);
    for (let o = 0; o < b.length; o += 2) b.writeInt16LE(o % 64 < 32 ? 4000 : -4000, o);
    glasses.emit({ audioEvent: { audioPcm: new Uint8Array(b) } });
  }
}

export async function toConfirm(text: string, seconds = 1): Promise<void> {
  stt.text = text;
  press();
  await until('마이크 준비 중');
  speak(seconds);
  await until('듣는 중');
  press();
  await until(/보낼까요|보낼 수 없음/);
}

export async function resetRig(): Promise<void> {
  Object.assign(net, { down: false, loseAnswer: 0, calls: [] });
  Object.assign(stt, { fail: 0, hold: null, sizes: [], aborted: 0 });
  glasses.mic = [];
  glasses.closeHangs = false;
  await until('누르기 = 말하기');
}

export async function startApp(o: { main: string; base: () => string; token: string }): Promise<void> {
  glasses.storage.set('g2relay.deviceToken', o.token);
  const el = () => ({ textContent: '', addEventListener() {} });
  const els = new Map<string, ReturnType<typeof el>>();
  Object.assign(globalThis, {
    document: { visibilityState: 'visible', addEventListener() {}, getElementById: (id: string) => els.get(id) ?? (els.set(id, el()), els.get(id)) },
    window: { addEventListener: (t: string, f: () => void) => listeners.set(t, f) },
  });
  globalThis.fetch = (async (url: any, init?: any) => {
    if (typeof url !== 'string' || !url.startsWith(APP)) return real(url, init);
    net.calls.push(`${init?.method ?? 'GET'} ${url.slice(APP.length)}`);
    if (net.down) throw new TypeError('fetch failed');
    const { cache: _, ...rest } = init ?? {};
    const res = await real(o.base() + url.slice(APP.length), rest);
    if (net.loseAnswer > 0 && init?.method === 'POST' && url.endsWith('/v1/ask')) {
      net.loseAnswer--;
      await res.arrayBuffer();
      throw new TypeError('connection lost');
    }
    return res;
  }) as typeof fetch;
  const log = console.log;
  console.log = (...a: unknown[]) => (a[0] === '[g2relay]' ? undefined : log(...a));
  const tick = globalThis.setInterval;
  globalThis.setInterval = ((f: () => void, ms: number) => tick(f, ms).unref()) as typeof setInterval; // the app never ends
  registerHooks({
    resolve: (s, c, next) => (s === '@evenrealities/even_hub_sdk' ? { url: new URL('./fixtures/even-hub-sdk.ts', import.meta.url).href, shortCircuit: true } : next(s, c)),
    load: (url, c, next) => {
      const r = next(url, c);
      return url.endsWith('/app/src/api.ts') ? { ...r, source: String(r.source).replace('import.meta.env.VITE_RELAY_ORIGIN', JSON.stringify(APP)) } : r;
    },
  });
  await import(o.main); // not a literal import: the app has its own tsconfig (DOM types)
  await until('누르기 = 말하기');
}
