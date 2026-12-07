/**
 * 话题参与者：最近在某个 chat:thread 里发过言的真人。
 *
 * 用来在话题内回复时自动 @ 当事人，规则与同事的 bridge 对齐：
 *   管理员 → 本轮消息发送人 → 话题内最近发过言的真人（最多 10 人）
 *
 * 不解析任务正文里提到的人：只有真正在话题里发言过的人才会被自动带上。
 * 纯内存，bridge 重启后清空。
 */

const MAX_PARTICIPANTS = 10;

interface Participant {
  openId: string;
  name?: string;
  at: number;
}

const byThread = new Map<string, Participant[]>();

function keyOf(chatId: string, threadId: string): string {
  return `${chatId}:${threadId}`;
}

export function recordThreadParticipant(input: {
  chatId: string;
  threadId?: string;
  senderId: string;
  senderName?: string;
  senderType?: string;
  botOpenId?: string;
}): void {
  const { chatId, threadId, senderId, senderName, senderType, botOpenId } = input;
  if (!threadId || !senderId) return;
  if (senderId === botOpenId) return;
  if (senderType === 'bot' || senderType === 'system') return;

  const key = keyOf(chatId, threadId);
  const list = byThread.get(key) ?? [];
  const prev = list.find((item) => item.openId === senderId);
  // 最近发言的排最前；同名只保留最新一条，名字缺省时沿用旧值
  const name = senderName ?? prev?.name;
  const next: Participant[] = [
    { openId: senderId, ...(name ? { name } : {}), at: Date.now() },
    ...list.filter((item) => item.openId !== senderId),
  ];
  byThread.set(key, next.slice(0, MAX_PARTICIPANTS));
}

export function threadParticipantIds(chatId: string, threadId: string): string[] {
  return (byThread.get(keyOf(chatId, threadId)) ?? []).map((item) => item.openId);
}

/**
 * 本轮回复要自动 @ 的人：管理员 → 本轮发送人 → 话题参与者。
 *
 * 只在话题/线程回复和群顶层任务（会开话题）时生效；私聊和普通群顶层问答不 @。
 */
export function buildAutoMentionIds(input: {
  chatId: string;
  chatType: string;
  threadId?: string;
  wantThread: boolean;
  batch: Array<{ senderId: string; senderType?: string }>;
  ownerId?: string;
  botOpenId?: string;
}): string[] {
  if (input.chatType === 'p2p') return [];
  if (!input.threadId && !input.wantThread) return [];
  const ids: string[] = [];
  const push = (id?: string): void => {
    if (!id || id === input.botOpenId || ids.includes(id)) return;
    ids.push(id);
  };
  push(input.ownerId);
  for (const m of input.batch) {
    if (m.senderType === 'bot' || m.senderType === 'system') continue;
    push(m.senderId);
  }
  if (input.threadId) {
    for (const id of threadParticipantIds(input.chatId, input.threadId)) push(id);
  }
  return ids.slice(0, 12);
}
