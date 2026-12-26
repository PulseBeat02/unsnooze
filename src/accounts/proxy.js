import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { openSync, closeSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { STATE_DIR } from '../config.js';
import { selectRoutingAccount, recordAccountFailure } from './routing.js';
import { routingCredential } from './refresh.js';
import { recordUsageHeaders, fetchUsageSnapshot } from './usage.js';
import { claimSessionAccount, recordResumeRequest } from './sessions.js';
import { readPrivateText } from './store.js';
import { readAccounts } from './config.js';
import { readRemoteConfig, remoteRequest, publicAccounts } from './remote.js';

const HOP_HEADERS = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length', 'cookie', 'set-cookie',
  'authorization', 'x-api-key', 'x-openai-actor-authorization', 'chatgpt-account-id', 'x-unsnooze-launch']);

const BAD_REQUEST_STATUS = 400;
const PROVIDER_FAILED_MESSAGE = 'Provider request failed.';

const ERROR_BODY_LIMIT = 16 * 1024;
const LOGGED_TEXT_LIMIT = 300;

const LINE_BREAKS = /[\t\n\v\f\r\u0085\u2028\u2029]+/g;
const CONTROL_CHARACTERS = /[\p{Cc}\p{Cf}]/gu;

const REDACTION = '[redacted]';
const SENSITIVE_PATTERNS = [
  /[^\s@"'<>]{1,64}@[^\s@"'<>]{1,255}/g,
  /\bbearer\s+[\w.~+/=-]{8,}/gi,
  /\bsk-[\w-]+/g,
  /\beyJ[\w-]*(?:\.[\w-]*){2,4}/g,
  /[\w+/=~-]{32,}/g,
];

export function routerToken(stateDir = STATE_DIR) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const path = join(stateDir, 'router-token');
  try {
    const fd = openSync(path, 'wx', 0o600);
    try { writeFileSync(fd, randomBytes(32).toString('base64url')); } finally { closeSync(fd); }
  } catch (error) { if (error.code !== 'EEXIST') throw new Error('Cannot create router credential.'); }
  const value = readPrivateText(path).trim();
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) throw new Error('Router credential is invalid.');
  return value;
}

function authorized(req, token) {
  const raw = req.headers.authorization || req.headers['x-api-key'] || '';
  const value = String(raw).replace(/^Bearer\s+/i, '');
  const a = Buffer.from(value), b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function upstreamRoute(rawPath) {
  if (typeof rawPath !== 'string' || /(?:\\|%2f|%5c|\.\.)/i.test(rawPath)) return null;
  const url = new URL(rawPath, 'http://localhost');
  if (url.origin !== 'http://localhost') return null;
  if (url.pathname.startsWith('/claude/')) {
    const path = url.pathname.slice('/claude'.length);
    if (!['/v1/messages', '/v1/messages/count_tokens', '/v1/models'].includes(path)) return null;
    return { provider: 'claude', path: path + url.search };
  }
  if (url.pathname.startsWith('/codex/')) {
    let path = url.pathname.slice('/codex'.length).replace(/^\/v1\//, '/');
    if (path.startsWith('/codex/')) path = path.slice('/codex'.length);
    if (['/responses', '/responses/compact', '/images/generations', '/images/edits',
      '/models', '/thread/goal'].includes(path)) {
      return { provider: 'codex', path: '/codex' + path + url.search };
    }
  }
  return null;
}

export function upstreamHeaders(reqHeaders, provider, credential) {
  const headers = new Headers();
  const nominated = String(reqHeaders.connection || '').toLowerCase().split(',').map(x => x.trim());
  for (const [key, value] of Object.entries(reqHeaders)) {
    if (value == null || HOP_HEADERS.has(key.toLowerCase()) || nominated.includes(key.toLowerCase())) continue;
    headers.set(key, Array.isArray(value) ? value.join(', ') : value);
  }
  headers.set('authorization', `Bearer ${credential.accessToken}`);
  headers.set('accept-encoding', 'identity');
  if (provider === 'claude') {
    headers.set('anthropic-version', headers.get('anthropic-version') || '2023-06-01');
    const beta = (headers.get('anthropic-beta') || '').split(',').filter(Boolean);
    if (!beta.includes('oauth-2025-04-20')) beta.push('oauth-2025-04-20');
    headers.set('anthropic-beta', beta.join(','));
  } else {
    if (credential.accountId) headers.set('chatgpt-account-id', credential.accountId);
    headers.set('openai-beta', 'responses=experimental');
    headers.set('originator', 'codex_cli_rs');
  }
  return headers;
}

function reply(res, status, code, message, retryAt) {
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store',
    ...(retryAt ? { 'retry-after': String(Math.max(1, Math.ceil((retryAt - Date.now()) / 1000))) } : {}) });
  res.end(JSON.stringify({ type: 'error', error: { type: code, code, message } }));
}

