export function buildTurnPrompt(input: {
  text: string;
  context?: string;
  issueNumber?: number;
  issueTitle?: string | null;
  repo: string;
}): string {
  const lines = ["这是飞书话题里 @ 吗喽 的消息。请只在当前仓库内完成请求。"];
  if (input.issueNumber !== undefined) {
    lines.push(
      input.issueTitle
        ? `相关 GitHub #${input.issueNumber}：${input.issueTitle}（${input.repo}）`
        : `相关编号：#${input.issueNumber}`,
    );
  }
  const context = input.context?.trim();
  const text = input.text.trim();
  if (context && context !== text) {
    lines.push("", "话题上下文：", context);
  }
  lines.push("", "最新消息：", text || "（仅 @，没有附加文本）");
  return lines.join("\n");
}
