import { describe, expect, it } from 'vitest';
import {
  buildAutoMentionIds,
  recordThreadParticipant,
  threadParticipantIds,
} from '../../../src/bot/thread-participants';
import { getResumeInterruptedRuns } from '../../../src/config/schema';

describe('自动 @ 名单', () => {
  it('私聊不自动 @', () => {
    expect(
      buildAutoMentionIds({
        chatId: 'oc_p2p',
        chatType: 'p2p',
        wantThread: false,
        batch: [{ senderId: 'ou_a' }],
      }),
    ).toEqual([]);
  });

  it('普通群顶层问答不自动 @', () => {
    expect(
      buildAutoMentionIds({
        chatId: 'oc_qa',
        chatType: 'group',
        wantThread: false,
        batch: [{ senderId: 'ou_a' }],
      }),
    ).toEqual([]);
  });

  it('群顶层任务：管理员 + 发送人，排除 bot', () => {
    expect(
      buildAutoMentionIds({
        chatId: 'oc_task',
        chatType: 'group',
        wantThread: true,
        batch: [
          { senderId: 'ou_a' },
          { senderId: 'ou_bot', senderType: 'bot' },
        ],
        ownerId: 'ou_owner',
        botOpenId: 'ou_bot',
      }),
    ).toEqual(['ou_owner', 'ou_a']);
  });

  it('话题内：管理员 + 发送人 + 最近参与者，去重', () => {
    const chatId = 'oc_topic_mentions';
    const threadId = 'omt_1';
    recordThreadParticipant({ chatId, threadId, senderId: 'ou_old' });
    recordThreadParticipant({ chatId, threadId, senderId: 'ou_new' });
    recordThreadParticipant({ chatId, threadId, senderId: 'ou_bot', senderType: 'bot' });
    recordThreadParticipant({ chatId, threadId, senderId: 'ou_new' }); // 刷新最近发言

    expect(threadParticipantIds(chatId, threadId)).toEqual(['ou_new', 'ou_old']);
    expect(
      buildAutoMentionIds({
        chatId,
        chatType: 'group',
        threadId,
        wantThread: false,
        batch: [{ senderId: 'ou_old' }, { senderId: 'ou_owner' }],
        ownerId: 'ou_owner',
        botOpenId: 'ou_bot',
      }),
    ).toEqual(['ou_owner', 'ou_old', 'ou_new']);
  });

  it('不同话题的参与者互不影响', () => {
    recordThreadParticipant({
      chatId: 'oc_iso',
      threadId: 'omt_a',
      senderId: 'ou_a',
    });
    expect(threadParticipantIds('oc_iso', 'omt_b')).toEqual([]);
  });
});

describe('getResumeInterruptedRuns', () => {
  it('默认 auto', () => {
    expect(getResumeInterruptedRuns({ preferences: {} } as never)).toBe('auto');
  });

  it('接受 off / notify', () => {
    expect(
      getResumeInterruptedRuns({ preferences: { resumeInterruptedRuns: 'off' } } as never),
    ).toBe('off');
    expect(
      getResumeInterruptedRuns({ preferences: { resumeInterruptedRuns: 'notify' } } as never),
    ).toBe('notify');
  });

  it('非法值回到 auto', () => {
    expect(
      getResumeInterruptedRuns({ preferences: { resumeInterruptedRuns: 'nope' } } as never),
    ).toBe('auto');
  });
});
