import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures/feishu-real");

export interface FixtureMessage {
  message_id: string;
  text: string;
  sender_kind?: string;
  thread_id?: string | null;
}

export interface FixtureJob {
  message_id: string;
  route_reason?: string;
  received_at: { iso: string };
  session?: { id: string; kind?: string; title?: string | null };
  event: {
    content: string;
    chat_id?: string | null;
    thread_id?: string | null;
    root_id?: string | null;
    reply_to?: string | null;
    sender_id?: string | null;
    sender_name?: string | null;
  };
}

export interface TopicFixture {
  id: string;
  title: string;
  thread_id: string | null;
  jobs: FixtureJob[];
  messages: FixtureMessage[];
  sessions: Array<{ id: string; kind?: string; title?: string | null }>;
}

export interface FilterSample {
  message_id: string;
  chat_id?: string;
  thread_id?: string;
  root_id?: string;
  reply_to?: string;
  sender_id?: string;
  mention_ids?: string[];
  has_thread?: boolean;
}

export interface LoadedFixtures {
  topics: TopicFixture[];
  issueTitles: Map<number, string>;
  scenarios: {
    messageFilter: {
      samples: {
        bot_is_not_mentioned: FilterSample[];
        mentions_missing: FilterSample[];
        accepted_in_thread: FilterSample[];
        accepted_main_group: FilterSample[];
      };
    };
    timeout: { historical_timeout: { elapsed_ms_after_ack: number } };
  };
}

export function loadFixtures(): LoadedFixtures {
  const topicDir = path.join(root, "topics");
  const topics = readdirSync(topicDir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => JSON.parse(readFileSync(path.join(topicDir, name), "utf8")) as TopicFixture);
  const issueTitles = new Map<number, string>();
  for (const topic of topics) {
    const titled = topic.title.match(/^(.+?)\s+#(\d+)/);
    if (titled?.[1] && titled[2]) issueTitles.set(Number(titled[2]), titled[1]);
    for (const session of topic.sessions ?? []) {
      const match = (session.title ?? "").match(/\[#(\d+)\]\s+(.+)$/);
      if (match?.[1] && match[2]) issueTitles.set(Number(match[1]), match[2]);
    }
  }
  if (!issueTitles.has(830)) issueTitles.set(830, "人员管理");
  const messageFilter = JSON.parse(
    readFileSync(path.join(root, "scenarios/scenario-message-filter.json"), "utf8"),
  ) as LoadedFixtures["scenarios"]["messageFilter"];
  const timeout = JSON.parse(
    readFileSync(path.join(root, "scenarios/scenario-timeout-resume.json"), "utf8"),
  ) as LoadedFixtures["scenarios"]["timeout"];
  return { topics, issueTitles, scenarios: { messageFilter, timeout } };
}
