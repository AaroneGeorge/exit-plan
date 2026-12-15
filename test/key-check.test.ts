// The key-leak check as a test (spec 10, M7): it must catch a planted key and a page that calls CoinGecko directly,
// print only file names, and pass on this repo.
import { describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = new URL('../scripts/check-no-key.sh', import.meta.url).pathname;
const FAKE = 'CG-fakefakefake1234567890';

function tree(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'keycheck-'));
  for (const [f, body] of Object.entries(files)) { mkdirSync(join(dir, f, '..'), { recursive: true }); writeFileSync(join(dir, f), body); }
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['add', '-A'], { cwd: dir });
  return dir;
}
const run = (dir: string, env: Record<string, string>) => {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !['CG_KEY', 'CG_API_KEY'].includes(k)));
  return spawnSync('bash', [SCRIPT], { env: { ...clean, PATH: '/usr/bin:/bin', ROOT: dir, ...env }, encoding: 'utf8' });
};

describe('key-leak check', () => {
  it('finds a planted key in a tracked file and in the built page, and never prints the key', () => {
    const dir = tree({ 'src/a.ts': `const k = "${FAKE}";\n`, 'web/dist/assets/x.js': `fetch("/api/x",{headers:{}});//${FAKE}\n` });
    const r = run(dir, { CG_KEY: FAKE });
    rmSync(dir, { recursive: true, force: true });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('KEY FOUND');
    expect(r.stdout).toContain('src/a.ts');
    expect(r.stdout).toContain('web/dist/assets/x.js');
    expect(r.stdout + r.stderr).not.toContain(FAKE);
  });

  it('fails when the built page talks to CoinGecko directly, even without a key', () => {
    const dir = tree({ 'web/dist/assets/x.js': 'fetch("https://pro-api.coingecko.com/api/v3/ping")\n' });
    const r = run(dir, { KEYLESS_OK: '1' });
    rmSync(dir, { recursive: true, force: true });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('BUILT PAGE');
  });

  it('fails when a tracked file assigns a key', () => {
    const dir = tree({ 'config/x.env': `CG_API_KEY=${FAKE}\n`, '.env.example': 'CG_API_KEY=\n' });
    const r = run(dir, { KEYLESS_OK: '1' });
    rmSync(dir, { recursive: true, force: true });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('config/x.env');
  });

  it('finds a key that was committed and later removed, by commit and path', () => {
    const dir = tree({ 'notes.txt': `key ${FAKE}\n` });
    const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.hooksPath=/dev/null', ...a], { cwd: dir });
    git('commit', '-q', '-m', 'one');
    rmSync(join(dir, 'notes.txt')); git('add', '-A'); git('commit', '-q', '-m', 'two');
    const r = run(dir, { CG_KEY: FAKE });
    rmSync(dir, { recursive: true, force: true });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('git history');
    expect(r.stdout).toMatch(/^[0-9a-f]{40}:notes\.txt$/m);
    expect(r.stdout + r.stderr).not.toContain(FAKE);
  });

  it('finds the devnet wallet secret in a tracked file and a tracked assignment of it, without printing it', () => {
    const SECRET = '4'.repeat(40) + 'fakeDevnetSecret';
    const dir = tree({ 'src/b.ts': `const s = "${SECRET}";\n`, 'bin/x.sh': `export EXITPLAN_DEVNET_KEY=${SECRET}\n` });
    const r = run(dir, { KEYLESS_OK: '1', EXITPLAN_DEVNET_KEY: SECRET });
    rmSync(dir, { recursive: true, force: true });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('DEVNET WALLET SECRET FOUND');
    expect(r.stdout).toContain('src/b.ts');
    expect(r.stdout).toContain('assigns the devnet wallet secret');
    expect(r.stdout + r.stderr).not.toContain(SECRET);
  });

  it('passes on this repository (full check when a key is available here, structural checks otherwise)', () => {
    const root = new URL('..', import.meta.url).pathname;
    const r = spawnSync('bash', [SCRIPT], { env: { ...process.env, ROOT: root, KEYLESS_OK: '1' }, encoding: 'utf8' });
    expect(r.stdout + r.stderr).toMatch(/check-no-key: (clean|no key available)/);
    expect(r.status).toBe(0);
  });
});
