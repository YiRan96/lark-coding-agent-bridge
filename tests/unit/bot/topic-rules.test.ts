import { describe, expect, it } from 'vitest';
import { scopeIdFor } from '../../../src/bot/scope';
import { isTaskTurn } from '../../../src/bot/topic-rules';

describe('会话作用域', () => {
  const base = { chatId: 'oc_chat', senderId: 'ou_alice', chatType: 'group' };

  it('私聊始终用 chatId', () => {
    expect(
      scopeIdFor({ ...base, chatType: 'p2p', mode: 'p2p', threadId: undefined }),
    ).toBe('oc_chat');
  });

  it('话题群按话题隔离', () => {
    expect(scopeIdFor({ ...base, mode: 'topic', threadId: 'omt_123' })).toBe(
      'oc_chat:omt_123',
    );
  });

  it('话题群消息缺 threadId 时退回 chatId', () => {
    expect(scopeIdFor({ ...base, mode: 'topic', threadId: undefined })).toBe('oc_chat');
  });

  it('普通群按人隔离', () => {
    expect(scopeIdFor({ ...base, mode: 'group', threadId: undefined })).toBe(
      'oc_chat:user:ou_alice',
    );
    expect(
      scopeIdFor({ ...base, mode: 'group', senderId: 'ou_bob', threadId: undefined }),
    ).toBe('oc_chat:user:ou_bob');
  });

  it('普通群里带 threadId 的消息（回复在话题里）仍是同一个人的会话', () => {
    expect(scopeIdFor({ ...base, mode: 'group', threadId: 'omt_123' })).toBe(
      'oc_chat:user:ou_alice',
    );
  });
});

describe('isTaskTurn', () => {
  it('长消息直接算任务', () => {
    expect(isTaskTurn('需'.repeat(150))).toBe(true);
    expect(isTaskTurn('需'.repeat(149))).toBe(false);
  });

  it('短追问不算任务', () => {
    expect(isTaskTurn('继续')).toBe(false);
    expect(isTaskTurn('好的，谢谢')).toBe(false);
  });
});
