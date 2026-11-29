import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_BASE_URL = 'https://api.sentiogate.dev/v1';
export const DEFAULT_MODEL = 'auto-code';

/** Strip trailing /v1 so Anthropic SDKs (ANTHROPIC_BASE_URL) target /v1/messages cleanly. */
export function anthropicBaseUrl(baseUrl = DEFAULT_BASE_URL) {
  return String(baseUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, '').replace(/\/v1$/i, '');
}

export function normalizeBaseUrl(baseUrl = DEFAULT_BASE_URL) {
  return String(baseUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
}

export function redactKey(key) {
  if (!key) return '(not set)';
  if (key.length <= 10) return '***';
  return `${key.slice(0, 7)}...${key.slice(-4)}`;
}

const expandHome = (p, homeDir = os.homedir()) => (p.startsWith('~/') ? path.join(homeDir, p.slice(2)) : p);

export const TOOLS = {
  claude: {
    name: 'Claude Code',
    cmd: 'claude',
    configPath: '~/.claude/settings.json',
    envFor: ({ baseUrl, apiKey, model }) => ({
      ANTHROPIC_BASE_URL: anthropicBaseUrl(baseUrl),
      ANTHROPIC_AUTH_TOKEN: apiKey,
      ANTHROPIC_MODEL: model,
    }),
    argsFor: () => [],
  },
  codex: {
    name: 'Codex CLI',
    cmd: 'codex',
    configPath: '~/.codex/config.toml',
    envFor: ({ baseUrl, apiKey }) => ({
      OPENAI_BASE_URL: normalizeBaseUrl(baseUrl),
      OPENAI_API_KEY: apiKey,
    }),
    argsFor: () => [],
  },
  opencode: {
    name: 'OpenCode',
    cmd: 'opencode',
    configPath: '~/.config/opencode/opencode.json',
    envFor: ({ baseUrl, apiKey }) => ({
      OPENAI_BASE_URL: normalizeBaseUrl(baseUrl),
      OPENAI_API_KEY: apiKey,
    }),
    argsFor: () => [],
  },
  aider: {
    name: 'Aider',
    cmd: 'aider',
    configPath: '~/.aider.conf.yml',
    envFor: ({ baseUrl, apiKey }) => ({
      OPENAI_API_BASE: normalizeBaseUrl(baseUrl),
      OPENAI_API_KEY: apiKey,
    }),
    argsFor: ({ model }) => ['--model', `openai/${model}`],
  },
  goose: {
    name: 'Goose',
    cmd: 'goose',
    configPath: null,
    envFor: ({ baseUrl, apiKey, model }) => ({
      OPENAI_HOST: normalizeBaseUrl(baseUrl),
      OPENAI_API_KEY: apiKey,
      GOOSE_MODEL: model,
    }),
    argsFor: () => [],
  },
  gemini: {
    name: 'Gemini CLI',
    cmd: 'gemini',
    configPath: null,
    envFor: ({ baseUrl, apiKey }) => ({
      OPENAI_BASE_URL: normalizeBaseUrl(baseUrl),
      OPENAI_API_KEY: apiKey,
    }),
    argsFor: () => [],
  },
  cline: {
    name: 'Cline',
    cmd: null,
    configPath: null,
  },
  cursor: {
    name: 'Cursor',
    cmd: null,
    configPath: null,
  },
};

export function parseCliArgs(argv) {
  const args = [...argv];
  const command = args.shift() || 'help';
  const positionals = [];
  const flags = {
    model: DEFAULT_MODEL,
    baseUrl: process.env.SENTIOGATE_BASE_URL || DEFAULT_BASE_URL,
    apiKeyEnv: 'SENTIOGATE_API_KEY',
    apiKey: null,
    dryRun: false,
  };
  let passthrough = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') {
      passthrough = args.slice(i + 1);
      break;
    }
    if (a === '--dry-run') { flags.dryRun = true; continue; }
    if (a === '--help' || a === '-h') { return { command: 'help', positionals: [], flags, passthrough: [] }; }
    if (a === '--model' && i + 1 < args.length) { flags.model = args[++i]; continue; }
    if (a.startsWith('--model=')) { flags.model = a.slice('--model='.length); continue; }
    if (a === '--base-url' && i + 1 < args.length) { flags.baseUrl = args[++i]; continue; }
    if (a.startsWith('--base-url=')) { flags.baseUrl = a.slice('--base-url='.length); continue; }
    if (a === '--api-key-env' && i + 1 < args.length) { flags.apiKeyEnv = args[++i]; continue; }
    if (a.startsWith('--api-key-env=')) { flags.apiKeyEnv = a.slice('--api-key-env='.length); continue; }
    if (a === '--api-key' && i + 1 < args.length) { flags.apiKey = args[++i]; continue; }
    if (a.startsWith('--api-key=')) { flags.apiKey = a.slice('--api-key='.length); continue; }
    positionals.push(a);
  }

  return { command, positionals, flags, passthrough };
}

