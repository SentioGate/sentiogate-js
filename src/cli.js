import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_BASE_URL = 'https://api.sentiogate.dev/v1';
export const DEFAULT_MODEL = 'auto-code';
/** Placeholder shown by --dry-run when no key is set. It is never written to a file. */
export const KEY_PLACEHOLDER = 'YOUR_SENTIOGATE_API_KEY';
/** Tools whose config file holds the API key itself (the others reference the env var by name). */
const KEY_IN_FILE = new Set(['claude', 'opencode', 'aider']);

/** Strip trailing /v1 so Anthropic SDKs (ANTHROPIC_BASE_URL) target /v1/messages cleanly. */
export function anthropicBaseUrl(baseUrl = DEFAULT_BASE_URL) {
  return String(baseUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, '').replace(/\/v1$/i, '');
}

/**
 * Trailing slashes removed. A host-only URL (no path) gets /v1 added, so `https://api.sentiogate.dev`
 * and `https://api.sentiogate.dev/v1` mean the same thing. A URL that has a path is used as given.
 */
export function normalizeBaseUrl(baseUrl = DEFAULT_BASE_URL) {
  const trimmed = String(baseUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
  try {
    if (new URL(trimmed).pathname === '/') return `${trimmed}/v1`;
  } catch {
    // Not an absolute URL: leave it for the tool to report.
  }
  return trimmed;
}

export function redactKey(key) {
  if (!key) return '(not set)';
  if (key.length <= 10) return '***';
  return `${key.slice(0, 7)}...${key.slice(-4)}`;
}

/** Process exit code for a child that ended by a signal is 128 + signal number (shell convention). */
export function exitCodeFor(code, signal) {
  if (typeof code === 'number') return code;
  if (signal) return 128 + (os.constants.signals[signal] || 1);
  return 1;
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
    // Config.toml reads the key from env_key (the --api-key-env name), so that variable is set too.
    envFor: ({ baseUrl, apiKey, apiKeyEnv }) => ({
      OPENAI_BASE_URL: normalizeBaseUrl(baseUrl),
      OPENAI_API_KEY: apiKey,
      ...(apiKeyEnv ? { [apiKeyEnv]: apiKey } : {}),
    }),
    // Pass the model, so the run uses the same model that configure writes. Not when passthrough already sets it.
    // Without --model, a top-level `model` in config.toml is left to take effect.
    argsFor: ({ model, modelGiven, configContent, passthrough = [] }) => (
      passthrough.some((a) => a === '-m' || a === '--model' || a.startsWith('--model='))
        || (!modelGiven && hasTopLevelToml(configContent, 'model'))
        ? []
        : ['-m', model]
    ),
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
  kilocode: {
    name: 'Kilo Code',
    cmd: null,
    configPath: null,
  },
  windsurf: {
    name: 'Windsurf',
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
    modelGiven: false, // true only when --model was passed (configure keeps an existing Codex model otherwise)
    baseUrl: process.env.SENTIOGATE_BASE_URL || DEFAULT_BASE_URL,
    apiKeyEnv: 'SENTIOGATE_API_KEY',
    apiKey: null,
    dryRun: false,
    json: false,
  };
  let passthrough = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') {
      passthrough = args.slice(i + 1);
      break;
    }
    if (a === '--dry-run') { flags.dryRun = true; continue; }
    if (a === '--json') { flags.json = true; continue; }
    if (a === '--help' || a === '-h') { return { command: 'help', positionals: [], flags, passthrough: [] }; }
    if (a === '--model' && i + 1 < args.length) { flags.model = args[++i]; flags.modelGiven = true; continue; }
    if (a.startsWith('--model=')) { flags.model = a.slice('--model='.length); flags.modelGiven = true; continue; }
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

export function buildRunSpec(toolId, { baseUrl = DEFAULT_BASE_URL, apiKey = '', apiKeyEnv = 'SENTIOGATE_API_KEY', model = DEFAULT_MODEL, modelGiven = false, configContent = '', passthrough = [] } = {}) {
  const tool = TOOLS[toolId];
  if (!tool) throw new Error(`Unknown tool "${toolId}". Supported: ${Object.keys(TOOLS).join(', ')}`);
  if (!tool.cmd) throw new Error(`Tool "${toolId}" has no CLI launcher. Use: sentiogate configure ${toolId}`);
  const env = tool.envFor({ baseUrl, apiKey, apiKeyEnv, model });
  const args = [...tool.argsFor({ baseUrl, apiKey, model, modelGiven, configContent, passthrough }), ...passthrough];
  return { cmd: tool.cmd, args, env, name: tool.name };
}

/** Index range [start, end) of the top-level TOML lines, i.e. before the first [section] header. */
function topLevelRange(lines) {
  const firstSection = lines.findIndex((l) => l.trim().startsWith('['));
  return { end: firstSection === -1 ? lines.length : firstSection };
}

function hasTopLevelToml(content, key) {
  const lines = String(content || '').split('\n');
  const { end } = topLevelRange(lines);
  const re = new RegExp(`^\\s*${key}\\s*=`);
  return lines.slice(0, end).some((l) => re.test(l));
}

// A top-level TOML key must sit before the first [section] header, or TOML reads it as part of that section.
function setTopLevelToml(content, key, value) {
  const line = `${key} = "${value}"`;
  if (!String(content || '').trim()) return `${line}\n`;
  const lines = String(content).split('\n');
  const { end } = topLevelRange(lines);
  const re = new RegExp(`^\\s*${key}\\s*=`);
  const idx = lines.slice(0, end).findIndex((l) => re.test(l));
  if (idx >= 0) lines[idx] = line;
  else lines.splice(end, 0, line);
  return lines.join('\n');
}

/**
 * Sets the keys of one [section] in place (other keys and sub-tables are kept). The header must be a whole line,
 * so a commented-out "# [section]" is not taken for it. A missing section is appended.
 */
function upsertTomlSection(existing, sectionName, entries) {
  const header = `[${sectionName}]`;
  const headerRe = new RegExp(`^\\s*\\[${sectionName.replace(/\./g, '\\.')}\\]\\s*(#.*)?$`);
  const lines = String(existing || '').split('\n');
  const start = lines.findIndex((l) => headerRe.test(l));
  if (start === -1) {
    const block = `${header}\n${entries.map(([k, v]) => `${k} = ${v}`).join('\n')}\n`;
    if (!existing || !existing.trim()) return block;
    return `${existing.replace(/\s*$/, '')}\n\n${block}`;
  }
  const sectionEnd = () => {
    const next = lines.findIndex((l, i) => i > start && l.trim().startsWith('['));
    return next === -1 ? lines.length : next;
  };
  const missing = [];
  for (const [k, v] of entries) {
    const re = new RegExp(`^\\s*${k}\\s*=`);
    const idx = lines.slice(start + 1, sectionEnd()).findIndex((l) => re.test(l));
    if (idx >= 0) lines[start + 1 + idx] = `${k} = ${v}`;
    else missing.push(`${k} = ${v}`);
  }
  if (missing.length) {
    let at = sectionEnd();
    while (at > start + 1 && lines[at - 1].trim() === '') at -= 1;
    lines.splice(at, 0, ...missing);
  }
  return lines.join('\n');
}

/**
 * Builds the file content (or the manual snippet) for one tool. Throws when the existing config file is not
 * valid JSON (claude, opencode), or when a key-in-file tool has no key. Nothing is read or written here.
 */
export function buildConfigurePlan(toolId, { baseUrl = DEFAULT_BASE_URL, apiKey = '', apiKeyEnv = 'SENTIOGATE_API_KEY', model = DEFAULT_MODEL, modelGiven = false, homeDir = os.homedir() } = {}, existingContent = '') {
  const tool = TOOLS[toolId];
  if (!tool) throw new Error(`Unknown tool "${toolId}". Supported: ${Object.keys(TOOLS).join(', ')}`);
  const normUrl = normalizeBaseUrl(baseUrl);
  const filePath = tool.configPath ? expandHome(tool.configPath, homeDir) : null;

  if (KEY_IN_FILE.has(toolId) && !apiKey) {
    throw new Error(`No API key for ${tool.name}: set ${apiKeyEnv} or pass --api-key KEY. Nothing was written.`);
  }

  // Existing JSON config: an empty file starts fresh; anything else must parse, or it is left untouched.
  const parseExistingJson = () => {
    if (!existingContent || !existingContent.trim()) return {};
    let parsed;
    try { parsed = JSON.parse(existingContent); } catch { parsed = undefined; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`${filePath} is not valid JSON, so it was left unchanged. Fix or remove the file, then run configure again.`);
    }
    return parsed;
  };

  if (toolId === 'claude') {
    const parsed = parseExistingJson();
    parsed.env = {
      ...(parsed.env || {}),
      ANTHROPIC_BASE_URL: anthropicBaseUrl(normUrl),
      ANTHROPIC_AUTH_TOKEN: apiKey,
      ANTHROPIC_MODEL: model,
    };
    return {
      mode: 'write',
      filePath,
      content: `${JSON.stringify(parsed, null, 2)}\n`,
    };
  }

  if (toolId === 'codex') {
    let content = upsertTomlSection(existingContent, 'model_providers.sentiogate', [
      ['name', '"SentioGate"'],
      ['base_url', `"${normUrl}"`],
      ['env_key', `"${apiKeyEnv}"`],
      ['wire_api', '"responses"'],
    ]);
    // Select the provider, not only define it. Without model_provider, Codex keeps using its default provider.
    content = setTopLevelToml(content, 'model_provider', 'sentiogate');
    // S-M4: --model is written; an existing model is kept only when --model was not given.
    if (modelGiven || !hasTopLevelToml(existingContent, 'model')) content = setTopLevelToml(content, 'model', model);
    const written = /^\s*model\s*=\s*(["'])(.*?)\1/m.exec(content);
    return { mode: 'write', filePath, content, model: written?.[2] };
  }

  if (toolId === 'opencode') {
    const parsed = parseExistingJson();
    parsed.provider = {
      ...(parsed.provider || {}),
      sentiogate: {
        npm: '@ai-sdk/openai-compatible',
        name: 'SentioGate',
        options: { baseURL: normUrl, apiKey },
        models: { [model]: { name: model } },
      },
    };
    return {
      mode: 'write',
      filePath,
      content: `${JSON.stringify(parsed, null, 2)}\n`,
    };
  }

  if (toolId === 'aider') {
    const lines = (existingContent ? existingContent.split('\n') : []).filter(
      (l) => !/^(openai-api-base|openai-api-key|model)\s*:/.test(l.trim())
    );
    lines.push(`openai-api-base: ${normUrl}`, `openai-api-key: ${apiKey}`, `model: openai/${model}`);
    return {
      mode: 'write',
      filePath,
      content: `${lines.filter((l, i, a) => l !== '' || (i > 0 && a[i - 1] !== '')).join('\n').trim()}\n`,
    };
  }

  // Manual / snippet-only tools (cline, cursor, kilocode, windsurf, goose, gemini).
  // Env-based snippets reference the variable and never print the key itself.
  const keyRef = `$${apiKeyEnv}`;
  const snippet = toolId === 'cline' || toolId === 'cursor' || toolId === 'kilocode' || toolId === 'windsurf'
    ? [
        `${tool.name} configuration:`,
        `  API Provider: OpenAI Compatible`,
        `  Base URL:     ${normUrl}`,
        `  API Key:      ${apiKey ? redactKey(apiKey) : KEY_PLACEHOLDER}`,
        `  Model ID:     ${model}`,
      ].join('\n')
    : [
        `Export in your shell for ${tool.name}:`,
        ...Object.entries(tool.envFor({ baseUrl: normUrl, apiKey: keyRef, model })).map(([k, v]) => `  export ${k}="${v}"`),
      ].join('\n');

  return { mode: 'manual', filePath: null, content: `${snippet}\n` };
}

export function formatGainReport(data = {}) {
  const fmtUsd = (n) => `$${(Number(n) || 0).toFixed(4)}`;
  const fmtNum = (n) => (Number(n) || 0).toLocaleString('en-US');
  const lines = [
    'SentioGate ROI & Savings (rtk-style gain)',
    `  Requests:         ${fmtNum(data.total_requests)}`,
    `  Total spend:      ${fmtUsd(data.total_cost_usd)}`,
    `  Baseline spend:   ${fmtUsd(data.baseline_cost_usd)}`,
    `  Saved:            ${fmtUsd(data.saved_usd)} (${Number(data.savings_pct || 0).toFixed(2)}%)`,
    `  Weighted savings: ${fmtUsd(data.weighted_savings_usd)}`,
    `  429s rescued:     ${fmtNum(data.rate_limits_rescued)}`,
    `  Escalations:      ${fmtNum(data.escalations_triggered)}`,
  ];
  const comp = data.context_composition;
  if (comp) {
    const sum = (comp.tool_result_tokens || 0) + (comp.tool_use_input_tokens || 0) + (comp.duplicate_tokens || 0) + (comp.image_tokens || 0);
    if (sum > 0) {
      const bar = (val) => {
        const pct = Math.round((val / sum) * 100);
        const fill = Math.max(0, Math.min(20, Math.round(pct / 5)));
        return `${'#'.repeat(fill)}${'.'.repeat(20 - fill)} ${String(pct).padStart(3)}% (${fmtNum(val)} tok)`;
      };
      lines.push(
        '',
        'Context Composition (tracked buckets):',
        `  tool_result:    ${bar(comp.tool_result_tokens || 0)}`,
        `  tool_use_input: ${bar(comp.tool_use_input_tokens || 0)}`,
        `  duplicates:     ${bar(comp.duplicate_tokens || 0)}`,
        `  images:         ${bar(comp.image_tokens || 0)}`
      );
    }
  }
  return lines.join('\n');
}

export function helpText() {
  return [
    'SentioGate CLI — Zero-markup BYOK LLM router & coding-agent launcher',
    '',
    'Usage:',
    '  sentiogate run <tool> [--model auto-code] [--base-url URL] [--api-key-env VAR] [--dry-run] [-- <args...>]',
    '  sentiogate configure|init <tool> [--model auto-code] [--base-url URL] [--api-key KEY] [--api-key-env VAR] [--dry-run]',
    '  sentiogate gain [--json] [--base-url URL] [--api-key KEY]',
    '  sentiogate doctor [--base-url URL] [--api-key KEY]',
    '',
    'Prefer the environment variable (SENTIOGATE_API_KEY) to --api-key: a flag value can end up in shell history and in `ps`.',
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
    let configContent = '';
    if (toolId === 'codex' && !flags.modelGiven) {
      try {
        configContent = fsImpl.readFileSync(expandHome(TOOLS.codex.configPath, homeDir), 'utf8');
      } catch {
        // No readable config: the default model is passed.
      }
    }
    let spec;
    try {
      spec = buildRunSpec(toolId, { baseUrl: flags.baseUrl, apiKey, apiKeyEnv: flags.apiKeyEnv, model: flags.model, modelGiven: flags.modelGiven, configContent, passthrough });
    } catch (err) {
      stderr(`Error: ${err.message}`);
      return 1;
    }

    if (flags.dryRun) {
      const redactedEnv = Object.fromEntries(
        Object.entries(spec.env).map(([k, v]) => [k, /(KEY|TOKEN)/i.test(k) || k === flags.apiKeyEnv ? redactKey(v) : v])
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
      child.on('exit', (code, signal) => resolve(exitCodeFor(code, signal)));
    });
  }

  if (command === 'configure' || command === 'init') {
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
    // A tool that stores the key in its file gets no placeholder; the command stops before writing anything.
    if (KEY_IN_FILE.has(toolId) && !apiKey && !flags.dryRun) {
      stderr(`Error: ${flags.apiKeyEnv} is not set. Export it or pass --api-key KEY. Nothing was written.`);
      return 1;
    }
    const target = tool.configPath ? expandHome(tool.configPath, homeDir) : null;
    let existing = '';
    let existed = false;
    if (target) {
      try {
        existing = fsImpl.readFileSync(target, 'utf8');
        existed = true;
      } catch (err) {
        if (err?.code !== 'ENOENT') {
          stderr(`Error: could not read ${target}: ${err.message}. Nothing was written.`);
          return 1;
        }
      }
    }
    // S-L1: --dry-run never prints the full key.
    const keyForPlan = apiKey
      ? (flags.dryRun ? redactKey(apiKey) : apiKey)
      : (flags.dryRun && KEY_IN_FILE.has(toolId) ? KEY_PLACEHOLDER : '');
    let plan;
    try {
      plan = buildConfigurePlan(toolId, {
        baseUrl: flags.baseUrl,
        apiKey: keyForPlan,
        apiKeyEnv: flags.apiKeyEnv,
        model: flags.model,
        modelGiven: flags.modelGiven,
        homeDir,
      }, existing);
    } catch (err) {
      stderr(`Error: ${err.message}`);
      return 1;
    }
    if (plan.mode === 'manual' || flags.dryRun) {
      if (plan.filePath) stdout(`# Target: ${plan.filePath}`);
      stdout(plan.content.trimEnd());
      return 0;
    }
    // Keep the previous file (0600) before replacing it. An existing .bak is never overwritten.
    let backupPath = null;
    try {
      fsImpl.mkdirSync(path.dirname(plan.filePath), { recursive: true });
      if (existed && existing !== plan.content) {
        for (let n = 0; !backupPath; n++) {
          const candidate = `${plan.filePath}.bak${n ? `.${n}` : ''}`;
          try {
            fsImpl.writeFileSync(candidate, existing, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
            backupPath = candidate;
          } catch (err) {
            if (err?.code !== 'EEXIST') throw err;
          }
        }
        fsImpl.chmodSync(backupPath, 0o600);
      }
      // An existing file keeps its old mode (e.g. 0644) until chmod, so tighten it before the key is written.
      if (existed) fsImpl.chmodSync(plan.filePath, 0o600);
      fsImpl.writeFileSync(plan.filePath, plan.content, { encoding: 'utf8', mode: 0o600 });
      // Mode applies only when the file is created, so set it explicitly for existing files too.
      fsImpl.chmodSync(plan.filePath, 0o600);
    } catch (err) {
      stderr(`Error: could not write ${plan.filePath}: ${err.message}`);
      return 1;
    }
    stdout(`Configured ${tool.name} at ${plan.filePath} (model: ${plan.model ?? flags.model})`);
    if (backupPath) stdout(`Previous file saved to ${backupPath}`);
    return 0;
  }

  if (command === 'gain') {
    const apiKey = flags.apiKey || env[flags.apiKeyEnv] || '';
    if (!apiKey) {
      stderr(`Error: ${flags.apiKeyEnv} is not set. Export it or pass --api-key.`);
      return 1;
    }
    if (!fetchImpl) {
      stderr('Error: fetch is unavailable in this environment.');
      return 1;
    }
    const url = `${normalizeBaseUrl(flags.baseUrl)}/analytics/roi`;
    try {
      const res = await fetchImpl(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${apiKey}` },
      });
      if (!res.ok) {
        stderr(`Error: ${url} returned HTTP ${res.status}`);
        return 1;
      }
      const data = await res.json();
      stdout(flags.json ? JSON.stringify(data, null, 2) : formatGainReport(data));
      return 0;
    } catch (e) {
      stderr(`Error: failed to fetch ${url}: ${e?.message || 'unknown error'}`);
      return 1;
    }
  }

  if (command === 'doctor') {
    const base = normalizeBaseUrl(flags.baseUrl);
    const healthUrl = `${base.replace(/\/v1$/i, '')}/health`;
    const apiKey = flags.apiKey || env[flags.apiKeyEnv] || '';
    let healthOk = false;
    let healthStatus = 'unreachable';
    let keyOk = false;
    let keyStatus = 'not checked';
    if (fetchImpl) {
      try {
        const res = await fetchImpl(healthUrl, { method: 'GET' });
        healthOk = res.ok;
        healthStatus = `HTTP ${res.status}`;
      } catch (e) {
        healthStatus = e?.message || 'error';
      }
      // An authenticated call, so a wrong key is reported instead of OK.
      if (apiKey) {
        try {
          const res = await fetchImpl(`${base}/auth/me`, { method: 'GET', headers: { Authorization: `Bearer ${apiKey}` } });
          keyOk = res.ok;
          keyStatus = `HTTP ${res.status}`;
        } catch (e) {
          keyStatus = e?.message || 'error';
        }
      }
    }
    const keyLine = !apiKey ? 'NOT SET' : `${redactKey(apiKey)}`;
    const checkLine = !apiKey ? 'SKIPPED (no key)' : `${keyOk ? 'OK' : 'FAIL'} (${keyStatus})`;
    stdout(`SentioGate Doctor`);
    stdout(`  API key (${flags.apiKeyEnv}): ${keyLine}`);
    stdout(`  Key check (${base}/auth/me): ${checkLine}`);
    stdout(`  Endpoint (${healthUrl}): ${healthOk ? 'OK' : 'WARN'} (${healthStatus})`);
    return apiKey && keyOk && healthOk ? 0 : 1;
  }

  stderr(`Unknown command "${command}". Run "sentiogate --help" for usage.`);
  return 1;
}