async function readBody(req, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw Object.assign(new Error('Request too large.'), { code: 'body_size' });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const loggable = value => {
  if (typeof value !== 'string') {
    return 'missing';
  }

  let text = value.replace(LINE_BREAKS, ' ').replace(CONTROL_CHARACTERS, '');
  for (const pattern of SENSITIVE_PATTERNS) {
    text = text.replace(pattern, REDACTION);
  }

  return JSON.stringify(text.slice(0, LOGGED_TEXT_LIMIT));
};

const describeRefusal = async (upstream, signal) => {
  try {
    const stream = Readable.fromWeb(upstream.body, { signal });
    const body = await readBody(stream, ERROR_BODY_LIMIT);
    const error = JSON.parse(body.toString('utf8'))?.error;
    if (error && typeof error === 'object') {
      return `error.type ${loggable(error.type)} and error.message ${loggable(error.message)}`;
    }
  } catch { /* too large, aborted or not JSON: never log raw text */ }

  return 'an unreadable error body';
};

const logRefusal = async (provider, upstream, signal) => {
  const refusal = await describeRefusal(upstream, signal);
  const time = new Date().toISOString();
  console.error(`unsnooze: ${time} ${provider} returned status ${upstream.status} with ${refusal}.`);
};

function rateReset(headers, now) {
  const seconds = Number(headers.get('retry-after'));
  return Number.isFinite(seconds) && seconds > 0 ? now + Math.min(seconds, 604800) * 1000 : now + 30000;
}

export function isQuotaRejection(provider, headers, body) {
  if (provider === 'claude') {
    return headers.get('anthropic-ratelimit-unified-status') === 'rejected'
      && ['5h', '7d'].some(w => headers.get(`anthropic-ratelimit-unified-${w}-status`) === 'rejected'
        || Number(headers.get(`anthropic-ratelimit-unified-${w}-utilization`)) >= 1);
  }
  if (['primary', 'secondary'].some(w => Number(headers.get(`x-codex-${w}-used-percent`)) >= 100)) return true;
  try {
    const error = JSON.parse(body)?.error;
    return ['usage_limit_reached', 'usage_limit_exceeded', 'quota_exceeded'].includes(error?.type)
      || ['usage_limit_reached', 'usage_limit_exceeded', 'quota_exceeded'].includes(error?.code);
  } catch { return false; }
}

function json(res, value) {
  res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}

const SELECT_REASONS = new Set(['request', 'limit', 'quota_exhausted']);
const ACCOUNT_ID = /^[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,127}$/;

// Account-host API (host mode only). It exposes decisions and measured usage,
// never a credential, credential path or provider token.
async function apiRoute(req, res, { stateDir, selectFn, usageSnapshotFn, readAccountsFn }) {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/accounts/v1/accounts' && req.method === 'GET') {
    json(res, publicAccounts(readAccountsFn(stateDir)));
    return true;
  }
  if (url.pathname === '/accounts/v1/usage' && req.method === 'GET') {
    json(res, await usageSnapshotFn({ stateDir, refresh: url.searchParams.get('refresh') === '1',
      allowProbe: url.searchParams.get('probe') === '1' }));
    return true;
  }
  if (url.pathname === '/accounts/v1/select' && req.method === 'POST') {
    let input;
    try { input = JSON.parse((await readBody(req, 64 * 1024)).toString('utf8')); } catch { input = null; }
    const valid = input && typeof input === 'object' && ['claude', 'codex', 'agy'].includes(input.provider)
      && SELECT_REASONS.has(input.reason ?? 'request')
      && Array.isArray(input.exclude ?? []) && (input.exclude ?? []).length <= 32
      && (input.exclude ?? []).every(id => typeof id === 'string' && ACCOUNT_ID.test(id))
      && typeof (input.refresh ?? false) === 'boolean'
      && Number.isFinite(input.minFetchedAt ?? 0) && (input.minFetchedAt ?? 0) >= 0
      && (input.model === undefined || (typeof input.model === 'string' && input.model.length <= 200));
    if (!valid) { reply(res, 400, 'invalid_request', 'Invalid account selection request.'); return true; }
    const result = await selectFn(input.provider, { stateDir, reason: input.reason ?? 'request',
      exclude: input.exclude ?? [], refresh: input.refresh ?? false, minFetchedAt: input.minFetchedAt ?? 0,
      ...(input.model ? { model: input.model } : {}) });
    const account = result.account;
    json(res, { account: account ? { id: account.id, name: account.name, enabled: account.enabled !== false,
      priority: account.priority ?? 0 } : null,
    reason: result.reason ?? null, retryAt: result.retryAt ?? null, ...(result.status ? { status: result.status } : {}) });
    return true;
  }
  return false;
}

