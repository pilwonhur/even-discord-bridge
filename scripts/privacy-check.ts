// Looks for private data in what would be published. Prints the kind and the place, never the value.
//   npm run check:private                             tracked files as they are now
//   npm run check:private -- --range origin/main..HEAD    every file version, path, message and identity in those commits
// Besides fixed patterns it compares with this Mac's own untracked settings, when present: config/live.env,
// config/targets.json, app/.env.local and ops/private-terms.txt (one private word per line).
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const git = (...a: string[]): Buffer => execFileSync('git', a, { maxBuffer: 1 << 28 });
const lines = (...a: string[]): string[] => git(...a).toString('utf8').split('\n').filter(Boolean);
const root = lines('rev-parse', '--show-toplevel')[0]!;
// In a linked worktree the untracked settings are in the main checkout.
const roots = [...new Set([root, dirname(lines('rev-parse', '--path-format=absolute', '--git-common-dir')[0]!)])];

/** Values made up for tests and examples: long runs of one digit, the first address of the range, example domains. */
const PATTERNS: [string, RegExp, (v: string) => boolean][] = [
  ['Discord-like ID', /(?<!\d)\d{17,20}(?!\d)/g, (v) => /(\d)\1{9,}/.test(v) || v === '123456789012345678' || v === '175928847299117063'] /* the last is the example in Discord's API reference */,
  ['email address', /[\w.%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/gi, (v) => /@(example\.(com|org|invalid)|users\.noreply\.github\.com)$|^noreply@/i.test(v)],
  ['tailnet name', /[\w<>{}$-]+(?:\.[\w<>{}$-]+)*\.ts\.net/g, (v) => v.startsWith('<')],
  ['tailnet address', /(?<![\d.])100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+/g, (v) => v === '100.64.0.1'],
  ['private network address', /(?<![\d.])(?:192\.168|10\.\d+|172\.(?:1[6-9]|2\d|3[01]))\.\d+\.\d+/g, () => false],
  ['home folder path', /\/(?:Users|home)\/[\w.-]+/g, () => false],
  ['Discord token', /[MNO][\w-]{23,27}\.[\w-]{6}\.[\w-]{27,}/g, () => false],
  ['key or token', /(?:\bsk-|ghp_|gho_|github_pat_|xox[bap]-|AKIA|AIza|tskey-)[\w-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY/g, () => false],
  ['phone number', /(?<![\d-])01[016789][- ]?\d{3,4}[- ]?\d{4}(?![\d-])/g, () => false],
];
const PRIVATE_PATH =
  /(^|\/)(worklog|live-evidence|ops|data|spike-assets)\/|^docs\/(evidence|v1\.0)\/|^docs\/(PRD|ISSUE)_|(^|\/)(live\.env|targets\.json|app\.json|\.env(?!\.example$)[^/]*)$|\.(sqlite[^/]*|db|log|ehpk|wav|m4a|mp3|pcm|pem|p12|key|zip)$/;

const own = new Map<string, string>();
const add = (kind: string, v: unknown): void => {
  if (typeof v === 'string' && v.trim().length >= 3) own.set(v.trim().toLowerCase(), kind);
};
/** Names are often common words too, so they count only as written ("Dana", not DANA_MS). */
const names = new Set<string>();
const addName = (v: unknown): void => void (typeof v === 'string' && v.trim().length >= 3 && names.add(v.trim()));
for (const r of roots) {
  const read = (p: string): string => (existsSync(join(r, p)) ? readFileSync(join(r, p), 'utf8') : '');
  for (const p of ['config/live.env', 'app/.env.local']) {
    for (const m of read(p).matchAll(/^\s*(?:export )?([A-Z_]+)=["']?([^"'\n#]*)/gm)) {
      if (/_ID$|ORIGIN|LOGIN|TOKEN|TITLE/.test(m[1]!) && !/^(owner|사용자)$/.test(m[2]!.trim())) add(`own ${p}`, m[2]);
    }
  }
  const t = JSON.parse(read('config/targets.json') || '{}');
  for (const x of t.targets ?? []) {
    for (const k of ['channel_id', 'parent_id', 'tf_id']) add('own config/targets.json', x[k]);
    if (x.alias !== t.default) addName(x.label);
  }
  for (const x of Object.values<any>(t.responders ?? {})) { add('own config/targets.json', x.bot_id); addName(x.name); }
  add('own config/targets.json', t.tf_auto?.parent_id);
  for (const l of read('ops/private-terms.txt').split('\n')) if (!l.startsWith('#')) add('own ops/private-terms.txt', l);
}

const found = new Map<string, Set<string>>();
const report = (kind: string, where: string): void => void (found.get(kind) ?? found.set(kind, new Set()).get(kind)!).add(where);
function scan(text: string, where: string): void {
  const at = (i: number): string => `${where}:${text.slice(0, i).split('\n').length}`;
  for (const [kind, re, madeUp] of PATTERNS) for (const m of text.matchAll(re)) if (!madeUp(m[0])) report(kind, at(m.index));
  const find = (hay: string, v: string, kind: string): void => {
    for (let i = hay.indexOf(v); i >= 0; i = hay.indexOf(v, i + v.length)) {
      // A Latin word counts only as a whole word.
      if (/^[a-z0-9]+$/i.test(v) && (/[a-z0-9]/i.test(hay[i - 1] ?? '') || /[a-z0-9]/i.test(hay[i + v.length] ?? ''))) continue;
      report(kind, at(i));
    }
  };
  const low = text.toLowerCase();
  for (const [v, kind] of own) find(low, v, kind);
  for (const v of names) find(text, v, 'own name in config/targets.json');
}
function file(path: string, body: Buffer, at: string): void {
  if (PRIVATE_PATH.test(path)) report('file that must not be published', path + at);
  scan(path, `path ${path}${at}`);
  if (!body.subarray(0, 8000).includes(0)) scan(body.toString('utf8'), path + at);
}

const i = process.argv.indexOf('--range');
let n = 0;
if (i < 0) {
  for (const p of lines('-C', root, '-c', 'core.quotePath=false', 'ls-files')) if (existsSync(join(root, p))) { n++; file(p, readFileSync(join(root, p)), ''); }
} else {
  const seen = new Set<string>();
  for (const c of lines('rev-list', '--reverse', ...process.argv.slice(i + 1))) {
    scan(git('log', '-1', '--format=%B%n%an <%ae>%n%cn <%ce>', c).toString('utf8'), `commit ${c.slice(0, 7)} message or identity`);
    for (const l of lines('-c', 'core.quotePath=false', 'diff-tree', '-r', '-m', '--root', '--no-commit-id', c)) {
      const [meta, path] = l.split('\t') as [string, string];
      const sha = meta.split(' ')[3]!;
      if (/^0+$/.test(sha) || seen.has(sha + path)) continue;
      seen.add(sha + path);
      n++;
      file(path, git('cat-file', 'blob', sha), `@${c.slice(0, 7)}`);
    }
  }
}
for (const [kind, where] of found) console.log(`${kind}: ${where.size}\n  ${[...where].slice(0, 12).join('\n  ')}`);
console.log(`${n} file versions checked, ${own.size + names.size} own values compared: ${found.size ? 'PRIVATE DATA FOUND' : 'clean'}`);
process.exit(found.size ? 1 : 0);
