// SDK 1.2.0: User-Agent, structured errors, Retry-After, bounded opt-in retries, streaming (Oct 20, 2026).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { AutoRouter, RouterClientError, parseRetryAfter, VERSION, USER_AGENT, RETRYABLE_CODES, DEFAULT_TIMEOUT_MS, validateBaseUrl } from '../src/index.js';

const RL = { error: { message: 'Upstream community is currently rate limited. Retry after 900s or configure your BYOK provider key in the Vault.', type: 'rate_limit_error', code: 'upstream_rate_limited' } };
const OK = { id: 'c', model: 'sentiogate-community', choices: [{ index: 0, message: { role: 'assistant', content: 'hi' } }] };
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const sse = (...chunks) => new Response(chunks.map(c => `data: ${typeof c === 'string' ? c : JSON.stringify(c)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });

async function withFetch(script, fn) {
  const calls = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init) => { calls.push({ url, init, headers: init.headers, body: init.body ? JSON.parse(init.body) : null }); const s = script.length > 1 ? script.shift() : script[0]; return typeof s === 'function' ? s() : s.clone(); };
  try { await fn(calls); } finally { globalThis.fetch = orig; }
}
const client = (o = {}) => { const c = new AutoRouter({ baseUrl: 'https://api.test', ...o }); c._slept = []; c._sleep = async (ms) => { c._slept.push(ms); }; return c; };
const msgs = [{ role: 'user', content: 'x' }];

test('version, package.json and User-Agent agree; CJS wrapper exports the new names', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(VERSION, pkg.version);
  assert.ok(pkg.files.includes('CHANGELOG.md'));
  assert.equal(USER_AGENT, `sentiogate-js/${VERSION} (+https://sentiogate.app)`);
  assert.deepEqual([...RETRYABLE_CODES], ['upstream_rate_limited', 'rate_limited', 'upstream_circuit_open']);
  const src = readFileSync(new URL('../src/index.cjs', import.meta.url), 'utf8');
  for (const n of ['parseRetryAfter', 'RETRYABLE_CODES', 'VERSION', 'USER_AGENT']) assert.match(src, new RegExp(`${n}: esm\\.${n}`));
});

test('User-Agent is sent from Node (overridable)', async () => {
  await withFetch([json(200, OK)], async (calls) => {
    await client().chat({ messages: msgs });
    await client({ userAgent: 'my-app/2' }).chat({ messages: msgs });
    assert.equal(calls[0].headers['User-Agent'], USER_AGENT);
    assert.equal(calls[1].headers['User-Agent'], 'my-app/2');
  });
});

test('parseRetryAfter: seconds, HTTP date, junk', () => {
  const now = Date.parse('2026-10-20T08:00:00Z');
  assert.equal(parseRetryAfter('900'), 900);
  assert.equal(parseRetryAfter('5'), 5);
  assert.equal(parseRetryAfter(null), null); assert.equal(parseRetryAfter(''), null); assert.equal(parseRetryAfter('soon'), null);
  assert.equal(parseRetryAfter('Tue, 20 Oct 2026 08:02:00 GMT', now), 120);
  assert.equal(parseRetryAfter('Tue, 20 Oct 2026 07:00:00 GMT', now), 0);
});

test('community 429: code, type and retryAfter surface; no retry by default', async () => {
  await withFetch([json(429, RL, { 'retry-after': '900' })], async (calls) => {
    const c = client();
    const e = await c.chat({ messages: msgs }).catch(x => x);
    assert.ok(e instanceof RouterClientError);
    assert.equal(e.statusCode, 429); assert.equal(e.code, 'upstream_rate_limited'); assert.equal(e.type, 'rate_limit_error'); assert.equal(e.retryAfter, 900);
    assert.equal(e.retryable, true); assert.match(e.message, /Retry after 900s/);
    assert.equal(calls.length, 1); assert.deepEqual(c._slept, []);
  });
});

test('opt-in retry waits Retry-After (gate probe wait = 5 s) and succeeds', async () => {
  await withFetch([json(429, RL, { 'retry-after': '5' }), json(200, OK)], async (calls) => {
    const c = client({ maxRetries: 2 });
    const r = await c.chat({ messages: msgs });
    assert.equal(r.choices[0].message.content, 'hi');
    assert.deepEqual(c._slept, [5000]); assert.equal(calls.length, 2);
  });
});

test('no hot loop: long Retry-After, missing Retry-After, quota codes and 403 are never retried; 0 waits >= 1 s', async () => {
  await withFetch([json(429, RL, { 'retry-after': '900' })], async (calls) => {
    const c = client({ maxRetries: 5 });
    await assert.rejects(c.chat({ messages: msgs }), RouterClientError);
    assert.equal(calls.length, 1); assert.deepEqual(c._slept, []);
  });
  await withFetch([json(429, RL, { 'retry-after': '0' })], async (calls) => {
    const c = client({ maxRetries: 3 });
    await assert.rejects(c.chat({ messages: msgs }));
    assert.equal(calls.length, 4); assert.deepEqual(c._slept, [1000, 1000, 1000]);
  });
  for (const r of [json(429, RL), json(429, { error: { code: 'community_pool_exhausted', type: 'rate_limit_error', message: 'cooling' } }, { 'retry-after': '5' }),
    json(403, { error: { code: 'community_pool_disabled_with_byok', type: 'permission_error', message: 'BYOK' } })]) {
    await withFetch([r], async (calls) => {
      const c = client({ maxRetries: 3 });
      const e = await c.chat({ messages: msgs, model: 'sentiogate-community' }).catch(x => x);
      assert.equal(e.retryable, false); assert.equal(calls.length, 1); assert.deepEqual(c._slept, []);
    });
  }
});

test('BYOK / community exclusivity surfaces the code on chat and batch', async () => {
  const byok = { error: { message: 'Community batch pipeline is disabled when BYOK keys are configured in your Vault.', type: 'permission_error', code: 'community_pool_disabled_with_byok' } };
  await withFetch([json(403, byok)], async () => {
    const c = client();
    const e1 = await c.chat({ messages: msgs, model: 'sentiogate-community' }).catch(x => x);
    assert.equal(e1.statusCode, 403); assert.equal(e1.code, 'community_pool_disabled_with_byok');
    const e2 = await c.enqueueBatch({ messages: msgs }).catch(x => x);
    assert.equal(e2.statusCode, 403); assert.equal(e2.code, 'community_pool_disabled_with_byok'); assert.match(e2.message, /^Enqueue batch failed \(403\)/);
  });
  await withFetch([json(404, { error: { code: 'not_found', message: 'no such job' } })], async () => {
    const e = await client().pollBatch('job_x').catch(x => x);
    assert.equal(e.statusCode, 404); assert.equal(e.code, 'not_found');
  });
});

test('allowQueue (typed top-level option) sends the queue header; 202 is returned', async () => {
  await withFetch([json(202, { status: 'queued', job_id: 'j1' })], async (calls) => {
    const r = await client().chat({ messages: msgs, allowQueue: true });
    assert.equal(r.job_id, 'j1');
    assert.equal(calls[0].headers['X-SentioGate-Allow-Queue'], 'true');
  });
});

test('streamChat: yields SSE chunks; errors before the first chunk are structured and retryable', async () => {
  await withFetch([sse({ choices: [{ index: 0, delta: { content: 'he' } }] }, { choices: [{ index: 0, delta: { content: 'llo' } }] }, '[DONE]')], async (calls) => {
    const out = [];
    for await (const ch of client().streamChat({ messages: msgs })) out.push(ch.choices[0].delta.content);
    assert.deepEqual(out, ['he', 'llo']);
    assert.equal(calls[0].body.stream, true); assert.equal(calls[0].headers.Accept, 'text/event-stream');
  });
  await withFetch([json(429, RL, { 'retry-after': '86' })], async () => {
    const it = client().streamChat({ messages: msgs });
    const e = await it.next().catch(x => x);
    assert.equal(e.code, 'upstream_rate_limited'); assert.equal(e.retryAfter, 86);
  });
  await withFetch([json(429, RL, { 'retry-after': '5' }), sse({ choices: [{ index: 0, delta: { content: 'ok' } }] }, '[DONE]')], async (calls) => {
    const c = client({ maxRetries: 1 });
    const out = [];
    for await (const ch of c.streamChat({ messages: msgs })) out.push(ch.choices[0].delta.content);
    assert.deepEqual(out, ['ok']); assert.equal(calls.length, 2); assert.deepEqual(c._slept, [5000]);
  });
});

test('CommonJS entry loads on supported Node versions (engines ^20.19.0 || >=22.12.0: require(esm) is unflagged)', () => {
  const require = createRequire(import.meta.url);
  const cjs = require('../src/index.cjs');
  assert.equal(typeof cjs.AutoRouter, 'function'); assert.equal(typeof cjs.parseRetryAfter, 'function');
});

test('default timeout 130 s (room for long-running requests); LICENSE ships', () => {
  assert.equal(DEFAULT_TIMEOUT_MS, 130000);
  assert.equal(new AutoRouter().timeout, 130000);
  assert.equal(new AutoRouter({ timeout: 5000 }).timeout, 5000);
  assert.match(readFileSync(new URL('../LICENSE', import.meta.url), 'utf8').slice(0, 200), /Apache License/);
});

// ---- Review fixes (sdk-js) -------------------------------------------------------------------------------

// The fake fetches below open no socket, and AbortSignal.timeout() does not keep Node's event loop alive, so
// without this the test runner can see an empty loop and cancel a test that is still waiting for its timeout.
const keepAlive = setInterval(() => {}, 1000);
test.after(() => clearInterval(keepAlive));

const hangingFetch = (url, init) => new Promise((_, reject) => {
  init.signal.addEventListener('abort', () => reject(init.signal.reason));
});
const plainErr = (status, body, headers = {}) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });

