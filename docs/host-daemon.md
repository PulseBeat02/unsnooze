# unsnooze account host

Status: built and tested on branch `host-daemon` (1.20.1-pulse.6), not deployed. Nothing on the server
uses it until the cutover below is run.

## Goal

No real AI-agent login inside any container. The Claude and Codex logins live on the host, encrypted at
rest, inside a hardened service. The devbox keeps working exactly as now (`127.0.0.1:18484`, the same local
router token, the same tmux monitoring and auto-resume), and host root Claude can route through the same
accounts.

## How unsnooze works today (pulse.5)

| Part | Where | What it touches |
|---|---|---|
| `accounts.json` | `~/.unsnooze` | account ids, names, policy, active/pinned, and a *reference* (type + path) per login |
| Claude login | `credentials/claude-*.token` | `claude setup-token` (1 year). Read on every request; unsnooze never refreshes it |
| Codex login | `credentials/codex-*.json` (`managed`) | read on every request; refreshed by `refresh.js` when < 30 s from expiry: writes a `refreshPending` intent, exchanges the refresh token at auth.openai.com, writes the rotated pair atomically. **Only one process may ever refresh it** (refresh tokens rotate) |
| agy login | native `~/.gemini/antigravity-cli/antigravity-oauth-token` | the agy CLI owns and refreshes it. unsnooze reads it for quota and, for multi-account switching, copies it to/from `credentials/agy-*.json` around a launch (`agy.js`). agy traffic is **not** proxied: the CLI talks to Google directly |
| Router | worker process, `127.0.0.1:18484` | `/claude/v1/messages`, `/count_tokens`, `/models`; `/codex/responses`, `/models`, ... and `/health`. Clients authenticate with `router-token` (Claude: `CLAUDE_CODE_OAUTH_TOKEN`; Codex: `env_key UNSNOOZE_ROUTER_TOKEN`). The router swaps in the provider token |
| Supervisor / worker | `account-supervisor.json`, `account-daemon.json`, control lock | detached supervisor restarts the worker; the worker exits on version skew (checked every 15 min) and the supervisor starts the new code |
| Session monitor | legacy `unsnooze daemon`, spawned by the worker | tmux capture/send-keys, leases, `state.json`, resumers. Wakes are gated by `accountResumeGate` -> `selectRoutingAccount` (usage + routing state); `reconcile` every 30 s uses `fetchUsageSnapshot` |
| Conversation handoff | `affinity/`, `resume-requests/<launch>.json` | the router records which account a session uses; a chained request for another account gets 409 and a resume request that the launcher (`runRoutedConversation`) polls |

There is no other CLI-daemon channel: files under `~/.unsnooze` plus HTTP on the router port.

## Design

```
devbox (no provider logins)                          host
--------------------------------                     ------------------------------------------------
claude / codex / Paseo / lab relay                   unsnooze-host.service  (user unsnooze-host)
   | Bearer <local router-token>                       node .../unsnooze.js _host-router
   v                                                   state  /var/lib/unsnooze (accounts.json, usage,
127.0.0.1:18484  unsnooze worker (remote mode)                routing state, affinity; no secrets)
   |  forwards /claude/ /codex/, drops the token       logins /run/unsnooze-host/credentials (RAM)
   |  asks host for usage + selection                         <- /var/lib/unsnooze-vault/*.cred
   v                                                          (systemd-creds, host key)
~/.unsnooze-host/router.sock  ==== Unix socket =====> listener "devbox" (trusted: dir is uid 2000, 0700)
monitor / mux / resumer / reconcile stay here          listener "host" 127.0.0.1:18487 (router token)
                                                          ^
                                                     host root Claude (claude-host-env.sh)
```

### Host side (`_host-router`)

- The same router code with `api: true` and listeners passed by systemd (`FileDescriptorName=devbox|host`).
  No supervisor (systemd restarts it), no session monitor, no reconciliation.
- It refuses to start on a state directory that is itself in remote mode.
- Account API, on both listeners. It never returns a credential, credential path or token:

  | Route | Use |
  |---|---|
  | `GET /health` | `service: unsnooze-accounts-host`, version |
  | `GET /accounts/v1/accounts` | ids, names, enabled, priority, policy, active, pinned |
  | `GET /accounts/v1/usage?refresh=1&probe=1` | the sanitized usage snapshot |
  | `POST /accounts/v1/select` | `{provider, reason, exclude, refresh, minFetchedAt, model}` -> chosen account metadata, reason, retryAt, status (strictly validated) |

