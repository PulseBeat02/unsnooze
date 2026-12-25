// Upgrade-window fail-safe: when src/ is missing or half-written (npm -g
// reinstall in flight), the bin router must never brick the user's agent
// command — agent-launch paths degrade to the plain CLI, background paths
// (hook/monitor/daemon) exit 0 quietly.
//
// Reproduction: copy bin/unsnooze.js alone into a temp dir so its ../src/
// imports genuinely do not exist — the exact half-installed layout observed
// in the 2026-07-15 incident (12,989 MODULE_NOT_FOUND daemon crashes).

import { test as baseTest, after } from 'node:test';

// These tests drive unix binaries (/bin/echo, sh shims) and PATH semantics —
// the surfaces under test (shell wrappers, tmux fallback) are unix-only by
// design (native Windows runs detection-only). Skip on win32, honestly.
const test = process.platform === 'win32'
  ? (name, fn) => baseTest(name, { skip: 'unix-only surface (sh/PATH/tmux)' }, fn)
  : baseTest;
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, copyFileSync, writeFileSync, existsSync, readFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REAL_BIN = fileURLToPath(new URL('../bin/unsnooze.js', import.meta.url));
const DIR = mkdtempSync(join(tmpdir(), 'unsnooze-failsafe-'));
mkdirSync(join(DIR, 'bin'));
const BROKEN_BIN = join(DIR, 'bin', 'unsnooze.js');
copyFileSync(REAL_BIN, BROKEN_BIN);   // bin exists, ../src/ does not
// npm writes package.json before it unpacks the rest, so a half-installed
// package always still has one — and the bin is ESM, which Node only knows
// from `"type": "module"`. Omitting it made this fixture depend on Node's
// module-syntax detection instead, which is a 20.19+ feature and made these
// tests, alone in the suite, fail on every earlier Node 20.
writeFileSync(join(DIR, 'package.json'), JSON.stringify({ name: 'unsnooze', type: 'module' }));

