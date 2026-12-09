import path from "node:path";
import { fileURLToPath } from "node:url";

import { earlyExitCode, shouldStartDaemon, versionText } from "./cli.js";
import { loadConfig, type AppConfig } from "./config.js";
import { CodexExecClient } from "./codex/client.js";
import { exitCodeForStartupError } from "./exit.js";
import { loadDotEnv } from "./dotenv.js";
import { CardActionForwarder } from "./forward/card-action.js";
import { readStoredCard } from "./forward/card-file.js";
import { MentionForwarder } from "./forward/forwarder.js";
import { loadInteractiveCard } from "./feishu/card-message.js";
import { normalizeFeishuEvent } from "./feishu/events.js";
import {
  createLarkClients,
  fetchBotIdentity,
  LarkFeishuGateway,
  startFeishuListener,
} from "./feishu/lark.js";
import { probeWriterLock } from "./lock/probe.js";
import { log } from "./logging.js";
import { LlmSessionClassifier } from "./matcher/classifier.js";
import { GithubIssueTitles } from "./session/github.js";
import { StateStore } from "./session/store.js";
import { applySecretSources } from "./secrets.js";
import { Orchestrator } from "./router/orchestrator.js";

export async function main(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  loadDotEnv(path.resolve(".env"));
  applySecretSources(env);
  let config;
  try {
    config = loadConfig(env);
  } catch (error) {
    const exitCode = exitCodeForStartupError(error);
    if (exitCode !== undefined) {
      log("config.invalid", { message: error instanceof Error ? error.message : String(error) });
      process.exit(exitCode);
    }
    throw error;
  }

  log("daemon.starting", {
    mode: config.mode,
    chat_id: config.feishu.chatId,
    state_dir: config.stateDir,
  });

  const store = new StateStore(config.stateDir);
  const { client, wsClient } = createLarkClients(config.feishu);
  let botOpenId = config.feishu.botOpenId;
  if (!botOpenId) {
    try {
      const identity = await fetchBotIdentity(client);
      botOpenId = identity?.openId ?? "";
      if (identity?.name) log("feishu.bot", { name: identity.name });
    } catch (error) {
      log("feishu.bot_lookup_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (!botOpenId) {
    log("feishu.bot_open_id_missing", {
      message: "matching mentions by FEISHU_BOT_NAME only",
    });
  }

  if (config.mode === "forward") {
    await runForward(config, store, client, wsClient, botOpenId);
    return;
  }

  const codex = new CodexExecClient({
    bin: config.codex.bin,
    codexHome: config.codex.codexHome,
    allowedRoot: config.codex.allowedRoot,
    ...(config.codex.model ? { model: config.codex.model } : {}),
    log,
  });

  const orchestrator = new Orchestrator({
    allowedChatId: config.feishu.chatId,
    botOpenId,
    botName: config.feishu.botName,
    cwd: config.codex.cwd,
    githubRepo: config.github.repo,
    timeZone: config.timeZone,
    idleTimeoutMs: config.codex.idleTimeoutMs,
    hardTimeoutMs: config.codex.hardTimeoutMs,
    progressIntervalMs: config.progressIntervalMs,
    store,
    feishu: new LarkFeishuGateway(client),
    codex: {
      listSessions: async () => store.listBoundSessions(),
      run: (input) => codex.run(input),
    },
    classifier: new LlmSessionClassifier({
      model: config.classifier.model,
      baseUrl: config.classifier.baseUrl,
      apiKey: config.classifier.apiKey,
      log,
    }),
    locks: {
      status: (threadId) =>
        probeWriterLock({
          codexHome: config.codex.codexHome,
          threadId,
        }),
    },
    github: new GithubIssueTitles({ token: config.github.token, repo: config.github.repo }),
    log,
  });

  await orchestrator.recover();
  const lockTimer = setInterval(() => {
    void orchestrator.tickLocks().catch((error: unknown) => {
      log("lock.tick_failed", { error: error instanceof Error ? error.message : String(error) });
    });
  }, config.lockPollMs);
  lockTimer.unref?.();

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log("daemon.stopping", { signal });
    clearInterval(lockTimer);
    wsClient.close();
    await codex.close();
    store.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  startFeishuListener(wsClient, (data) => {
    const message = normalizeFeishuEvent(data);
    if (!message) {
      log("listener.event_filtered", { reason: "unrecognized event" });
      return;
    }
    orchestrator.accept(message);
  });
}

function runForward(
  config: AppConfig,
  store: StateStore,
  client: ReturnType<typeof createLarkClients>["client"],
  wsClient: ReturnType<typeof createLarkClients>["wsClient"],
  botOpenId: string,
): void {
  const forwarder = new MentionForwarder({
    allowedChatId: config.feishu.chatId,
    botOpenId,
    botName: config.feishu.botName,
    webhookUrl: config.forward.url,
    webhookToken: config.forward.token,
    maxAttempts: config.forward.maxAttempts,
    store,
    log,
  });
  forwarder.recover();
  const cardActions = new CardActionForwarder({
    webhookUrl: config.forward.url,
    webhookToken: config.forward.token,
    allowlist: config.cardOperatorAllowlist,
    store,
    timeZone: config.timeZone,
    loadCard: (messageId) => loadInteractiveCard(client, messageId),
    readCardFile: (name) => readStoredCard(config.cardDir, name),
    log,
  });
  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log("daemon.stopping", { signal });
    wsClient.close();
    store.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  startFeishuListener(
    wsClient,
    (data) => {
      const message = normalizeFeishuEvent(data);
      if (!message) {
        log("listener.event_filtered", { reason: "unrecognized event" });
        return;
      }
      forwarder.accept(message);
    },
    (data) => cardActions.handle(data),
  );
}

function thisModulePath(): string {
  const url = import.meta.url;
  if (typeof url !== "string" || url.length === 0) return "";
  return fileURLToPath(url);
}

if (shouldStartDaemon(process.argv, process.execPath, thisModulePath())) {
  const early = earlyExitCode(process.argv);
  if (early === 0) {
    process.stdout.write(`${versionText()}\n`);
    process.exit(early);
  }
  main().catch((error: unknown) => {
    log("daemon.crashed", { error: error instanceof Error ? error.message : String(error) });
    process.exit(1);
  });
}