- Codex refresh, usage-header capture, quota failover and affinity all happen here, unchanged.
- Account management (add, pin, disable, policy) is done on the host:
  `runuser -u unsnooze-host -- env UNSNOOZE_STATE_DIR=/var/lib/unsnooze /usr/local/bin/node /usr/local/lib/unsnooze-host/app/node_modules/unsnooze/bin/unsnooze.js accounts list`.

### Encryption at rest

- `/var/lib/unsnooze-vault/<name>.cred`: `systemd-creds encrypt --with-key=host` (the key host-secrets uses).
- `ExecStartPre=+unsnooze-host-vault unlock` decrypts into `/run/unsnooze-host/credentials` (tmpfs, owner
  `unsnooze-host`, 0600). A RAM copy already present is kept: after a crash restart it may be newer.
- Every rewrite is re-encrypted at once (`unsnooze-host-vault-save.path` watches the directory: a Codex
  refresh renames a new file into it), plus an hourly timer and `ExecStopPost`. Losing a rotated Codex
  refresh token would mean a new login, hence the immediate save.
- Restore = `/var/lib/unsnooze-vault` + `/var/lib/systemd/credential.secret` (same as host-secrets).

### Devbox side (remote mode)

- `unsnooze accounts remote enable --socket ~/.unsnooze-host/router.sock` checks the host's `/health`,
  keeps the local references once in `accounts.pre-remote.json`, writes `accounts-remote.json`, then
  mirrors the host's account metadata into `accounts.json` with references of type `remote` (path = the
  socket). `readCredential` refuses that type, so no local code can reach for a login.
- The worker keeps `127.0.0.1:18484` and the existing `router-token`. That token is the "dummy": it only
  opens the local forwarder, carries no provider access and is worthless outside the devbox. The env files
  (`claude-rotate.env`, `codex-rotate.env`), Paseo's agents and the lab relay need no change.
- Per request the worker reads `accounts-remote.json`: remote providers are forwarded over the socket with
  the local token removed (the launch header is kept so the host can keep affinity). A host 409
  `session_resume_required` becomes the local resume request, so account switches still resume the same
  conversation. Host down -> 502 to the client.
- `selectRoutingAccount` and `fetchUsageSnapshot` ask the host for remote providers; an unreachable host
  reads as `network_error`, which holds sessions and never wakes one. The worker refreshes the mirror
  before each 30 s reconciliation.
- Removing `accounts-remote.json` switches routing to local on the next request, no restart, but it leaves the
  `remote` references in `accounts.json`. Go back with `unsnooze accounts remote disable`, which restores both.
- Local account commands refuse to change a remote provider.

### Claude, Codex and agy credential files in the devbox

| Agent | After cutover |
|---|---|
| Claude | routed sessions run on `CLAUDE_CODE_OAUTH_TOKEN` = the local router token; `~/.claude/.credentials.json` is not used by them and nothing in unsnooze reads it. Delete it once every live Claude has the env var (check below). A `claude` started without the env would then ask for login instead of silently using a real token |
| Codex | already dummy: `env_key UNSNOOZE_ROUTER_TOKEN`; `~/.codex/auth.json` is already gone |
| agy | **cannot run on dummy credentials.** The agy CLI (Go binary) calls `daily-cloudcode-pa.googleapis.com` itself with its native OAuth token and refreshes it itself; unsnooze has no agy proxy. Phase 1 keeps agy local: its native token stays in the devbox, the host cron `agy models` keeps it fresh, and the devbox measures agy usage itself (agy is never a remote provider). Phase 2 options: an agy endpoint override if Google adds one; or a host HTTPS relay with a devbox-trusted CA that swaps the token (fragile, intercepts TLS; not recommended) |

### Host root Claude

Source `deploy/host/claude-host-env.sh` from the host's claude launcher: `ANTHROPIC_BASE_URL=http://127.0.0.1:18487/claude`,
`CLAUDE_CODE_OAUTH_TOKEN=$(cat /var/lib/unsnooze/router-token)`. Then `/root/.claude/.credentials.json` can go
into the vault (or be deleted). Test in a separate shell first: claude.ai-backed features (connectors such as
Claude Docs, usage display) need the claude.ai login and may not work on a router token.

## Files (`deploy/host/`)

