import { test as baseTest, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// PATH shims for `hc` and `tmux`: unix only, and no real server is touched.
const test = process.platform === 'win32'
  ? (name, fn) => baseTest(name, { skip: 'unix-only surface (sh/PATH/tmux)' }, fn)
  : baseTest;

const DIR = mkdtempSync(join(tmpdir(), 'unsnooze-launch-mux-'));
const SHIMS = join(DIR, 'shims');
const ARGV = join(DIR, 'tmux-argv');
mkdirSync(SHIMS);
for (const [name, body] of [
  ['hc', 'exit 1'],   // the server does not know the inherited terminal
  ['tmux', `case "$1" in new-session) echo "$@" > '${ARGV}' ;; -V) echo "tmux 3.7b" ;; has-session) exit 1 ;; esac\nexit 0`],
]) {
  writeFileSync(join(SHIMS, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(SHIMS, name), 0o755);
}

for (const key of ['TMUX', 'ZELLIJ', 'HERDR_ENV', 'CMUX_SOCKET_PATH', 'UNSNOOZE_ACTIVE', 'UNSNOOZE_MULTIPLEXER']) delete process.env[key];
process.env.PATH = `${SHIMS}:/usr/bin:/bin`;
process.env.HC_TERMINAL_ID = 't1f';
process.env.UNSNOOZE_STATE_DIR = DIR;

const { runAccountLaunch } = await import('../src/accounts/launch.js');
const { emptyAccounts, saveAccounts } = await import('../src/accounts/config.js');
const { atomicPrivateJson } = await import('../src/accounts/store.js');

after(() => rmSync(DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

test('a managed launch with an inherited herdr-core variable wraps before it applies credentials', async () => {
  const path = join(DIR, 'credential.json');
  atomicPrivateJson(path, { accessToken: 'fake', refreshToken: 'fake', expiresAt: Date.now() + 3_600_000 });
  const config = emptyAccounts();
  config.providers.claude.accounts = [{ id: 'a', name: 'a', enabled: true, priority: 0, credential: { type: 'managed', path } }];
  saveAccounts(config, DIR);
  let routed = 0;
  const status = await runAccountLaunch('claude', [], {
    stateDir: DIR, ensureFn: async () => { routed++; return { healthy: false }; },
  });
  assert.equal(status, 0);
  assert.equal(routed, 0, 'the inner launch applies the router, not this one');
  assert.match(readFileSync(ARGV, 'utf8'), /_run claude/);
  assert.equal(process.env.HC_TERMINAL_ID, undefined);
});
