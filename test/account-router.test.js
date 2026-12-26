import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { startAccountProxy, routerToken, upstreamRoute, upstreamHeaders } from '../src/accounts/proxy.js';
import { readResumeRequest } from '../src/accounts/sessions.js';

const root = mkdtempSync(join(tmpdir(), 'unsnooze-router-'));
after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
async function fixture(options = {}) {
  const stateDir = join(root, String(n++));
  const server = await startAccountProxy({ stateDir, port: 0,
    selectFn: async () => ({ account: { id: 'a' } }),
    credentialFn: async () => ({ accessToken: 'fake-provider', accountId: 'fake-account' }),
    failureFn: async () => {}, usageHeadersFn: async () => {}, ...options });
  const token = routerToken(stateDir);
  return { ...server, token, stateDir, url: `http://127.0.0.1:${server.port}` };
}

test('router auth, private token, exact route allowlist and health identity', async () => {
  const s = await fixture({ health: () => ({ instanceId: 'instance', workerId: 'worker' }) });
  try {
    assert.equal((await fetch(s.url + '/health')).status, 401);
    const r = await fetch(s.url + '/health', { headers: { authorization: `Bearer ${s.token}` } });
    assert.equal((await r.json()).workerId, 'worker');
    assert.equal(routerToken(s.stateDir), s.token);
    assert.equal(readFileSync(join(s.stateDir, 'router-token'), 'utf8').length, 43);
    for (const p of ['https://evil.invalid/claude/v1/messages', '/claude/../foo', '/claude/%2fetc', '/codex/login', '/health?x=1']) {
      assert.equal(upstreamRoute(p), null);
    }
    assert.deepEqual(upstreamRoute('/codex/responses'), { provider: 'codex', path: '/codex/responses' });
    assert.deepEqual(upstreamRoute('/codex/models?client_version=1'), { provider: 'codex', path: '/codex/models?client_version=1' });
  } finally { await s.close(); }
});

test('outbound credentials replaced and transport/cookie secrets never forwarded', () => {
  const h = upstreamHeaders({ authorization: 'local', cookie: 'secret', 'x-api-key': 'secret',
    'proxy-authorization': 'secret', connection: 'x-extra', 'x-extra': 'secret', session_id: 'session-42' },
  'codex', { accessToken: 'provider', accountId: 'account' });
  assert.equal(h.get('authorization'), 'Bearer provider');
  assert.equal(h.get('session_id'), 'session-42');
  for (const k of ['cookie', 'x-api-key', 'proxy-authorization', 'connection', 'x-extra']) assert.equal(h.get(k), null);
});

test('limit stop switches and retries the same full conversation without rewriting payload', async () => {
  const calls = [], failures = [], selected = [];
  const s = await fixture({ selectFn: async (_p, options) => {
    selected.push(options.exclude.slice());
    return { account: { id: options.exclude.includes('a') ? 'b' : 'a' } };
  }, credentialFn: async (_p, a) => ({ accessToken: a.id }),
  failureFn: async (...args) => failures.push(args),
  fetchFn: async (url, options) => {
    calls.push({ url, body: options.body.toString(), session: options.headers.get('session_id'), auth: options.headers.get('authorization') });
    return calls.length === 1 ? new Response('{"error":{"type":"usage_limit_reached"}}', { status: 429 })
      : new Response('data: {"type":"response.completed"}\n\n', { headers: { 'content-type': 'text/event-stream' } });
  } });
  try {
    const body = JSON.stringify({ input: [{ role: 'user', content: 'same conversation' }], stream: true });
    const r = await fetch(s.url + '/codex/responses', { method: 'POST',
      headers: { authorization: `Bearer ${s.token}`, session_id: 'saved-session' }, body });
    assert.equal(r.status, 200);
    assert.match(await r.text(), /response.completed/);
    assert.deepEqual(calls.map(c => c.auth), ['Bearer a', 'Bearer b']);
    assert.ok(calls.every(c => c.body === body && c.session === 'saved-session'));
    assert.equal(failures[0][2], 'quota_exhausted');
    assert.deepEqual(selected, [[], ['a']]);
  } finally { await s.close(); }
});

test('expired login and network outage are distinct from quota; provider error bodies suppressed', async () => {
  for (const scenario of ['expired', 'network', 'forbidden']) {
    let attempts = 0;
    const s = await fixture({ selectFn: async () => ++attempts === 1 ? { account: { id: 'a' } } : { account: null, reason: 'expired_login' },
      fetchFn: async () => { if (scenario === 'network') throw new Error('FAKE_SECRET_FROM_EXCEPTION');
        return new Response('FAKE_SECRET_FROM_PROVIDER', { status: scenario === 'expired' ? 401 : 403 }); } });
    try {
      const r = await fetch(s.url + '/claude/v1/messages', { method: 'POST', headers: { authorization: `Bearer ${s.token}` }, body: '{}' });
      assert.equal(r.status, { expired: 401, network: 502, forbidden: 403 }[scenario]);
      const text = await r.text(); assert.doesNotMatch(text, /FAKE_SECRET|usage limit/);
    } finally { await s.close(); }
  }
});

