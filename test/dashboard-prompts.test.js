// Task 7 — dashboard Prompts tab: TextInput's applyKey reducer, PromptsTab's
// formReduce wizard reducer, and PromptsTab rendering. In its own file
// (rather than dashboard.test.js) because PromptsTab.js transitively imports
// prompt-queue.js -> state.js -> config.js, which resolves UNSNOOZE_STATE_DIR
// at *import* time — the env var must be set before any src import happens,
// per the convention in test/dashboard-queue.test.js.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DIR = mkdtempSync(join(tmpdir(), 'unsnooze-dashboard-prompts-test-'));
process.env.UNSNOOZE_STATE_DIR = DIR;

const { applyKey } = await import('../src/dashboard/components/TextInput.js');
const { PromptsTab, formReduce, initFormState, WHEN_OPTIONS, submitFinal, removeEntry, isRemovable } =
  await import('../src/dashboard/tabs/PromptsTab.js');
const { renderToString } = await import('ink');
const React = (await import('react')).default;

after(() => rmSync(DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

// Full ink Key shape with everything false, overridable per test.
function K(overrides = {}) {
  return {
    upArrow: false, downArrow: false, leftArrow: false, rightArrow: false,
    pageDown: false, pageUp: false, home: false, end: false,
    return: false, escape: false, ctrl: false, shift: false, tab: false,
    backspace: false, delete: false, meta: false,
    ...overrides,
  };
}

// -- applyKey (TextInput's pure edit reducer) -------------------------------

test('applyKey: printable char inserts at cursor (mid-string)', () => {
  const out = applyKey({ value: 'ac', cursor: 1 }, 'b', K());
  assert.deepEqual(out, { value: 'abc', cursor: 2 });
});

test('applyKey: backspace at start/mid/end', () => {
  assert.deepEqual(applyKey({ value: 'abc', cursor: 0 }, '', K({ backspace: true })), { value: 'abc', cursor: 0 });
  assert.deepEqual(applyKey({ value: 'abc', cursor: 2 }, '', K({ backspace: true })), { value: 'ac', cursor: 1 });
  assert.deepEqual(applyKey({ value: 'abc', cursor: 3 }, '', K({ backspace: true })), { value: 'ab', cursor: 2 });
});

test('applyKey: delete key behaves as backward-delete too (minimal single-line input)', () => {
  assert.deepEqual(applyKey({ value: 'abc', cursor: 2 }, '', K({ delete: true })), { value: 'ac', cursor: 1 });
});

test('applyKey: left/right arrows move and clamp at both ends', () => {
  assert.deepEqual(applyKey({ value: 'ab', cursor: 0 }, '', K({ leftArrow: true })), { value: 'ab', cursor: 0 });
  assert.deepEqual(applyKey({ value: 'ab', cursor: 1 }, '', K({ leftArrow: true })), { value: 'ab', cursor: 0 });
  assert.deepEqual(applyKey({ value: 'ab', cursor: 2 }, '', K({ rightArrow: true })), { value: 'ab', cursor: 2 });
  assert.deepEqual(applyKey({ value: 'ab', cursor: 1 }, '', K({ rightArrow: true })), { value: 'ab', cursor: 2 });
});

test('applyKey: ctrl+a / ctrl+e jump to start/end; Home/End keys too', () => {
  assert.deepEqual(applyKey({ value: 'hello', cursor: 3 }, 'a', K({ ctrl: true })), { value: 'hello', cursor: 0 });
  assert.deepEqual(applyKey({ value: 'hello', cursor: 3 }, 'e', K({ ctrl: true })), { value: 'hello', cursor: 5 });
  assert.deepEqual(applyKey({ value: 'hello', cursor: 3 }, '', K({ home: true })), { value: 'hello', cursor: 0 });
  assert.deepEqual(applyKey({ value: 'hello', cursor: 3 }, '', K({ end: true })), { value: 'hello', cursor: 5 });
});

test('applyKey: paste chunk strips control bytes (ESC, \\n) but keeps printable text', () => {
  const out = applyKey({ value: '', cursor: 0 }, 'a\x1bb\nc', K());
  assert.deepEqual(out, { value: 'abc', cursor: 3 });
});

test('applyKey: a paste chunk that is ONLY control bytes is a no-op', () => {
  const out = applyKey({ value: 'x', cursor: 1 }, '\n\x1b', K());
  assert.deepEqual(out, { value: 'x', cursor: 1 });
});

test('applyKey: Enter/Escape never mutate value or cursor', () => {
  const state = { value: 'abc', cursor: 1 };
  assert.deepEqual(applyKey(state, '', K({ return: true })), state);
  assert.deepEqual(applyKey(state, '', K({ escape: true })), state);
});

test('applyKey: other ctrl combos (not a/e) are inert, not inserted as text', () => {
  assert.deepEqual(applyKey({ value: 'ab', cursor: 1 }, 'd', K({ ctrl: true })), { value: 'ab', cursor: 1 });
});

// -- formReduce (add-form step reducer) -------------------------------------

test('formReduce: PATH_SUBMIT failure stays on step 1 with an inline error', () => {
  const s0 = initFormState({ path: '/tmp', agents: ['claude'], hosts: [] });
  const s1 = formReduce(s0, { type: 'PATH_SUBMIT', ok: false, error: 'no such directory' });
  assert.equal(s1.step, 'path');
  assert.equal(s1.pathError, 'no such directory');
});

test('formReduce: full local happy path — path -> agent -> when -> prompt (no hosts)', () => {
  let s = initFormState({ path: '/tmp', agents: ['claude', 'codex'], hosts: [] });
  s = formReduce(s, { type: 'PATH_SUBMIT', ok: true, value: '/tmp/proj' });
  assert.equal(s.step, 'agent');
  assert.equal(s.path, '/tmp/proj');
  s = formReduce(s, { type: 'AGENT_SELECT', index: 1 });
  assert.equal(s.agentIndex, 1);
  s = formReduce(s, { type: 'AGENT_CONFIRM' });
  assert.equal(s.step, 'when');
  s = formReduce(s, { type: 'WHEN_CONFIRM' }); // default whenIndex 0 = next-reset
  assert.equal(s.step, 'prompt'); // no hosts -> host step skipped
});

test('formReduce: choosing "at…" routes through the at-text step and validates', () => {
  let s = initFormState({ path: '/tmp', agents: ['claude'], hosts: [] });
  s = formReduce(s, { type: 'WHEN_SELECT', index: WHEN_OPTIONS.indexOf('at') });
  s = formReduce(s, { type: 'WHEN_CONFIRM' });
  assert.equal(s.step, 'at');
  const bad = formReduce(s, { type: 'AT_SUBMIT', ok: false, error: 'could not parse "whenever"' });
  assert.equal(bad.step, 'at');
  assert.equal(bad.atError, 'could not parse "whenever"');
  const good = formReduce(s, { type: 'AT_SUBMIT', ok: true, value: '7pm', atMs: 12345 });
  assert.equal(good.step, 'prompt');
  assert.equal(good.atMs, 12345);
});

test('formReduce: with hosts present, WHEN_CONFIRM routes to the host step', () => {
  let s = initFormState({ path: '/tmp', agents: ['claude'], hosts: ['gpu', 'lap'] });
  s = formReduce(s, { type: 'WHEN_CONFIRM' });
  assert.equal(s.step, 'host');
});

test('formReduce: picking "local" (hostIndex 0) skips straight to prompt, keeping the local path', () => {
  let s = initFormState({ path: '/local/proj', agents: ['claude'], hosts: ['gpu'] });
  s.step = 'host';
  s = formReduce(s, { type: 'HOST_CONFIRM' });
  assert.equal(s.step, 'prompt');
  assert.equal(s.forHost, null);
  assert.equal(s.path, '/local/proj');
});

test('formReduce: picking a remote host clears the path and jumps back to step 1 for re-entry', () => {
  let s = initFormState({ path: '/local/proj', agents: ['claude'], hosts: ['gpu', 'lap'] });
  s.step = 'host';
  s = formReduce(s, { type: 'HOST_SELECT', index: 2 }); // 0=local, 1=gpu, 2=lap
  s = formReduce(s, { type: 'HOST_CONFIRM' });
  assert.equal(s.step, 'path');
  assert.equal(s.forHost, 'lap');
  assert.equal(s.path, '', 'remote paths differ from local — prefill must be cleared');
  // Submitting the re-entered remote path skips straight to prompt (agent/when/host already chosen).
  s = formReduce(s, { type: 'PATH_SUBMIT', ok: true, value: '/remote/proj' });
  assert.equal(s.step, 'prompt');
  assert.equal(s.forHost, 'lap');
});

test('formReduce: BACK from step 1 (no host re-entry in progress) closes the form (null)', () => {
  const s = initFormState({ path: '/tmp', agents: ['claude'], hosts: [] });
  assert.equal(formReduce(s, { type: 'BACK' }), null);
});

test('formReduce: BACK from the agent step returns to step 1, per the brief\'s explicit rule', () => {
  let s = initFormState({ path: '/tmp', agents: ['claude'], hosts: [] });
  s = formReduce(s, { type: 'PATH_SUBMIT', ok: true, value: '/tmp' });
  assert.equal(s.step, 'agent');
  s = formReduce(s, { type: 'BACK' });
  assert.equal(s.step, 'path');
});

test('formReduce: BACK from the host-re-entry path step returns to host (not a form close)', () => {
  let s = initFormState({ path: '/local', agents: ['claude'], hosts: ['gpu'] });
  s.step = 'host';
  s = formReduce(s, { type: 'HOST_SELECT', index: 1 });
  s = formReduce(s, { type: 'HOST_CONFIRM' });
  assert.equal(s.step, 'path');
  assert.equal(s.forHost, 'gpu');
  s = formReduce(s, { type: 'BACK' });
  assert.equal(s.step, 'host');
  assert.equal(s.forHost, null);
});

test('formReduce: remote host, remote path, back to the host step, then "local" keeps the validated local path', () => {
  let s = initFormState({ path: '/local/proj', agents: ['claude'], hosts: ['gpu'] });
  s.step = 'host';
  s = formReduce(s, { type: 'HOST_SELECT', index: 1 });
  s = formReduce(s, { type: 'HOST_CONFIRM' });
  s = formReduce(s, { type: 'PATH_SUBMIT', ok: true, value: '/remote/proj' });
  assert.equal(s.step, 'prompt');
  assert.equal(s.path, '/remote/proj');

  s = formReduce(s, { type: 'BACK' });   // prompt -> remote path
  s = formReduce(s, { type: 'BACK' });   // remote path -> host
  assert.equal(s.step, 'host');
  assert.equal(s.forHost, null);
  assert.equal(s.path, '/local/proj', 'leaving the remote path step restores the local directory');

  s = formReduce(s, { type: 'HOST_SELECT', index: 0 });
  s = formReduce(s, { type: 'HOST_CONFIRM' });
  assert.equal(s.step, 'prompt');
  assert.equal(s.forHost, null);
  assert.equal(s.path, '/local/proj', 'never the remote path, never ""');
});

test('formReduce: "local" after a remote pick restores the path even when the host step was never left by BACK', () => {
  let s = initFormState({ path: '/local/proj', agents: ['claude'], hosts: ['gpu'] });
  s.step = 'host';
  s = formReduce(s, { type: 'HOST_SELECT', index: 1 });
  s = formReduce(s, { type: 'HOST_CONFIRM' });
  assert.equal(s.path, '');
  s = { ...s, step: 'host', forHost: null, hostIndex: 0 };
  s = formReduce(s, { type: 'HOST_CONFIRM' });
  assert.equal(s.path, '/local/proj');
});

test('formReduce: a newly validated local path replaces the one kept for a host pick', () => {
  let s = initFormState({ path: '/local/one', agents: ['claude'], hosts: ['gpu'] });
  s.step = 'host';
  s = formReduce(s, { type: 'HOST_SELECT', index: 1 });
  s = formReduce(s, { type: 'HOST_CONFIRM' });
  s = formReduce(s, { type: 'BACK' });                                        // -> host
  s = { ...s, step: 'path' };                                                 // user went back to step 1
  s = formReduce(s, { type: 'PATH_SUBMIT', ok: true, value: '/local/two' });
  s = { ...s, step: 'host', hostIndex: 0 };
  s = formReduce(s, { type: 'HOST_CONFIRM' });
  assert.equal(s.path, '/local/two');
});

test('formReduce: while an add is in flight, typing and BACK are ignored; an error re-enables the form', () => {
  let s = { ...initFormState({ path: '/r', agents: ['claude'], hosts: ['gpu'] }), step: 'prompt', forHost: 'gpu', prompt: 'keep me' };
  s = formReduce(s, { type: 'SUBMIT_START' });
  assert.equal(s.submitting, true);
  assert.equal(formReduce(s, { type: 'BACK' }), s);
  assert.equal(formReduce(s, { type: 'PROMPT_CHANGE', value: 'x' }), s);

  s = formReduce(s, { type: 'SUBMIT_ERROR', error: 'queue add on gpu failed — auth' });
  assert.equal(s.submitting, false);
  assert.equal(s.prompt, 'keep me');
  assert.equal(s.step, 'prompt');
  assert.equal(formReduce(s, { type: 'BACK' }).step, 'path');
});

test('formReduce: unknown event types are a no-op', () => {
  const s = initFormState({});
  assert.equal(formReduce(s, { type: 'NOPE' }), s);
});

// -- submitFinal (add-form write path) --------------------------------------
// Injected-deps stubs only — never a real spawn/ssh round trip. Spy helpers
// record calls in plain arrays rather than pulling in a mock library.

function spy(impl) {
  const fn = (...args) => { fn.calls.push(args); return impl ? impl(...args) : undefined; };
  fn.calls = [];
  return fn;
}

test('submitFinal: local success — queueAddFn called, form closed, onRefresh + status message', () => {
  const state = initFormState({ path: '/local/proj', agents: ['claude'], hosts: [] });
  const setForm = spy();
  const dispatch = spy();
  const onRefresh = spy();
  const onStatus = spy();
  const queueAddFn = spy(() => ({ ok: true, entry: { id: 'p-aaaa1111' } }));

  submitFinal(state, 'do the thing', { setForm, dispatch, onRefresh, onStatus, queueAddFn });

  assert.equal(queueAddFn.calls.length, 1);
  assert.deepEqual(queueAddFn.calls[0][0], {
    cwd: '/local/proj', agent: 'claude', prompt: 'do the thing', mode: 'next-reset', atMs: null,
  });
  assert.deepEqual(setForm.calls, [[null]], 'form closes on success');
  assert.equal(onRefresh.calls.length, 1);
  assert.equal(onStatus.calls.length, 1);
  assert.match(onStatus.calls[0][0], /queued p-aaaa1111/);
  assert.match(onStatus.calls[0][0], /claude/);
  assert.equal(dispatch.calls.length, 0, 'no SUBMIT_ERROR on success');
});

test('submitFinal: duplicate error — message names the existing id, form stays open (no setForm/onRefresh)', () => {
  const state = initFormState({ path: '/local/proj', agents: ['claude'], hosts: [] });
  const setForm = spy();
  const dispatch = spy();
  const onRefresh = spy();
  const onStatus = spy();
  const queueAddFn = spy(() => ({ ok: false, error: 'duplicate', existing: { id: 'p-oldold01' } }));

  submitFinal(state, 'do the thing', { setForm, dispatch, onRefresh, onStatus, queueAddFn });

  assert.equal(dispatch.calls.length, 1);
  assert.equal(dispatch.calls[0][0].type, 'SUBMIT_ERROR');
  assert.match(dispatch.calls[0][0].error, /duplicate/);
  assert.match(dispatch.calls[0][0].error, /p-oldold01/);
  assert.equal(setForm.calls.length, 0, 'form must stay open on error');
  assert.equal(onRefresh.calls.length, 0);
  assert.equal(onStatus.calls.length, 0);
});

test('submitFinal: validation-shaped {ok:false} error passes the raw error through unchanged', () => {
  const state = initFormState({ path: '/local/proj', agents: ['claude'], hosts: [] });
  const setForm = spy();
  const dispatch = spy();
  const queueAddFn = spy(() => ({ ok: false, error: 'unknown agent: ghost' }));

  submitFinal(state, 'do the thing', { setForm, dispatch, onRefresh: spy(), onStatus: spy(), queueAddFn });

  assert.equal(dispatch.calls.length, 1);
  assert.deepEqual(dispatch.calls[0][0], { type: 'SUBMIT_ERROR', error: 'unknown agent: ghost' });
  assert.equal(setForm.calls.length, 0);
});

test('submitFinal: "at" mode carries atMs through to queueAddFn', () => {
  let state = initFormState({ path: '/local/proj', agents: ['claude'], hosts: [] });
  state = { ...state, whenIndex: WHEN_OPTIONS.indexOf('at'), atMs: 999999 };
  const queueAddFn = spy(() => ({ ok: true, entry: { id: 'p-atat0001' } }));

  submitFinal(state, 'later thing', { setForm: spy(), dispatch: spy(), onRefresh: spy(), onStatus: spy(), queueAddFn });

  assert.equal(queueAddFn.calls[0][0].mode, 'at');
  assert.equal(queueAddFn.calls[0][0].atMs, 999999);
});

test('submitFinal: remote branch — keeps the form open while the ssh add runs, closes it on success, with the right entry', async () => {
  let state = initFormState({ path: '/remote/proj', agents: ['claude'], hosts: ['gpu'] });
  state = { ...state, forHost: 'gpu' };
  const setForm = spy();
  const dispatch = spy();
  const onStatus = spy();
  const hostEntry = { host: '1.2.3.4' };
  const readHostsFn = spy(() => ({ gpu: hostEntry }));
  const remoteQueueAddFn = spy(async () => ({ ok: true, id: 'p-remote01' }));

  submitFinal(state, 'remote thing', { setForm, dispatch, onRefresh: spy(), onStatus, remoteQueueAddFn, readHostsFn });

  // The typed prompt must survive a failure, so nothing closes before the result is known.
  assert.deepEqual(setForm.calls, []);
  assert.deepEqual(dispatch.calls, [[{ type: 'SUBMIT_START' }]]);
  assert.equal(remoteQueueAddFn.calls.length, 1);
  assert.equal(remoteQueueAddFn.calls[0][0], 'gpu');
  assert.deepEqual(remoteQueueAddFn.calls[0][1], {
    cwd: '/remote/proj', agent: 'claude', prompt: 'remote thing', mode: 'next-reset', atMs: null,
  });
  assert.deepEqual(remoteQueueAddFn.calls[0][2], { entryOrDest: hostEntry });

  await flush();
  assert.deepEqual(setForm.calls, [[null]], 'the form closes once the add succeeded');
  assert.equal(onStatus.calls.length, 1);
  assert.match(onStatus.calls[0][0], /queued p-remote01/);
  assert.match(onStatus.calls[0][0], /gpu/);
});

const remoteState = () => ({ ...initFormState({ path: '/remote/proj', agents: ['claude'], hosts: ['gpu'] }), forHost: 'gpu' });
function flush() { return new Promise(resolve => setImmediate(resolve)); }

test('submitFinal: remote branch — a failed add keeps the form and the typed prompt, with the host and error shown in it', async () => {
  const setForm = spy();
  const dispatch = spy();
  const onStatus = spy();
  const remoteQueueAddFn = spy(async () => ({ ok: false, error: 'auth failed' }));

  submitFinal(remoteState(), 'remote thing', {
    setForm, dispatch, onRefresh: spy(), onStatus,
    remoteQueueAddFn, readHostsFn: spy(() => ({})),
  });
  await flush();

  assert.equal(setForm.calls.length, 0, 'the form must not close on a failure');
  assert.equal(dispatch.calls.length, 2);
  assert.deepEqual(dispatch.calls[0][0], { type: 'SUBMIT_START' });
  assert.equal(dispatch.calls[1][0].type, 'SUBMIT_ERROR');
  assert.match(dispatch.calls[1][0].error, /gpu/);
  assert.match(dispatch.calls[1][0].error, /auth failed/);
  assert.equal(onStatus.calls.length, 0, 'the form is open, so the error is shown there');

  // Through the reducer the text survives and a new attempt is possible again.
  let form = { ...remoteState(), prompt: 'remote thing' };
  form = formReduce(form, dispatch.calls[0][0]);
  assert.equal(form.submitting, true);
  form = formReduce(form, dispatch.calls[1][0]);
  assert.equal(form.submitting, false);
  assert.equal(form.prompt, 'remote thing');
  assert.match(form.submitError, /auth failed/);
});

test('submitFinal: remote branch — a rejected promise (catch path) also keeps the form, never throws', async () => {
  const setForm = spy();
  const dispatch = spy();
  const remoteQueueAddFn = spy(async () => { throw new Error('connection refused'); });

  assert.doesNotThrow(() => submitFinal(remoteState(), 'remote thing', {
    setForm, dispatch, onRefresh: spy(), onStatus: spy(),
    remoteQueueAddFn, readHostsFn: spy(() => ({})),
  }));
  await flush();

  assert.equal(setForm.calls.length, 0);
  assert.match(dispatch.calls.at(-1)[0].error, /gpu.*connection refused/);

  const throwsSync = spy(() => { throw new Error('spawn failed'); });
  const dispatch2 = spy();
  assert.doesNotThrow(() => submitFinal(remoteState(), 'remote thing', {
    setForm: spy(), dispatch: dispatch2, onRefresh: spy(), onStatus: spy(),
    remoteQueueAddFn: throwsSync, readHostsFn: spy(() => ({})),
  }));
  await flush();
  assert.match(dispatch2.calls.at(-1)[0].error, /spawn failed/);
});

test('submitFinal: remote branch — enter while an add is in flight is ignored (no double add)', async () => {
  const submittingRef = { current: false };
  let finish;
  const remoteQueueAddFn = spy(() => new Promise(resolve => { finish = resolve; }));
  const options = {
    setForm: spy(), dispatch: spy(), onRefresh: spy(), onStatus: spy(),
    remoteQueueAddFn, readHostsFn: spy(() => ({})), submittingRef,
  };

  submitFinal(remoteState(), 'remote thing', options);
  submitFinal(remoteState(), 'remote thing', options);
  assert.equal(remoteQueueAddFn.calls.length, 1);

  finish({ ok: true, id: 'p-once0001' });
  await flush();
  assert.equal(submittingRef.current, false);
  submitFinal(remoteState(), 'again', options);
  assert.equal(remoteQueueAddFn.calls.length, 2, 'a new add is possible once the first settled');
});

test('submitFinal: remote branch — a failure that lands after the form was closed is reported through onStatus', async () => {
  const dispatch = spy();
  const onStatus = spy();
  submitFinal(remoteState(), 'remote thing', {
    setForm: spy(), dispatch, onRefresh: spy(), onStatus,
    remoteQueueAddFn: spy(async () => ({ ok: false, error: 'timed out' })),
    readHostsFn: spy(() => ({})), isFormOpen: () => false,
  });
  await flush();
  assert.equal(onStatus.calls.length, 1);
  assert.match(onStatus.calls[0][0], /gpu.*timed out/);
});

test('submitFinal: a throwing local queueAddFn (state lock timeout) keeps the form open with the message', () => {
  const state = initFormState({ path: '/local/proj', agents: ['claude'], hosts: [] });
  const setForm = spy();
  const dispatch = spy();
  const queueAddFn = spy(() => { throw new Error('state lock timeout'); });

  assert.doesNotThrow(() => submitFinal(state, 'do the thing', {
    setForm, dispatch, onRefresh: spy(), onStatus: spy(), queueAddFn,
  }));

  assert.equal(setForm.calls.length, 0);
  assert.equal(dispatch.calls.length, 1);
  assert.equal(dispatch.calls[0][0].type, 'SUBMIT_ERROR');
  assert.match(dispatch.calls[0][0].error, /state lock timeout/);
});

// -- removeEntry (list-view y/n remove confirmation) -------------------------

test('removeEntry: success — queueRemoveFn called with the id, confirm cleared, onRefresh fired, returns true', () => {
  const setConfirmId = spy();
  const onRefresh = spy();
  const queueRemoveFn = spy(() => true);

  const out = removeEntry('p-removeme', { setConfirmId, onRefresh, queueRemoveFn });

  assert.equal(out, true);
  assert.deepEqual(queueRemoveFn.calls, [['p-removeme']]);
  assert.deepEqual(setConfirmId.calls, [[null]]);
  assert.equal(onRefresh.calls.length, 1);
});

test('removeEntry: queueRemoveFn returning false (already-terminal/unknown id) is passed through unchanged', () => {
  const setConfirmId = spy();
  const onRefresh = spy();
  const queueRemoveFn = spy(() => false);

  const out = removeEntry('p-gone', { setConfirmId, onRefresh, queueRemoveFn });

  assert.equal(out, false);
  assert.deepEqual(setConfirmId.calls, [[null]]);
});

test('removeEntry: a throwing queueRemoveFn (state lock timeout) still clears the confirmation and reports the message', () => {
  const setConfirmId = spy();
  const onRefresh = spy();
  const onStatus = spy();
  const queueRemoveFn = spy(() => { throw new Error('state lock timeout'); });

  let out;
  assert.doesNotThrow(() => { out = removeEntry('p-locked', { setConfirmId, onRefresh, onStatus, queueRemoveFn }); });

  assert.equal(out, false);
  assert.deepEqual(setConfirmId.calls, [[null]]);
  assert.equal(onStatus.calls.length, 1);
  assert.match(onStatus.calls[0][0], /p-locked/);
  assert.match(onStatus.calls[0][0], /state lock timeout/);
});

test('removeEntry: a false result is reported instead of silently doing nothing', () => {
  const onStatus = spy();
  removeEntry('p-done', { setConfirmId: spy(), onRefresh: spy(), onStatus, queueRemoveFn: spy(() => false) });
  assert.equal(onStatus.calls.length, 1);
  assert.match(onStatus.calls[0][0], /p-done/);

  const quiet = spy();
  removeEntry('p-ok', { setConfirmId: spy(), onRefresh: spy(), onStatus: quiet, queueRemoveFn: spy(() => true) });
  assert.equal(quiet.calls.length, 0);
});

test('isRemovable: only waiting entries can be cancelled', () => {
  assert.equal(isRemovable({ status: 'pending' }), true);
  assert.equal(isRemovable({ status: 'launching' }), true);
  for (const status of ['delivered', 'failed', 'cancelled']) {
    assert.equal(isRemovable({ status }), false, status);
  }
  assert.equal(isRemovable(undefined), false);
});

// -- PromptsTab rendering ----------------------------------------------------

test('PromptsTab: the header counts only entries still waiting, not finished rows', () => {
  const data = [
    { id: 'p-wait0001', cwd: '/w', agent: 'claude', mode: 'now', status: 'pending', prompt: 'a' },
    { id: 'p-wait0002', cwd: '/w', agent: 'claude', mode: 'now', status: 'launching', prompt: 'b' },
    { id: 'p-done0001', cwd: '/w', agent: 'claude', mode: 'now', status: 'delivered', prompt: 'c' },
    { id: 'p-fail0001', cwd: '/w', agent: 'claude', mode: 'now', status: 'failed', prompt: 'd' },
    { id: 'p-canc0001', cwd: '/w', agent: 'claude', mode: 'now', status: 'cancelled', prompt: 'e' },
  ];
  const out = renderToString(React.createElement(PromptsTab, { data, now: Date.now(), selected: 0 }));
  assert.match(out, /2 queued prompt\(s\)/);
  assert.match(out, /p-done0001/, 'finished rows are still listed');
});

test('PromptsTab: no data yet renders Loading', () => {
  const out = renderToString(React.createElement(PromptsTab, { data: undefined }));
  assert.match(out, /Loading/);
});

test('PromptsTab: empty queue shows the dim "press a to add" hint', () => {
  const out = renderToString(React.createElement(PromptsTab, { data: [], now: Date.now(), selected: 0 }));
  assert.match(out, /no queued prompts — press a to add/);
});

test('PromptsTab: renders id/agent/status for entries, with a selection marker only on the selected row', () => {
  const now = Date.now();
  const data = [
    { id: 'p-aaaaaaaa', cwd: '/w/one', agent: 'claude', mode: 'now', atMs: null, notBefore: 0, status: 'pending', prompt: 'do the thing' },
    { id: 'p-bbbbbbbb', cwd: '/w/two', agent: 'codex', mode: 'next-reset', atMs: null, notBefore: 0, status: 'launching', prompt: 'do another thing' },
  ];
  const out = renderToString(React.createElement(PromptsTab, { data, now, selected: 1 }));
  assert.match(out, /p-aaaaaaaa/);
  assert.match(out, /p-bbbbbbbb/);
  assert.match(out, /claude/);
  assert.match(out, /codex/);
  assert.match(out, /pending/);
  assert.match(out, /launching/);
  // Selected row (index 1) carries the ❯ marker; the other row doesn't.
  assert.match(out, /❯ p-bbbbbbbb/);
  assert.doesNotMatch(out, /❯ p-aaaaaaaa/);
});

test('PromptsTab: long prompt text is truncated to ~50 chars with an ellipsis', () => {
  const now = Date.now();
  const long = 'x'.repeat(80);
  const data = [{ id: 'p-11111111', cwd: '/w', agent: 'claude', mode: 'now', status: 'pending', prompt: long }];
  const out = renderToString(React.createElement(PromptsTab, { data, now, selected: 0 }));
  assert.match(out, /x{50}…/);
  assert.doesNotMatch(out, /x{51}/);
});

test('PromptsTab: add-form step 1 (project path) render smoke test', () => {
  const form = initFormState({ path: '/tmp/proj', agents: ['claude'], hosts: [] });
  const out = renderToString(React.createElement(PromptsTab, {
    data: [], now: Date.now(), selected: 0, initialForm: form,
  }));
  assert.match(out, /add prompt — project path/);
  assert.match(out, /tmp\/proj/);
});

test('PromptsTab: add-form host-re-entry step 1 shows the "path on <host>" label', () => {
  let form = initFormState({ path: '/local', agents: ['claude'], hosts: ['gpu'] });
  form = { ...form, step: 'path', forHost: 'gpu', path: '' };
  const out = renderToString(React.createElement(PromptsTab, {
    data: [], now: Date.now(), selected: 0, initialForm: form,
  }));
  assert.match(out, /path on gpu/);
});

// -- global-key suppression (the mechanism App.js's `inputCaptured` gate is
// driven by) — App.js has no live-stdin test harness in this suite, and (per
// inspection) the `?` help overlay does not actually gate any keys today, so
// there is no existing suppression seam to extend. This tests the flag's
// actual producer directly: PromptsTab must report "form open" on mount
// whenever it's mounted with a wizard step active, and must report "closed"
// on unmount no matter how the tab went away (e.g. a mouse click to another
// tab) — App.js's global useInput does nothing but forward this boolean, so
// this is the load-bearing part of the mechanism.
test('PromptsTab: reports form-open/closed via onFormOpenChange — App.js\'s only suppression signal', () => {
  const events = [];
  const onFormOpenChange = (open) => events.push(open);

  // Mounting with the wizard already open must report "open" before anything else.
  const form = initFormState({ path: '/tmp', agents: ['claude'], hosts: [] });
  renderToString(React.createElement(PromptsTab, {
    data: [], now: Date.now(), selected: 0, initialForm: form, onFormOpenChange,
  }));
  assert.deepEqual(events, [true, false], 'open on mount, then closed again on renderToString\'s teardown unmount');

  // Mounting with the list (no form) must report "closed", never "open".
  events.length = 0;
  renderToString(React.createElement(PromptsTab, {
    data: [], now: Date.now(), selected: 0, onFormOpenChange,
  }));
  assert.deepEqual(events, [false, false], 'closed on mount, still closed on unmount');
});

// The y/n remove-confirmation must suppress the same global keys the add-form
// does — otherwise 'q' during a pending confirm quits the whole dashboard
// (instead of being read as "not y/n, ignore") and j/k moves the list
// selection out from under the entry awaiting confirmation. Mounted directly
// via the initialConfirmId test seam (mirrors initialForm above) since there
// is no live-stdin harness to drive the 'd'/'x' keypress that would normally
// set it.
test('PromptsTab: reports form-open via onFormOpenChange while a remove confirmation (confirmId) is pending, not only while the add-form is open', () => {
  const events = [];
  const onFormOpenChange = (open) => events.push(open);

  renderToString(React.createElement(PromptsTab, {
    data: [{ id: 'p-deadbeef', cwd: '/tmp', agent: 'claude', prompt: 'x', status: 'pending' }],
    now: Date.now(), selected: 0, initialConfirmId: 'p-deadbeef', onFormOpenChange,
  }));
  assert.deepEqual(events, [true, false],
    'open on mount with a pending confirm, closed again on unmount — confirmId alone must gate suppression');

  // No form AND no confirm: must report closed, same as before.
  events.length = 0;
  renderToString(React.createElement(PromptsTab, {
    data: [{ id: 'p-deadbeef', cwd: '/tmp', agent: 'claude', prompt: 'x', status: 'pending' }],
    now: Date.now(), selected: 0, onFormOpenChange,
  }));
  assert.deepEqual(events, [false, false]);
});
