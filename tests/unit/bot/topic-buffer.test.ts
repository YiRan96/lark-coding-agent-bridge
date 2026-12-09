import type { NormalizedMessage } from '@larksuite/channel';
import { describe, expect, it } from 'vitest';
import {
  commitTopicBuffer,
  limitContextChars,
  peekTopicBuffer,
  recordTopicBuffer,
  sweepTopicBuffer,
} from '../../../src/bot/quote';

function msg(messageId: string, content: string, senderId = 'ou_alice'): NormalizedMessage {
  return {
    messageId,
    content,
    chatId: 'oc_chat',
    chatType: 'group',
    senderId,
    senderName: senderId,
    threadId: 'omt_thread',
    rootId: 'om_root',
    createTime: 1_700_000_000_000,
    rawContentType: 'text',
    resources: [],
    mentions: [],
    mentionAll: false,
    mentionedBot: false,
  } as unknown as NormalizedMessage;
}

function ids(scope: string, exclude: Set<string> = new Set()): string[] {
  return peekTopicBuffer(scope, exclude).map((item) => item.messageId);
}

describe('话题事件缓存的读取与消费', () => {
  it('peek 不消费，commit 后才按 ID 删除', () => {
    const scope = 'oc_chat:omt_thread';
    recordTopicBuffer(scope, msg('om_1', '前因一'));
    recordTopicBuffer(scope, msg('om_2', '前因二'));

    expect(ids(scope)).toEqual(['om_1', 'om_2']);
    // 读一次不该清空：run 被拒绝/打断时，重试还要拿得到同一段历史。
    expect(ids(scope)).toEqual(['om_1', 'om_2']);

    commitTopicBuffer(scope, ['om_2']);
    expect(ids(scope)).toEqual(['om_1']);
  });

  it('commit 只删已注入的条目，run 期间新到的消息留给下一轮', () => {
    const scope = 'oc_chat:omt_thread_live';
    recordTopicBuffer(scope, msg('om_1', '旧历史'));
    const injected = peekTopicBuffer(scope, new Set()).map((item) => item.messageId);

    // run 执行期间又来了一条话题消息，继续进缓存。
    recordTopicBuffer(scope, msg('om_2', 'run 期间的新消息'));

    commitTopicBuffer(scope, injected);
    expect(ids(scope)).toEqual(['om_2']);
  });

  it('全部消费完释放整个 scope，exclude 只影响读取不影响缓存内容', () => {
    const scope = 'oc_chat:omt_thread_done';
    recordTopicBuffer(scope, msg('om_1', '一'));
    recordTopicBuffer(scope, msg('om_2', '二'));

    expect(ids(scope, new Set(['om_1']))).toEqual(['om_2']);
    // 被 exclude 的条目仍在缓存里，未被消费。
    expect(ids(scope)).toEqual(['om_1', 'om_2']);

    commitTopicBuffer(scope, ['om_1', 'om_2']);
    expect(ids(scope)).toEqual([]);
  });

  it('长期没有新消息的话题缓存按 TTL 清理', () => {
    const scope = 'oc_chat:omt_stale';
    recordTopicBuffer(scope, msg('om_1', '旧消息'));

    expect(ids(scope)).toEqual(['om_1']);
    sweepTopicBuffer(Date.now() + 7 * 60 * 60_000);
    expect(ids(scope)).toEqual([]);
  });

  it('bot 自己发的消息不进缓存', () => {
    const scope = 'oc_chat:omt_thread_bot';
    // 第三个参数是 bot 自己的 open_id；消息 senderId 命中它就被过滤。
    recordTopicBuffer(scope, msg('om_1', '我的回复', 'ou_bot_self'), 'ou_bot_self');
    expect(ids(scope)).toEqual([]);
  });

  it('limitContextChars 按字符预算保留最近的条目', () => {
    const long = {
      messageId: 'om_long',
      senderId: 'ou_a',
      createdAt: '',
      content: 'x'.repeat(20_000),
      rawContentType: 'text',
    };
    const short = {
      messageId: 'om_short',
      senderId: 'ou_b',
      createdAt: '',
      content: '短',
      rawContentType: 'text',
    };
    // short 在最后（最近），先保留；long 再加会超预算，从前往后停在这里。
    expect(limitContextChars([long, short], 12_000).map((i) => i.messageId)).toEqual([
      'om_short',
    ]);
    // 单条自身就超预算时仍保留，否则一条长消息就能把整段上下文挤空。
    expect(limitContextChars([long], 12_000).map((i) => i.messageId)).toEqual(['om_long']);
  });
});
