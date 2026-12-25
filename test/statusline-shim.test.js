// The generated statusLine shim turns Claude Code's session_id into a
// filename. Before 1.17.0 it used the value verbatim, so a session_id
// containing a '/' walked the drop file out of ~/.claude/unsnooze.
//
// The traversal cases fail against the pre-fix shim. The well-formed-id case
// does NOT — it passed before too — and is kept deliberately: it is the only
// thing that would catch a gate tightened so far it rejects real session ids.
//
// The drops are written next to the shim script, which install places in the
// Claude config dir the reader resolves — so these tests give every run its own
// shim dir and look for the drops there, and never in $HOME.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync, rmSync, existsSync, readdirSync, readFileSync, mkdirSync,
  writeFileSync, chmodSync, statSync, symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const DIR = mkdtempSync(join(tmpdir(), 'unsnooze-shim-'));
process.env.UNSNOOZE_STATE_DIR = join(DIR, 'state');

const {
  writeStatuslineShimScript, installStatuslineShim, uninstallStatuslineShim,
} = await import('../src/usage.js');

after(() => rmSync(DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

const POSIX = process.platform !== 'win32';
const mode = p => statSync(p).mode & 0o777;
const dropsIn = dir => readdirSync(dir).filter(name => name.startsWith('usage-'));

function freshShim() {
  const home = mkdtempSync(join(DIR, 'home-'));
  const shimDir = mkdtempSync(join(DIR, 'shimdir-'));
  return { home, shimDir, shim: writeStatuslineShimScript(shimDir) };
}

function runShim(payload, setup = freshShim()) {
  const out = execFileSync(process.execPath, [setup.shim], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, HOME: setup.home, USERPROFILE: setup.home, UNSNOOZE_STATUSLINE_ORIG: '' },
  });
  return { ...setup, out, dropDir: setup.shimDir };
}

test('a well-formed session id still gets its own drop file', () => {
  const { dropDir } = runShim({
    session_id: 'ab12cd34-5678-90ef-ab12-cd3456789012',
    rate_limits: { five_hour: { used_percentage: 42 } },
  });
  const files = dropsIn(dropDir);
  assert.deepEqual(files, ['usage-ab12cd34-5678-90ef-ab12-cd3456789012.json']);
  const drop = JSON.parse(readFileSync(join(dropDir, files[0]), 'utf-8'));
  assert.equal(drop.rate_limits.five_hour.used_percentage, 42);
});

test('a traversing session id cannot escape the drop directory', () => {
  const { home, dropDir, out } = runShim({
    session_id: 'x/../../../../PWNED',
    rate_limits: { five_hour: { used_percentage: 7 } },
  });
  assert.ok(!existsSync(join(home, 'PWNED.json')), 'must not write outside the drop directory');
  assert.ok(!existsSync(join(dropDir, '..', 'PWNED.json')));
  assert.deepEqual(dropsIn(dropDir), ['usage-unknown.json'],
    'an id that is not filename-shaped falls back to "unknown"');
  assert.equal(out.trim(), 'unsnooze 7%', 'the statusline itself still renders');
});

test('an absolute session id cannot pick its own path', () => {
  const { dropDir } = runShim({ session_id: '/etc/unsnooze-pwned', rate_limits: {} });
  assert.deepEqual(dropsIn(dropDir), ['usage-unknown.json']);
});

test('a non-string session id does not crash the shim', () => {
  const { dropDir, out } = runShim({ session_id: { nested: true }, rate_limits: {} });
  assert.deepEqual(dropsIn(dropDir), ['usage-unknown.json']);
  assert.equal(out.trim(), 'unsnooze ?', 'no five_hour data renders as "?", not a crash');
});

test('drops land beside the script (a custom Claude config dir), not in ~/.claude/unsnooze', () => {
  const { home, dropDir } = runShim({
    session_id: 'custom-dir',
    rate_limits: { five_hour: { used_percentage: 3 } },
  });
  assert.deepEqual(dropsIn(dropDir), ['usage-custom-dir.json']);
  assert.ok(!existsSync(join(home, '.claude')), 'nothing is written under $HOME/.claude');
});