test('S-M1: an in-stream error object throws RouterClientError after the chunks before it', async () => {
  const err = { error: { message: 'upstream overloaded', code: 'stream_watchdog', type: 'server_error' } };
  await withFetch([sse({ choices: [{ index: 0, delta: { content: 'par' } }] }, err, '[DONE]')], async () => {
    const out = [];
    const e = await (async () => {
      try { for await (const ch of client().streamChat({ messages: msgs })) out.push(ch.choices[0].delta.content); return null; }
      catch (x) { return x; }
    })();
    assert.deepEqual(out, ['par'], 'the content before the error is still delivered');
    assert.ok(e instanceof RouterClientError);
    assert.equal(e.code, 'stream_watchdog'); assert.equal(e.type, 'server_error');
    assert.equal(e.statusCode, 502, 'no status in the error object: 502');
    assert.match(e.message, /upstream overloaded/);
  });
});

test('S-M1: an in-stream error keeps an explicit status; an error with choices is still a chunk', async () => {
  await withFetch([sse({ error: { message: 'slow down', code: 'rate_limited', status: 429 } }, '[DONE]')], async () => {
    const e = await (async () => { try { for await (const _ of client().streamChat({ messages: msgs })); return null; } catch (x) { return x; } })();
    assert.equal(e.statusCode, 429); assert.equal(e.code, 'rate_limited');
  });
  await withFetch([sse({ choices: [{ index: 0, delta: { content: 'x' } }], error: { message: 'partial' } }, '[DONE]')], async () => {
    const got = [];
    for await (const ch of client().streamChat({ messages: msgs })) got.push(ch);
    assert.equal(got.length, 1, 'an object with choices is a normal chunk');
  });
});

