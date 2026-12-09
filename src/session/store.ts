import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

import { assertNotCodexStateDatabase } from "../codex/confine.js";
import type { InboundMessage } from "../feishu/events.js";

export interface StoredJob {
  messageId: string;
  payload: InboundMessage;
  status: "inflight" | "blocked" | "done";
  phase: "claimed" | "submitted" | "done";
  topicKey: string | null;
  codexThreadId: string | null;
  title: string | null;
  createdSession: boolean;
}

export interface TopicBinding {
  feishuThreadId: string;
  codexThreadId: string;
  title: string;
  created: boolean;
  confirmed: boolean;
  /** Session id the last confirmation message named. Null until we confirm. */
  confirmedSessionId: string | null;
}

export interface JobPatch {
  status?: StoredJob["status"];
  phase?: StoredJob["phase"];
  topicKey?: string | null;
  codexThreadId?: string | null;
  title?: string | null;
  createdSession?: boolean;
}

export class StateStore {
  private readonly db: DatabaseSync;
  private readonly eventLog: string;
  private readonly insertJob: StatementSync;

  constructor(stateDir: string) {
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(path.join(stateDir, "logs"), { recursive: true });
    const dbPath = path.join(stateDir, "state.sqlite");
    assertNotCodexStateDatabase(dbPath);
    this.eventLog = path.join(stateDir, "events.jsonl");
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS processed_messages (
        message_id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        phase TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        topic_key TEXT,
        codex_thread_id TEXT,
        title TEXT,
        created_session INTEGER NOT NULL DEFAULT 0,
        claimed_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS topic_bindings (
        feishu_thread_id TEXT PRIMARY KEY,
        codex_thread_id TEXT NOT NULL,
        title TEXT NOT NULL,
        created INTEGER NOT NULL,
        confirmed INTEGER NOT NULL,
        confirmed_session_id TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS lock_notices (
        codex_thread_id TEXT NOT NULL,
        topic_key TEXT NOT NULL,
        posted_at INTEGER NOT NULL,
        PRIMARY KEY (codex_thread_id, topic_key)
      );
      CREATE TABLE IF NOT EXISTS forwards (
        message_id TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL,
        http_status INTEGER,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS card_submissions (
        open_message_id TEXT PRIMARY KEY,
        card_json TEXT,
        created_at INTEGER NOT NULL
      );
    `);
    this.ensureBindingColumn();
    this.insertJob = this.db.prepare(`
      INSERT OR IGNORE INTO processed_messages (
        message_id, status, phase, payload_json, topic_key, codex_thread_id, title,
        created_session, claimed_at, updated_at
      ) VALUES (?, 'inflight', 'claimed', ?, NULL, NULL, NULL, 0, ?, ?)
    `);
  }

  claim(message: InboundMessage): "new" | "duplicate" {
    const now = Date.now();
    const result = this.insertJob.run(message.messageId, JSON.stringify(message), now, now);
    if (Number(result.changes) === 0) return "duplicate";
    this.appendEvent("message.claimed", { messageId: message.messageId });
    return "new";
  }

  getJob(messageId: string): StoredJob | undefined {
    const row = this.db
      .prepare("SELECT * FROM processed_messages WHERE message_id = ?")
      .get(messageId) as Record<string, unknown> | undefined;
    return row ? rowToJob(row) : undefined;
  }

  updateJob(messageId: string, patch: JobPatch): void {
    const current = this.getJob(messageId);
    if (!current) return;
    const next: StoredJob = {
      ...current,
      status: patch.status ?? current.status,
      phase: patch.phase ?? current.phase,
      topicKey: patch.topicKey === undefined ? current.topicKey : patch.topicKey,
      codexThreadId:
        patch.codexThreadId === undefined ? current.codexThreadId : patch.codexThreadId,
      title: patch.title === undefined ? current.title : patch.title,
      createdSession: patch.createdSession ?? current.createdSession,
    };
    this.db
      .prepare(
        `UPDATE processed_messages
         SET status = ?, phase = ?, topic_key = ?, codex_thread_id = ?, title = ?,
             created_session = ?, updated_at = ?
         WHERE message_id = ?`,
      )
      .run(
        next.status,
        next.phase,
        next.topicKey,
        next.codexThreadId,
        next.title,
        next.createdSession ? 1 : 0,
        Date.now(),
        messageId,
      );
  }

  markDone(messageId: string): void {
    this.updateJob(messageId, { status: "done", phase: "done" });
    this.appendEvent("message.done", { messageId });
  }

  listRecoverable(): StoredJob[] {
    const rows = this.db
      .prepare("SELECT * FROM processed_messages WHERE status != 'done' ORDER BY claimed_at ASC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => rowToJob(row));
  }

  getBinding(feishuThreadId: string): TopicBinding | undefined {
    const row = this.db
      .prepare("SELECT * FROM topic_bindings WHERE feishu_thread_id = ?")
      .get(feishuThreadId) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      feishuThreadId: String(row.feishu_thread_id),
      codexThreadId: String(row.codex_thread_id),
      title: String(row.title),
      created: Number(row.created) === 1,
      confirmed: Number(row.confirmed) === 1,
      confirmedSessionId:
        row.confirmed_session_id == null ? null : String(row.confirmed_session_id),
    };
  }

  listBoundSessions(): Array<{ id: string; title: string }> {
    const rows = this.db
      .prepare("SELECT codex_thread_id AS id, title FROM topic_bindings ORDER BY created_at DESC")
      .all();
    const titles = new Map<string, string>();
    for (const row of rows) {
      const id = String(row.id);
      if (!titles.has(id)) titles.set(id, String(row.title));
    }
    return Array.from(titles, ([id, title]) => ({ id, title }));
  }

  upsertBinding(binding: TopicBinding): void {
    this.db
      .prepare(
        `INSERT INTO topic_bindings (
           feishu_thread_id, codex_thread_id, title, created, confirmed, confirmed_session_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(feishu_thread_id) DO UPDATE SET
           codex_thread_id = excluded.codex_thread_id,
           title = excluded.title,
           created = excluded.created,
           confirmed = excluded.confirmed,
           confirmed_session_id = excluded.confirmed_session_id`,
      )
      .run(
        binding.feishuThreadId,
        binding.codexThreadId,
        binding.title,
        binding.created ? 1 : 0,
        binding.confirmed ? 1 : 0,
        binding.confirmedSessionId,
        Date.now(),
      );
    this.appendEvent("topic.bound", {
      feishuThreadId: binding.feishuThreadId,
      codexThreadId: binding.codexThreadId,
      confirmed: binding.confirmed,
    });
  }

  hasLockNotice(codexThreadId: string, topicKey: string): boolean {
    const row = this.db
      .prepare("SELECT 1 AS ok FROM lock_notices WHERE codex_thread_id = ? AND topic_key = ?")
      .get(codexThreadId, topicKey) as { ok?: number } | undefined;
    return Boolean(row);
  }

  recordLockNotice(codexThreadId: string, topicKey: string): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO lock_notices (codex_thread_id, topic_key, posted_at) VALUES (?, ?, ?)`,
      )
      .run(codexThreadId, topicKey, Date.now());
  }

  claimCardSubmission(openMessageId: string): "new" | "duplicate" {
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO card_submissions (open_message_id, card_json, created_at) VALUES (?, NULL, ?)`,
      )
      .run(openMessageId, Date.now());
    return Number(result.changes) === 1 ? "new" : "duplicate";
  }

  completeCardSubmission(openMessageId: string, card: unknown): void {
    this.db
      .prepare(`UPDATE card_submissions SET card_json = ? WHERE open_message_id = ?`)
      .run(JSON.stringify(card), openMessageId);
  }

  getCardSubmission(openMessageId: string): Record<string, unknown> | null {
    const row = this.db
      .prepare(`SELECT card_json FROM card_submissions WHERE open_message_id = ?`)
      .get(openMessageId) as { card_json?: string | null } | undefined;
    if (!row?.card_json) return null;
    const parsed = JSON.parse(row.card_json) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  }

  releaseCardSubmission(openMessageId: string): void {
    this.db
      .prepare(`DELETE FROM card_submissions WHERE open_message_id = ? AND card_json IS NULL`)
      .run(openMessageId);
  }

  insertForward(messageId: string, payload: unknown): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO forwards (message_id, payload_json, status, attempts, http_status, updated_at)
         VALUES (?, ?, 'queued', 0, NULL, ?)`,
      )
      .run(messageId, JSON.stringify(payload), Date.now());
  }

  getForward(messageId: string): ForwardRecord | undefined {
    const row = this.db.prepare("SELECT * FROM forwards WHERE message_id = ?").get(messageId) as
      Record<string, unknown> | undefined;
    return row ? rowToForward(row) : undefined;
  }

  markForward(
    messageId: string,
    status: ForwardStatus,
    attempts: number,
    httpStatus: number | null,
  ): void {
    this.db
      .prepare(
        `UPDATE forwards SET status = ?, attempts = ?, http_status = ?, updated_at = ? WHERE message_id = ?`,
      )
      .run(status, attempts, httpStatus, Date.now(), messageId);
  }

  listRetryableForwards(): ForwardRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM forwards WHERE status IN ('queued', 'failed') ORDER BY updated_at ASC`,
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => rowToForward(row));
  }

  clearLockNotices(codexThreadId: string): void {
    this.db.prepare("DELETE FROM lock_notices WHERE codex_thread_id = ?").run(codexThreadId);
  }

  appendEvent(event: string, fields: Record<string, unknown>): void {
    const line = JSON.stringify({ ts: new Date().toISOString(), event, ...fields });
    appendFileSync(this.eventLog, `${line}\n`);
  }

  close(): void {
    this.db.close();
  }

  private ensureBindingColumn(): void {
    const columns = this.db.prepare("PRAGMA table_info(topic_bindings)").all() as Array<{
      name: string;
    }>;
    if (columns.some((column) => column.name === "confirmed_session_id")) return;
    this.db.exec("ALTER TABLE topic_bindings ADD COLUMN confirmed_session_id TEXT");
  }
}

export type ForwardStatus = "queued" | "sending" | "sent" | "rejected" | "failed";

export interface ForwardRecord {
  messageId: string;
  payload: unknown;
  status: ForwardStatus;
  attempts: number;
  httpStatus: number | null;
}

function rowToForward(row: Record<string, unknown>): ForwardRecord {
  const status = String(row.status);
  const known: ForwardStatus[] = ["queued", "sending", "sent", "rejected", "failed"];
  return {
    messageId: String(row.message_id),
    payload: JSON.parse(String(row.payload_json)) as unknown,
    status: known.includes(status as ForwardStatus) ? (status as ForwardStatus) : "failed",
    attempts: Number(row.attempts) || 0,
    httpStatus: row.http_status == null ? null : Number(row.http_status),
  };
}

function rowToJob(row: Record<string, unknown>): StoredJob {
  const payload = JSON.parse(String(row.payload_json)) as InboundMessage;
  const status = String(row.status);
  const phase = String(row.phase);
  return {
    messageId: String(row.message_id),
    payload,
    status: status === "blocked" || status === "done" ? status : "inflight",
    phase: phase === "submitted" || phase === "done" ? phase : "claimed",
    topicKey: row.topic_key == null ? null : String(row.topic_key),
    codexThreadId: row.codex_thread_id == null ? null : String(row.codex_thread_id),
    title: row.title == null ? null : String(row.title),
    createdSession: Number(row.created_session) === 1,
  };
}