test('a payload without rate limits writes no drop that could shadow a valid one', () => {
  const { dropDir, out } = runShim({ session_id: 'just-opened' });
  assert.deepEqual(dropsIn(dropDir), []);
  assert.equal(out.trim(), 'unsnooze ?');

  const nulled = runShim({ session_id: 'nulled', rate_limits: null });
  assert.deepEqual(dropsIn(nulled.dropDir), []);
});

test('the shim repairs a drop directory left world-readable by an older install', () => {
  // mkdir's mode is ignored for a directory that already exists, so every
  // pre-1.17.0 install kept 0755/0644 forever — the same gap the state dir
  // got a repair for, one directory over.
  if (!POSIX) return;
  const setup = freshShim();
  const dropDir = setup.shimDir;
  writeFileSync(join(dropDir, 'usage-old.json'), '{}');
  chmodSync(join(dropDir, 'usage-old.json'), 0o644);
  chmodSync(dropDir, 0o755);

  runShim({ session_id: 'ab12cd34-5678-90ef-ab12-cd3456789012', rate_limits: {} }, setup);
  assert.equal(mode(dropDir), 0o700, 'the drop directory is narrowed on the next run');
  assert.equal(mode(join(dropDir, 'usage-ab12cd34-5678-90ef-ab12-cd3456789012.json')), 0o600);
});

// --- install / uninstall ---

function installFixture(settings, { settingsMode = null } = {}) {
  const root = mkdtempSync(join(DIR, 'install-'));
  const settingsPath = join(root, 'settings.json');
  const shimDir = join(root, 'unsnooze');
  const text = typeof settings === 'string' ? settings : JSON.stringify(settings, null, 2);
  writeFileSync(settingsPath, text);
  if (settingsMode != null) chmodSync(settingsPath, settingsMode);
  return { root, settingsPath, shimDir, text };
}

const readSettings = path => JSON.parse(readFileSync(path, 'utf-8'));

test('an installed statusLine whose original uses $(cat) and $1 still gets Claude\'s stdin', () => {
  if (!POSIX) return;
  const original = 'input=$(cat); echo "seen:${input}" | awk \'{print $1}\'';
  const fx = installFixture({ statusLine: { type: 'command', command: original } });
  installStatuslineShim({ settingsPath: fx.settingsPath, shimDir: fx.shimDir });

  const command = readSettings(fx.settingsPath).statusLine.command;
  assert.ok(!command.includes('$('), 'the original never rides on the command line');

  const payload = JSON.stringify({
    session_id: 'chain-1',
    rate_limits: { five_hour: { used_percentage: 12 } },
  });
  const out = execFileSync('/bin/sh', ['-c', command], { input: payload, encoding: 'utf8' });
  assert.equal(out.trim(), `seen:${payload}`, 'the original saw the real stdin and its $1 survived');

  const drop = JSON.parse(readFileSync(join(fx.shimDir, 'usage-chain-1.json'), 'utf-8'));
  assert.equal(drop.rate_limits.five_hour.used_percentage, 12);
});

test('install over malformed settings.json fails and leaves the file byte-identical', () => {
  const fx = installFixture('{ "hooks": { "Stop": [] }, "env": { "KEY": "secret" }, }');
  assert.throws(() => installStatuslineShim({ settingsPath: fx.settingsPath, shimDir: fx.shimDir }),
    /not valid JSON/);
  assert.equal(readFileSync(fx.settingsPath, 'utf-8'), fx.text);
  assert.equal(existsSync(`${fx.settingsPath}.unsnooze.bak`), false);

  const array = installFixture('[1, 2]');
  assert.throws(() => installStatuslineShim({ settingsPath: array.settingsPath, shimDir: array.shimDir }),
    /JSON object/);
  assert.equal(readFileSync(array.settingsPath, 'utf-8'), '[1, 2]');
});