test('native Codex model discovery uses its authenticated codex endpoint', async () => {
  let called = false;
  const s = await fixture({ fetchFn: async (url, init) => {
    called = true;
    assert.equal(url, 'https://chatgpt.com/backend-api/codex/models?client_version=0.112.0');
    assert.equal(init.headers.get('authorization'), 'Bearer fake-provider');
    assert.equal(init.headers.get('chatgpt-account-id'), 'fake-account');
    return Response.json({ models: [{ slug: 'fixture-model' }] });
  } });
  try {
    const response = await fetch(s.url + '/codex/models?client_version=0.112.0', {
      headers: { authorization: `Bearer ${s.token}` },
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).models[0].slug, 'fixture-model');
    assert.equal(called, true);
  } finally { await s.close(); }
});

test('all exhausted waits, a later verified request succeeds at reset', async () => {
  let ready = false;
  const s = await fixture({ selectFn: async () => ready ? { account: { id: 'a' } }
    : { account: null, reason: 'all_exhausted', retryAt: Date.now() + 1000 },
  fetchFn: async () => new Response('resumed') });
  try {
    const request = () => fetch(s.url + '/claude/v1/messages', { method: 'POST', headers: { authorization: `Bearer ${s.token}` }, body: '{}' });
    const stopped = await request(); assert.equal(stopped.status, 429); assert.ok(stopped.headers.get('retry-after'));
    ready = true;
    assert.equal(await (await request()).text(), 'resumed');
  } finally { await s.close(); }
});

test('incremental server response chain is not silently replayed on another account', async () => {
  let calls = 0;
  const s = await fixture({ selectFn: async (_p, o) => ({ account: { id: o.exclude.length ? 'b' : 'a' } }),
    fetchFn: async () => { calls++; return new Response('{"error":{"type":"usage_limit_reached"}}', { status: 429 }); } });
  try {
    const r = await fetch(s.url + '/codex/responses', { method: 'POST', headers: { authorization: `Bearer ${s.token}` },
      body: JSON.stringify({ previous_response_id: 'response-from-another-account', input: [] }) });
    assert.equal(r.status, 409); assert.equal(calls, 0);
  } finally { await s.close(); }
});

test('corrupt router token and nonloopback binding fail closed', async () => {
  const s = await fixture(); await s.close();
  writeFileSync(join(s.stateDir, 'router-token'), 'fake-secret-corruption', { mode: 0o600 });
  assert.throws(() => routerToken(s.stateDir), error => !error.message.includes('fake-secret'));
  await assert.rejects(startAccountProxy({ host: '0.0.0.0' }), /loopback/);
});

test('accepted upstream work is delivered once even if quota cache persistence fails', async () => {
  let calls = 0;
  const s = await fixture({
    fetchFn: async () => { calls++; return new Response('data: accepted\n\n', { headers: { 'content-type': 'text/event-stream' } }); },
    usageHeadersFn: async () => { throw new Error('synthetic disk failure'); },
  });
  try {
    const r = await fetch(s.url + '/codex/responses', { method: 'POST',
      headers: { authorization: `Bearer ${s.token}` }, body: '{}' });
    assert.equal(r.status, 200);
    assert.equal(await r.text(), 'data: accepted\n\n');
    assert.equal(calls, 1);
  } finally { await s.close(); }
});

test('temporary request throttling never blocks an account or retries on another login', async () => {
  let calls = 0, blocked = 0;
  const s = await fixture({
    fetchFn: async () => { calls++; return new Response('untrusted provider error', { status: 429, headers: { 'retry-after': '2' } }); },
    failureFn: async () => { blocked++; },
  });
  try {
    const r = await fetch(s.url + '/codex/responses', { method: 'POST',
      headers: { authorization: `Bearer ${s.token}` }, body: '{}' });
    assert.equal(r.status, 429);
    assert.equal((await r.json()).error.type, 'rate_limit_error');
    assert.equal(calls, 1);
    assert.equal(blocked, 0);
  } finally { await s.close(); }
});

