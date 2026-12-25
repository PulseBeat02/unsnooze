import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runManagedAgy, readAgyJournal, agyGenerating } from '../src/accounts/agy.js';
import { atomicPrivateJson } from '../src/accounts/store.js';
import { emptyAccounts, saveAccounts } from '../src/accounts/config.js';

const DIR = mkdtempSync(join(tmpdir(), 'unsnooze-accounts-agy-test-'));
after(() => rmSync(DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

function setupAccounts(name) {
  const stateDir = join(DIR, name);
  const credsDir = join(stateDir, 'credentials');
  const accounts = ['a1', 'a2'].map(id => ({
    id,
    name: id,
    enabled: true,
    priority: 0,
    credential: { type: 'agy-token', path: join(credsDir, `agy-${id}.json`) },
  }));
  const tok = { token: { access_token: 'tok' } };
  for (const a of accounts) atomicPrivateJson(a.credential.path, tok);
  const nativePath = join(stateDir, 'native-token.json');
  atomicPrivateJson(nativePath, tok);
  const config = emptyAccounts();
  config.providers.agy.accounts = accounts;
  config.providers.agy.activeAccountId = 'a1';
  saveAccounts(config, stateDir);
  return { stateDir, nativePath, accounts };
}

test('replacement child without progress exiting 1 leaves prior stop as stopped', async () => {
  const { stateDir, nativePath, accounts } = setupAccounts('no-progress');
  const state = {
    sessions: {
      k1: {
        key: 'k1',
        agent: 'agy',
        sessionId: 'conv-1',
        status: 'stopped',
        detectedAt: Date.now() - 10_000,
        bannerAt: Date.now() - 10_000,
      },
    },
  };
  let launchCount = 0;
  let idleCalls = 0;
  const code = await runManagedAgy([], {
    stateDir,
    nativePath,
    intervalMs: 10,
    ownerAliveFn: () => false,
    readStateFn: () => state,
    updateStateFn: fn => fn(state),
    selectFn: async (_provider, { reason } = {}) => ({
      account: reason === 'request' ? accounts[1] : accounts[0],
    }),
    idleFn: async () => {
      idleCalls += 1;
      return launchCount === 1 ? { sessionId: 'conv-1', signature: 'sig-1' } : null;
    },
    generatingFn: async () => false,
    launchFn: async (_args, _agent, { onChild }) => {
      launchCount += 1;
      if (launchCount === 1) {
        let resolveExit;
        const exited = new Promise(r => { resolveExit = r; });
        const keepAlive = setInterval(() => {}, 100);
        onChild({ pid: process.pid, kill: () => { clearInterval(keepAlive); resolveExit(0); } }, { leaseId: 'l1', pane: '%1', paneOwner: 'o1', mux: 'tmux' });
        return exited;
      }
      onChild({ pid: process.pid, kill: () => {} }, { leaseId: 'l2', pane: '%2', paneOwner: 'o2', mux: 'tmux' });
      await new Promise(r => setTimeout(r, 50));
      return 1;
    },
  });

  assert.equal(code, 1);
  assert.equal(launchCount, 2);
  assert.ok(idleCalls >= 3);
  assert.equal(state.sessions.k1.status, 'stopped');
});

test('replacement child showing idle composer without progress exiting 1 leaves prior stop as stopped', async () => {
  const { stateDir, nativePath, accounts } = setupAccounts('idle-no-progress');
  const state = {
    sessions: {
      k1: {
        key: 'k1',
        agent: 'agy',
        sessionId: 'conv-1',
        status: 'stopped',
        detectedAt: Date.now() - 10_000,
        bannerAt: Date.now() - 10_000,
      },
    },
  };
  let launchCount = 0;
  let idleCalls = 0;
  const code = await runManagedAgy([], {
    stateDir,
    nativePath,
    intervalMs: 10,
    ownerAliveFn: () => false,
    readStateFn: () => state,
    updateStateFn: fn => fn(state),
    selectFn: async (_provider, { reason } = {}) => ({
      account: reason === 'request' ? accounts[1] : accounts[0],
    }),
    idleFn: async () => {
      idleCalls += 1;
      return { sessionId: 'conv-1', signature: launchCount === 1 ? 'sig-1' : 'sig-2' };
    },
    launchFn: async (_args, _agent, { onChild }) => {
      launchCount += 1;
      if (launchCount === 1) {
        let resolveExit;
        const exited = new Promise(r => { resolveExit = r; });
        const keepAlive = setInterval(() => {}, 100);
        onChild({ pid: process.pid, kill: () => { clearInterval(keepAlive); resolveExit(0); } }, { leaseId: 'l1', pane: '%1', paneOwner: 'o1', mux: 'tmux' });
        return exited;
      }
      onChild({ pid: process.pid, kill: () => {} }, { leaseId: 'l2', pane: '%2', paneOwner: 'o2', mux: 'tmux' });
      await new Promise(r => setTimeout(r, 50));
      return 1;
    },
  });

  assert.equal(code, 1);
  assert.equal(launchCount, 2);
  assert.ok(idleCalls >= 3);
  assert.equal(state.sessions.k1.status, 'stopped');
});

test('settleAnsweredStops state-lock failure in finally does not skip journal complete or change exit code', async () => {
  const { stateDir, nativePath, accounts } = setupAccounts('lock-fail');
  const state = {
    sessions: {
      k1: {
        key: 'k1',
        agent: 'agy',
        sessionId: 'conv-1',
        status: 'stopped',
        detectedAt: Date.now() - 10_000,
        bannerAt: Date.now() - 10_000,
      },
    },
  };
  let launchCount = 0;
  const code = await runManagedAgy([], {
    stateDir,
    nativePath,
    intervalMs: 10,
    ownerAliveFn: () => false,
    readStateFn: () => state,
    updateStateFn: () => { throw new Error('state lock timeout'); },
    selectFn: async (_provider, { reason } = {}) => ({
      account: reason === 'request' ? accounts[1] : accounts[0],
    }),
    idleFn: async () => (launchCount === 1 ? { sessionId: 'conv-1', signature: 'sig-1' } : null),
    generatingFn: async () => false,
    launchFn: async (_args, _agent, { onChild }) => {
      launchCount += 1;
      if (launchCount === 1) {
        let resolveExit;
        const exited = new Promise(r => { resolveExit = r; });
        const keepAlive = setInterval(() => {}, 100);
        onChild({ pid: process.pid, kill: () => { clearInterval(keepAlive); resolveExit(0); } }, { leaseId: 'l1', pane: '%1', paneOwner: 'o1', mux: 'tmux' });
        return exited;
      }
      onChild({ pid: process.pid, kill: () => {} }, { leaseId: 'l2', pane: '%2', paneOwner: 'o2', mux: 'tmux' });
      return 0;
    },
  });

  assert.equal(code, 0);
  assert.equal(readAgyJournal(stateDir).phase, 'complete');
});

test('replacement child that finished a turn, then exits 1, marks the prior stop resumed', async () => {
  const { stateDir, nativePath, accounts } = setupAccounts('progress');
  const stoppedAt = Date.now() - 10_000;
  const state = {
    sessions: {
      k1: { key: 'k1', agent: 'agy', sessionId: 'conv-1', status: 'stopped', detectedAt: stoppedAt, bannerAt: stoppedAt },
    },
  };
  let launchCount = 0;
  let replacementTicks = 0;
  let exitReplacement;
  const code = await runManagedAgy([], {
    stateDir,
    nativePath,
    intervalMs: 10,
    ownerAliveFn: () => false,
    readStateFn: () => state,
    updateStateFn: fn => fn(state),
    selectFn: async (_provider, { reason } = {}) => {
      // The replacement reaches selection only from a stable composer.
      if (launchCount === 2) exitReplacement(1);
      return { account: reason === 'request' ? accounts[1] : accounts[0] };
    },
    idleFn: async () => {
      if (launchCount === 2 && ++replacementTicks === 1) return null;
      return { sessionId: 'conv-1', signature: `sig-${launchCount}` };
    },
    generatingFn: async () => true,
    launchFn: async (_args, _agent, { onChild }) => {
      launchCount += 1;
      const keepAlive = setInterval(() => {}, 100);
      return new Promise(resolve => {
        const exit = status => { clearInterval(keepAlive); resolve(status); };
        if (launchCount === 2) exitReplacement = exit;
        onChild({ pid: process.pid, kill: () => exit(0) }, { leaseId: `l${launchCount}`, pane: null });
      });
    },
  });

  assert.equal(code, 1);
  assert.equal(launchCount, 2);
  assert.equal(state.sessions.k1.status, 'resumed');
});

test('only a busy footer in an owned pane reads as generating', async () => {
  const lease = { pane: '%1', mux: 'tmux' };
  const options = { matchesLease: async () => true, ownsPane: async () => true };
  const showing = text => ({ ...options, mux: { capturePaneVisible: async () => text } });
  assert.equal(await agyGenerating(lease, showing('Working (esc to interrupt)\n❯ ')), true);
  assert.equal(await agyGenerating(lease, showing('Answer\n❯ ')), false);
  assert.equal(await agyGenerating(lease, { ...showing('esc to interrupt'), ownsPane: async () => false }), false);
  assert.equal(await agyGenerating({ pane: null }, options), false);
});