export function buildRunSpec(toolId, { baseUrl = DEFAULT_BASE_URL, apiKey = '', model = DEFAULT_MODEL, passthrough = [] } = {}) {
  const tool = TOOLS[toolId];
  if (!tool) throw new Error(`Unknown tool "${toolId}". Supported: ${Object.keys(TOOLS).join(', ')}`);
  if (!tool.cmd) throw new Error(`Tool "${toolId}" has no CLI launcher. Use: sentiogate configure ${toolId}`);
  const env = tool.envFor({ baseUrl, apiKey, model });
  const args = [...tool.argsFor({ baseUrl, apiKey, model }), ...passthrough];
  return { cmd: tool.cmd, args, env, name: tool.name };
}

function upsertTomlSection(existing, sectionName, lines) {
  const header = `[${sectionName}]`;
  const block = `${header}\n${lines.join('\n')}\n`;
  if (!existing || !existing.trim()) return block;
  const idx = existing.indexOf(header);
  if (idx === -1) return `${existing.replace(/\s*$/, '')}\n\n${block}`;
  const afterHeader = existing.indexOf('\n[', idx + header.length);
  const before = existing.slice(0, idx);
  const after = afterHeader === -1 ? '' : existing.slice(afterHeader + 1);
  return `${before}${block}${after ? `\n${after}` : ''}`;
}

export function buildConfigurePlan(toolId, { baseUrl = DEFAULT_BASE_URL, apiKey = '', model = DEFAULT_MODEL, homeDir = os.homedir() } = {}, existingContent = '') {
  const tool = TOOLS[toolId];
  if (!tool) throw new Error(`Unknown tool "${toolId}". Supported: ${Object.keys(TOOLS).join(', ')}`);
  const normUrl = normalizeBaseUrl(baseUrl);
  const keyVal = apiKey || '${SENTIOGATE_API_KEY}';

  if (toolId === 'claude') {
    let parsed = {};
    if (existingContent && existingContent.trim()) {
      try { parsed = JSON.parse(existingContent); } catch { parsed = {}; }
    }
    parsed.env = {
      ...(parsed.env || {}),
      ANTHROPIC_BASE_URL: anthropicBaseUrl(normUrl),
      ANTHROPIC_AUTH_TOKEN: keyVal,
      ANTHROPIC_MODEL: model,
    };
    return {
      mode: 'write',
      filePath: expandHome(tool.configPath, homeDir),
      content: `${JSON.stringify(parsed, null, 2)}\n`,
    };
  }

  if (toolId === 'codex') {
    const content = upsertTomlSection(existingContent, 'model_providers.sentiogate', [
      'name = "SentioGate"',
      `base_url = "${normUrl}"`,
      'env_key = "SENTIOGATE_API_KEY"',
      'wire_api = "responses"',
    ]);
    return { mode: 'write', filePath: expandHome(tool.configPath, homeDir), content };
  }

  if (toolId === 'opencode') {
    let parsed = {};
    if (existingContent && existingContent.trim()) {
      try { parsed = JSON.parse(existingContent); } catch { parsed = {}; }
    }
    parsed.provider = {
      ...(parsed.provider || {}),
      sentiogate: {
        npm: '@ai-sdk/openai-compatible',
        name: 'SentioGate',
        options: { baseURL: normUrl, apiKey: keyVal },
        models: { [model]: { name: model } },
      },
    };
    return {
      mode: 'write',
      filePath: expandHome(tool.configPath, homeDir),
      content: `${JSON.stringify(parsed, null, 2)}\n`,
    };
  }

  if (toolId === 'aider') {
    const lines = (existingContent ? existingContent.split('\n') : []).filter(
      (l) => !/^(openai-api-base|openai-api-key|model)\s*:/.test(l.trim())
    );
    lines.push(`openai-api-base: ${normUrl}`, `openai-api-key: ${keyVal}`, `model: openai/${model}`);
    return {
      mode: 'write',
      filePath: expandHome(tool.configPath, homeDir),
      content: `${lines.filter((l, i, a) => l !== '' || (i > 0 && a[i - 1] !== '')).join('\n').trim()}\n`,
    };
  }

  // Manual / snippet-only tools (cline, cursor, goose, gemini)
  const snippet = toolId === 'cline' || toolId === 'cursor'
    ? [
        `${tool.name} configuration:`,
        `  API Provider: OpenAI Compatible`,
        `  Base URL:     ${normUrl}`,
        `  API Key:      ${apiKey ? redactKey(apiKey) : 'YOUR_SENTIOGATE_API_KEY'}`,
        `  Model ID:     ${model}`,
      ].join('\n')
    : [
        `Export in your shell for ${tool.name}:`,
        ...Object.entries(tool.envFor({ baseUrl: normUrl, apiKey: keyVal, model })).map(([k, v]) => `  export ${k}="${v}"`),
      ].join('\n');

  return { mode: 'manual', filePath: null, content: `${snippet}\n` };
}