test('S-L4: non-chat methods keep statusCode, code and Retry-After on errors', async () => {
  const body = { error: { message: 'slow down', code: 'rate_limited', type: 'rate_limit_error' } };
  const cases = [
    (c) => c.listModels(), (c) => c.getBenchmarks(), (c) => c.getSessionHandoff('s'),
    (c) => c.compactSession({ sessionId: 's', messages: [] }), (c) => c.listCustomProviders(),
    (c) => c.registerCustomProvider({}), (c) => c.deleteCustomProvider('p'), (c) => c.getCacheStats(),
    (c) => c.clearCache(), (c) => c.getCapacityPool(), (c) => c.redeemLicense({ code: 'x' }),
    (c) => c.getUserLicense('u'), (c) => c.reportOutcome({ requestId: 'r', success: true }),
  ];
  for (const call of cases) {
    await withFetch([plainErr(429, body, { 'retry-after': '3' })], async () => {
      const e = await call(client()).catch((x) => x);
      assert.ok(e instanceof RouterClientError, String(e));
      assert.equal(e.statusCode, 429); assert.equal(e.code, 'rate_limited'); assert.equal(e.type, 'rate_limit_error');
      assert.equal(e.retryAfter, 3); assert.match(e.message, /slow down/);
    });
  }
});