| File | Purpose |
|---|---|
| `unsnooze-host.service` | the service: user `unsnooze-host`, `ProtectSystem=strict`, `ProtectHome`, no capabilities, `@system-service` syscalls, 512 MB. `MemoryDenyWriteExecute` stays off (Node JIT) |
| `unsnooze-host-devbox.socket` | `/srv/data/apps/devbox/home/.unsnooze-host/router.sock`, name `devbox` |
| `unsnooze-host-local.socket` | `127.0.0.1:18487`, name `host` (18486 is taken by agentmemory-root-gemini on this host) |
| `unsnooze-host-vault` | unlock / save / import / export / status (never prints contents) |
| `unsnooze-host-vault-save.{path,service,timer}` | save on change, hourly backstop |
| `sysusers-unsnooze-host.conf` | the system user |
| `install.sh` | installs all of the above from `npm pack` of the checkout into `/usr/local/lib/unsnooze-host/app`; enables nothing |
| `import-from-devbox.sh` | copies the Claude and Codex logins into the vault, writes the host `accounts.json`, copies `affinity/` |
| `claude-host-env.sh` | host root Claude routing |

## Cutover (live sessions keep working)

1. **Install the new version in the devbox** (merge `host-daemon` to `main`, push; the nightly
   `~/bin/unsnooze-update` or a manual run tests and installs it). The worker sees the version change within
   15 min and restarts on the new code: the router on 18484 is down for about a second. Remote mode is off,
   so behaviour is unchanged. Do this in a quiet moment (no live streaming request) or accept one retried
   request.
2. **Install on the host** (anytime): `deploy/host/install.sh`. Nothing enabled.
3. **Import the logins** (anytime, devbox untouched): `deploy/host/import-from-devbox.sh`. It refuses if the
   Codex access token has < 24 h left, so neither side refreshes during the switch.
   Steps 4 and 5 must both finish inside the validity window step 3 checked (24 h by default): after that
   the Codex access token nears expiry and the devbox would refresh it while the host holds a copy. Run
   `date` and note when step 3 ran.
4. **Start the host** (no effect on the devbox yet). First check the time left: `date` against the step 3 time,
   and the access token's remaining validity in the devbox's `credentials/codex-*.json` (`expiresAt`, in ms).
   If less than a few hours remain, do not start the host. Step 3 cannot simply be repeated: it refuses a Codex
   token with less than 24 h left, and the devbox refreshes only within 30 s of expiry, so you cannot force it.
   Let the token run out and let the devbox refresh it on its next Codex request or usage read (this can take
   hours). Check that `expiresAt` in `credentials/codex-*.json` jumped forward, then repeat step 3; until that
   refresh it refuses.
   Also check that the devbox did not refresh the login since the import: the import script appends one line
   per file to `/var/lib/unsnooze-vault/import-stamps`, so take the newest line for each file and compare it
   with the devbox file, for example
   `stat -c '%n %Y %s' /srv/data/apps/devbox/home/.unsnooze/credentials/codex-*.json` against
   `grep codex- /var/lib/unsnooze-vault/import-stamps | tail -n 1`. A refreshed login shows a different
   modification time or size, and then the host's vault copy holds a rotated, spent refresh token even though
   `expiresAt` looks fresh. If they differ, repeat step 3 instead of continuing.
   `systemctl enable --now unsnooze-host-devbox.socket unsnooze-host-local.socket unsnooze-host-vault-save.path unsnooze-host-vault-save.timer`
   then check: `curl -s --unix-socket /srv/data/apps/devbox/home/.unsnooze-host/router.sock http://x/health`,
   `.../accounts/v1/usage?refresh=1` (both accounts `ok`), and one real request with the host token:
   `curl -s -H "authorization: Bearer $(cat /var/lib/unsnooze/router-token)" http://127.0.0.1:18487/claude/v1/models`.
5. **Switch the devbox** (hot, no restart, sessions keep their env):
   `docker exec devbox su - dev -c 'unsnooze accounts remote enable --socket ~/.unsnooze-host/router.sock && unsnooze accounts remote status'`.
   The next request of every live session goes through the host.
6. **Verify** for a while: `unsnooze usage` in the devbox, `journalctl -u unsnooze-host`, a short
   `claude -p` and `codex exec` in the devbox, the sweep still progressing, the Codex file stamp unchanged
   (`stat` vs `/var/lib/unsnooze-vault/import-stamps`: the devbox must not have refreshed after step 3).
7. **Remove the devbox logins** (only after 6): `~/.unsnooze/credentials/claude-*.token`,
   `~/.unsnooze/credentials/codex-*.json`, `~/.claude/.credentials.json` (first check every live claude has
   `CLAUDE_CODE_OAUTH_TOKEN`: `for p in $(pgrep -u dev -x claude); do tr '\0' '\n' </proc/$p/environ | grep -c '^CLAUDE_CODE_OAUTH_TOKEN='; done`).
   Keep `accounts.pre-remote.json` (paths only) for rollback.
