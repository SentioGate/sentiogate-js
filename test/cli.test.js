import test from 'node:test';
import assert from 'node:assert/strict';
import {
  anthropicBaseUrl,
  parseCliArgs,
  buildRunSpec,
  buildConfigurePlan,
  runCli,
} from '../src/cli.js';

test('anthropicBaseUrl strips /v1 suffix cleanly', () => {
  assert.equal(anthropicBaseUrl('https://api.sentiogate.dev/v1'), 'https://api.sentiogate.dev');
  assert.equal(anthropicBaseUrl('http://localhost:8787/v1/'), 'http://localhost:8787');
});

test('parseCliArgs handles flags, defaults, and -- passthrough args', () => {
  const p = parseCliArgs(['run', 'claude', '--model', 'auto/coding:fast', '--dry-run', '--', '-p', 'fix bug']);
  assert.equal(p.command, 'run');
  assert.deepEqual(p.positionals, ['claude']);
  assert.equal(p.flags.model, 'auto/coding:fast');
  assert.equal(p.flags.dryRun, true);
  assert.deepEqual(p.passthrough, ['-p', 'fix bug']);
});

test('buildRunSpec builds expected env and args for claude and aider', () => {
  const claude = buildRunSpec('claude', { baseUrl: 'https://api.sentiogate.dev/v1', apiKey: 'sg_live_123', model: 'auto-code', passthrough: ['--resume'] });
  assert.equal(claude.cmd, 'claude');
  assert.equal(claude.env.ANTHROPIC_BASE_URL, 'https://api.sentiogate.dev');
  assert.equal(claude.env.ANTHROPIC_AUTH_TOKEN, 'sg_live_123');
  assert.equal(claude.env.ANTHROPIC_MODEL, 'auto-code');
  assert.deepEqual(claude.args, ['--resume']);

  const aider = buildRunSpec('aider', { baseUrl: 'https://api.sentiogate.dev/v1', apiKey: 'sg_live_123', model: 'auto/coding:cheap' });
  assert.equal(aider.cmd, 'aider');
  assert.equal(aider.env.OPENAI_API_BASE, 'https://api.sentiogate.dev/v1');
  assert.deepEqual(aider.args, ['--model', 'openai/auto/coding:cheap']);
});

test('buildConfigurePlan merges existing claude JSON and codex TOML safely', () => {
  const claudePlan = buildConfigurePlan('claude', { apiKey: 'sg_live_abc', model: 'auto-code', homeDir: '/tmp/h' }, JSON.stringify({ theme: 'dark', env: { FOO: 'bar' } }));
  assert.equal(claudePlan.mode, 'write');
  assert.equal(claudePlan.filePath, '/tmp/h/.claude/settings.json');
  const parsed = JSON.parse(claudePlan.content);
  assert.equal(parsed.theme, 'dark');
  assert.equal(parsed.env.FOO, 'bar');
  assert.equal(parsed.env.ANTHROPIC_BASE_URL, 'https://api.sentiogate.dev');
  assert.equal(parsed.env.ANTHROPIC_AUTH_TOKEN, 'sg_live_abc');

  const codexPlan = buildConfigurePlan('codex', { homeDir: '/tmp/h' }, 'model = "o3"\n');
  assert.equal(codexPlan.filePath, '/tmp/h/.codex/config.toml');
  assert.match(codexPlan.content, /model = "o3"/);
  assert.match(codexPlan.content, /\[model_providers\.sentiogate\]/);
  assert.match(codexPlan.content, /base_url = "https:\/\/api\.sentiogate\.dev\/v1"/);
});

test('runCli run --dry-run redacts API key and exits 0', async () => {
  const out = [];
  const code = await runCli(['run', 'claude', '--dry-run'], {
    env: { SENTIOGATE_API_KEY: 'sg_live_secret1234' },
    stdout: (s) => out.push(s),
    stderr: () => {},
  });
  assert.equal(code, 0);
  const printed = JSON.parse(out.join('\n'));
  assert.equal(printed.cmd, 'claude');
  assert.equal(printed.env.ANTHROPIC_AUTH_TOKEN, 'sg_live...1234');
});

test('runCli doctor checks key and health endpoint', async () => {
  const out = [];
  const code = await runCli(['doctor'], {
    env: { SENTIOGATE_API_KEY: 'sg_live_secret1234' },
    stdout: (s) => out.push(s),
    stderr: () => {},
    fetchImpl: async () => new Response('ok', { status: 200 }),
  });
  assert.equal(code, 0);
  assert.match(out.join('\n'), /OK \(HTTP 200\)/);
});

test('M34: the Codex config selects the SentioGate provider at top level, before any section', () => {
  const plan = buildConfigurePlan('codex', { baseUrl: 'https://api.sentiogate.dev', apiKey: 'k', homeDir: '/tmp/none' }, 'model = "gpt-5"\n\n[profile.x]\nname = "x"\n');
  const head = plan.content.slice(0, plan.content.indexOf('['));
  assert.match(head, /^model_provider = "sentiogate"$/m, 'the top-level key is in the top-level region');
  assert.match(plan.content, /\[model_providers\.sentiogate\]/, 'the provider section is still defined');
  const fresh = buildConfigurePlan('codex', { baseUrl: 'https://api.sentiogate.dev', apiKey: 'k', homeDir: '/tmp/none' }, '');
  assert.match(fresh.content, /^model_provider = "sentiogate"/);
});

