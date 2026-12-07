/**
 * 会话作用域：session / cwd / pending 队列的唯一 key。
 *
 *  - 私聊：`chatId`
 *  - 话题群：`chatId:threadId`（每个话题独立）
 *  - 普通群：`chatId:user:<senderId>`（按人）
 *
 * 普通群为什么按人而不是按群：一个群共用一个 session 时，任何人的长任务都会把
 * 其他人挡在 `run-already-active` 后面；按人隔离后不同人天然并行，同一个人的
 * 追问也天然接回上一轮，不需要额外的「任务路线」状态。
 *
 * 话题群的 `threadId` 是飞书真实的话题 id（`omt_...`），不是消息 id（`om_...`）。
 * 不能拿消息 id 代替：话题内追问带的是 `omt_...`，两边对不上就会新开会话。
 */
export type ScopeChatMode = 'p2p' | 'group' | 'topic';

export function scopeIdFor(input: {
  chatId: string;
  chatType: string;
  mode: ScopeChatMode;
  threadId?: string;
  senderId: string;
}): string {
  if (input.chatType === 'p2p' || input.mode === 'p2p') return input.chatId;
  if (input.mode === 'topic') {
    return input.threadId ? `${input.chatId}:${input.threadId}` : input.chatId;
  }
  if (!input.senderId) return input.chatId;
  return `${input.chatId}:user:${input.senderId}`;
}
