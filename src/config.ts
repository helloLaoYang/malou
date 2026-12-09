import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

import { ConfigError } from "./exit.js";
import { isRecord } from "./json.js";
import { defaultCodexHome, defaultConfigPath, defaultStateDir } from "./paths.js";
import { resolveInsideRoot } from "./codex/confine.js";

const FEISHU_APP_ID = /^cli_[0-9a-fA-F]{16}$/;

export interface AppConfig {
  feishu: {
    appId: string;
    appSecret: string;
    chatId: string;
    botOpenId: string;
    botName: string;
    domain: string;
  };
  codex: {
    bin: string;
    cwd: string;
    allowedRoot: string;
    codexHome: string;
    model: string;
    idleTimeoutMs: number;
    hardTimeoutMs: number;
  };
  github: {
    token: string;
    repo: string;
  };
  classifier: {
    model: string;
    baseUrl: string;
    apiKey: string;
  };
  stateDir: string;
  timeZone: string;
  lockPollMs: number;
  progressIntervalMs: number;
  logLevel: string;
  mode: "forward" | "codex";
  /** Empty means any operator may click a card. Compared against open_id. */
  cardOperatorAllowlist: readonly string[];
  cardDir: string;
  forward: {
    url: string;
    token: string;
    maxAttempts: number;
  };
}

export interface LoadConfigOptions {
  homeDir?: string;
  configPath?: string;
  binExists?: (bin: string, envPath: string | undefined) => boolean;
}

export function loadConfig(env: NodeJS.ProcessEnv, options: LoadConfigOptions = {}): AppConfig {
  const home = options.homeDir ?? env.HOME ?? "";
  const fileConfig = readConfigFile(env, home, options.configPath);
  const feishu = asSection(fileConfig.feishu);
  const codex = asSection(fileConfig.codex);
  const github = asSection(fileConfig.github);
  const classifier = asSection(fileConfig.classifier);

  const appId = pick(env.FEISHU_APP_ID, feishu.appId, "");
  const appSecret = pick(env.FEISHU_APP_SECRET, feishu.appSecret, "");
  const chatId = pick(env.FEISHU_CHAT_ID, feishu.chatId, "");
  const cwdInput = pick(env.INFRA_MON_ROOT, env.CODEX_CWD, codex.cwd, "");
  const allowedInput = pick(env.CODEX_ALLOWED_ROOT, codex.allowedRoot, cwdInput);
  const idleTimeoutMs = pickNumber(env.CODEX_IDLE_TIMEOUT_MS, codex.idleTimeoutMs, 30 * 60 * 1000);
  const hardTimeoutMs = pickNumber(
    env.CODEX_HARD_TIMEOUT_MS,
    codex.hardTimeoutMs,
    4 * 60 * 60 * 1000,
  );

  if (!FEISHU_APP_ID.test(appId)) {
    throw new ConfigError(
      "FEISHU_APP_ID must look like cli_ plus 16 hex characters (the WebSocket client rejects anything else)",
    );
  }
  if (!appSecret.trim() || appSecret === "replace-me") {
    throw new ConfigError("FEISHU_APP_SECRET is missing");
  }
  if (!chatId.trim() || chatId === "oc_replace_me") {
    throw new ConfigError("FEISHU_CHAT_ID is missing (the 「开发测试」 group chat_id)");
  }

  const mode = parseMode(pick(env.MALOU_MODE, fileConfig.mode, "forward"));
  const stateDir = pick(env.LARK_MENTION_STATE_DIR, fileConfig.stateDir, defaultStateDir(home));
  if (!path.isAbsolute(stateDir)) {
    throw new ConfigError("LARK_MENTION_STATE_DIR must be an absolute path");
  }
  const repo = pick(env.GITHUB_REPO, github.repo, "mimironhz/issues");
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    throw new ConfigError("GITHUB_REPO must look like owner/name");
  }

  const shared = {
    feishu: {
      appId,
      appSecret,
      chatId,
      botOpenId: pick(env.FEISHU_BOT_OPEN_ID, feishu.botOpenId, ""),
      botName: pick(env.FEISHU_BOT_NAME, feishu.botName, "冯杨的吗喽"),
      domain: pick(env.FEISHU_DOMAIN, feishu.domain, "https://open.feishu.cn"),
    },
    github: {
      token: pick(env.GITHUB_TOKEN, github.token, ""),
      repo,
    },
    classifier: {
      model: pick(env.CLASSIFIER_MODEL, classifier.model, "gpt-6-luna"),
      baseUrl: pick(
        env.CLASSIFIER_BASE_URL,
        classifier.baseUrl,
        "https://api.openai.com/v1",
      ).replace(/\/$/, ""),
      apiKey: pick(env.CLASSIFIER_API_KEY, env.OPENAI_API_KEY, classifier.apiKey, ""),
    },
    stateDir,
    timeZone: pick(env.LARK_MENTION_TIMEZONE, fileConfig.timeZone, "Asia/Shanghai"),
    lockPollMs: pickNumber(env.LARK_MENTION_LOCK_POLL_MS, fileConfig.lockPollMs, 5000),
    progressIntervalMs: pickNumber(
      env.LARK_MENTION_PROGRESS_INTERVAL_MS,
      fileConfig.progressIntervalMs,
      15000,
    ),
    logLevel: pick(env.LOG_LEVEL, fileConfig.logLevel, "info"),
    mode,
    cardOperatorAllowlist: readAllowlist(env, fileConfig),
    cardDir: readCardDir(env, fileConfig, stateDir),
  };

  if (mode === "forward") {
    return {
      ...shared,
      forward: readForwardConfig(env, fileConfig),
      codex: unusedCodexConfig(),
    };
  }

  if (!path.isAbsolute(cwdInput)) {
    throw new ConfigError("INFRA_MON_ROOT / codex.cwd must be an absolute path");
  }
  if (!path.isAbsolute(allowedInput)) {
    throw new ConfigError("CODEX_ALLOWED_ROOT must be an absolute path");
  }

  const allowedRoot = assertDirectory(allowedInput, "CODEX_ALLOWED_ROOT");
  const cwd = assertDirectory(cwdInput, "INFRA_MON_ROOT");
  try {
    resolveInsideRoot(cwd, allowedRoot);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ConfigError(message, { cause: error });
  }

  const bin = pick(env.CODEX_BIN, codex.bin, "codex");
  const binExists = options.binExists ?? executableOnPath;
  if (!binExists(bin, env.PATH)) {
    throw new ConfigError(`Codex binary not found: ${bin}`);
  }
  if (idleTimeoutMs <= 0 || hardTimeoutMs <= 0) {
    throw new ConfigError("CODEX_IDLE_TIMEOUT_MS and CODEX_HARD_TIMEOUT_MS must be positive");
  }

  return {
    ...shared,
    forward: { url: "", token: "", maxAttempts: 4 },
    codex: {
      bin,
      cwd,
      allowedRoot,
      codexHome: pick(env.CODEX_HOME, codex.codexHome, defaultCodexHome(home, env.CODEX_HOME)),
      model: pick(env.CODEX_MODEL, codex.model, ""),
      idleTimeoutMs,
      hardTimeoutMs,
    },
  };
}