// Remote mode: hand the request to the account host unchanged except that the
// local capability is removed. The host strips the launch header upstream.
const FORWARD_DROP = new Set([...HOP_HEADERS].filter(h => h !== 'x-unsnooze-launch'));

async function forwardRemote(req, res, route, remote, { stateDir, maxBodyBytes, signal, requestFn }) {
  const body = await readBody(req, maxBodyBytes);
  const nominated = String(req.headers.connection || '').toLowerCase().split(',').map(x => x.trim());
  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    const k = key.toLowerCase();
    if (value == null || FORWARD_DROP.has(k) || nominated.includes(k)) continue;
    headers[k] = Array.isArray(value) ? value.join(', ') : value;
  }
  const upstream = await requestFn(remote, { method: req.method, path: req.url, headers,
    body: body.length ? body : undefined, signal, timeoutMs: 0 });
  const out = {};
  for (const [key, value] of Object.entries(upstream.headers)) {
    if (!HOP_HEADERS.has(key) && key !== 'content-encoding') out[key] = value;
  }
  if (upstream.statusCode === 409) {
    const chunks = [];
    for await (const chunk of upstream) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString('utf8');
    let code;
    try { code = JSON.parse(text)?.error?.code; } catch { code = null; }
    // The host saw a chained request for another account. Its resume request
    // belongs to the launcher here, which restarts the same conversation.
    if (code === 'session_resume_required') await recordResumeRequest(route.provider, req.headers, { stateDir });
    res.writeHead(409, out);
    res.end(text);
    return;
  }
  res.writeHead(upstream.statusCode, out);
  await pipeline(upstream, res);
}

