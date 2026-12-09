/**
 * 会话作用域：session / cwd / pending 队列的唯一 key。
 *
 *  - 私聊：`chatId`
 *  - 任何群里的**话题**（thread）：`chatId:threadId`——话题里的所有参与者共用
 *    一个会话，不管群本身是话题群还是普通群
 *  - 群顶层（不在话题里）：`chatId`——整个群共用一个会话
 *
 * 为什么都按「讨论」而不是「人」：同一个话题/同一个群讨论的是同一件事，各用
 * 各的会话会让每个人的 agent 只看到自己那段，上下文对不上；共享后追问天然接续，
 * 也不用每轮把历史塞进 prompt。
 *
 * 并行度来自话题：不同话题是不同的 scope，可以同时跑；同一个 scope 内串行
 * （`run-already-active`），避免两个 run 同时改同一段历史。
 *
 * `threadId` 是飞书真实的话题 id（`omt_...`），不是消息 id（`om_...`）。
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
  if (input.threadId) return `${input.chatId}:${input.threadId}`;
  return input.chatId;
}
