import { isRecord, asString } from "../json.js";
import type { LogFn } from "../logging.js";
import { rankCandidates, type TitleCandidate } from "./rank.js";

export interface ClassifierInput {
  topicText: string;
  issueRefs: readonly number[];
  issueTitle?: string;
}

export interface SessionClassifier {
  match(input: ClassifierInput, candidates: readonly TitleCandidate[]): Promise<string | null>;
}

export function deterministicMatch(
  issueNumbers: readonly number[],
  candidates: readonly TitleCandidate[],
): string | null {
  const hits = new Set<string>();
  for (const issue of issueNumbers) {
    const token = `[#${issue}]`;
    for (const candidate of candidates) {
      if (candidate.title.includes(token)) hits.add(candidate.threadId);
    }
  }
  if (hits.size !== 1) return null;
  return [...hits][0] ?? null;
}

export function interpretClassifierPayload(
  raw: string,
  allowed: ReadonlySet<string>,
): string | null {
  const trimmed = raw
    .trim()
    .replace(/^```(?:json)?/i, "")
    .replace(/```$/, "")
    .trim();
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed.slice(start, end + 1)) as unknown;
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const threadId = parsed.threadId;
  if (threadId === null) return null;
  const id = asString(threadId);
  if (!id || !allowed.has(id)) return null;
  return id;
}

export class LlmSessionClassifier implements SessionClassifier {
  constructor(
    private readonly options: {
      model: string;
      baseUrl: string;
      apiKey: string;
      fetchImpl?: typeof fetch;
      log?: LogFn;
    },
  ) {}

  async match(
    input: ClassifierInput,
    candidates: readonly TitleCandidate[],
  ): Promise<string | null> {
    if (candidates.length === 0) return null;
    const ranked = rankCandidates(candidates, input.issueRefs, 200);
    if (!this.options.apiKey) {
      this.options.log?.("matcher.classifier_fallback", { reason: "missing api key" });
      return deterministicMatch(input.issueRefs, ranked);
    }
    try {
      const id = await this.ask(input, ranked);
      if (id) return id;
      return null;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.options.log?.("matcher.classifier_failed", { error: message });
      return deterministicMatch(input.issueRefs, ranked);
    }
  }

  private async ask(
    input: ClassifierInput,
    candidates: readonly TitleCandidate[],
  ): Promise<string | null> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const response = await fetchImpl(`${this.options.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.options.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: this.options.model,
        temperature: 0,
        messages: [
          {
            role: "system",
            content:
              "你是 Codex 会话匹配器。根据飞书话题判断应该续接哪一个已有会话。只输出 JSON：" +
              '{"threadId":"<候选 threadId>"} 或 {"threadId": null}。无法确定时返回 null。threadId 必须来自候选。',
          },
          {
            role: "user",
            content: JSON.stringify({
              issueRefs: input.issueRefs,
              issueTitle: input.issueTitle ?? null,
              topicText: input.topicText.slice(0, 4000),
              candidates: candidates.map((candidate) => ({
                threadId: candidate.threadId,
                title: candidate.title,
              })),
            }),
          },
        ],
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`classifier HTTP ${response.status}`);
    const body = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = body.choices?.[0]?.message?.content ?? "";
    return interpretClassifierPayload(
      content,
      new Set(candidates.map((candidate) => candidate.threadId)),
    );
  }
}
