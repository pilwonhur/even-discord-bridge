// The released code (app 0.7.0 and the relay that serves it) from git history, unpacked into a temporary folder.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const RELEASED = 'f890b61';

export function unpackReleased(): { url: (path: string) => string; remove: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'relay-released-'));
  const tar = execFileSync('git', ['archive', RELEASED, 'package.json', 'src', 'app/src', 'app/package.json', 'tests/helpers.ts'], { cwd: import.meta.dirname + '/../..', maxBuffer: 1 << 26 });
  execFileSync('tar', ['-x', '-C', dir], { input: tar });
  return { url: (path) => pathToFileURL(join(dir, path)).href, remove: () => rmSync(dir, { recursive: true, force: true }) };
}
