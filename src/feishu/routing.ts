export type ThreadRoute = { kind: "existing-topic"; threadId: string } | { kind: "start-topic" };

/**
 * A message that is already inside a topic stays there.
 * A mention on the main group timeline must open a new topic (reply in thread).
 * There is no route that posts onto the main group timeline.
 */
export function decideRoute(message: { threadId?: string | null }): ThreadRoute {
  const threadId = message.threadId?.trim();
  if (threadId) return { kind: "existing-topic", threadId };
  return { kind: "start-topic" };
}
