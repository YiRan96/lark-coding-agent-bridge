import { randomUUID } from 'node:crypto';
import { log } from '../core/logger';

/** 审批卡有效期：超时按拒绝处理，避免一个悬着的卡片被误点成批准。 */
export const APPROVAL_TIMEOUT_MS = 5 * 60 * 1000;

/** 发卡与更新卡只需要这两个能力，收窄类型便于测试与复用。 */
export interface ApprovalChannel {
  send(
    chatId: string,
    content: { card: object },
    opts?: { replyTo?: string; replyInThread?: boolean },
  ): Promise<{ messageId?: string } | undefined>;
  updateCard(messageId: string, card: object): Promise<unknown>;
}

export interface ApprovalRequest {
  channel: ApprovalChannel;
  chatId: string;
  threadId?: string;
  replyTo?: string;
  /** 命中的危险动作名称，显示在卡片标题下。 */
  danger: string;
  /** 触发审批的原始消息，截断后给审批人看上下文。 */
  text: string;
  senderId: string;
  /** 只有这个人能点批准；空字符串表示没人可审，直接拒绝。 */
  approver: string;
  timeoutMs?: number;
}

interface PendingApproval {
  resolve: (approved: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
  approver: string;
  request: ApprovalRequest;
  messageId: string;
}

/**
 * 待审批句柄只存在内存里：一次性 UUID，不可猜、重启即失效。
 * 卡片消息 id 不参与鉴权——它出现在群历史里，谁都能看到。
 */
const PENDING = new Map<string, PendingApproval>();

interface DecidedInfo {
  approved: boolean;
  note: string;
}

function approvalCard(input: {
  id: string;
  danger: string;
  text: string;
  senderId: string;
  decided?: DecidedInfo;
}): object {
  const { decided } = input;
  const header = decided
    ? {
        template: decided.approved ? 'green' : 'grey',
        title: { tag: 'plain_text', content: decided.approved ? '已批准' : '已拒绝' },
      }
    : {
        template: 'orange',
        title: { tag: 'plain_text', content: '危险操作待确认' },
      };

  const body = [
    `**操作**：${input.danger}`,
    `**发起人**：<at id=${input.senderId}></at>`,
    `**时间**：${new Date().toLocaleString('zh-CN', { hour12: false })}`,
    '',
    '**原文**',
    String(input.text ?? '').slice(0, 500),
  ].join('\n');

  const elements: object[] = [{ tag: 'div', text: { tag: 'lark_md', content: body } }];
  if (decided) {
    elements.push({ tag: 'note', elements: [{ tag: 'plain_text', content: decided.note }] });
  } else {
    elements.push(
      { tag: 'hr' },
      {
        tag: 'action',
        actions: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '批准执行' },
            type: 'primary',
            value: { __bridge_approval: true, id: input.id, decision: 'approve' },
          },
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '拒绝' },
            type: 'danger',
            value: { __bridge_approval: true, id: input.id, decision: 'deny' },
          },
        ],
      },
      {
        tag: 'note',
        elements: [{ tag: 'plain_text', content: '仅本人可点；5 分钟未处理按拒绝处理' }],
      },
    );
  }

  return { config: { wide_screen_mode: true, update_multi: true }, header, elements };
}

/**
 * 处理审批卡的点击。不是审批卡就返回 false，交回原有逻辑。
 * 返回值遵循飞书卡片的 toast/card 响应格式。
 */
export async function handleApprovalClick(deps: {
  channel: ApprovalChannel;
  value: unknown;
  operatorId: string;
}): Promise<boolean | { toast: object; card?: object }> {
  const value = deps.value as Record<string, unknown> | undefined;
  if (!value || value.__bridge_approval !== true) return false;

  const id = String(value.id ?? '');
  const pending = PENDING.get(id);
  if (!pending) return { toast: { type: 'info', content: '已处理或已过期' } };

  if (pending.approver && deps.operatorId !== pending.approver) {
    log.info('approval', 'reject-not-approver', { id, operator: deps.operatorId.slice(-6) });
    return { toast: { type: 'warning', content: '只有本人可以确认' } };
  }

  const approved = value.decision === 'approve';
  PENDING.delete(id);
  clearTimeout(pending.timer);
  log.info('approval', 'decided', { id, approved, operator: deps.operatorId.slice(-6) });

  const decided: DecidedInfo = {
    approved,
    note: approved ? '已批准，本次操作继续执行' : '已拒绝，本次操作不会执行',
  };
  const card = approvalCard({ ...pending.request, id, decided });
  pending.resolve(approved);

  // 响应体里的卡片更新不保证落到消息历史，延迟再补一次 patch
  if (pending.messageId) {
    setTimeout(() => {
      void Promise.resolve(deps.channel.updateCard(pending.messageId, card)).catch((err: unknown) => {
        log.warn('approval', 'patch-failed', {
          err: err instanceof Error ? err.message : String(err),
        });
      });
    }, 1500);
  }

  return {
    toast: { type: approved ? 'success' : 'warning', content: approved ? '已批准' : '已拒绝' },
    card: { type: 'raw', data: card },
  };
}

/**
 * 发审批卡并等结果。批准返回 true，拒绝/超时/发不出去都返回 false。
 * 调用方必须在 false 时中止本轮，不能「发不出去就默认放行」。
 */
export async function requestBridgeApproval(input: ApprovalRequest): Promise<boolean> {
  const id = randomUUID();
  const approver = input.approver || '';
  if (!approver) {
    log.warn('approval', 'no-approver');
    return false;
  }

  let settle!: (approved: boolean) => void;
  const promise = new Promise<boolean>((resolve) => {
    settle = resolve;
  });

  let messageId = '';
  const timer = setTimeout(() => {
    PENDING.delete(id);
    log.warn('approval', 'timeout', { id });
    settle(false);
    if (messageId) {
      const expired = approvalCard({
        ...input,
        id,
        decided: { approved: false, note: '⌛ 已超时，按拒绝处理' },
      });
      void Promise.resolve(input.channel.updateCard(messageId, expired)).catch(() => {});
    }
  }, input.timeoutMs ?? APPROVAL_TIMEOUT_MS);

  PENDING.set(id, { resolve: settle, timer, approver, request: input, messageId: '' });

  try {
    const sent = await input.channel.send(
      input.chatId,
      { card: approvalCard({ ...input, id }) },
      {
        ...(input.replyTo ? { replyTo: input.replyTo } : {}),
        ...(input.threadId ? { replyInThread: true } : {}),
      },
    );
    messageId = sent?.messageId ?? '';
    const entry = PENDING.get(id);
    if (entry) entry.messageId = messageId;
    log.info('approval', 'sent', { id, danger: input.danger });
  } catch (err) {
    PENDING.delete(id);
    clearTimeout(timer);
    log.warn('approval', 'send-failed', {
      err: err instanceof Error ? err.message : String(err),
    });
    settle(false);
  }

  return await promise;
}
