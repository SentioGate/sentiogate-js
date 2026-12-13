/**
 * SentioGate JavaScript / TypeScript Client SDK (@sentiogate/sdk).
 *
 * Direct, lightweight client that brings your own keys to the SentioGate gateway.
 */

export const VERSION = '1.7.0';
/** Sent from Node / server runtimes only (browsers control their own User-Agent). */
export const USER_AGENT = `sentiogate-js/${VERSION} (+https://sentiogate.app)`;
/** 429 codes worth retrying after Retry-After; quota codes (community_pool_exhausted, monthly_request_limit) are not. */
export const RETRYABLE_CODES = Object.freeze(['upstream_rate_limited', 'rate_limited', 'upstream_circuit_open']);
const IS_BROWSER = typeof window !== 'undefined' && typeof window.document !== 'undefined';

/** Retry-After header -> seconds (delta-seconds or HTTP-date), or null when absent / unparseable. */
export function parseRetryAfter(value, now = Date.now()) {
  if (value == null || String(value).trim() === '') return null;
  const v = String(value).trim();
  if (/^\d+(\.\d+)?$/.test(v)) return Number(v);
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.max(0, (t - now) / 1000) : null;
}

export class RouterClientError extends Error {
  /**
   * @param {string} message
   * @param {number|null} [statusCode]
   * @param {any} [responseBody]
   * @param {{code?: string|null, type?: string|null, retryAfter?: number|null}} [extra]
   */
  constructor(message, statusCode = null, responseBody = null, extra = {}) {
    super(message);
    this.name = 'RouterClientError';
    this.statusCode = statusCode;
    this.responseBody = responseBody;
    this.code = extra.code ?? null;
    this.type = extra.type ?? null;
    this.retryAfter = extra.retryAfter ?? null;
  }

  /** True for a 429 the server asked us to retry later (Retry-After present, transient code). */
  get retryable() {
    return this.statusCode === 429 && this.retryAfter != null && RETRYABLE_CODES.includes(this.code);
  }
}

/** Response -> body already read under the headers timeout (see _fetchHeaders). */
const bodyTexts = new WeakMap();
const readText = async (res) => (bodyTexts.has(res) ? bodyTexts.get(res) : res.text());

/** Builds a RouterClientError from a non-2xx response (status, code, type and Retry-After are kept). */
async function errorFrom(res, label) {
  let body;
  const text = await readText(res).catch(() => '');
  try { body = JSON.parse(text); } catch { body = text; }
  const err = body && typeof body === 'object' && body.error && typeof body.error === 'object' ? body.error : {};
  const serverMsg = typeof err.message === 'string' ? err.message : (body && typeof body.detail === 'string' ? body.detail : null);
  const statusText = res.statusText ? ` ${res.statusText}` : '';
  return new RouterClientError(
    `${label} failed: HTTP ${res.status}${statusText}${serverMsg ? ` - ${serverMsg}` : ''}`,
    res.status,
    body,
    { code: err.code ?? null, type: err.type ?? null, retryAfter: parseRetryAfter(res.headers.get('retry-after')) },
  );
}

/** Response -> maps a body-read failure to RouterClientError (caller abort, timeout, network). Set by _fetch. */
const bodyErrors = new WeakMap();

const isEventStream = (res) =>
  res.ok && res.status !== 202 && (res.headers.get('content-type') || '').includes('text/event-stream') && !!res.body;

/** Reads a 2xx body as JSON. A body that is not JSON raises RouterClientError, not a raw SyntaxError. */
async function readJson(res, label) {
  let text;
  try {
    text = await readText(res);
  } catch (e) {
    throw bodyErrors.get(res)?.(e) ?? e;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new RouterClientError(`${label} failed: the response body is not JSON (HTTP ${res.status})`, res.status, text);
  }
}

