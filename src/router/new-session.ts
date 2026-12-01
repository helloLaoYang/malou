/**
 * The user is telling us the bound Codex session is the wrong one.
 * "不要新建" stays on the current session.
 */
export function requestsNewSession(text: string): boolean {
  const flat = text.replace(/\s+/g, "");
  if (flat.includes("不要新建")) return false;
  return /新建一个会话|请新建会话|新建会话进行处理/.test(flat);
}