8. **Host root Claude** (when the owner is not mid-session): source `claude-host-env.sh` in the host launcher,
   start a new host Claude, then move `/root/.claude/.credentials.json` into the vault or delete it.

## Rollback

Run `unsnooze accounts remote status` in the devbox to pick the case.

### Abandoned after step 4, before step 5

Only if it prints `Remote account mode is off.` (if it says on, even after a step 5 that failed, use the next
case). The devbox never routed through the host, so its own login files are the ones to keep. Do only item 2 of
the list below (stop the host), right away, and export nothing: an export would overwrite the devbox's logins with
the host's older copies. Repeat step 3 before any new attempt. If the window step 3 checked had already passed
when you stopped the host, it may have refreshed the Codex login; if the devbox's login then fails, log in to Codex
again in the devbox.

### After step 5 (before or after step 7)

The host may have refreshed the Codex login since the import, and refresh tokens rotate, so the host stops first
and the devbox gets the newest copy before it routes locally again. Keep this order:

1. Only if step 8 was done, move host root Claude off the host first. Work from a plain shell, not from a host
   Claude session routed through the service: that session fails as soon as the host stops. Stop sourcing
   `claude-host-env.sh` in the host launcher, `unset ANTHROPIC_BASE_URL CLAUDE_CODE_OAUTH_TOKEN` in your shell,
   restart host Claude and log in again with `/login`. Do not restore a saved `.credentials.json` (from the vault
   or a copy): its refresh token may be spent, and two holders of one login can spend each other's.
2. Stop the host, so nothing refreshes any more:
   `systemctl disable --now unsnooze-host-devbox.socket unsnooze-host-local.socket` and
   `systemctl stop unsnooze-host.service`. Confirm that all three are down:
   `systemctl is-active unsnooze-host-devbox.socket unsnooze-host-local.socket unsnooze-host.service`
   must print `inactive` three times.
3. Export the logins over the devbox files: always the Codex file, and the Claude token if step 7 removed it.
   `/usr/local/lib/unsnooze-host/unsnooze-host-vault status` lists the names (nothing is put on PATH, so use the
   full path). For each:
   `/usr/local/lib/unsnooze-host/unsnooze-host-vault export <name> /srv/data/apps/devbox/home/.unsnooze/credentials/<name>`,
   then `chown 2000:2000` and `chmod 600` on it.
4. Copy the affinity records back, so chained Codex sessions keep their account (skip if
   `/var/lib/unsnooze/affinity/` has no `.json` files). This must come before item 5: local routing refuses a
   chained request with no record, and rejects a record the devbox user does not own.
   `install -d -o 2000 -g 2000 -m 700 /srv/data/apps/devbox/home/.unsnooze/affinity` and then
   `install -o 2000 -g 2000 -m 600 /var/lib/unsnooze/affinity/*.json /srv/data/apps/devbox/home/.unsnooze/affinity/`
5. `unsnooze accounts remote disable` in the devbox. It restores the local references from
   `accounts.pre-remote.json` and removes `accounts-remote.json`; routing is local on the next request.
   Do not delete `accounts-remote.json` by hand: that switches routing back but leaves the `remote` references
   in `accounts.json`, which no local code can read a login from.

## Risks

- **Two Codex refreshers** = a revoked login. Avoided by the 24 h check in step 3, the switch in step 5 (both
  inside that 24 h window) and stopping the host before any rollback. Never run the host and a local-mode devbox on the same Codex login.
- Host down = every devbox agent gets 502 / sessions are held (systemd `Restart=always`; the socket stays
  bound while the service restarts, so requests queue instead of failing).
- Step 1 restarts the devbox router once (about a second); a streaming request at that moment fails and is
  retried by the client.
- The devbox can still spend quota through the socket (as today through 18484); it cannot read a login.
- The lab relay keeps using the devbox router token and port: unchanged, and it still never sees a login.
- agy stays a secret in the devbox until a Phase 2 exists.
- Host root Claude on a router token may lose claude.ai-only features; test before switching.

## Tests

`test/account-remote.test.js`: trusted socket vs token listener, API without credentials, input validation,
forwarding (local token checked and dropped, provider token only on the host, launch header not sent
upstream), forwarding stops when `accounts-remote.json` is removed (the supported way back is
`accounts remote disable`, which the enable/disable round trip covers), 409 -> local resume request, host outage (502, held
selection, `network_error` usage), enable/disable round trip with agy kept local, CLI guards, systemd fd
parsing, and the real `_host-router` lifecycle.
