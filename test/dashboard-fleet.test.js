/* A remote resume/cancel result must outlive the 1 s status refresh. PATH and UNSNOOZE_STATE_DIR are set
   before any src import, hence a file of its own. */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { Writable } from 'node:stream';

const DIRECTORY = mkdtempSync(join(tmpdir(), 'unsnooze-dashboard-fleet-test-'));
process.env.UNSNOOZE_STATE_DIR = DIRECTORY;
process.env.PATH = `${DIRECTORY}${delimiter}${process.env.PATH}`;

const { frameEnvelope, writeHosts } = await import('../src/fleet.js');
const { App } = await import('../src/dashboard/App.js');
const { render } = await import('ink');
const React = (await import('react')).default;

after(() => rmSync(DIRECTORY, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

const SKIP_WIN32 = process.platform === 'win32' ? 'the fake ssh is a /bin/sh script' : false;

const COLUMNS = 120;
const ROWS = 40;

// Longer than the dashboard's 1 s status refresh.
const PAST_REFRESH_MILLISECONDS = 1500;
const FRAME_TIMEOUT_MILLISECONDS = 10_000;
const FRAME_POLL_MILLISECONDS = 25;

const sleep = milliseconds => {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
};

const writeFakeSsh = () => {
  const envelope = body => {
    return frameEnvelope({ schema: 1, minSchema: 1, ...body });
  };
  const session = { key: 'abcdef1234567890', agent: 'claude', cwd: '/tmp/remote-proj', status: 'stopped' };
  writeFileSync(join(DIRECTORY, 'status.out'), envelope({ sessions: [session] }));
  writeFileSync(join(DIRECTORY, 'resume.out'), envelope({ result: 'ok' }));
  writeFileSync(join(DIRECTORY, 'cancel.out'), envelope({ result: 'not-found' }));

  const script = join(DIRECTORY, 'ssh');
  writeFileSync(script, `#!/bin/sh
for verb in status resume cancel; do
  case "$*" in *"_remote $verb"*) cat "${DIRECTORY}/$verb.out" ;; esac
done
`);
  chmodSync(script, 0o755);
};

class FakeOutput extends Writable {
  constructor() {
    super();
    this.isTTY = true;
    this.columns = COLUMNS;
    this.rows = ROWS;
    this.frame = '';
  }

  _write(chunk, _encoding, callback) {
    const text = String(chunk);
    if (text.includes('unsnooze') || text.includes('tabs')) this.frame = text;
    callback();
  }
}

class FakeInput extends EventEmitter {
  constructor() {
    super();
    this.isTTY = true;
    this.pending = [];
  }

  setRawMode() {
  }

  setEncoding() {
  }

  ref() {
  }

  unref() {
  }

  resume() {
  }

  pause() {
  }

  read() {
    return this.pending.shift() ?? null;
  }

  press(key) {
    this.pending.push(key);
    this.emit('readable');
  }
}

const waitForFrame = async (stdout, pattern) => {
  const deadline = Date.now() + FRAME_TIMEOUT_MILLISECONDS;
  while (!pattern.test(stdout.frame)) {
    assert.ok(Date.now() < deadline, `never rendered ${pattern}:\n${stdout.frame}`);
    await sleep(FRAME_POLL_MILLISECONDS);
  }
};

test('a remote resume or cancel result outlives the status refresh', { skip: SKIP_WIN32 }, async t => {
  writeFakeSsh();
  writeHosts({ gpu: { dest: 'gpu', auth: 'key' } });

  const stdout = new FakeOutput();
  const stdin = new FakeInput();
  const dashboard = React.createElement(App, { initialTab: 'fleet', mouseEnabled: false });
  const instance = render(dashboard, { stdout, stdin, debug: true, exitOnCtrlC: false, patchConsole: false });
  t.after(() => instance.unmount());
  await waitForFrame(stdout, /STOPPED\s+abcdef12/);

  stdin.press('R');
  await waitForFrame(stdout, /fleet: resume gpu\/abcdef12 ok/);
  await sleep(PAST_REFRESH_MILLISECONDS);
  assert.match(stdout.frame, /fleet: resume gpu\/abcdef12 ok/);
  assert.doesNotMatch(stdout.frame, /error:/);

  stdin.press('C');
  await waitForFrame(stdout, /fleet: cancel gpu\/abcdef12 failed/);
  await sleep(PAST_REFRESH_MILLISECONDS);
  assert.match(stdout.frame, /fleet: cancel gpu\/abcdef12 failed — remote: not-found/);
});