test('persisted affinity requests an exact resume before a first-attempt threshold switch', async () => {
  let account = 'a', calls = 0;
  const launchId = randomUUID();
  const s = await fixture({
    selectFn: async () => ({ account: { id: account } }),
    fetchFn: async () => { calls++; return new Response('accepted'); },
  });
  try {
    const headers = { authorization: `Bearer ${s.token}`, session_id: 'same-conversation', 'x-unsnooze-launch': launchId };
    const first = await fetch(s.url + '/codex/responses', { method: 'POST', headers, body: '{}' });
    assert.equal(first.status, 200); await first.text();
    account = 'b';
    const next = await fetch(s.url + '/codex/responses', { method: 'POST', headers,
      body: JSON.stringify({ previous_response_id: 'belongs-to-a', input: [] }) });
    assert.equal(next.status, 409);
    assert.equal(calls, 1, 'the incremental payload never reaches the other account');
    assert.equal(readResumeRequest(launchId, s.stateDir).sessionId, 'same-conversation');
  } finally { await s.close(); }
});

const REFUSAL_ANSWER = { type: 'error',
  error: { type: 'provider_error', code: 'provider_error', message: 'Provider request failed.' } };
const UNREADABLE_LINE = /^unsnooze: \d{4}-[\d:.T-]+Z claude returned status 400 with an unreadable error body\.$/;

const refuse = async (t, body, options = {}) => {
  const lines = [];
  let markLogged;
  const logged = new Promise(resolve => { markLogged = resolve; });
  t.mock.method(console, 'error', line => { lines.push(line); markLogged(); });
  const s = await fixture({ fetchFn: async () => new Response(body, { status: 400 }), ...options });
  try {
    const r = await fetch(s.url + '/claude/v1/messages', { method: 'POST',
      headers: { authorization: `Bearer ${s.token}` }, body: '{"prompt":"FAKE_REQUEST_BODY"}' });
    assert.equal(r.status, 400);
    assert.deepEqual(await r.json(), REFUSAL_ANSWER);
    await logged;
  } finally { await s.close(); }
  assert.equal(lines.length, 1);
  return lines[0];
};

test('should log the type and message of a refused request on one line', async t => {
  const line = await refuse(t, JSON.stringify({ type: 'error',
    error: { type: 'invalid_request_error', message: 'max_tokens:\r\n is\u0000 too large' } }));
  assert.match(line, /^unsnooze: \d{4}-[\d:.T-]+Z claude returned status 400 /);
  assert.ok(line.endsWith('error.type "invalid_request_error" and error.message "max_tokens:  is too large".'));
  assert.doesNotMatch(line, /FAKE_REQUEST_BODY|fake-provider|fake-account/);
});

test('should redact credentials and emails before shortening the message', async t => {
  const secrets = ['Bearer abc.def-123456', 'sk-ant-oat01-FAKEKEY', 'eyJhbGci.eyJzdWIi.c2ln',
    'Zq3'.repeat(20), 'person@example.com'];
  const line = await refuse(t, JSON.stringify({ error: { type: 'invalid_request_error',
    message: `${'x '.repeat(140)}${secrets.join(' ')}` } }));
  assert.doesNotMatch(line, /abc\.def|FAKEKEY|eyJ|Zq3|person|example/);
  assert.match(line, /\[redacted\]/);

  const message = JSON.parse(line.slice(line.indexOf('error.message ') + 'error.message '.length, -1));
  assert.equal(message.length, 300);
});

test('should not log raw text from a refusal that is not a JSON error object', async t => {
  for (const body of ['FAKE_SECRET_FROM_PROVIDER', '{"detail":"FAKE_SECRET_FROM_PROVIDER"}', 'null', null]) {
    assert.match(await refuse(t, body), UNREADABLE_LINE);
  }
});

test('should not log a refusal body over the size cap', async t => {
  const body = JSON.stringify({ error: { type: 'invalid_request_error', message: 'y '.repeat(16 * 1024) } });
  assert.match(await refuse(t, body), UNREADABLE_LINE);
});

test('should answer at once and stop reading a stalled refusal body when the request aborts', async t => {
  let cancelled = false;
  const body = new ReadableStream({ cancel: () => { cancelled = true; } });
  assert.match(await refuse(t, body, { requestTimeoutMs: 200 }), UNREADABLE_LINE);
  assert.equal(cancelled, true);
});

test('should log nothing for an expired login', async t => {
  const logged = t.mock.method(console, 'error', () => {});
  let attempts = 0;
  const s = await fixture({
    selectFn: async () => ++attempts === 1 ? { account: { id: 'a' } } : { account: null, reason: 'expired_login' },
    fetchFn: async () => new Response('{"error":{"type":"authentication_error","message":"FAKE_SECRET"}}', { status: 401 }),
  });
  try {
    const r = await fetch(s.url + '/claude/v1/messages', { method: 'POST',
      headers: { authorization: `Bearer ${s.token}` }, body: '{}' });
    assert.equal(r.status, 401);
    await r.text();
    assert.equal(logged.mock.callCount(), 0);
  } finally { await s.close(); }
});
