// Review fixes for the CLI (S-L1, S-L2, S-L3, S-L6, S-L10, S-L13, S-M2, S-M3, S-M4).
// Every configure call uses a temporary homeDir, so no test touches the real home directory or config files.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, chmodSync, statSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { runCli, buildConfigurePlan, buildRunSpec, parseCliArgs, normalizeBaseUrl, exitCodeFor, helpText } from '../src/cli.js';

const withHome = async (fn) => {
  const home = mkdtempSync(join(tmpdir(), 'sg-cli-'));
  try { return await fn(home); } finally { rmSync(home, { recursive: true, force: true }); }
};
const capture = () => {
  const out = [];
  const err = [];
  return { out, err, stdout: (s) => out.push(s), stderr: (s) => err.push(s) };
};
const mode = (p) => statSync(p).mode & 0o777;

/** Fake child process: emits 'exit' with the given code/signal. Records what it was asked to run. */
function fakeSpawn(code, signal, calls = []) {
  return (cmd, args, opts) => {
    calls.push({ cmd, args, env: opts.env });
    const child = new EventEmitter();
    setImmediate(() => child.emit('exit', code, signal));
    return child;
  };
}

test('S-M2: configure claude without a key exits 1, names the variable and --api-key, and writes nothing', async () => {
  await withHome(async (home) => {
    const io = capture();
    const code = await runCli(['configure', 'claude'], { env: {}, homeDir: home, ...io });
    assert.equal(code, 1);
    assert.match(io.err.join('\n'), /SENTIOGATE_API_KEY is not set/);
    assert.match(io.err.join('\n'), /--api-key/);
    assert.equal(io.out.length, 0, 'no success message');
    assert.equal(existsSync(join(home, '.claude', 'settings.json')), false);
  });
});

test('S-M2: configure opencode and aider without a key also exit 1; a custom --api-key-env name is shown', async () => {
  await withHome(async (home) => {
    for (const tool of ['opencode', 'aider']) {
      const io = capture();
      assert.equal(await runCli(['configure', tool], { env: {}, homeDir: home, ...io }), 1, tool);
    }
    const io = capture();
    assert.equal(await runCli(['configure', 'claude', '--api-key-env', 'MY_KEY'], { env: {}, homeDir: home, ...io }), 1);
    assert.match(io.err.join('\n'), /MY_KEY is not set/);
  });
});

test('S-M2: codex stores only the env var name, so configure works without a key', async () => {
  await withHome(async (home) => {
    const io = capture();
    assert.equal(await runCli(['configure', 'codex'], { env: {}, homeDir: home, ...io }), 0);
    const toml = readFileSync(join(home, '.codex', 'config.toml'), 'utf8');
    assert.match(toml, /env_key = "SENTIOGATE_API_KEY"/);
  });
});

test('S-M2: --dry-run without a key shows a placeholder, never the ${...} text, and writes nothing', async () => {
  await withHome(async (home) => {
    const io = capture();
    const code = await runCli(['configure', 'claude', '--dry-run'], { env: {}, homeDir: home, ...io });
    assert.equal(code, 0);
    const shown = io.out.join('\n');
    assert.match(shown, /YOUR_SENTIOGATE_API_KEY/);
    assert.doesNotMatch(shown, /\$\{SENTIOGATE_API_KEY\}/);
    assert.equal(existsSync(join(home, '.claude', 'settings.json')), false);
  });
});

test('S-M2: buildConfigurePlan refuses a key-in-file tool without a key (library callers too)', () => {
  assert.throws(() => buildConfigurePlan('claude', { homeDir: '/nonexistent-home' }, ''), /No API key for Claude Code/);
  assert.throws(() => buildConfigurePlan('aider', { homeDir: '/nonexistent-home' }, ''), /No API key/);
  assert.doesNotThrow(() => buildConfigurePlan('codex', { homeDir: '/nonexistent-home' }, ''));
});

test('S-L1: --dry-run prints a redacted key for file tools, and the goose/gemini snippets reference the variable', async () => {
  await withHome(async (home) => {
    const io = capture();
    assert.equal(await runCli(['configure', 'claude', '--dry-run', '--api-key', 'sg_live_secret1234'], { env: {}, homeDir: home, ...io }), 0);
    const shown = io.out.join('\n');
    assert.match(shown, /sg_live\.\.\.1234/);
    assert.doesNotMatch(shown, /sg_live_secret1234/);

    for (const tool of ['goose', 'gemini']) {
      const snip = capture();
      assert.equal(await runCli(['configure', tool, '--api-key', 'sg_live_secret1234'], { env: {}, homeDir: home, ...snip }), 0);
      const text = snip.out.join('\n');
      assert.doesNotMatch(text, /sg_live_secret1234/, `${tool} snippet must not print the key`);
      assert.match(text, /export OPENAI_API_KEY="\$SENTIOGATE_API_KEY"/);
    }
  });
});