test('`usage --install-statusline` exits 1 on malformed settings.json and does not touch it', () => {
  const claudeDir = mkdtempSync(join(DIR, 'claude-'));
  const text = '{ "model": "opus", }';
  writeFileSync(join(claudeDir, 'settings.json'), text);
  const r = spawnSync(process.execPath, ['bin/unsnooze.js', 'usage', '--install-statusline'], {
    encoding: 'utf8',
    env: { ...process.env, UNSNOOZE_CLAUDE_DIR: claudeDir, UNSNOOZE_STATE_DIR: join(DIR, 'state-cli') },
  });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not valid JSON/);
  assert.equal(readFileSync(join(claudeDir, 'settings.json'), 'utf-8'), text);
});

test('a missing settings.json is created, 0600', () => {
  const root = mkdtempSync(join(DIR, 'missing-'));
  const settingsPath = join(root, 'settings.json');
  installStatuslineShim({ settingsPath, shimDir: join(root, 'unsnooze') });
  assert.match(readSettings(settingsPath).statusLine.command, /statusline-shim\.js/);
  if (POSIX) assert.equal(mode(settingsPath), 0o600);
});

test('a 0600 settings.json, and its backup, stay 0600 through install and uninstall', () => {
  if (!POSIX) return;
  const fx = installFixture({ env: { TOKEN: 'secret' }, statusLine: { type: 'command', command: 'echo hi' } },
    { settingsMode: 0o600 });
  // An older, wider backup is tightened rather than trusted.
  writeFileSync(`${fx.settingsPath}.unsnooze.bak`, '{}');
  chmodSync(`${fx.settingsPath}.unsnooze.bak`, 0o644);

  installStatuslineShim({ settingsPath: fx.settingsPath, shimDir: fx.shimDir });
  assert.equal(mode(fx.settingsPath), 0o600);
  assert.equal(mode(`${fx.settingsPath}.unsnooze.bak`), 0o600);

  uninstallStatuslineShim({ settingsPath: fx.settingsPath, shimDir: fx.shimDir });
  assert.equal(mode(fx.settingsPath), 0o600);
  assert.equal(readSettings(fx.settingsPath).env.TOKEN, 'secret');

  const fresh = installFixture({ statusLine: 'echo hi' }, { settingsMode: 0o600 });
  installStatuslineShim({ settingsPath: fresh.settingsPath, shimDir: fresh.shimDir });
  assert.equal(mode(`${fresh.settingsPath}.unsnooze.bak`), 0o600, 'a new backup copies the source mode');
});

test('padding and unknown statusLine fields survive install and are restored by uninstall', () => {
  const original = { type: 'command', command: 'echo hi', padding: 2, refreshInterval: 7, custom: { a: 1 } };
  const fx = installFixture({ statusLine: original, other: true });

  installStatuslineShim({ settingsPath: fx.settingsPath, shimDir: fx.shimDir });
  const installed = readSettings(fx.settingsPath).statusLine;
  assert.equal(installed.padding, 2);
  assert.equal(installed.refreshInterval, 7);
  assert.deepEqual(installed.custom, { a: 1 });
  assert.match(installed.command, /statusline-shim\.js/);

  uninstallStatuslineShim({ settingsPath: fx.settingsPath, shimDir: fx.shimDir });
  const restored = readSettings(fx.settingsPath);
  assert.deepEqual(restored.statusLine, original);
  assert.equal(restored.other, true);
});

test('uninstall restores a string statusLine and removes the key when there was none', () => {
  const asString = installFixture({ statusLine: 'echo plain' });
  installStatuslineShim({ settingsPath: asString.settingsPath, shimDir: asString.shimDir });
  uninstallStatuslineShim({ settingsPath: asString.settingsPath, shimDir: asString.shimDir });
  assert.equal(readSettings(asString.settingsPath).statusLine, 'echo plain');

  const none = installFixture({ other: 1 });
  installStatuslineShim({ settingsPath: none.settingsPath, shimDir: none.shimDir });
  uninstallStatuslineShim({ settingsPath: none.settingsPath, shimDir: none.shimDir });
  assert.deepEqual(readSettings(none.settingsPath), { other: 1 });
});

