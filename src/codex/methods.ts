/**
 * Codex app-server JSON-RPC method names.
 *
 * Verified against the public app-server docs on 2026-11-30:
 * https://learn.chatgpt.com/docs/app-server
 * and the protocol types in openai/codex `codex-rs/app-server-protocol`
 * (`thread/name/set` params are camelCase `threadId` + `name`,
 * `thread/unsubscribe` takes `threadId`,
 * `turn/start` takes `sandboxPolicy.type = "workspaceWrite"` with boolean `networkAccess`,
 * `turn/interrupt` takes `threadId` + `turnId`).
 *
 * Wire messages omit the `"jsonrpc":"2.0"` header.
 * This daemon never sends `thread/fork` and never spawns `codex exec`.
 */
export const CodexMethod = {
  initialize: "initialize",
  initialized: "initialized",
  threadStart: "thread/start",
  threadResume: "thread/resume",
  threadList: "thread/list",
  threadNameSet: "thread/name/set",
  threadUnsubscribe: "thread/unsubscribe",
  turnStart: "turn/start",
  turnInterrupt: "turn/interrupt",
} as const;

export type CodexMethodName = (typeof CodexMethod)[keyof typeof CodexMethod];

export const CodexNotification = {
  turnStarted: "turn/started",
  turnCompleted: "turn/completed",
  itemStarted: "item/started",
  itemCompleted: "item/completed",
  agentMessageDelta: "item/agentMessage/delta",
  commandOutputDelta: "item/commandExecution/outputDelta",
  threadClosed: "thread/closed",
} as const;

export const ApprovalRequest = {
  command: "item/commandExecution/requestApproval",
  fileChange: "item/fileChange/requestApproval",
  permissions: "item/permissions/requestApproval",
  elicitation: "mcpServer/elicitation/request",
} as const;

/** `thread/list` defaults to cli+vscode only. Include app-server threads we create. */
export const THREAD_LIST_SOURCE_KINDS = [
  "cli",
  "vscode",
  "exec",
  "appServer",
  "subAgent",
  "subAgentReview",
  "subAgentCompact",
  "subAgentThreadSpawn",
  "subAgentOther",
  "unknown",
] as const;

export const CLIENT_NAME = "cn.mimiron.lark-mention";

export const WRITER_LOCK_SNIPPET = "already has an active writer";