/** One SSE `data:` payload -> object. Returns undefined for keep-alives or partial JSON. Throws on an in-stream error. */
function parseStreamData(data) {
  let obj;
  try { obj = JSON.parse(data); } catch { return undefined; }
  if (obj && typeof obj === 'object' && !Array.isArray(obj) && obj.error && typeof obj.error === 'object' && !('choices' in obj)) {
    // The gateway reports failures after the first byte as {"error": {...}} followed by [DONE] (e.g. stream_watchdog).
    const err = obj.error;
    const status = [err.status, err.statusCode].find((v) => Number.isInteger(v)) ?? 502;
    const message = typeof err.message === 'string' && err.message ? err.message : 'stream error';
    throw new RouterClientError(`Router stream error: ${message}`, status, obj, {
      code: err.code ?? null,
      type: err.type ?? null,
    });
  }
  return obj;
}

/** Hosted SentioGate API. The client appends /v1/... itself, so this is host-only. */
export const DEFAULT_BASE_URL = 'https://api.sentiogate.dev';
/** Default request timeout (130 s), generous enough for long-running requests. */
export const DEFAULT_TIMEOUT_MS = 130000;

/**
 * Validates and normalizes client baseUrl to ensure safe protocol scheme.
 * One trailing /v1 is removed, because the client adds /v1/... itself.
 */