test('S-L2 and S-M3: an existing settings file is backed up (0600) and replaced with mode 0600; other keys are kept', async () => {
  await withHome(async (home) => {
    const dir = join(home, '.claude');
    mkdirSync(dir);
    const file = join(dir, 'settings.json');
    const original = JSON.stringify({ theme: 'dark', permissions: { allow: ['Bash(ls)'] }, env: { FOO: 'bar' } }, null, 2);
    writeFileSync(file, original, { mode: 0o644 });
    assert.equal(mode(file), 0o644);

    const io = capture();
    assert.equal(await runCli(['configure', 'claude', '--api-key', 'sg_live_abc'], { env: {}, homeDir: home, ...io }), 0);
    assert.equal(mode(file), 0o600, 'an existing file is chmod 0600 after the write');
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(parsed.theme, 'dark');
    assert.deepEqual(parsed.permissions, { allow: ['Bash(ls)'] });
    assert.equal(parsed.env.ANTHROPIC_AUTH_TOKEN, 'sg_live_abc');

    const bak = `${file}.bak`;
    assert.equal(readFileSync(bak, 'utf8'), original, 'the .bak holds the previous content');
    assert.equal(mode(bak), 0o600);
    assert.match(io.out.join('\n'), /Previous file saved to/);
  });
});

test('F-2-1-1: an existing 0644 config is chmod 0600 before the key is written', async () => {
  await withHome(async (home) => {
    const dir = join(home, '.claude');
    mkdirSync(dir);
    const file = join(dir, 'settings.json');
    writeFileSync(file, '{"theme":"dark"}', { mode: 0o644 });
    const modeAtWrite = [];
    const fsImpl = {
      mkdirSync,
      readFileSync,
      chmodSync,
      writeFileSync: (p, data, opts) => {
        if (p === file) modeAtWrite.push(mode(file));
        return writeFileSync(p, data, opts);
      },
    };
    const io = capture();
    assert.equal(await runCli(['configure', 'claude', '--api-key', 'sg_live_abc'], { env: {}, homeDir: home, fsImpl, ...io }), 0);
    assert.deepEqual(modeAtWrite, [0o600], 'the file is already 0600 when the key is written');
    assert.equal(mode(file), 0o600);
    assert.match(readFileSync(file, 'utf8'), /sg_live_abc/);
  });
});

test('F-1-1-6: running configure again never overwrites .bak; an unchanged file is not backed up', async () => {
  await withHome(async (home) => {
    const dir = join(home, '.claude');
    mkdirSync(dir);
    const file = join(dir, 'settings.json');
    writeFileSync(file, '{"theme":"dark"}');
    const run = (key) => runCli(['configure', 'claude', '--api-key', key], { env: {}, homeDir: home, ...capture() });
    assert.equal(await run('first'), 0);
    const first = readFileSync(file, 'utf8');
    assert.equal(await run('second'), 0);
    assert.equal(readFileSync(`${file}.bak`, 'utf8'), '{"theme":"dark"}', 'the original survives');
    assert.equal(readFileSync(`${file}.bak.1`, 'utf8'), first);
    assert.equal(mode(`${file}.bak.1`), 0o600);
    assert.equal(await run('second'), 0);
    assert.equal(existsSync(`${file}.bak.2`), false, 'nothing changed, so no new backup');
  });
});