export function helpText() {
  return [
    'SentioGate CLI — Zero-markup BYOK LLM router & coding-agent launcher',
    '',
    'Usage:',
    '  sentiogate run <tool> [--model auto-code] [--base-url URL] [--api-key-env VAR] [--dry-run] [-- <args...>]',
    '  sentiogate configure <tool> [--model auto-code] [--base-url URL] [--api-key KEY] [--dry-run]',
    '  sentiogate doctor [--base-url URL]',
    '',
    `Run tools:       ${Object.entries(TOOLS).filter(([, t]) => t.cmd).map(([id]) => id).join(', ')}`,
    `Configure tools: ${Object.keys(TOOLS).join(', ')}`,
  ].join('\n');
}

export async function runCli(argv, deps = {}) {
  const {
    env = process.env,
    stdout = (s) => process.stdout.write(`${s}\n`),
    stderr = (s) => process.stderr.write(`${s}\n`),
    spawnImpl = spawn,
    fsImpl = fs,
    fetchImpl = globalThis.fetch,
    homeDir = os.homedir(),
  } = deps;

  const { command, positionals, flags, passthrough } = parseCliArgs(argv);

  if (command === 'help' || !command) {
    stdout(helpText());
    return 0;
  }

  if (command === 'run') {
    const toolId = positionals[0];
    if (!toolId) {
      stderr('Error: missing <tool>. Run "sentiogate --help" for usage.');
      return 1;
    }
    const apiKey = flags.apiKey || env[flags.apiKeyEnv] || '';
    if (!apiKey && !flags.dryRun) {
      stderr(`Error: ${flags.apiKeyEnv} is not set. Export it or pass --dry-run.`);
      return 1;
    }
    let spec;
    try {
      spec = buildRunSpec(toolId, { baseUrl: flags.baseUrl, apiKey, model: flags.model, passthrough });
    } catch (err) {
      stderr(`Error: ${err.message}`);
      return 1;
    }

    if (flags.dryRun) {
      const redactedEnv = Object.fromEntries(
        Object.entries(spec.env).map(([k, v]) => [k, /(KEY|TOKEN)/i.test(k) ? redactKey(v) : v])
      );
      stdout(JSON.stringify({ cmd: spec.cmd, args: spec.args, env: redactedEnv }, null, 2));
      return 0;
    }

    return await new Promise((resolve) => {
      const child = spawnImpl(spec.cmd, spec.args, {
        stdio: 'inherit',
        env: { ...env, ...spec.env },
      });
      child.on('error', (err) => {
        stderr(`Failed to launch ${spec.cmd}: ${err.message}`);
        resolve(1);
      });
      child.on('exit', (code) => resolve(code ?? 0));
    });
  }

  if (command === 'configure') {
    const toolId = positionals[0];
    if (!toolId) {
      stderr('Error: missing <tool>. Run "sentiogate --help" for usage.');
      return 1;
    }
    const apiKey = flags.apiKey || env[flags.apiKeyEnv] || '';
    const tool = TOOLS[toolId];
    if (!tool) {
      stderr(`Error: Unknown tool "${toolId}". Supported: ${Object.keys(TOOLS).join(', ')}`);
      return 1;
    }
    let existing = '';
    if (tool.configPath) {
      const target = expandHome(tool.configPath, homeDir);
      try { existing = fsImpl.readFileSync(target, 'utf8'); } catch {}
    }
    const plan = buildConfigurePlan(toolId, { baseUrl: flags.baseUrl, apiKey, model: flags.model, homeDir }, existing);
    if (plan.mode === 'manual' || flags.dryRun) {
      if (plan.filePath) stdout(`# Target: ${plan.filePath}`);
      stdout(plan.content.trimEnd());
      return 0;
    }
    fsImpl.mkdirSync(path.dirname(plan.filePath), { recursive: true });
    fsImpl.writeFileSync(plan.filePath, plan.content, { encoding: 'utf8', mode: 0o600 });
    stdout(`Configured ${tool.name} at ${plan.filePath} (model: ${flags.model})`);
    return 0;
  }

  if (command === 'doctor') {
    const healthUrl = `${normalizeBaseUrl(flags.baseUrl).replace(/\/v1$/i, '')}/health`;
    const keySet = !!env[flags.apiKeyEnv];
    let healthOk = false;
    let healthStatus = 'unreachable';
    if (fetchImpl) {
      try {
        const res = await fetchImpl(healthUrl, { method: 'GET' });
        healthOk = res.ok;
        healthStatus = `HTTP ${res.status}`;
      } catch (e) {
        healthStatus = e?.message || 'error';
      }
    }
    stdout(`SentioGate Doctor`);
    stdout(`  API key (${flags.apiKeyEnv}): ${keySet ? redactKey(env[flags.apiKeyEnv]) : 'NOT SET'}`);
    stdout(`  Endpoint (${healthUrl}): ${healthOk ? 'OK' : 'WARN'} (${healthStatus})`);
    return keySet && healthOk ? 0 : 1;
  }

  stderr(`Unknown command "${command}". Run "sentiogate --help" for usage.`);
  return 1;
}