test('S-L4: getUserLicense without a user id keeps the status when /v1/auth/me fails', async () => {
  await withFetch([plainErr(401, { error: { code: 'invalid_api_key', message: 'bad key' } })], async () => {
    const e = await client().getUserLicense().catch((x) => x);
    assert.equal(e.statusCode, 401); assert.equal(e.code, 'invalid_api_key');
  });
});

test('S-L7: a 2xx body that is not JSON raises RouterClientError (not a raw SyntaxError)', async () => {
  const html = '<html>maintenance</html>';
  await withFetch([new Response(html, { status: 200, headers: { 'content-type': 'text/html' } })], async () => {
    const e = await client().chat({ messages: msgs }).catch((x) => x);
    assert.ok(e instanceof RouterClientError, String(e));
    assert.match(e.message, /not JSON/); assert.equal(e.responseBody, html);
  });
  await withFetch([new Response('oops', { status: 200, headers: { 'content-type': 'text/html' } })], async () => {
    const e = await client().listModels().catch((x) => x);
    assert.ok(e instanceof RouterClientError);
  });
  await withFetch([new Response('<p>', { status: 200, headers: { 'content-type': 'text/html' } })], async () => {
    const it = client().streamChat({ messages: msgs });
    const e = await it.next().catch((x) => x);
    assert.ok(e instanceof RouterClientError, 'streamChat non-SSE branch');
  });
});

test('S-L7: a stream that stops sending bytes fails after the idle timeout (per read, not the total)', async () => {
  const enc = new TextEncoder();
  const stalled = new ReadableStream({
    start(c) { c.enqueue(enc.encode('data: {"choices":[{"index":0,"delta":{"content":"a"}}]}\n\n')); },
  });
  const orig = globalThis.fetch;
  globalThis.fetch = async () => new Response(stalled, { headers: { 'content-type': 'text/event-stream' } });
  try {
    const got = [];
    const started = Date.now();
    const e = await (async () => {
      try { for await (const ch of new AutoRouter({ baseUrl: 'https://api.test', timeout: 60 }).streamChat({ messages: msgs })) got.push(ch.choices[0].delta.content); return null; }
      catch (x) { return x; }
    })();
    assert.deepEqual(got, ['a'], 'the first read is delivered');
    assert.ok(e instanceof RouterClientError, String(e));
    assert.match(e.message, /no data for 60ms/);
    assert.ok(Date.now() - started < 5000, 'failed on the idle limit, not later');
  } finally {
    globalThis.fetch = orig;
  }
});