after(() => rmSync(DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

function run(args, env = {}) {
  return spawnSync(process.execPath, [BROKEN_BIN, ...args], {
    encoding: 'utf-8',
    env: {
      ...process.env,
      UNSNOOZE_STATE_DIR: join(DIR, 'state'),
      UNSNOOZE_CLAUDE_BIN: '/bin/echo',
      UNSNOOZE_CODEX_BIN: '/bin/echo',
      ...env,
    },
  });
}

test('_run claude with missing src/ runs the plain agent CLI', () => {
  const r = run(['_run', 'claude', 'hello', 'world']);
  assert.equal(r.status, 0, `expected exit 0, got ${r.status}: ${r.stderr}`);
  assert.equal(r.stdout, 'hello world\n', 'agent must receive its args untouched');
  assert.match(r.stderr, /without limit-watch/, 'must tell the user watching is off');
  assert.doesNotMatch(r.stderr, /MODULE_NOT_FOUND|Cannot find module/, 'no stack spray');
});

test('default (bare claude args) path with missing src/ runs the plain agent CLI', () => {
  const r = run(['-c']);
  assert.equal(r.status, 0, `expected exit 0, got ${r.status}: ${r.stderr}`);
  assert.equal(r.stdout, '-c\n');
  assert.doesNotMatch(r.stderr, /MODULE_NOT_FOUND|Cannot find module/);
});

test('_run for a non-claude agent falls back to that agent bin', () => {
  const r = run(['_run', 'codex', 'resume']);
  assert.equal(r.status, 0, `expected exit 0, got ${r.status}: ${r.stderr}`);
  assert.equal(r.stdout, 'resume\n');
});

test('fallback agent env propagates UNSNOOZE_ACTIVE=1 (recursion guard)', () => {
  // /usr/bin/printenv exits 1 when the variable is unset — the assert on
  // status doubles as the assertion that the guard is present.
  const r = run(['_run', 'claude'], { UNSNOOZE_CLAUDE_BIN: '/usr/bin/printenv' });
  const rr = spawnSync(process.execPath, [BROKEN_BIN, '_run', 'claude', 'UNSNOOZE_ACTIVE'], {
    encoding: 'utf-8',
    env: { ...process.env, UNSNOOZE_STATE_DIR: join(DIR, 'state'), UNSNOOZE_CLAUDE_BIN: '/usr/bin/printenv' },
  });
  assert.equal(rr.status, 0, `printenv UNSNOOZE_ACTIVE must find it set: ${rr.stderr}`);
  assert.equal(rr.stdout.trim(), '1');
  assert.ok(r); // first call exercised the no-args path without crashing
});

test('_hook-stopfailure with missing src/ exits 0 silently', () => {
  const r = run(['_hook-stopfailure'], {});
  assert.equal(r.status, 0, `hook must never fail a Claude turn: ${r.stderr}`);
  assert.equal(r.stderr, '', 'hook must not spray errors into the agent turn');
});

test('healthy StopFailure hook ignores a subagent payload', () => {
  const stateDir = join(DIR, 'subagent-hook-state');
  const r = spawnSync(process.execPath, [REAL_BIN, '_hook-stopfailure'], {
    encoding: 'utf-8',
    input: JSON.stringify({
      hook_event_name: 'StopFailure', error: 'rate_limit',
      session_id: 'parent-session', agent_id: 'agent-child',
      cwd: '/tmp/subagent-project',
    }),
    env: {
      ...process.env,
      UNSNOOZE_STATE_DIR: stateDir,
      UNSNOOZE_NOTIFICATIONS: 'off',
    },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(existsSync(join(stateDir, 'state.json')), false,
    'a subagent cannot create an independently resumable stop');
});

test('_monitor and _resumer with missing src/ exit 0 quietly', () => {
  for (const args of [['_monitor', 'tmux', '', '%1', 'claude', 'lease'], ['_resumer']]) {
    const r = run(args);
    assert.equal(r.status, 0, `${args[0]} must exit 0, got ${r.status}: ${r.stderr}`);
    assert.doesNotMatch(r.stderr, /MODULE_NOT_FOUND|Cannot find module/);
  }
});

test('daemon with missing src/ exits 0 quietly (launchd KeepAlive crash-loop guard)', () => {
  const r = run(['daemon']);
  assert.equal(r.status, 0, `daemon must exit 0, got ${r.status}: ${r.stderr}`);
  assert.doesNotMatch(r.stderr, /MODULE_NOT_FOUND|Cannot find module/);
});

test('a fallback agent binary that cannot start says why and exits 127', () => {
  const r = run(['_run', 'claude', 'hello'], { UNSNOOZE_CLAUDE_BIN: join(DIR, 'no-such-agent') });
  assert.equal(r.status, 127, `expected exit 127, got ${r.status}: ${r.stderr}`);
  assert.match(r.stderr, /failed to launch .*no-such-agent/);
  assert.match(r.stderr, /ENOENT/);
});

test('`unsnooze update` without bash says so instead of a bare exit 1', () => {
  const emptyPath = join(DIR, 'empty-path');
  mkdirSync(emptyPath, { recursive: true });
  const r = run(['update'], { PATH: emptyPath });
  assert.equal(r.status, 127, `expected exit 127, got ${r.status}: ${r.stderr}`);
  assert.match(r.stderr, /could not start bash/);
});

// An install where accounts/config.js loads but accounts/daemon.js does not.
function halfInstalledAccounts() {
  const root = mkdtempSync(join(DIR, 'half-'));
  mkdirSync(join(root, 'bin'));
  mkdirSync(join(root, 'src', 'accounts'), { recursive: true });
  copyFileSync(REAL_BIN, join(root, 'bin', 'unsnooze.js'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'unsnooze', type: 'module' }));
  writeFileSync(join(root, 'src', 'accounts', 'config.js'), 'export const hasAccounts = () => true;\n');
  return join(root, 'bin', 'unsnooze.js');
}

test('daemon with accounts configured but accounts/daemon.js missing exits 0 quietly', () => {
  const r = spawnSync(process.execPath, [halfInstalledAccounts(), 'daemon'], {
    encoding: 'utf-8',
    env: { ...process.env, UNSNOOZE_STATE_DIR: join(DIR, 'state') },
  });
  assert.equal(r.status, 0, `daemon must exit 0, got ${r.status}: ${r.stderr}`);
  assert.doesNotMatch(r.stderr, /MODULE_NOT_FOUND|Cannot find module/);
});

test('daemon with an invalid accounts.json still starts the plain watcher', async () => {
  const stateDir = join(DIR, 'invalid-accounts-state');
  const home = join(DIR, 'invalid-accounts-home');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(stateDir, 'accounts.json'), JSON.stringify({ version: 99 }), { mode: 0o600 });
  chmodSync(join(stateDir, 'accounts.json'), 0o600);
  const child = spawn(process.execPath, [REAL_BIN, 'daemon'], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: {
      ...process.env,
      HOME: home, USERPROFILE: home,
      UNSNOOZE_STATE_DIR: stateDir,
      UNSNOOZE_CLAUDE_DIR: join(home, '.claude'),
      UNSNOOZE_CODEX_DIR: join(home, '.codex'),
      UNSNOOZE_SYSTEMD_USER_DIR: join(home, 'systemd'),
      UNSNOOZE_LAUNCH_AGENTS_DIR: join(home, 'agents'),
      UNSNOOZE_UPDATE_CHECK: '0',
      UNSNOOZE_NOTIFICATIONS: 'off',
      UNSNOOZE_LEGACY_DAEMON: '',
    },
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  try {
    const deadline = Date.now() + 15_000;
    while (!/account config unreadable/.test(stderr) && Date.now() < deadline && child.exitCode === null) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.match(stderr, /account config unreadable/);
    await new Promise(resolve => setTimeout(resolve, 1000));
    assert.equal(child.exitCode, null, 'the plain watcher keeps running instead of crashing');
  } finally {
    child.kill('SIGKILL');
  }
});

test('every public router command is a named command, not an agent launch', () => {
  const source = readFileSync(REAL_BIN, 'utf-8');
  const quoted = block => [...block.matchAll(/'([^']+)'/g)].map(m => m[1]);
  const userFacing = quoted(source.match(/const USER_FACING = new Set\(\[([^\]]*)\]\)/)[1]);
  const named = quoted(source.match(/const NAMED_COMMANDS = new Set\(\[([^\]]*)\]\)/)[1]);
  const known = new Set([...userFacing, ...named]);
  const labels = [...source.matchAll(/^ {4}case '([^']+)':/gm)].map(m => m[1]);
  assert.ok(labels.includes('prime') && labels.includes('usage'));
  const missing = labels.filter(label => !known.has(label));
  assert.deepEqual(missing, [], 'these would be treated as an agent launch');
  assert.ok(userFacing.includes('prime'), 'prime gets the normal update notices');
});

test('a healthy install is unaffected: help still routes normally', () => {
  const r = spawnSync(process.execPath, [REAL_BIN, 'help'], {
    encoding: 'utf-8',
    // This test covers routing, not the detached registry checker. Leaving the
    // checker enabled lets it race the suite's temp-dir cleanup after `help`
    // exits, producing a flaky ENOTEMPTY in the after hook.
    env: {
      ...process.env,
      UNSNOOZE_STATE_DIR: join(DIR, 'state'),
      UNSNOOZE_ACTIVE: '1',
      UNSNOOZE_UPDATE_CHECK: 'off',
    },
  });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Usage:/);
});

test('launch-exit notice is TTY-gated: piped stderr on a real launch stays clean', () => {
  // Healthy bin, outer path, tmux hidden from PATH → runUnwatched branch.
  // A pending newer version is cached, but stderr is a pipe (not a TTY), so
  // the notice must be suppressed — scripts and CI never see nag lines.
  const state = join(DIR, 'notice-state');
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, 'update-check.json'),
    JSON.stringify({ lastCheckedAt: Date.now(), latest: '999.0.0' }));
  const r = spawnSync(process.execPath, [REAL_BIN, '_run', 'claude', 'ping'], {
    encoding: 'utf-8',
    env: {
      ...process.env,
      PATH: '/usr/bin:/bin',                       // no tmux/zellij anywhere
      UNSNOOZE_STATE_DIR: state,
      UNSNOOZE_CLAUDE_BIN: '/bin/echo',
      TMUX: '', ZELLIJ: '', UNSNOOZE_ACTIVE: '',
    },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'ping\n');
  assert.doesNotMatch(r.stderr, /is available/, 'non-TTY stderr must never carry the notice');
});