function readCardDir(
  env: NodeJS.ProcessEnv,
  fileConfig: Record<string, unknown>,
  stateDir: string,
): string {
  const requested = pick(env.LARK_MENTION_CARD_DIR, fileConfig.cardDir, "");
  const dir = requested || path.join(stateDir, "card-test");
  if (!path.isAbsolute(dir)) {
    throw new ConfigError("LARK_MENTION_CARD_DIR must be an absolute path");
  }
  return dir;
}

function readAllowlist(env: NodeJS.ProcessEnv, fileConfig: Record<string, unknown>): string[] {
  if (env.MALOU_CARD_OPERATOR_ALLOWLIST !== undefined) {
    return parseAllowlist(env.MALOU_CARD_OPERATOR_ALLOWLIST);
  }
  return parseAllowlist(fileConfig.cardOperatorAllowlist);
}

function parseAllowlist(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((item) => (typeof item === "string" ? item.trim() : "")).filter(Boolean);
  }
  if (typeof value !== "string") return [];
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseMode(value: string): "forward" | "codex" {
  if (value === "forward" || value === "codex") return value;
  throw new ConfigError("MALOU_MODE must be forward or codex");
}

function readForwardConfig(
  env: NodeJS.ProcessEnv,
  fileConfig: Record<string, unknown>,
): AppConfig["forward"] {
  const grok = asSection(fileConfig.grok);
  const url = pick(env.GROK_WEBHOOK_URL, grok.url);
  const token = pick(env.GROK_WEBHOOK_TOKEN, grok.token);
  if (!url) throw new ConfigError("GROK_WEBHOOK_URL is missing");
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ConfigError("GROK_WEBHOOK_URL must be an http(s) URL");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new ConfigError("GROK_WEBHOOK_URL must be an http(s) URL");
  }
  if (!token || token === "replace-me") throw new ConfigError("GROK_WEBHOOK_TOKEN is missing");
  const maxAttempts = pickNumber(env.GROK_WEBHOOK_MAX_ATTEMPTS, grok.maxAttempts, 4);
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 8) {
    throw new ConfigError("GROK_WEBHOOK_MAX_ATTEMPTS must be an integer from 1 to 8");
  }
  return { url, token, maxAttempts };
}

function unusedCodexConfig(): AppConfig["codex"] {
  return {
    bin: "",
    cwd: "",
    allowedRoot: "",
    codexHome: "",
    model: "",
    idleTimeoutMs: 1_800_000,
    hardTimeoutMs: 14_400_000,
  };
}

function readConfigFile(
  env: NodeJS.ProcessEnv,
  home: string,
  explicit: string | undefined,
): Record<string, unknown> {
  const requested = explicit ?? env.LARK_MENTION_CONFIG;
  const candidates = requested
    ? [requested]
    : [defaultConfigPath(home), path.resolve("config.json")].filter((item) => existsSync(item));
  if (requested && !existsSync(requested)) {
    throw new ConfigError(`config file not found: ${requested}`);
  }
  const file = candidates.find((item) => existsSync(item));
  if (!file) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`config file is not valid JSON (${file}): ${message}`);
  }
  if (!isRecord(parsed)) throw new ConfigError(`config file must be a JSON object (${file})`);
  return parsed;
}

function asSection(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function pick(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return "";
}

function pickNumber(envValue: string | undefined, fileValue: unknown, fallback: number): number {
  const raw = envValue?.trim() ? envValue : fileValue;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) {
      throw new ConfigError(`expected a number, got ${raw}`);
    }
    return parsed;
  }
  return fallback;
}

function assertDirectory(input: string, label: string): string {
  let stat;
  try {
    stat = statSync(input);
  } catch {
    throw new ConfigError(`${label} does not exist: ${input}`);
  }
  if (!stat.isDirectory()) throw new ConfigError(`${label} is not a directory: ${input}`);
  return realpathSync(input);
}

function executableOnPath(bin: string, envPath: string | undefined): boolean {
  if (bin.includes("/") || bin.includes("\\")) return existsSync(bin);
  for (const dir of (envPath ?? "").split(path.delimiter)) {
    if (!dir) continue;
    if (existsSync(path.join(dir, bin))) return true;
  }
  return false;
}