test('S-M3: a config that is not strict JSON stops the command, names the file, and leaves it untouched', async () => {
  await withHome(async (home) => {
    const dir = join(home, '.claude');
    mkdirSync(dir);
    const file = join(dir, 'settings.json');
    const broken = '{\n  "permissions": { "allow": ["Bash(ls)"] },\n  "hooks": {},\n}\n';
    writeFileSync(file, broken);
    const io = capture();
    assert.equal(await runCli(['configure', 'claude', '--api-key', 'sg_live_abc'], { env: {}, homeDir: home, ...io }), 1);
    assert.match(io.err.join('\n'), new RegExp(file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.equal(readFileSync(file, 'utf8'), broken, 'file unchanged');
    assert.equal(existsSync(`${file}.bak`), false, 'no backup for a file that was not written');
  });
});

test('S-M3: an opencode config with comments (JSONC) is also left alone, with an error', async () => {
  await withHome(async (home) => {
    const dir = join(home, '.config', 'opencode');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'opencode.json');
    writeFileSync(file, '// my config\n{ "theme": "dark" }\n');
    const io = capture();
    assert.equal(await runCli(['configure', 'opencode', '--api-key', 'k'], { env: {}, homeDir: home, ...io }), 1);
    assert.match(io.err.join('\n'), /not valid JSON/);
    assert.equal(readFileSync(file, 'utf8'), '// my config\n{ "theme": "dark" }\n');
  });
});

test('S-M3: an empty existing config is treated as a new file (no error)', async () => {
  await withHome(async (home) => {
    const dir = join(home, '.claude');
    mkdirSync(dir);
    writeFileSync(join(dir, 'settings.json'), '');
    assert.equal(await runCli(['configure', 'claude', '--api-key', 'k'], { env: {}, homeDir: home, ...capture() }), 0);
  });
});

test('S-M4: configure codex writes the top-level model (default auto-code, or --model); an existing model is kept only without --model', async () => {
  await withHome(async (home) => {
    const toml = join(home, '.codex', 'config.toml');
    // Fresh file, no --model: the default model is written at the top level.
    assert.equal(await runCli(['configure', 'codex'], { env: {}, homeDir: home, ...capture() }), 0);
    let text = readFileSync(toml, 'utf8');
    assert.match(text, /^model = "auto-code"$/m);
    assert.ok(text.indexOf('model = "auto-code"') < text.indexOf('['), 'model is before the first section');

    // --model given: it overrides the file.
    assert.equal(await runCli(['configure', 'codex', '--model', 'auto-code-fast'], { env: {}, homeDir: home, ...capture() }), 0);
    text = readFileSync(toml, 'utf8');
    assert.match(text, /^model = "auto-code-fast"$/m);
    assert.equal((text.match(/^model = /gm) || []).length, 1, 'no duplicate model line');
  });

  await withHome(async (home) => {
    mkdirSync(join(home, '.codex'));
    writeFileSync(join(home, '.codex', 'config.toml'), 'model = "o3"\n');
    assert.equal(await runCli(['configure', 'codex'], { env: {}, homeDir: home, ...capture() }), 0);
    assert.match(readFileSync(join(home, '.codex', 'config.toml'), 'utf8'), /^model = "o3"$/m, 'existing model kept without --model');
  });
});

test('S-M4: run codex passes -m <model>, before any passthrough args', async () => {
  const calls = [];
  const io = capture();
  const code = await runCli(['run', 'codex', '--api-key', 'k', '--model', 'auto-code', '--', '--foo'], {
    env: {}, spawnImpl: fakeSpawn(0, null, calls), ...io,
  });
  assert.equal(code, 0);
  assert.deepEqual(calls[0].args, ['-m', 'auto-code', '--foo']);
  assert.equal(calls[0].env.OPENAI_API_KEY, 'k');
  assert.deepEqual(buildRunSpec('codex', { apiKey: 'k', model: 'auto-code-fast' }).args, ['-m', 'auto-code-fast']);
});

test('F-1-1-8: run codex -- -m X passes -m once (the passthrough value); --model=X in passthrough also counts', async () => {
  const calls = [];
  const code = await runCli(['run', 'codex', '--api-key', 'k', '--', '-m', 'o3'], {
    env: {}, homeDir: '/nonexistent-home', spawnImpl: fakeSpawn(0, null, calls), ...capture(),
  });
  assert.equal(code, 0);
  assert.deepEqual(calls[0].args, ['-m', 'o3']);
  assert.deepEqual(buildRunSpec('codex', { apiKey: 'k', passthrough: ['--model=o3'] }).args, ['--model=o3']);
  assert.deepEqual(buildRunSpec('codex', { apiKey: 'k', passthrough: ['--model', 'o3'] }).args, ['--model', 'o3']);
});

test('F-2-1-2: run codex keeps the configured top-level model unless --model is given', async () => {
  await withHome(async (home) => {
    mkdirSync(join(home, '.codex'));
    const toml = join(home, '.codex', 'config.toml');
    const argsOf = async (...extra) => {
      const calls = [];
      assert.equal(await runCli(['run', 'codex', '--api-key', 'k', ...extra], {
        env: {}, homeDir: home, spawnImpl: fakeSpawn(0, null, calls), ...capture(),
      }), 0);
      return calls[0].args;
    };
    writeFileSync(toml, 'model = "o3"\n');
    assert.deepEqual(await argsOf(), []);
    assert.deepEqual(await argsOf('--model', 'x'), ['-m', 'x']);
    // A model inside a section is not the top-level model.
    writeFileSync(toml, '[profiles.work]\nmodel = "o3"\n');
    assert.deepEqual(await argsOf(), ['-m', 'auto-code']);
  });
});

test('F-2-1-3: run codex sets the env_key variable from --api-key; --dry-run redacts it', async () => {
  const calls = [];
  const deps = { env: {}, homeDir: '/nonexistent-home', spawnImpl: fakeSpawn(0, null, calls) };
  assert.equal(await runCli(['run', 'codex', '--api-key', 'sg_live_secret1234'], { ...deps, ...capture() }), 0);
  assert.equal(calls[0].env.SENTIOGATE_API_KEY, 'sg_live_secret1234');
  assert.equal(await runCli(['run', 'codex', '--api-key', 'sg_live_secret1234', '--api-key-env', 'MY_SECRET'], { ...deps, ...capture() }), 0);
  assert.equal(calls[1].env.MY_SECRET, 'sg_live_secret1234');

  const io = capture();
  assert.equal(await runCli(['run', 'codex', '--api-key', 'sg_live_secret1234', '--api-key-env', 'MY_SECRET', '--dry-run'], { ...deps, ...io }), 0);
  assert.match(io.out.join('\n'), /"MY_SECRET": "sg_live\.\.\.1234"/);
  assert.doesNotMatch(io.out.join('\n'), /sg_live_secret1234/);
});

test('F-1-1-7: configure codex --api-key-env MY_KEY writes env_key = "MY_KEY"', async () => {
  await withHome(async (home) => {
    assert.equal(await runCli(['configure', 'codex', '--api-key-env', 'MY_KEY'], { env: {}, homeDir: home, ...capture() }), 0);
    const toml = readFileSync(join(home, '.codex', 'config.toml'), 'utf8');
    assert.match(toml, /^env_key = "MY_KEY"$/m);
    assert.doesNotMatch(toml, /SENTIOGATE_API_KEY/);
  });
});

test('S-L3: a child killed by a signal exits 128 + signal number; a plain exit keeps its code', async () => {
  const calls = [];
  const killed = await runCli(['run', 'codex', '--api-key', 'k'], { env: {}, homeDir: '/nonexistent-home', spawnImpl: fakeSpawn(null, 'SIGKILL', calls), ...capture() });
  assert.equal(killed, 137);
  assert.equal(await runCli(['run', 'codex', '--api-key', 'k'], { env: {}, homeDir: '/nonexistent-home', spawnImpl: fakeSpawn(3, null, calls), ...capture() }), 3);
  assert.equal(exitCodeFor(null, null), 1, 'neither code nor signal: failure');
  assert.equal(exitCodeFor(null, 'SIGTERM'), 143);
});

test('S-L6: host-only base URLs get /v1 in the CLI; a URL with a path is used as given', () => {
  assert.equal(normalizeBaseUrl('https://api.sentiogate.dev'), 'https://api.sentiogate.dev/v1');
  assert.equal(normalizeBaseUrl('https://api.sentiogate.dev/'), 'https://api.sentiogate.dev/v1');
  assert.equal(normalizeBaseUrl('http://localhost:8787'), 'http://localhost:8787/v1');
  assert.equal(normalizeBaseUrl('https://api.sentiogate.dev/v1/'), 'https://api.sentiogate.dev/v1');
  assert.equal(normalizeBaseUrl('https://gateway.example/proxy/v1'), 'https://gateway.example/proxy/v1');
});

test('S-L6: gain with a host-only base URL calls /v1/analytics/roi', async () => {
  const urls = [];
  const code = await runCli(['gain', '--api-key', 'k', '--base-url', 'https://api.test'], {
    ...capture(),
    fetchImpl: async (url) => { urls.push(url); return new Response('{}', { status: 200 }); },
  });
  assert.equal(code, 0);
  assert.deepEqual(urls, ['https://api.test/v1/analytics/roi']);
});

test('S-L13: doctor makes an authenticated call; a rejected key fails, and the --api-key flag is used', async () => {
  const calls = [];
  const io = capture();
  const code = await runCli(['doctor', '--api-key', 'sg_live_wrongkey9999', '--base-url', 'https://api.test'], {
    env: {},
    ...io,
    fetchImpl: async (url, opts = {}) => {
      calls.push({ url, auth: opts.headers?.Authorization ?? null });
      return url.endsWith('/auth/me') ? new Response('{"error":{"message":"bad key"}}', { status: 401 }) : new Response('ok', { status: 200 });
    },
  });
  assert.equal(code, 1);
  const me = calls.find((c) => c.url.endsWith('/auth/me'));
  assert.equal(me.url, 'https://api.test/v1/auth/me');
  assert.equal(me.auth, 'Bearer sg_live_wrongkey9999');
  assert.match(io.out.join('\n'), /FAIL \(HTTP 401\)/);
  assert.match(io.out.join('\n'), /OK \(HTTP 200\)/, 'health is still reported');
});

test('S-L13: doctor with a good key exits 0; without a key it reports NOT SET and does not call /auth/me', async () => {
  const ok = await runCli(['doctor'], {
    env: { SENTIOGATE_API_KEY: 'sg_live_secret1234' },
    ...capture(),
    fetchImpl: async () => new Response('ok', { status: 200 }),
  });
  assert.equal(ok, 0);

  const calls = [];
  const io = capture();
  const none = await runCli(['doctor'], {
    env: {},
    ...io,
    fetchImpl: async (url) => { calls.push(url); return new Response('ok', { status: 200 }); },
  });
  assert.equal(none, 1);
  assert.match(io.out.join('\n'), /NOT SET/);
  assert.equal(calls.some((u) => u.endsWith('/auth/me')), false);
});

test('S-L10: the Codex provider section is updated in place; keys the user added survive; a commented header is ignored', async () => {
  const existing = [
    '# [model_providers.sentiogate] note from an older version',
    '[model_providers.sentiogate]',
    'name = "Old"',
    'base_url = "https://old.example/v1"',
    'env_key = "SENTIOGATE_API_KEY"',
    'wire_api = "responses"',
    'http_headers = { "X-Team" = "a" }',
    'request_max_retries = 2',
    '',
    '[profile.work]',
    'name = "work"',
    '',
  ].join('\n');
  const plan = buildConfigurePlan('codex', { baseUrl: 'https://api.sentiogate.dev', apiKey: 'k', homeDir: '/nonexistent-home' }, existing);
  const c = plan.content;
  assert.match(c, /^# \[model_providers\.sentiogate\] note from an older version$/m, 'comment kept');
  assert.equal((c.match(/^\[model_providers\.sentiogate\]$/gm) || []).length, 1, 'one real section header');
  assert.match(c, /^base_url = "https:\/\/api\.sentiogate\.dev\/v1"$/m, 'base_url updated in place');
  assert.doesNotMatch(c, /old\.example/);
  assert.match(c, /^http_headers = \{ "X-Team" = "a" \}$/m, 'http_headers kept');
  assert.match(c, /^request_max_retries = 2$/m, 'request_max_retries kept');
  assert.match(c, /^\[profile\.work\]$/m, 'other sections kept');
  assert.match(c, /^name = "SentioGate"$/m);
  assert.equal((c.match(/^name = /gm) || []).length, 2, 'provider name and profile name, no duplicate');
});

test('S-M4: parseCliArgs records whether --model was given (configure keeps an existing Codex model only without it)', () => {
  assert.equal(parseCliArgs(['configure', 'codex']).flags.modelGiven, false);
  assert.equal(parseCliArgs(['configure', 'codex']).flags.model, 'auto-code');
  assert.equal(parseCliArgs(['configure', 'codex', '--model', 'x']).flags.modelGiven, true);
  assert.equal(parseCliArgs(['configure', 'codex', '--model=y']).flags.modelGiven, true);
});

test('configure codex reports the model it kept, and help lists --api-key-env', async () => {
  await withHome(async (home) => {
    mkdirSync(join(home, '.codex'), { recursive: true });
    writeFileSync(join(home, '.codex', 'config.toml'), 'model = "o3"\n');
    const io = capture();
    assert.equal(await runCli(['configure', 'codex'], { env: {}, homeDir: home, ...io }), 0);
    assert.match(io.out.join('\n'), /\(model: o3\)/);
    assert.match(helpText().split('\n').find((l) => l.includes('configure|init')), /--api-key-env VAR/);
  });
});