test('S-L8: a timeout is reported as a timeout, and a caller signal aborts chat() and streamChat()', async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = hangingFetch;
  try {
    const t = await new AutoRouter({ baseUrl: 'https://api.test', timeout: 30 }).chat({ messages: msgs }).catch((x) => x);
    assert.ok(t instanceof RouterClientError); assert.match(t.message, /timed out after 30ms/);
    const ts = await (async () => { try { for await (const _ of new AutoRouter({ baseUrl: 'https://api.test', timeout: 30 }).streamChat({ messages: msgs })); return null; } catch (x) { return x; } })();
    assert.match(ts.message, /timed out after 30ms/);

    const ac = new AbortController();
    const pending = client().chat({ messages: msgs, signal: ac.signal }).catch((x) => x);
    ac.abort();
    const a = await pending;
    assert.ok(a instanceof RouterClientError); assert.match(a.message, /aborted by the caller/);

    const ac2 = new AbortController();
    const pendingS = (async () => { try { for await (const _ of client().streamChat({ messages: msgs, signal: ac2.signal })); return null; } catch (x) { return x; } })();
    ac2.abort();
    const as = await pendingS;
    assert.ok(as instanceof RouterClientError); assert.match(as.message, /aborted by the caller/);
  } finally {
    globalThis.fetch = orig;
  }
});

/** A response whose body sends `head` and then stalls; like real fetch, aborting the signal errors the body. */
const stalledFetch = (type, head = '') => async (url, init) => new Response(new ReadableStream({
  start(c) {
    if (head) c.enqueue(new TextEncoder().encode(head));
    init.signal.addEventListener('abort', () => c.error(init.signal.reason));
  },
}), { headers: { 'content-type': type } });

test('F-1-1-1 and F-1-1-4: a timeout or caller abort during a body read is reported as such, with no statusCode', async () => {
  const orig = globalThis.fetch;
  const c = new AutoRouter({ baseUrl: 'https://api.test', timeout: 30 });
  const drain = async (opts) => { for await (const _ of c.streamChat({ messages: msgs, ...opts })); };
  try {
    globalThis.fetch = stalledFetch('application/json');
    for (const run of [() => c.chat({ messages: msgs }), () => drain()]) {
      const e = await run().catch((x) => x);
      assert.match(e.message, /timed out after 30ms/);
      assert.equal(e.statusCode, null);
    }
    globalThis.fetch = stalledFetch('text/event-stream', 'data: {"choices":[]}\n\n');
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 5);
    const a = await drain({ signal: ac.signal }).catch((x) => x);
    assert.match(a.message, /aborted by the caller/);
    assert.equal(a.statusCode, null);
  } finally {
    globalThis.fetch = orig;
  }
});

test('F-1-1-5: a caller abort ends the Retry-After wait', async () => {
  await withFetch([json(429, RL, { 'retry-after': '30' })], async (calls) => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 20);
    const e = await new AutoRouter({ baseUrl: 'https://api.test', maxRetries: 1 }).chat({ messages: msgs, signal: ac.signal }).catch((x) => x);
    assert.match(e.message, /aborted by the caller/);
    assert.equal(calls.length, 1);
  });
});

test('S-L8: a long stream is not cut at the total timeout (the timeout ends at the headers; reads have an idle limit)', async () => {
  const enc = new TextEncoder();
  const body = new ReadableStream({
    async start(c) {
      // 6 chunks, 25 ms apart: about 150 ms in total, which is more than the 60 ms timeout, but no gap exceeds it.
      for (const w of ['a', 'b', 'c', 'd', 'e', 'f']) {
        c.enqueue(enc.encode(`data: {"choices":[{"index":0,"delta":{"content":"${w}"}}]}\n\n`));
        await new Promise((r) => setTimeout(r, 25));
      }
      c.enqueue(enc.encode('data: [DONE]\n\n'));
      c.close();
    },
  });
  const orig = globalThis.fetch;
  globalThis.fetch = async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  try {
    const got = [];
    const started = Date.now();
    for await (const ch of new AutoRouter({ baseUrl: 'https://api.test', timeout: 60 }).streamChat({ messages: msgs })) got.push(ch.choices[0].delta.content);
    assert.deepEqual(got, ['a', 'b', 'c', 'd', 'e', 'f']);
    assert.ok(Date.now() - started >= 60, 'the stream ran longer than the timeout');
  } finally {
    globalThis.fetch = orig;
  }
});

test('validateBaseUrl strips every trailing slash around a trailing /v1', () => {
  assert.equal(validateBaseUrl('https://api.sentiogate.dev/v1//'), 'https://api.sentiogate.dev');
});