export function validateBaseUrl(url) {
  const target = String(url || DEFAULT_BASE_URL).trim();
  let parsed;
  try {
    parsed = new URL(target);
  } catch (err) {
    throw new TypeError(`Invalid baseUrl "${target}": ${err.message}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TypeError(`Invalid baseUrl protocol "${parsed.protocol}". Only "http:" and "https:" are allowed.`);
  }
  return target.replace(/\/+$/, '').replace(/\/v1$/i, '');
}

export class AutoRouter {
  /**
   * @param {Object} options
   * @param {string} [options.baseUrl='https://api.sentiogate.dev'] Host only (a trailing /v1 is removed); use e.g. 'http://localhost:8000' for a self-hosted router.
   * @param {string} [options.apiKey]
   * @param {number} [options.timeout=130000] Milliseconds. Leaves room for long-running requests.
   * @param {number} [options.maxRetries=0] Opt-in: retry transient 429s after the server's Retry-After.
   * @param {number} [options.maxRetryWaitMs=60000] Never wait longer than this (the server may ask you to wait via Retry-After).
   * @param {string} [options.userAgent] Node / server runtimes only.
   */
  constructor(options = {}) {
    this.baseUrl = validateBaseUrl(options.baseUrl);
    this.apiKey = options.apiKey || null;
    this.timeout = options.timeout || DEFAULT_TIMEOUT_MS;
    this.maxRetries = Math.max(0, Math.floor(Number(options.maxRetries) || 0));
    this.maxRetryWaitMs = options.maxRetryWaitMs ?? 60000;
    this.userAgent = options.userAgent || USER_AGENT;
    this._sleep = (ms, signal) => new Promise((resolve) => {
      const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
      const timer = setTimeout(done, ms);
      signal?.addEventListener('abort', done, { once: true });
      if (signal?.aborted) done();
    });
  }

  _headers(custom = {}) {
    const headers = {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      ...(IS_BROWSER ? {} : { 'User-Agent': this.userAgent }),
      ...custom,
    };
    if (this.apiKey) {
      headers['Authorization'] = `Bearer ${this.apiKey}`;
    }
    return headers;
  }

  /** Maps a fetch failure to RouterClientError: caller abort, our timeout, or another network error. */
  _transportError(e, callerSignal) {
    if (e instanceof RouterClientError) return e;
    if (callerSignal?.aborted) return new RouterClientError('Router request failed: aborted by the caller');
    if (e?.name === 'TimeoutError') return new RouterClientError(`Router request failed: timed out after ${this.timeout}ms`);
    return new RouterClientError(`Router request failed: ${e?.message || String(e)}`);
  }

  /** fetch with this.timeout covering the whole request (headers and body); an optional caller signal can also abort it. */
  async _fetch(url, init = {}) {
    const { signal: callerSignal, ...rest } = init;
    const timeout = AbortSignal.timeout(this.timeout);
    try {
      const res = await fetch(url, { ...rest, signal: callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout });
      bodyErrors.set(res, (e) => this._transportError(e, callerSignal));
      return res;
    } catch (e) {
      throw this._transportError(e, callerSignal);
    }
  }

  /**
   * Headers phase of a stream request. For an SSE body the timeout stops once the headers arrive, so a long stream
   * is not cut off; each read has its own idle timeout. Any other body is read here, within the timeout.
   */
  async _fetchHeaders(url, init, callerSignal) {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new DOMException(`timed out after ${this.timeout}ms`, 'TimeoutError')),
      this.timeout,
    );
    try {
      const res = await fetch(url, {
        ...init,
        signal: callerSignal ? AbortSignal.any([callerSignal, controller.signal]) : controller.signal,
      });
      if (!isEventStream(res)) bodyTexts.set(res, await res.text());
      return res;
    } catch (e) {
      throw this._transportError(e, callerSignal);
    } finally {
      clearTimeout(timer);
    }
  }

  /** One stream read; fails with RouterClientError when no bytes arrive for this.timeout ms. */
  async _readWithIdleTimeout(reader, callerSignal) {
    let timer;
    const idle = new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new RouterClientError(`Router stream failed: no data for ${this.timeout}ms`)),
        this.timeout,
      );
    });
    try {
      return await Promise.race([reader.read(), idle]);
    } catch (e) {
      throw this._transportError(e, callerSignal);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Wait the server's Retry-After before another attempt, or return false (never a hot loop: >= 1 s). */
  async _shouldRetry(err, attempt, signal) {
    if (!(err instanceof RouterClientError) || !err.retryable || attempt >= this.maxRetries) return false;
    const waitMs = Math.max(1000, err.retryAfter * 1000);
    if (err.retryAfter * 1000 > this.maxRetryWaitMs) return false;
    await this._sleep(waitMs, signal);
    if (signal?.aborted) throw this._transportError(null, signal);
    return true;
  }

  _chatRequest({ messages, model, providerKeys, userId, difficulty, mode, constraints, plugins, routerMetadata, tier,
    hedgingMode, hedgeDelayMs, cache, cacheBypass, allowQueue, maxCostUsd, maxLatencyMs, strictCost, toolSearch, selfHeal, extraBody, stream }) {
    const payload = {
      model,
      messages,
      user_id: userId,
      provider_keys: providerKeys,
      tier,
      // Sent only when the caller sets it. The server treats an explicit false as an opt-out of caching.
      ...(cache !== undefined ? { cache } : {}),
      ...(stream ? { stream: true } : {}),
      ...(maxCostUsd !== undefined ? { max_cost_usd: maxCostUsd } : {}),
      ...(maxLatencyMs !== undefined ? { max_latency_ms: maxLatencyMs } : {}),
      ...(strictCost !== undefined ? { strict_cost: strictCost } : {}),
      ...(toolSearch !== undefined ? { tool_search: toolSearch } : {}),
      ...extraBody,
    };
    // Deprecated no-op: the gateway ignores hedging_mode / hedge_delay_ms (providers are tried one at a time with
    // fallback). Still forwarded so existing callers keep working; do not rely on it.
    if (hedgingMode !== undefined) payload.hedging_mode = hedgingMode;
    if (hedgeDelayMs !== undefined) payload.hedge_delay_ms = hedgeDelayMs;
    if (difficulty !== undefined) payload.difficulty = difficulty;
    if (mode !== undefined) {
      payload.mode = mode; // legacy field, ignored by current gateway
      if (payload.route_preference === undefined) payload.route_preference = mode;
    }
    if (constraints !== undefined) payload.constraints = constraints;
    if (plugins !== undefined) payload.plugins = plugins;
    if (routerMetadata) payload.router_metadata = true;
    const extraHeaders = {};
    if (routerMetadata) extraHeaders['X-SentioGate-Metadata'] = 'enabled';
    if (cacheBypass) extraHeaders['X-SentioGate-Cache'] = 'bypass';
    if (allowQueue || extraBody?.allowQueue || extraBody?.allow_queue) extraHeaders['X-SentioGate-Allow-Queue'] = 'true';
    if (selfHeal !== undefined) {
      if (selfHeal === true) extraHeaders['X-SentioGate-Self-Heal'] = 'on';
      else if (selfHeal === 'escalate') extraHeaders['X-SentioGate-Self-Heal'] = 'escalate';
      else if (selfHeal === false) extraHeaders['X-SentioGate-Self-Heal'] = 'off';
      else if (typeof selfHeal === 'object' && selfHeal !== null) {
        payload.self_heal = selfHeal;
        if (selfHeal.enabled !== false) extraHeaders['X-SentioGate-Self-Heal'] = selfHeal.escalate ? 'escalate' : 'on';
      }
    }
    if (stream) extraHeaders['Accept'] = 'text/event-stream';
    return { body: JSON.stringify(payload), headers: this._headers(extraHeaders) };
  }

  /**
   * Route a chat completion request.
   *
   * @param {Object} params
   * @param {Array<{role: string, content: string}>} params.messages
   * @param {string} [params.model='auto']
   * @param {Record<string, string>} [params.providerKeys]
   * @param {string} [params.userId='default_user']
   * @param {number} [params.difficulty]
   * @param {string} [params.mode]
   * @param {Object} [params.constraints]
   * @param {Array<Object>} [params.plugins]
   * @param {boolean} [params.routerMetadata=true]
   * @param {string} [params.tier='free']
   * @param {string} [params.hedgingMode] Deprecated: ignored by the gateway (no hedged racing).
   * @param {number} [params.hedgeDelayMs] Deprecated: ignored by the gateway.
   * @param {boolean} [params.allowQueue]
   * @param {Object} [params.extraBody]
   * @param {AbortSignal} [params.signal] Aborts the request (rejects with RouterClientError).
   * @returns {Promise<Object>}
   */
  async chat({
    messages,
    model = 'auto',
    providerKeys = {},
    userId = 'default_user',
    difficulty,
    mode,
    constraints,
    plugins,
    routerMetadata = true,
    tier = 'free',
    hedgingMode,
    hedgeDelayMs,
    cache,
    cacheBypass = false,
    allowQueue = false,
    maxCostUsd,
    maxLatencyMs,
    strictCost,
    toolSearch,
    selfHeal,
    extraBody = {},
    signal,
  }) {
    const url = `${this.baseUrl}/v1/chat/completions`;
    const { body, headers } = this._chatRequest({ messages, model, providerKeys, userId, difficulty, mode, constraints,
      plugins, routerMetadata, tier, hedgingMode, hedgeDelayMs, cache, cacheBypass, allowQueue, maxCostUsd, maxLatencyMs, strictCost, toolSearch, selfHeal, extraBody, stream: false });

    for (let attempt = 0; ; attempt++) {
      const res = await this._fetch(url, { method: 'POST', headers, body, signal });
      if (res.ok) return await readJson(res, 'Router chat');
      const err = await errorFrom(res, 'Router chat');
      if (!(await this._shouldRetry(err, attempt, signal))) throw err;
    }
  }

  /**
   * Stream chat completion chunks (SSE). Errors (429 upstream_rate_limited with Retry-After, 403
   * community_pool_disabled_with_byok, ...) arrive as an HTTP status before the first chunk and throw
   * RouterClientError with code / retryAfter; maxRetries applies only before any chunk is yielded.
   * An error that the gateway sends inside the stream ({"error": ...}, e.g. stream_watchdog) also throws
   * RouterClientError, after the chunks before it. The timeout covers the time to the response headers;
   * after that, no bytes for `timeout` ms also throws.
   *
   * @param {Object} params Same as chat().
   * @returns {AsyncGenerator<Object>}
   */
  async *streamChat({
    messages, model = 'auto', providerKeys = {}, userId = 'default_user', difficulty, mode, constraints, plugins,
    routerMetadata = false, tier = 'free', hedgingMode, hedgeDelayMs, cache, cacheBypass = false,
    allowQueue = false, maxCostUsd, maxLatencyMs, strictCost, toolSearch, selfHeal, extraBody = {}, signal,
  }) {
    const url = `${this.baseUrl}/v1/chat/completions`;
    const { body, headers } = this._chatRequest({ messages, model, providerKeys, userId, difficulty, mode, constraints,
      plugins, routerMetadata, tier, hedgingMode, hedgeDelayMs, cache, cacheBypass, allowQueue, maxCostUsd, maxLatencyMs, strictCost, toolSearch, selfHeal, extraBody, stream: true });
    let res;
    for (let attempt = 0; ; attempt++) {
      res = await this._fetchHeaders(url, { method: 'POST', headers, body }, signal);
      if (res.ok) break;
      const err = await errorFrom(res, 'Router stream');
      if (!(await this._shouldRetry(err, attempt, signal))) throw err;
    }
    if (!isEventStream(res)) {
      yield await readJson(res, 'Router stream'); // queued (202) or a non-stream answer (e.g. a cache hit)
      return;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    try {
      for (;;) {
        const { value, done } = await this._readWithIdleTimeout(reader, signal);
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (data === '[DONE]') return;
          const event = parseStreamData(data);
          if (event !== undefined) yield event;
        }
      }
      const tail = buf.trim();
      if (tail.startsWith('data:')) {
        const data = tail.slice(5).trim();
        if (data && data !== '[DONE]') {
          const event = parseStreamData(data);
          if (event !== undefined) yield event;
        }
      }
    } finally {
      reader.cancel().catch(() => {});
    }
  }

  /**
   * Enqueue an asynchronous batch inference item.
   *
   * @param {Object} params
   * @param {Array<{role: string, content: string}>} [params.messages]
   * @param {string} [params.itemText]
   * @param {string} [params.model='sentiogate-community']
   * @returns {Promise<{job_id: string, status: string, poll_url: string}>}
   */
  async enqueueBatch({ messages, itemText, model = 'sentiogate-community', extra = {} }) {
    const url = `${this.baseUrl}/v1/batch/enqueue`;
    const payload = {
      model,
      ...(messages ? { messages } : {}),
      ...(itemText ? { item_text: itemText } : {}),
      ...extra,
    };
    const res = await this._fetch(url, {
      method: 'POST',
      headers: this._headers(),
      body: JSON.stringify(payload),
    });
    if (!res.ok && res.status !== 202) {
      const err = await errorFrom(res, 'Enqueue batch');
      err.message = `Enqueue batch failed (${res.status}): ${typeof err.responseBody === 'string' ? err.responseBody : JSON.stringify(err.responseBody)}`;
      throw err;
    }
    return await readJson(res, 'Enqueue batch');
  }

  /**
   * Poll status of an enqueued batch job.
   *
   * @param {string} jobId
   * @returns {Promise<{job_id: string, status: string, response: any, error: string}>}
   */
  async pollBatch(jobId) {
    const cleanId = String(jobId || '').replace(/^\/api\/batch\/poll\//, '').replace(/^\/v1\/batch\/poll\//, '');
    const url = `${this.baseUrl}/v1/batch/poll/${encodeURIComponent(cleanId)}`;
    const res = await this._fetch(url, {
      method: 'GET',
      headers: this._headers(),
    });
    if (!res.ok) {
      const err = await errorFrom(res, 'Poll batch');
      err.message = `Poll batch failed (${res.status}): ${typeof err.responseBody === 'string' ? err.responseBody : JSON.stringify(err.responseBody)}`;
      throw err;
    }
    return await readJson(res, 'Poll batch');
  }

  /**
   * Report the outcome of a previous request. Requires `model` (or legacy `provider`) plus boolean `success`
   * (or numeric `score`, or legacy `signals`). The gateway records it and answers `accepted: true, recorded: true`;
   * a duplicate report for the same request is an HTTP 409 (RouterClientError).
   *
   * @param {Object} params
   * @param {string} params.requestId
   * @param {Record<string, boolean>} params.signals
   * @param {string} [params.provider]
   * @param {string} [params.taskClass]
   * @returns {Promise<Object>}
   */
  async reportOutcome({ requestId, signals, provider, taskClass, model, success, score, latencyMs }) {
    const url = `${this.baseUrl}/v1/outcomes`;
    let ok = success;
    if (ok === undefined && signals && typeof signals === 'object') {
      const vals = Object.values(signals);
      if (vals.length) ok = vals.every(Boolean);
    }
    const body = {
      request_id: requestId,
      model: model ?? provider,
      task_class: taskClass,
      ...(typeof ok === 'boolean' ? { success: ok } : {}),
      ...(typeof score === 'number' ? { score } : {}),
      ...(latencyMs !== undefined ? { latency_ms: latencyMs } : {}),
      ...(signals ? { signals } : {}),
      ...(provider ? { provider } : {}),
    };
    const res = await this._fetch(url, { method: 'POST', headers: this._headers(), body: JSON.stringify(body) });
    if (!res.ok) throw await errorFrom(res, 'Outcome report');
    return await readJson(res, 'Outcome report');
  }

  /**
   * List registered models.
   * @returns {Promise<Array<Object>>}
   */
  async listModels() {
    const url = `${this.baseUrl}/v1/models`;
    const res = await this._fetch(url, { method: 'GET', headers: this._headers() });
    if (!res.ok) throw await errorFrom(res, 'List models');
    const data = await readJson(res, 'List models');
    return data.data || [];
  }

  /**
   * Fetch public benchmark dataset.
   * @returns {Promise<Array<Object>>}
   */
  async getBenchmarks() {
    const url = `${this.baseUrl}/v1/benchmarks`;
    const res = await this._fetch(url, { method: 'GET', headers: this._headers() });
    if (!res.ok) throw await errorFrom(res, 'Get benchmarks');
    const data = await readJson(res, 'Get benchmarks');
    return data.benchmarks || [];
  }

  /**
   * Fetch active session handoff summary and state.
   * @param {string} sessionId
   * @returns {Promise<Object>}
   */
  async getSessionHandoff(sessionId) {
    const url = `${this.baseUrl}/v1/sessions/${encodeURIComponent(sessionId)}/handoff`;
    const res = await this._fetch(url, { method: 'GET', headers: this._headers() });
    if (!res.ok) throw await errorFrom(res, 'Get session handoff');
    return await readJson(res, 'Get session handoff');
  }

  /**
   * Compact a session. The gateway compacts the messages and stores an encrypted handoff for the session;
   * read it back with getSessionHandoff().
   * @param {Object} params
   * @param {string} params.sessionId
   * @param {Array<Object>} params.messages
   * @param {string} [params.userId='default_user']
   * @returns {Promise<Object>}
   */
  async compactSession({ sessionId, messages, userId = 'default_user' }) {
    const url = `${this.baseUrl}/v1/sessions/${encodeURIComponent(sessionId)}/compact`;
    const res = await this._fetch(url, {
      method: 'POST',
      headers: this._headers(),
      body: JSON.stringify({ messages, user_id: userId }),
    });
    if (!res.ok) throw await errorFrom(res, 'Compact session');
    return await readJson(res, 'Compact session');
  }

  /**
   * List registered custom OpenAI-compatible providers.
   * @param {string} [userId='default_user']
   * @returns {Promise<Array<Object>>}
   */
  async listCustomProviders(userId = 'default_user') {
    const url = `${this.baseUrl}/v1/custom-providers?user_id=${encodeURIComponent(userId)}`;
    const res = await this._fetch(url, { method: 'GET', headers: this._headers() });
    if (!res.ok) throw await errorFrom(res, 'List custom providers');
    const data = await readJson(res, 'List custom providers');
    return data.data || [];
  }

  /**
   * Register or update a custom OpenAI-compatible provider.
   * @param {Object} params
   * @returns {Promise<Object>}
   */
  async registerCustomProvider(params) {
    const url = `${this.baseUrl}/v1/custom-providers`;
    const res = await this._fetch(url, {
      method: 'POST',
      headers: this._headers(),
      body: JSON.stringify(params),
    });
    if (!res.ok) throw await errorFrom(res, 'Register custom provider');
    return await readJson(res, 'Register custom provider');
  }

  /**
   * Delete a custom provider.
   * @param {string} providerId
   * @param {string} [userId='default_user']
   * @returns {Promise<Object>}
   */
  async deleteCustomProvider(providerId, userId = 'default_user') {
    const url = `${this.baseUrl}/v1/custom-providers/${encodeURIComponent(providerId)}?user_id=${encodeURIComponent(userId)}`;
    const res = await this._fetch(url, { method: 'DELETE', headers: this._headers() });
    if (!res.ok) throw await errorFrom(res, 'Delete custom provider');
    return await readJson(res, 'Delete custom provider');
  }

  /**
   * Fetch cache statistics for your account.
   * @returns {Promise<Object>}
   */
  async getCacheStats() {
    const url = `${this.baseUrl}/v1/cache/stats`;
    const res = await this._fetch(url, { method: 'GET', headers: this._headers() });
    if (!res.ok) throw await errorFrom(res, 'Fetch cache stats');
    return await readJson(res, 'Fetch cache stats');
  }

  /**
   * Flush your own cached responses (the signed-in account's cache).
   * @returns {Promise<Object>}
   */
  async clearCache() {
    const url = `${this.baseUrl}/v1/cache`;
    const res = await this._fetch(url, { method: 'DELETE', headers: this._headers() });
    if (!res.ok) throw await errorFrom(res, 'Clear cache');
    return await readJson(res, 'Clear cache');
  }

  /**
   * Fetch dynamic community capacity pool status.
   * @returns {Promise<Object>}
   */
  async getCapacityPool() {
    const url = `${this.baseUrl}/v1/capacity`;
    const res = await this._fetch(url, { method: 'GET', headers: this._headers() });
    if (!res.ok) throw await errorFrom(res, 'Fetch capacity pool');
    return await readJson(res, 'Fetch capacity pool');
  }

  /**
   * Redeem a license code for the signed-in account.
   * @param {Object} params
   * @param {string} params.code
   * @param {string} [params.userId='default_user']
   * @returns {Promise<Object>}
   */
  async redeemLicense({ code, userId = 'default_user' }) {
    const url = `${this.baseUrl}/v1/licenses/redeem`;
    const res = await this._fetch(url, {
      method: 'POST',
      headers: this._headers(),
      body: JSON.stringify({ code, user_id: userId }),
    });
    if (!res.ok) throw await errorFrom(res, 'Redeem license');
    return await readJson(res, 'Redeem license');
  }

  /**
   * Fetch user active redeemed license voucher.
   * @param {string} [userId] Defaults to the signed-in user.
   * @returns {Promise<Object>}
   */
  async getUserLicense(userId) {
    if (!userId) {
      // The server only allows the caller's own id; resolve it from /v1/auth/me.
      const meRes = await this._fetch(`${this.baseUrl}/v1/auth/me`, { method: 'GET', headers: this._headers() });
      if (!meRes.ok) throw await errorFrom(meRes, 'Fetch user license');
      const me = await readJson(meRes, 'Fetch user license');
      userId = me?.user?.id;
      if (!userId) throw new RouterClientError('Fetch user license failed: could not resolve current user id');
    }
    const url = `${this.baseUrl}/v1/licenses/user/${encodeURIComponent(userId)}`;
    const res = await this._fetch(url, { method: 'GET', headers: this._headers() });
    if (!res.ok) throw await errorFrom(res, 'Fetch user license');
    return await readJson(res, 'Fetch user license');
  }
}

export default AutoRouter;