// No request is replayed after upstream success/streaming starts. Retrying a
// rejected request is safe; replaying a half-delivered model/tool call is not.
//
// listeners: [{ host, port } | { path } | { fd }, trusted?]. A trusted listener
// is a Unix socket whose directory permissions are the access control (the
// devbox link); it accepts requests without the router token. `api` enables
// the account-host routes; `remoteFn` makes this a forwarder in remote mode.
export async function startAccountProxy({ stateDir = STATE_DIR, host = '127.0.0.1', port = 18484,
  listeners = null, api = false,
  health = () => ({}), fetchFn = fetch, selectFn = selectRoutingAccount,
  credentialFn = routingCredential, failureFn = recordAccountFailure,
  usageHeadersFn = recordUsageHeaders, usageSnapshotFn = fetchUsageSnapshot, readAccountsFn = readAccounts,
  remoteFn = readRemoteConfig, remoteRequestFn = remoteRequest,
  upstreams = { claude: 'https://api.anthropic.com', codex: 'https://chatgpt.com/backend-api' },
  maxBodyBytes = 32 * 1024 * 1024, requestTimeoutMs = 15 * 60 * 1000,
} = {}) {
  listeners ??= [{ host, port }];
  if (!listeners.length || listeners.some(l => l.host !== undefined && l.host !== '127.0.0.1')) {
    throw new Error('Account router only binds loopback.');
  }
  if (api && remoteFn(stateDir)) throw new Error('An account host cannot itself forward to a remote host.');
  const token = routerToken(stateDir);
  const handle = async (req, res, trusted) => {
    if (!trusted && !authorized(req, token)) return reply(res, 401, 'authentication_error', 'Router authentication required.');
    if (req.url === '/health' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      return res.end(JSON.stringify({ ok: true, service: 'unsnooze-accounts', pid: process.pid, ...health() }));
    }
    if (api && req.url.startsWith('/accounts/v1/')) {
      try {
        if (await apiRoute(req, res, { stateDir, selectFn, usageSnapshotFn, readAccountsFn })) return;
      } catch { return reply(res, 500, 'router_error', 'Account host request failed.'); }
      return reply(res, 404, 'not_found', 'Unsupported account route.');
    }
    const route = upstreamRoute(req.url);
    if (!route || !['GET', 'POST', 'PUT', 'DELETE'].includes(req.method)) {
      return reply(res, 404, 'not_found', 'Unsupported provider route.');
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), requestTimeoutMs);
    timeout.unref();
    res.on('close', () => { if (!res.writableFinished) controller.abort(); });
    try {
      let remote;
      try { remote = remoteFn(stateDir); } catch { return reply(res, 502, 'router_error', 'Remote account configuration is invalid.'); }
      if (remote?.providers.includes(route.provider)) {
        try {
          return await forwardRemote(req, res, route, remote, { stateDir, maxBodyBytes,
            signal: controller.signal, requestFn: remoteRequestFn });
        } catch (error) {
          return reply(res, error.code === 'body_size' ? 413 : 502, 'router_error',
            error.code === 'body_size' ? 'Request exceeds router size limit.' : 'Account host unavailable.');
        }
      }
      const body = await readBody(req, maxBodyBytes);
      let payload;
      try { payload = JSON.parse(body.toString('utf8')); } catch { /* binary image body or GET */ }
      const exclude = [];
      let lastFailure = null;
      for (let attempt = 0; attempt < 32; attempt++) {
        const selected = await selectFn(route.provider, { stateDir, exclude, refresh: attempt > 0,
          reason: lastFailure === 'quota_exhausted' ? 'limit' : 'request', model: payload?.model });
        if (!selected.account) {
          const expired = selected.status === 'expired_login' || lastFailure === 'expired_login' || /expired|auth|login/.test(selected.reason || '');
          const quota = selected.status === 'quota_exhausted' || lastFailure === 'quota_exhausted' || /exhaust|limit/.test(selected.reason || '');
          return reply(res, expired ? 401 : quota ? 429 : 503,
            expired ? 'authentication_error' : quota ? 'usage_limit_reached' : 'provider_unavailable',
            expired ? 'Account login expired. Sign in again.' : quota
              ? "You've hit your usage limit. Unsnooze is waiting for verified quota to return."
              : 'Account usage cannot be verified. Retry when the provider is available.', selected.retryAt);
        }
        const account = selected.account;
        let credential;
        try { credential = await credentialFn(route.provider, account); }
        catch (error) {
          lastFailure = error.code === 'network_error' ? 'network_error' : 'expired_login';
          await failureFn(route.provider, account.id, lastFailure, { stateDir });
          exclude.push(account.id);
          continue;
        }
        // Incremental server-side response chains belong to one account. Do not
        // pretend that removing previous_response_id reconstructs a transcript.
        if (!(await claimSessionAccount(route.provider, account.id, req.headers, {
          stateDir, chained: !!payload?.previous_response_id,
        }))) {
          return reply(res, 409, 'session_resume_required',
            'Account changed. Resume this same CLI conversation to resend its full transcript.');
        }
        const upstream = await fetchFn(upstreams[route.provider] + route.path, {
          method: req.method, headers: upstreamHeaders(req.headers, route.provider, credential),
          ...(body.length ? { body } : {}), signal: controller.signal, redirect: 'error',
        });
        try { await usageHeadersFn(route.provider, account.id, upstream.headers, { stateDir }); }
        catch { /* quota telemetry cannot turn accepted work into a retry */ }
        if (upstream.status === 401 || upstream.status === 429) {
          if (upstream.status === 429) {
            const errorBody = await upstream.text();
            if (!isQuotaRejection(route.provider, upstream.headers, errorBody)) {
              return reply(res, 429, 'rate_limit_error', 'Server is temporarily busy. Retry shortly.',
                rateReset(upstream.headers, Date.now()));
            }
          }
          // 401/429 bodies are never returned or logged: OAuth errors can echo a credential.
          if (!upstream.bodyUsed) await upstream.body?.cancel();
          lastFailure = upstream.status === 401 ? 'expired_login' : 'quota_exhausted';
          await failureFn(route.provider, account.id, lastFailure, {
            stateDir, retryAt: rateReset(upstream.headers, Date.now()),
          });
          exclude.push(account.id);
          continue;
        }
        if (upstream.status === BAD_REQUEST_STATUS) {
          // Answer first, so a stalled error body cannot delay the client.
          reply(res, upstream.status, 'provider_error', PROVIDER_FAILED_MESSAGE);
          return await logRefusal(route.provider, upstream, controller.signal);
        }
        if (!upstream.ok) {
          await upstream.body?.cancel();
          return reply(res, upstream.status, upstream.status === 403 ? 'permission_error' : 'provider_error',
            upstream.status === 403 ? 'Provider denied account access.' : PROVIDER_FAILED_MESSAGE);
        }
        const headers = {};
        for (const [key, value] of upstream.headers) {
          if (!HOP_HEADERS.has(key) && key !== 'content-encoding') headers[key] = value;
        }
        res.writeHead(upstream.status, headers);
        if (upstream.body) await pipeline(Readable.fromWeb(upstream.body), res);
        else res.end();
        return;
      }
      reply(res, 503, 'provider_unavailable', 'No available account.');
    } catch (error) {
      reply(res, error.code === 'body_size' ? 413 : 502, 'router_error',
        error.code === 'body_size' ? 'Request exceeds router size limit.' : 'Provider connection unavailable.');
    } finally { clearTimeout(timeout); }
  };
  const servers = [];
  try {
    for (const listener of listeners) {
      const server = http.createServer((req, res) => handle(req, res, listener.trusted === true));
      server.requestTimeout = 60000;
      server.headersTimeout = 15000;
      server.on('upgrade', (_req, socket) => { socket.end('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\n'); });
      const target = listener.fd !== undefined ? { fd: listener.fd }
        : listener.path !== undefined ? { path: listener.path } : { port: listener.port, host: '127.0.0.1' };
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(target, resolve); });
      servers.push(server);
    }
  } catch (error) {
    for (const server of servers) server.close();
    throw error;
  }
  const tcp = servers.map(s => s.address()).find(a => a && typeof a === 'object');
  return { server: servers[0], servers, port: tcp?.port,
    close: () => Promise.all(servers.map(server => new Promise(resolve => {
      server.close(resolve); server.closeAllConnections();
    }))) };
}
