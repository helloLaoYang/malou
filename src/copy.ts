export const CONFIRMATION_LEAD = "已读，已关联 Codex 会话";

export const LOCK_NOTICE =
  "该 Codex 会话正被其他写入者占用（already has an active writer）。本条已排队，锁释放后会自动继续，不会新开会话。";

export const RESTART_NOTICE =
  "上次处理在提交 Codex 之后被重启打断，为避免重复执行，这条消息不再重放。如需继续，请再 @ 我一次。";

export const DISCONNECT_NOTICE =
  "Codex app-server 中途断开，本话题在这一轮阻塞。没有创建或更新 PR。写入锁已释放。";

export function confirmationMessage(title: string, created: boolean): string {
  return `${CONFIRMATION_LEAD}\n${created ? "已新建" : "已关联"}：${title}`;
}
