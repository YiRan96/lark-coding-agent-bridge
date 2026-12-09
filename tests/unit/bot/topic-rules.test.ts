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

  it('普通群顶层全群共享一个会话', () => {
    expect(scopeIdFor({ ...base, mode: 'group', threadId: undefined })).toBe('oc_chat');
    expect(
      scopeIdFor({ ...base, mode: 'group', senderId: 'ou_bob', threadId: undefined }),
    ).toBe('oc_chat');
  });

  it('普通群里带 threadId 的消息按话题共享，与发送人无关', () => {
    // 话题是一段共享讨论：不同参与者在同一个线程里 @ bot，用的是同一个会话。
    expect(scopeIdFor({ ...base, mode: 'group', threadId: 'omt_123' })).toBe(
      'oc_chat:omt_123',
    );
    expect(
      scopeIdFor({ ...base, mode: 'group', senderId: 'ou_bob', threadId: 'omt_123' }),
    ).toBe('oc_chat:omt_123');
  });
});

describe('isTaskTurn', () => {
  it('闲聊与短问句不开话题', () => {
    expect(isTaskTurn('在吗')).toBe(false);
    expect(isTaskTurn('好的，谢谢')).toBe(false);
    expect(isTaskTurn('嗯嗯')).toBe(false);
    expect(isTaskTurn('群成员有哪些')).toBe(false);
    expect(isTaskTurn('这个接口要鉴权吗？')).toBe(false);
    expect(isTaskTurn('怎么发版')).toBe(false);
  });

  it('任务描述默认开话题，不受措辞影响', () => {
    expect(isTaskTurn('处理登记表226复测情况提到的问题')).toBe(true);
    expect(isTaskTurn('跟进下昨天那个')).toBe(true);
    expect(isTaskTurn('前端发版了，那上面的账号 浏览器调试')).toBe(true);
  });

  it('带编号、链接或代码块的消息即使写成问句也按任务处理', () => {
    expect(isTaskTurn('#226 这个怎么复现？')).toBe(true);
    expect(isTaskTurn('这个怎么修？https://example.com/bug')).toBe(true);
    expect(isTaskTurn('为什么 ```npm run build``` 会失败？')).toBe(true);
  });

  it('编号不带 # 的写法同样算任务', () => {
    expect(isTaskTurn('按232、233、253、260复测情况登记内容优化')).toBe(true);
    expect(isTaskTurn('处理登记问题#244和247')).toBe(true);
    expect(isTaskTurn('已登记到问题表#275')).toBe(true);
  });

  it('普通年份列举不当作编号', () => {
    expect(isTaskTurn('2026 和 2027 年的计划怎么排？')).toBe(false);
  });

  it('长消息直接算任务', () => {
    expect(isTaskTurn('需'.repeat(150))).toBe(true);
  });
});
