import test from 'node:test';
import assert from 'node:assert/strict';
import { runCli, buildConfigurePlan, formatGainReport } from '../src/cli.js';

test('cli: init alias and kilocode/windsurf targets work cleanly', async () => {
  const kc = buildConfigurePlan('kilocode', { baseUrl: 'https://api.sentiogate.dev/v1', apiKey: 'sg_test_1234567890', model: 'auto-code' });
  assert.equal(kc.mode, 'manual');
  assert.match(kc.content, /Kilo Code configuration:/);

  const ws = buildConfigurePlan('windsurf', { baseUrl: 'https://api.sentiogate.dev/v1', apiKey: 'sg_test_1234567890', model: 'auto-code' });
  assert.equal(ws.mode, 'manual');
  assert.match(ws.content, /Windsurf configuration:/);

  const lines = [];
  const code = await runCli(['init', 'windsurf', '--dry-run'], {
    stdout: (s) => lines.push(s),
    stderr: () => {},
  });
  assert.equal(code, 0);
  assert.match(lines.join('\n'), /Windsurf configuration:/);
});

test('cli: gain fetches /analytics/roi and formats dashboard or JSON', async () => {
  const sample = {
    total_requests: 42,
    total_cost_usd: 1.25,
    baseline_cost_usd: 2.0,
    saved_usd: 0.75,
    savings_pct: 37.5,
    weighted_savings_usd: 0.82,
    rate_limits_rescued: 3,
    escalations_triggered: 1,
    context_composition: {
      tool_result_tokens: 12000,
      tool_use_input_tokens: 4000,
      duplicate_tokens: 2000,
      image_tokens: 2000,
    },
  };

  const out = [];
  const code = await runCli(['gain', '--api-key', 'sg_live_testkey'], {
    stdout: (s) => out.push(s),
    stderr: () => {},
    fetchImpl: async (url, opts) => {
      assert.match(url, /\/v1\/analytics\/roi$/);
      assert.equal(opts.headers.Authorization, 'Bearer sg_live_testkey');
      return new Response(JSON.stringify(sample), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });
  assert.equal(code, 0);
  const text = out.join('\n');
  assert.match(text, /Saved:\s+\$0\.7500 \(37\.50%\)/);
  assert.match(text, /Weighted savings:\s+\$0\.8200/);
  assert.match(text, /tool_result:/);

  const jsonOut = [];
  const jCode = await runCli(['gain', '--json', '--api-key', 'sg_live_testkey'], {
    stdout: (s) => jsonOut.push(s),
    stderr: () => {},
    fetchImpl: async () => new Response(JSON.stringify(sample), { status: 200 }),
  });
  assert.equal(jCode, 0);
  assert.equal(JSON.parse(jsonOut.join('\n')).total_requests, 42);
  assert.ok(formatGainReport(sample).includes('429s rescued:'));
});
