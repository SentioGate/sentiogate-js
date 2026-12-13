# Changelog: @sentiogate/sdk

> Renamed from `@hushamdev/ai-auto-router-sdk`.

## 1.7.0 (2026-12-13)

Fixed:
- Errors sent inside a stream (`data: {"error": ...}`, for example `stream_watchdog`) now throw `RouterClientError` from `streamChat()` (status 502 unless the error gives one), instead of looking like a normal end of the stream.
- Non-2xx responses from `listModels`, `getBenchmarks`, `getSessionHandoff`, `compactSession`, custom-provider, cache, capacity, license and `reportOutcome` calls now carry `statusCode`, `code`, `type` and `retryAfter` (previously only a message).
- A 2xx body that is not JSON raises `RouterClientError` instead of a raw `SyntaxError`.
- `streamChat()` has an idle timeout per read: no bytes for `timeout` ms raises `RouterClientError` (the total stream length is not limited).
- `chat()` and `streamChat()` accept a `signal` option. A timeout is reported as "timed out after N ms" (it was "This operation was aborted").
- `baseUrl` drops one trailing `/v1`, so `https://api.sentiogate.dev/v1` no longer calls `/v1/v1/...`.
- CLI `configure claude|opencode|aider` stops with an error when no API key is set (it used to write the literal `${SENTIOGATE_API_KEY}`). Nothing is written in that case.
- CLI `configure` stops with an error, and leaves the file untouched, when an existing Claude Code or OpenCode config is not valid JSON (it used to replace the whole file).
- CLI `configure` saves the previous file as `<file>.bak` (mode 0600) before replacing it.
- CLI `configure codex` writes the top-level `model` when `--model` is given (and a default when there is none); an existing model is kept only when `--model` is not given. `run codex` passes `-m <model>` when `--model` is given or `config.toml` has no top-level `model`, and sets the `--api-key-env` variable.
- CLI writes config files with mode 0600 also when the file already existed.
- CLI `--dry-run` shows a redacted key, and the Goose and Gemini snippets reference `$SENTIOGATE_API_KEY` instead of printing the key.
- CLI `run` exits with 128 + signal number when the agent is killed by a signal (it used to exit 0).
- CLI host-only base URLs (no path) get `/v1` added, as the SDK default does.
- CLI `doctor` makes an authenticated call (`/auth/me`) with `--api-key` or the env var, and fails for a rejected key.
- CLI `configure codex` updates the four `[model_providers.sentiogate]` keys in place (other keys are kept) and matches the section header only at the start of a line.
- `require('@sentiogate/sdk')` (CommonJS) is supported on Node 20.19+ and 22.12+ only; `package.json` now declares `engines.node ^20.19.0 || >=22.12.0`. The CI matrix no longer tests Node 18.
- TypeScript: `content` may be `null` or multimodal parts, messages may carry `tool_calls`; CommonJS TypeScript users get `index.d.cts`.
- Doc comments for `reportOutcome` and `compactSession` describe what the gateway now does.
- Publishing runs only for `v*` tags, with `npm publish --provenance`.

## 1.6.1 (2026-12-11)

Fixed:
- Omit `cache` from chat/stream request payloads when the caller does not specify it (preserving server-side prompt/semantic caching defaults).
- Write `model_provider = "sentiogate"` at the top level of `~/.codex/config.toml` before section headers in `sentiogate configure codex`.

## 1.6.0 (2026-12-09)

Added (backwards compatible):
- `selfHeal` option on `chat()` and `streamChat()` (`true`, `'escalate'`, `false`, or config object) setting the `X-SentioGate-Self-Heal` header and `self_heal` payload field.

## 1.5.0 (2026-12-02)

Added (backwards compatible):
- `sentiogate gain` CLI command to display the `/v1/analytics/roi` FinOps savings dashboard (supports `--json`).
- `sentiogate init` alias for `sentiogate configure`.
- `kilocode` and `windsurf` configuration targets in `sentiogate configure`.

## 1.4.0 (2026-11-29)

Added (backwards compatible):
- One-command `sentiogate` CLI binary (`bin/sentiogate.js`, `src/cli.js`):
  - `sentiogate run <claude|codex|opencode|aider|goose|gemini>` — launches coding agents with SentioGate env vars injected ephemerally (`--model`, `--base-url`, `--api-key-env`, `--dry-run`, `-- <args...>`).
  - `sentiogate configure <tool>` — safely merges SentioGate configuration into Claude Code, Codex CLI, OpenCode, and Aider config files (`0600` permissions), or prints setup snippets for Cline and Cursor.
  - `sentiogate doctor` — verifies API key configuration and `/health` connectivity.

## 1.3.0 (2026-11-03)

Breaking:
- Removed `getClusterHealth()` and `broadcastClusterBreaker()` and the `ClusterBreakerParams` type. Cluster
  coordination is not part of the hosted gateway (these always answered `accepted: false`).
- Removed `getEdgeStatus()` and `verifyTurnstile()`. They served the SentioGate web app's sign-in page, not API users.
- `clearCache()` no longer takes a `userId`; it always flushes the signed-in account's own cache (the server already
  ignored the parameter).

Changed:
- `User-Agent` is now `sentiogate-js/<version> (+https://sentiogate.app)`.
- Docs: Quickstart now uses the real `chat()` / `streamChat()` methods, `model: "auto"` and `route_preference`
  (the `auto:fastest` / `auto:cost-efficient` / `auto:reliable` aliases shown before never existed). Removed
  unverified latency and uptime claims.

## 1.2.0 (2026-10-20)

Added (backwards compatible):
- `RouterClientError` now carries `code`, `type`, `retryAfter` and a `retryable` getter, parsed from the JSON
  error body and the `Retry-After` header (seconds or HTTP-date). Messages include the server's error text.
- Opt-in retries: `new AutoRouter({ maxRetries, maxRetryWaitMs })`. Default `maxRetries: 0` (unchanged
  behaviour). Retries only 429 `upstream_rate_limited` / `rate_limited` / `upstream_circuit_open` that carry a
  Retry-After, waits at least 1 s, and never waits longer than `maxRetryWaitMs` (default 60 s), so long
  Retry-After waits surface immediately instead of blocking.
- `streamChat()` async generator for SSE, with the same structured errors.
- `parseRetryAfter`, `VERSION`, `USER_AGENT`, `RETRYABLE_CODES` exports; `RouterErrorCode` type.
- A `User-Agent` header from Node / server runtimes (not set in browsers); named after the old package at the time.

Changed:
- Default `timeout` raised from 30 s to 130 s (`DEFAULT_TIMEOUT_MS`), so long-running requests no longer time out
  on the client.
- Apache-2.0 `LICENSE` now ships in the package (it was listed in `files` but missing).

Fixed:
- `chat({ allowQueue: true })` (declared in the typings) now sends `X-SentioGate-Allow-Queue`.
- `enqueueBatch` / `pollBatch` errors now include `statusCode` and `code` (e.g. 403
  `community_pool_disabled_with_byok`, 429 `batch_pending_limit`).

Docs: free community pool (BYOK exclusivity, Retry-After behaviour).

## 1.1.0

- Batch helpers (`enqueueBatch`, `pollBatch`); default base URL `https://api.sentiogate.dev`.