test('uninstall leaves a statusLine that is not the shim alone', () => {
  const fx = installFixture({ statusLine: { type: 'command', command: 'echo mine' } });
  const r = uninstallStatuslineShim({ settingsPath: fx.settingsPath, shimDir: fx.shimDir });
  assert.equal(r.removed, false);
  assert.equal(readSettings(fx.settingsPath).statusLine.command, 'echo mine');
});

test('reinstalling over the old env-prefixed command keeps the original and swaps in the bare command', () => {
  const fx = installFixture({});
  mkdirSync(fx.shimDir, { recursive: true });
  const script = writeStatuslineShimScript(fx.shimDir);
  writeFileSync(join(fx.shimDir, 'statusline-original.json'),
    JSON.stringify({ command: 'echo hello', at: 1 }));
  const oldForm = `UNSNOOZE_STATUSLINE_ORIG=${JSON.stringify('echo hello')} node ${JSON.stringify(script)}`;
  writeFileSync(fx.settingsPath, JSON.stringify({ statusLine: { type: 'command', command: oldForm, padding: 1 } }));

  const before = readFileSync(fx.settingsPath, 'utf-8');

  const r = installStatuslineShim({ settingsPath: fx.settingsPath, shimDir: fx.shimDir });
  assert.equal(r.already, true);
  assert.equal(r.upgraded, true);
  assert.equal(readFileSync(`${fx.settingsPath}.unsnooze.bak`, 'utf-8'), before);
  const upgraded = readSettings(fx.settingsPath).statusLine;
  assert.equal(upgraded.command, `node ${JSON.stringify(script)}`);
  assert.equal(upgraded.padding, 1);
  const meta = JSON.parse(readFileSync(join(fx.shimDir, 'statusline-original.json'), 'utf-8'));
  assert.equal(meta.command, 'echo hello', 'the shim itself is never saved as the user\'s original');

  uninstallStatuslineShim({ settingsPath: fx.settingsPath, shimDir: fx.shimDir });
  assert.equal(readSettings(fx.settingsPath).statusLine.command, 'echo hello');

  // The metadata file may be gone: the old command still names the original.
  rmSync(join(fx.shimDir, 'statusline-original.json'));
  writeFileSync(fx.settingsPath, JSON.stringify({ statusLine: { type: 'command', command: oldForm } }));
  installStatuslineShim({ settingsPath: fx.settingsPath, shimDir: fx.shimDir });
  const recovered = JSON.parse(readFileSync(join(fx.shimDir, 'statusline-original.json'), 'utf-8'));
  assert.equal(recovered.command, 'echo hello');
});

test('an upgrade that cannot save the original leaves the env-prefixed command in place', () => {
  const upgradeFixture = environmentValue => {
    const fixture = installFixture({});
    mkdirSync(fixture.shimDir, { recursive: true });
    const script = writeStatuslineShimScript(fixture.shimDir);
    const command = `UNSNOOZE_STATUSLINE_ORIG=${environmentValue} node ${JSON.stringify(script)}`;
    const text = JSON.stringify({ statusLine: { type: 'command', command } });
    writeFileSync(fixture.settingsPath, text);
    return { ...fixture, text };
  };
  const assertRefused = (fixture, error) => {
    assert.throws(() => installStatuslineShim({ settingsPath: fixture.settingsPath, shimDir: fixture.shimDir }), error);
    assert.equal(readFileSync(fixture.settingsPath, 'utf-8'), fixture.text);
  };

  // Quoted like a JSON string, but \q is not a JSON escape.
  assertRefused(upgradeFixture('"echo \\q"'), /UNSNOOZE_STATUSLINE_ORIG/);

  // A dangling link reads as "no metadata yet" and cannot be written through.
  if (!POSIX) return;
  const unwritable = upgradeFixture(JSON.stringify('echo hello'));
  symlinkSync(join(unwritable.root, 'no-such-dir', 'meta.json'),
    join(unwritable.shimDir, 'statusline-original.json'));
  assertRefused(unwritable, /ENOENT/);
});
