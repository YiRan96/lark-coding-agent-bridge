import type { NormalizedMessage } from '@larksuite/channel';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema.js';
import { SessionStore } from '../../../src/session/store.js';
import { WorkspaceStore } from '../../../src/workspace/store.js';
import { FakeAgentAdapter } from '../../helpers/fake-agent.js';
import type { FakeAgentEvents } from '../../helpers/fake-agent.js';
import { createTmpProfile, type TmpProfile } from '../../helpers/tmp-profile.js';

const sdkMock = vi.hoisted(() => ({
  channel: undefined as FakeLarkChannel | undefined,
  createLarkChannel: vi.fn(() => {
    if (!sdkMock.channel) throw new Error('fake channel not configured');
    return sdkMock.channel;
  }),
}));

vi.mock('@larksuite/channel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@larksuite/channel')>();
  return {
    ...actual,
    createLarkChannel: sdkMock.createLarkChannel,
  };
});

import { startChannel } from '../../../src/bot/channel.js';
import { clearTopicBufferForTest } from '../../../src/bot/quote.js';

interface MessageHandlerMap {
  message?: (msg: NormalizedMessage) => Promise<void> | void;
}

interface FakeLarkChannel {
  sent: Array<{ chatId: string; content: unknown; options: unknown }>;
  streams: Array<{ chatId: string; options: unknown }>;
  botIdentity: { openId: string; name: string };
  rawClient: {
    request: ReturnType<typeof vi.fn>;
    im: {
      v1: {
        message: {
          list: ReturnType<typeof vi.fn>;
        };
        messageReaction: {
          create: ReturnType<typeof vi.fn>;
          delete: ReturnType<typeof vi.fn>;
        };
      };
    };
  };
  getAppInfo: ReturnType<typeof vi.fn>;
  listChats: ReturnType<typeof vi.fn>;
  fetchRawMessage: ReturnType<typeof vi.fn>;
  recallMessage: ReturnType<typeof vi.fn>;
  on(handlers: MessageHandlerMap): void;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  getChatMode(chatId: string): Promise<'group' | 'topic'>;
  getConnectionStatus(): { state: 'connected'; reconnectAttempts: number };
  send(chatId: string, content: unknown, options?: unknown): Promise<{ messageId: string }>;
  stream(chatId: string, input: unknown, options?: unknown): Promise<{ messageId: string }>;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.useRealTimers();
  sdkMock.channel = undefined;
  sdkMock.createLarkChannel.mockClear();
  // 话题缓存改为「确认执行后消费」，未走到 run 的用例会留下条目；模块级 Map
  // 跨用例复用同一 chatId:threadId 会串味，这里显式清掉。
  clearTopicBufferForTest();
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

describe('topic message quote handling', () => {
  it('does not quote the topic root when a user directly mentions the bot inside the topic', async () => {
    const h = await createHarness();

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_direct_at',
        rootId: 'om_topic_root',
        parentId: 'om_topic_root',
        threadId: 'omt_topic',
        content: '@Bridge 继续说一下',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    expect(h.agent.runOptions).toHaveLength(1);
    const prompt = h.agent.runOptions[0]?.prompt ?? '';
    expect(prompt).toContain('"threadId":"omt_topic"');
    expect(prompt).not.toContain('<quoted_messages>');
    expect(prompt).not.toContain('topic root content');
    expect(h.channel.fetchRawMessage).not.toHaveBeenCalled();
  });

  it('普通群里仍按线程回复，且不把线程根当引用注入', async () => {
    // 普通群里的 threadId 表示「回复在某个线程里」，话题内共享会话
    // （chatId:threadId）；线程根是结构锚点，不是用户引用。
    // The agent has to say something for a progress stream to exist at all —
    // see "does not open a progress stream when the agent produces no content".
    const h = await createHarness({
      chatMode: 'group',
      agentEvents: [
        { type: 'text', delta: '好的' },
        { type: 'done', terminationReason: 'normal' },
      ],
    });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_converted_topic',
        rootId: 'om_topic_root',
        parentId: 'om_topic_root',
        threadId: 'omt_converted_topic',
        content: '@Bridge 继续说一下',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    const prompt = h.agent.runOptions[0]?.prompt ?? '';
    expect(prompt).toContain('"threadId":"omt_converted_topic"');
    expect(prompt).not.toContain('<quoted_messages>');
    expect(h.channel.fetchRawMessage).not.toHaveBeenCalled();
    await waitFor(() => h.channel.streams.length === 1);
    expect(h.channel.streams[0]?.options).toMatchObject({
      replyTo: 'om_converted_topic',
      replyInThread: true,
    });
  });

  it('普通群顶层补的是群最近对话（含线程回复）', async () => {
    // 群顶层的会话是全群共享的（scope=chatId），但别的群成员没 @ bot 的发言不在
    // session 里。所以每轮补「这条消息之前最近 20 条」群消息（chat 容器带 thread_replies）。
    const recent = String(Date.now() - 60_000);
    const h = await createHarness({
      chatMode: 'group',
      threadMessages: [
        {
          message_id: 'om_chat_prior',
          msg_type: 'text',
          body: { content: JSON.stringify({ text: '前面已经排查过：字段一直存在' }) },
          sender: { id: 'ou_other', sender_type: 'user' },
          create_time: recent,
          thread_id: 'omt_other_thread',
        },
        {
          message_id: 'om_chat_reply',
          msg_type: 'text',
          body: { content: JSON.stringify({ text: '这条是那个线程里的回答' }) },
          sender: { id: 'ou_other', sender_type: 'user' },
          create_time: recent,
          thread_id: 'omt_other_thread',
        },
      ],
    });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_group_top_at',
        rootId: 'om_group_top_at',
        parentId: 'om_group_top_at',
        content: '@Bridge 那为什么没拦住',
        // 与群消息 fixture 的时间基准一致（上下文只取触发消息之前的内容）。
        createTime: Date.now(),
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    const calls = h.channel.rawClient.im.v1.message.list.mock.calls.map(
      (c) => c[0] as { params?: { container_id_type?: string; container_id?: string } } | undefined,
    );
    expect(
      calls.some(
        (c) =>
          c?.params?.container_id_type === 'chat' && c?.params?.container_id === 'oc_topic_chat',
      ),
    ).toBe(true);
    const prompt = h.agent.runOptions[0]?.prompt ?? '';
    expect(prompt).toContain('<topic_context>');
    expect(prompt).toContain('前面已经排查过：字段一直存在');
    const block = prompt.slice(prompt.indexOf('<topic_context>'), prompt.indexOf('</topic_context>'));
    expect(block).not.toContain('om_group_top_at');
  });

  it('普通群顶层已有会话时不再每轮拉取群最近对话', async () => {
    // 群顶层会话全群共享（scope=chatId）。首轮注入的最近 20 条已经在 agent 的
    // session 转录里，后续轮次 resume 同一会话；再拉一遍只是重复注入、烧 token。
    const h = await createHarness({
      chatMode: 'group',
      threadMessages: [
        {
          message_id: 'om_chat_prior',
          msg_type: 'text',
          body: { content: JSON.stringify({ text: '很久以前的前因' }) },
          sender: { id: 'ou_other', sender_type: 'user' },
          create_time: String(Date.now() - 60_000),
          thread_id: 'omt_other_thread',
        },
      ],
    });
    h.sessions.set('oc_topic_chat', 'sess_existing', await realpath(h.tmp.workspace));

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_group_followup',
        rootId: 'om_group_followup',
        parentId: 'om_group_followup',
        content: '@Bridge 接着说',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    const calls = h.channel.rawClient.im.v1.message.list.mock.calls.map(
      (c) => c[0] as { params?: { container_id_type?: string; container_id?: string } } | undefined,
    );
    expect(
      calls.some(
        (c) =>
          c?.params?.container_id_type === 'chat' && c?.params?.container_id === 'oc_topic_chat',
      ),
    ).toBe(false);
    const prompt = h.agent.runOptions[0]?.prompt ?? '';
    expect(prompt).not.toContain('很久以前的前因');
  });

  it('普通群里的话题首次介入时注入线程历史', async () => {
    // 话题会话（chatId:threadId）是全群共享的：首次介入时把线程历史补进去，
    // 之后追问都在同一个 session 里，不需要每轮再注入。
    const recent = String(Date.now() - 60_000);
    const h = await createHarness({
      chatMode: 'group',
      threadMessages: [
        {
          message_id: 'om_thread_prior',
          msg_type: 'text',
          body: { content: JSON.stringify({ text: '话题里前面的结论' }) },
          sender: { id: 'ou_other', sender_type: 'user' },
          create_time: recent,
          thread_id: 'omt_group_thread',
        },
      ],
    });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_at_in_group_thread',
        rootId: 'om_thread_root',
        parentId: 'om_thread_root',
        threadId: 'omt_group_thread',
        content: '@Bridge 那为什么没拦住',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    const calls = h.channel.rawClient.im.v1.message.list.mock.calls.map(
      (c) => c[0] as { params?: { container_id_type?: string; container_id?: string } } | undefined,
    );
    expect(
      calls.some(
        (c) =>
          c?.params?.container_id_type === 'thread' &&
          c?.params?.container_id === 'omt_group_thread',
      ),
    ).toBe(true);
    const prompt = h.agent.runOptions[0]?.prompt ?? '';
    expect(prompt).toContain('话题里前面的结论');
  });

  it('兜底上下文以触发消息时间为右边界，排队后再处理也能带到前因', async () => {
    // 消息可能排队（前面的长任务没跑完）或隔一阵才被 @，此时「现在往前推」
    // 会把真正的前因排除掉。右边界必须是这条消息自己的发送时间。
    const anchor = Date.now() - 25 * 60_000;
    const prior = String(anchor - 3 * 60_000);
    const h = await createHarness({
      chatMode: 'group',
      threadMessages: [
        {
          message_id: 'om_stale_prior',
          msg_type: 'text',
          body: { content: JSON.stringify({ text: '半小时前的讨论前因' }) },
          sender: { id: 'ou_other', sender_type: 'user' },
          create_time: prior,
          thread_id: 'omt_stale',
        },
      ],
    });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_late_followup',
        rootId: 'om_late_followup',
        parentId: 'om_late_followup',
        content: '@Bridge 接着刚才那个说',
        createTime: anchor,
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    const calls = h.channel.rawClient.im.v1.message.list.mock.calls.map(
      (c) => c[0] as { params?: { container_id_type?: string; end_time?: string } } | undefined,
    );
    const chatCall = calls.find((c) => c?.params?.container_id_type === 'chat');
    expect(chatCall?.params?.end_time).toBe(String(Math.floor(anchor / 1000)));
    const prompt = h.agent.runOptions[0]?.prompt ?? '';
    expect(prompt).toContain('半小时前的讨论前因');
  });

  it('顺着引用找到被引用消息所在线程，补进上下文', async () => {
    // 引用是「我要接这条说」的明确信号：前因通常在被引用消息所在的线程里。
    // 实测案例就是这个形态——同事引用别人的问题新开线程追问。
    const recent = String(Date.now() - 60_000);
    const h = await createHarness({
      chatMode: 'group',
      rawThreadIds: { om_quoted_msg: 'omt_quoted_thread' },
      quotedMessages: { om_quoted_msg: '被引用的原问题' },
      threadMessages: [
        {
          message_id: 'om_quoted_thread_reply',
          msg_type: 'text',
          body: { content: JSON.stringify({ text: '那个线程里的排查结论' }) },
          sender: { id: 'ou_bot', sender_type: 'app' },
          create_time: recent,
          thread_id: 'omt_quoted_thread',
        },
      ],
    });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_followup_quote',
        rootId: 'om_quoted_msg',
        parentId: 'om_quoted_msg',
        content: '@Bridge 那为什么没拦住',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    const calls = h.channel.rawClient.im.v1.message.list.mock.calls.map(
      (c) => c[0] as { params?: { container_id_type?: string; container_id?: string } } | undefined,
    );
    expect(
      calls.some(
        (c) =>
          c?.params?.container_id_type === 'thread' &&
          c?.params?.container_id === 'omt_quoted_thread',
      ),
    ).toBe(true);
    const prompt = h.agent.runOptions[0]?.prompt ?? '';
    expect(prompt).toContain('那个线程里的排查结论');
  });

  it('backfills a missing threadId in topic groups so the reply threads into the topic', async () => {
    // Feishu drops thread_id on a chunk of topic-group events (notably the
    // message that opens a topic). getChatMode still reports 'topic', so we
    // recover the thread_id from the raw message instead of letting the reply
    // escape into a brand-new topic.
    const h = await createHarness({
      chatMode: 'topic',
      rawThreadIds: { om_topic_start: 'omt_backfilled' },
      agentEvents: [
        { type: 'text', delta: '好的' },
        { type: 'done', terminationReason: 'normal' },
      ],
    });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_topic_start',
        rootId: 'om_topic_start',
        parentId: 'om_topic_start',
        // no threadId on the event
        content: '@Bridge 开个新话题',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    expect(h.channel.fetchRawMessage).toHaveBeenCalledWith('om_topic_start');
    const prompt = h.agent.runOptions[0]?.prompt ?? '';
    expect(prompt).toContain('"threadId":"omt_backfilled"');

    await waitFor(() => h.channel.streams.length === 1);
    expect(h.channel.streams[0]?.options).toMatchObject({
      replyTo: 'om_topic_start',
      replyInThread: true,
    });
  });

  it('does not thread the reply when a topic-group event has no recoverable threadId', async () => {
    // Backfill lookup returns nothing → degrade gracefully to chat-level
    // routing rather than crashing or blocking the run.
    const h = await createHarness({
      chatMode: 'topic',
      agentEvents: [
        { type: 'text', delta: '好的' },
        { type: 'done', terminationReason: 'normal' },
      ],
    });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_no_thread',
        rootId: 'om_no_thread',
        parentId: 'om_no_thread',
        content: '@Bridge 无线程',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    expect(h.channel.fetchRawMessage).toHaveBeenCalledWith('om_no_thread');
    await waitFor(() => h.channel.streams.length === 1);
    expect(h.channel.streams[0]?.options).not.toMatchObject({ replyInThread: true });
  });

  it('pulls in the topic upstream messages when first engaged in a topic', async () => {
    // The topic root holds the real question and never @-mentioned the bot; the
    // bot only gets pulled in by a later "@Bridge 看下这个" reply. On a fresh
    // topic session we fetch the thread so the agent isn't blind to the root.
    const h = await createHarness({
      chatMode: 'topic',
      threadMessages: [
        {
          message_id: 'om_topic_root',
          msg_type: 'text',
          body: { content: JSON.stringify({ text: 'the real upstream question' }) },
          sender: { id: 'ou_asker', sender_type: 'user' },
          create_time: '1760000000000',
          thread_id: 'omt_topic',
        },
        {
          // the triggering message itself — must be excluded, not echoed back
          message_id: 'om_at_in_topic',
          msg_type: 'text',
          body: { content: JSON.stringify({ text: '@Bridge 看下这个' }) },
          sender: { id: 'ou_user', sender_type: 'user' },
          create_time: '1760000001000',
          thread_id: 'omt_topic',
        },
      ],
    });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_at_in_topic',
        rootId: 'om_topic_root',
        parentId: 'om_topic_root',
        threadId: 'omt_topic',
        content: '@Bridge 看下这个',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    expect(h.channel.rawClient.im.v1.message.list).toHaveBeenCalledWith(
      expect.objectContaining({
        params: expect.objectContaining({
          container_id_type: 'thread',
          container_id: 'omt_topic',
        }),
      }),
    );
    const prompt = h.agent.runOptions[0]?.prompt ?? '';
    expect(prompt).toContain('<topic_context>');
    expect(prompt).toContain('the real upstream question');
    // The triggering message is in the thread list too — it must be excluded so
    // it isn't duplicated inside topic_context.
    const topicBlock = prompt.slice(prompt.indexOf('<topic_context>'), prompt.indexOf('</topic_context>'));
    expect(topicBlock).not.toContain('om_at_in_topic');
  });

  it('话题首轮回溯群顶层：以触发消息为右边界，补发起人和对方的回答，排除远处闲聊', async () => {
    // 群顶层「一问一答 → 回复进话题」的前因里，对方的回答往往才是关键。旧实现
    // 只筛发起人 + 3 分钟窗口，既漏掉对方的回答，也会因排队/隔一阵才回复而整段丢。
    const anchor = 1760000001000;
    const h = await createHarness({
      chatMode: 'group',
      // thread 容器为空 → topicContext 只能靠群顶层回溯补
      chatMessages: [
        {
          message_id: 'om_bf_ask',
          msg_type: 'text',
          body: { content: JSON.stringify({ text: '发起人顶层提问' }) },
          sender: { id: 'ou_user', sender_type: 'user' },
          create_time: String(anchor - 20 * 60_000),
        },
        {
          message_id: 'om_bf_answer',
          msg_type: 'text',
          body: { content: JSON.stringify({ text: '对方的回答是关键前因' }) },
          sender: { id: 'ou_other', sender_type: 'user' },
          create_time: String(anchor - 19 * 60_000),
        },
        {
          message_id: 'om_bf_answer2',
          msg_type: 'text',
          body: { content: JSON.stringify({ text: '对方补充的细节' }) },
          sender: { id: 'ou_other', sender_type: 'user' },
          create_time: String(anchor - 18 * 60_000),
        },
        {
          // 距发起人发言 3 条之外（radius=2），应被排除
          message_id: 'om_bf_far',
          msg_type: 'text',
          body: { content: JSON.stringify({ text: '窗口内的远处闲聊' }) },
          sender: { id: 'ou_other', sender_type: 'user' },
          create_time: String(anchor - 17 * 60_000),
        },
      ],
    });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_backfill_at',
        rootId: 'om_backfill_root',
        parentId: 'om_backfill_root',
        threadId: 'omt_backfill_thread',
        content: '@Bridge 接着刚才那个说',
        createTime: anchor,
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    const calls = h.channel.rawClient.im.v1.message.list.mock.calls.map(
      (c) =>
        c[0] as { params?: { container_id_type?: string; end_time?: string; page_size?: number } } | undefined,
    );
    const chatCall = calls.find((c) => c?.params?.container_id_type === 'chat');
    expect(chatCall?.params?.end_time).toBe(String(Math.floor(anchor / 1000)));
    // 单页 50 条（接口上限），不够时按 page_token 往前翻。
    expect(chatCall?.params?.page_size).toBe(50);

    const prompt = h.agent.runOptions[0]?.prompt ?? '';
    expect(prompt).toContain('发起人顶层提问');
    expect(prompt).toContain('对方的回答是关键前因');
    expect(prompt).toContain('对方补充的细节');
    expect(prompt).not.toContain('窗口内的远处闲聊');
  });

  it('does not fetch topic context when the topic session already exists', async () => {
    // A prior session for this topic scope means the history is already in the
    // resumed conversation — no need to re-fetch and re-inject it every turn.
    const h = await createHarness({
      chatMode: 'topic',
      threadMessages: [
        {
          message_id: 'om_topic_root',
          msg_type: 'text',
          body: { content: JSON.stringify({ text: 'the real upstream question' }) },
          sender: { id: 'ou_asker', sender_type: 'user' },
          create_time: '1760000000000',
          thread_id: 'omt_existing',
        },
      ],
    });
    // Seed a session for the topic scope so it looks already-engaged.
    h.sessions.set('oc_topic_chat:omt_existing', 'sess_existing', await realpath(h.tmp.workspace));

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_followup',
        rootId: 'om_topic_root',
        parentId: 'om_topic_root',
        threadId: 'omt_existing',
        content: '@Bridge 接着说',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    expect(h.channel.rawClient.im.v1.message.list).not.toHaveBeenCalled();
    const prompt = h.agent.runOptions[0]?.prompt ?? '';
    expect(prompt).not.toContain('<topic_context>');
  });

  it('recalls the early progress stream when the agent produces no content', async () => {
    // 进程拉起就先建卡（用户能立刻看到「收到了」）；没有正文时这张空卡必须
    // 在结束时撤回，会话里不留空壳，也不额外发一条空回复。
    const h = await createHarness({
      chatMode: 'group',
      agentEvents: [{ type: 'done', terminationReason: 'normal' }],
    });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_empty',
        rootId: 'om_empty',
        parentId: 'om_empty',
        // 短问句不开话题，避免 fork 占位回复混进 sent 断言。
        content: '@Bridge 这个接口要鉴权吗？',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);
    await waitFor(() => h.channel.recallMessage.mock.calls.length > 0);

    expect(h.channel.streams).toHaveLength(1);
    expect(h.channel.recallMessage).toHaveBeenCalledWith('om_stream_1');
    expect(h.channel.sent).toHaveLength(0);
  });

  it('does not recall when the agent produced real content', async () => {
    const h = await createHarness({
      chatMode: 'group',
      agentEvents: [
        { type: 'text', delta: '这是真正的回答' },
        { type: 'done', terminationReason: 'normal' },
      ],
    });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({ messageId: 'om_real', rootId: 'om_real', parentId: 'om_real', content: '@Bridge 问题' }),
    );
    await waitFor(() => h.channel.streams.length === 1);
    // give any (erroneous) recall a chance to fire before asserting it didn't
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(h.channel.recallMessage).not.toHaveBeenCalled();
  });

  it('skips a group message that does not mention the bot (requireMention default)', async () => {
    const h = await createHarness({ chatMode: 'group' });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_no_at',
        rootId: 'om_no_at',
        parentId: 'om_no_at',
        content: '@同事 这里的帖子哪些是我们做的',
        mentionedBot: false,
      }),
    );
    // no run should start; give the pipeline a moment to (not) act
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(h.agent.runOptions).toHaveLength(0);
    expect(h.channel.streams).toHaveLength(0);
    expect(h.channel.recallMessage).not.toHaveBeenCalled();
  });

  it('keeps regular group reply quotes as quoted context', async () => {
    const h = await createHarness({
      chatMode: 'group',
      quotedMessages: {
        om_quote_target: 'regular quoted content',
      },
    });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_group_reply',
        rootId: 'om_quote_target',
        parentId: 'om_quote_target',
        content: '@Bridge 看这条',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    const prompt = h.agent.runOptions[0]?.prompt ?? '';
    expect(prompt).toContain('<quoted_messages>');
    expect(prompt).toContain('regular quoted content');
    expect(h.channel.fetchRawMessage).toHaveBeenCalledWith(
      'om_quote_target',
      expect.objectContaining({ cardContentType: 'user_card_content' }),
    );
  });

  it('keeps non-root reply quotes in topic chats', async () => {
    const h = await createHarness({
      quotedMessages: {
        om_topic_parent: 'topic parent content',
      },
    });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_topic_reply',
        rootId: 'om_topic_root',
        parentId: 'om_topic_parent',
        threadId: 'omt_topic',
        content: '@Bridge 看父消息',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    const prompt = h.agent.runOptions[0]?.prompt ?? '';
    expect(prompt).toContain('<quoted_messages>');
    expect(prompt).toContain('topic parent content');
    expect(h.channel.fetchRawMessage).toHaveBeenCalledWith(
      'om_topic_parent',
      expect.objectContaining({ cardContentType: 'user_card_content' }),
    );
  });
});

describe('merge_forward fetch failure', () => {
  it('skips the run and hints the user when the SDK could not fetch a merge_forward', async () => {
    // @larksuite/channel >= 0.4.1 normalizes an un-fetchable merge_forward to
    // the fetch_failed sentinel. Feeding it to the agent would look like an
    // empty forward, so intake must reply a recoverable hint and start no run.
    const h = await createHarness({ chatMode: 'group' });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_forward_failed',
        rootId: 'om_forward_failed',
        parentId: 'om_forward_failed',
        content: '<forwarded_messages status="fetch_failed"/>',
        rawContentType: 'merge_forward',
      }),
    );
    await waitFor(() => h.channel.sent.length === 1);

    expect(h.agent.runOptions).toHaveLength(0);
    expect(h.channel.streams).toHaveLength(0);
    const hint = h.channel.sent.at(-1);
    expect(hint?.options).toMatchObject({ replyTo: 'om_forward_failed' });
    expect((hint?.content as { text?: string }).text).toContain('重新转发');
  });

  it('still runs when a merge_forward was genuinely empty (not a fetch failure)', async () => {
    const h = await createHarness({ chatMode: 'group' });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_forward_empty',
        rootId: 'om_forward_empty',
        parentId: 'om_forward_empty',
        content: '<forwarded_messages/>',
        rawContentType: 'merge_forward',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    expect(h.agent.runOptions).toHaveLength(1);
    // 任务会先 fork 到新话题（发一条占位回复），但不能出现「重新转发」的失败提示。
    expect(
      h.channel.sent.filter((s) => JSON.stringify(s.content).includes('重新转发')),
    ).toHaveLength(0);
  });

  it('重启后按 inflight 快照自动继续原任务', async () => {
    const h = await createHarness({
      chatMode: 'group',
      agentEvents: [
        { type: 'text', delta: '继续处理完成' },
        { type: 'done', terminationReason: 'normal' },
      ],
    });
    await writeFile(
      join(h.tmp.profile, 'inflight.json'),
      JSON.stringify({
        entries: [
          {
            scopeId: 'oc_topic_chat',
            chatId: 'oc_topic_chat',
            chatType: 'group',
            chatMode: 'group',
            messageId: 'om_before_restart',
            promptPreview: '处理登记表问题#263',
            prompt: '处理登记表问题#263',
            senderId: 'ou_user',
            startedAt: new Date().toISOString(),
          },
        ],
      }),
      'utf8',
    );

    await startTestBridge({ ...h, profileDir: h.tmp.profile });

    await waitFor(() => h.agent.runOptions.length === 1);
    const prompt = h.agent.runOptions[0]?.prompt ?? '';
    expect(prompt).toContain('自动继续');
    expect(prompt).toContain('处理登记表问题#263');

    const notice = h.channel.sent.find((item) =>
      JSON.stringify(item.content).includes('被中断'),
    );
    expect(notice).toBeDefined();
    expect(JSON.stringify(notice?.content)).toContain('ou_user');
  });

  it('run 进行中，群顶层同发起人的补充消息并入正在跑的话题', async () => {
    const h = await createHarness({
      chatMode: 'group',
      rawThreadIds: { om_sent_1: 'omt_forked' },
      holdFirstRun: true,
      agentEvents: [
        [
          { type: 'system', sessionId: 'sess-topic' },
          { type: 'text', delta: '第一轮进行中' },
          { type: 'done', terminationReason: 'normal' },
        ],
        [
          { type: 'text', delta: '补充已处理' },
          { type: 'done', terminationReason: 'normal' },
        ],
      ],
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_task',
        rootId: 'om_task',
        parentId: 'om_task',
        content: '把登记表里的备注列去掉',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);
    await waitFor(() =>
      h.channel.sent.some((s) => JSON.stringify(s.content).includes('已收到')),
    );

    // 同一个人在群顶层补一句：不应该撞「已有运行」被拒，也不应该另开话题。
    await h.channel.handlers.message?.(
      message({
        messageId: 'om_supplement',
        rootId: 'om_supplement',
        parentId: 'om_supplement',
        content: '顺便把导入按钮也一起改掉',
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(
      h.channel.sent.some((s) => JSON.stringify(s.content).includes('已有运行')),
    ).toBe(false);
    expect(h.agent.runOptions).toHaveLength(1);

    h.agent.releaseFirstRun();
    await waitFor(() => h.agent.runOptions.length === 2);

    // 补充消息跑在同一个话题 scope：resume 原 session，回复也进话题。
    expect(h.agent.runOptions[1]?.sessionId).toBe('sess-topic');
    expect(h.agent.runOptions[1]?.prompt).toContain('导入按钮');
    expect(
      h.channel.sent.filter((s) => JSON.stringify(s.content).includes('已收到')),
    ).toHaveLength(1);
    const supplementStream = h.channel.streams.at(-1);
    expect(supplementStream?.options).toMatchObject({ replyInThread: true });
  });

  it('run 进行中，话题内的追问排队合并而不是被 run-already-active 拒掉', async () => {
    const h = await createHarness({
      chatMode: 'group',
      rawThreadIds: { om_sent_1: 'omt_forked' },
      holdFirstRun: true,
      agentEvents: [
        [{ type: 'system', sessionId: 'sess-topic' }, { type: 'done', terminationReason: 'normal' }],
        [{ type: 'done', terminationReason: 'normal' }],
      ],
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_task',
        rootId: 'om_task',
        parentId: 'om_task',
        content: '把登记表里的备注列去掉',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);
    await waitFor(() =>
      h.channel.sent.some((s) => JSON.stringify(s.content).includes('已收到')),
    );

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_follow',
        rootId: 'om_task',
        parentId: 'om_sent_1',
        threadId: 'omt_forked',
        content: '再补一个：导出也去掉这列',
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(
      h.channel.sent.some((s) => JSON.stringify(s.content).includes('已有运行')),
    ).toBe(false);

    h.agent.releaseFirstRun();
    await waitFor(() => h.agent.runOptions.length === 2);
    expect(h.agent.runOptions[1]?.prompt).toContain('导出也去掉');
    expect(h.agent.runOptions[1]?.sessionId).toBe('sess-topic');
  });

  it('群顶层任务命中项目时，切换公告并入话题根，不再另发一条', async () => {
    const tmp = await createTmpProfile('topic-switch-');
    const projectDir = join(tmp.root, 'oppein-mall-admin');
    await mkdir(projectDir, { recursive: true });
    const mapFile = join(tmp.root, 'project-map.json');
    const wordsFile = join(tmp.root, 'business-words.json');
    await writeFile(mapFile, JSON.stringify([{ name: 'oppein-mall-admin', path: projectDir }]));
    await writeFile(wordsFile, JSON.stringify({ 'oppein-mall-admin': ['材料库'] }));
    cleanups.push(() => tmp.cleanup());

    const h = await createHarness({
      chatMode: 'group',
      rawThreadIds: { om_sent_1: 'omt_forked' },
      projects: { mapFile, wordsFile },
    });
    // 非本人也能切换：授权名单里的 edit 成员。名单按 LARK_CHANNEL_HOME 定位，
    // 这里指向临时目录，避免读到本机真实的 access.json。
    const prevHome = process.env.LARK_CHANNEL_HOME;
    process.env.LARK_CHANNEL_HOME = tmp.root;
    await writeFile(
      join(tmp.root, 'access.json'),
      JSON.stringify({ members: { ou_user: { name: 'User', access: 'edit' } } }),
    );
    cleanups.push(async () => {
      if (prevHome === undefined) delete process.env.LARK_CHANNEL_HOME;
      else process.env.LARK_CHANNEL_HOME = prevHome;
    });

    await startTestBridge(h);
    await h.channel.handlers.message?.(
      message({
        messageId: 'om_task',
        rootId: 'om_task',
        parentId: 'om_task',
        content: '材料库那个问题做了吗',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    // 话根已经把切换说清楚，run 阶段不能再发第二条切换消息，也不再发「已收到」占位。
    const switches = h.channel.sent.filter((s) =>
      JSON.stringify(s.content).includes('已自动切换到项目「oppein-mall-admin」，正在处理…'),
    );
    expect(switches).toHaveLength(1);
    expect(switches[0]?.options).toMatchObject({ replyInThread: true });
    expect(
      h.channel.sent.filter((s) =>
        JSON.stringify(s.content).includes('已收到，处理结果见下条消息'),
      ),
    ).toHaveLength(0);
    expect(h.agent.runOptions[0]?.cwd).toContain('oppein-mall-admin');
  });

  it('群顶层短问句不开话题，任务描述才 fork', async () => {
    const h = await createHarness({ chatMode: 'group' });
    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_question',
        rootId: 'om_question',
        parentId: 'om_question',
        content: '这个接口要鉴权吗？',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);
    expect(
      h.channel.sent.filter((s) => JSON.stringify(s.content).includes('已收到')),
    ).toHaveLength(0);

    const task = await createHarness({
      chatMode: 'group',
      rawThreadIds: { om_sent_1: 'omt_forked_task' },
    });
    await startTestBridge(task);
    await task.channel.handlers.message?.(
      message({
        messageId: 'om_task_2',
        rootId: 'om_task_2',
        parentId: 'om_task_2',
        content: '把登记表里的备注列去掉',
      }),
    );
    await waitFor(() => task.agent.runOptions.length === 1);
    const forkMessage = task.channel.sent.find((s) =>
      JSON.stringify(s.content).includes('已收到'),
    );
    expect(forkMessage?.options).toMatchObject({ replyInThread: true });
  });
});

async function createHarness(options: {
  chatMode?: 'group' | 'topic';
  quotedMessages?: Record<string, string>;
  rawThreadIds?: Record<string, string>;
  threadMessages?: Array<Record<string, unknown>>;
  chatMessages?: Array<Record<string, unknown>>;
  agentEvents?: FakeAgentEvents;
  /** 首个 run 挂住，测试可在 run 进行中投递消息。 */
  holdFirstRun?: boolean;
  /** 项目索引文件：配置后自动切换才可能命中项目。 */
  projects?: { mapFile: string; wordsFile: string };
} = {}):Promise<{
  tmp: TmpProfile;
  channel: FakeLarkChannel & { handlers: MessageHandlerMap };
  agent: FakeAgentAdapter;
  sessions: SessionStore;
  workspaces: WorkspaceStore;
  profileConfig: ReturnType<typeof createDefaultProfileConfig>;
  controls: ReturnType<typeof createControls>;
}> {
  const tmp = await createTmpProfile('topic-quote-');
  const workspace = await realpath(tmp.workspace);
  const baseProfileConfig = createDefaultProfileConfig({
    agentKind: 'claude',
    accounts: {
      app: {
        id: 'cli_test',
        secret: 'secret',
        tenant: 'feishu',
      },
    },
    access: {
      allowedChats: ['oc_topic_chat'],
      allowedUsers: ['ou_user'],
    },
  });
  const profileConfig = {
    ...baseProfileConfig,
    workspaces: {
      ...baseProfileConfig.workspaces,
      default: workspace,
    },
    ...(options.projects ? { projects: options.projects } : {}),
  };
  const sessions = new SessionStore(join(tmp.profile, 'sessions.json'));
  const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));
  const agent = new FakeAgentAdapter({
    events: options.agentEvents ?? [{ type: 'done', terminationReason: 'normal' }],
    ...(options.holdFirstRun ? { holdFirstRun: true } : {}),
  });
  const channel = createFakeLarkChannel(options);
  sdkMock.channel = channel;
  const controls = createControls(profileConfig);
  cleanups.push(async () => {
    await Promise.all([sessions.flush(), workspaces.flush()]);
    await tmp.cleanup();
  });
  return {
    tmp,
    channel,
    agent,
    sessions,
    workspaces,
    profileConfig,
    controls,
  };
}

async function startTestBridge(h: {
  profileConfig: ReturnType<typeof createDefaultProfileConfig>;
  agent: FakeAgentAdapter;
  sessions: SessionStore;
  workspaces: WorkspaceStore;
  controls: ReturnType<typeof createControls>;
  profileDir?: string;
}): Promise<void> {
  const bridge = await startChannel({
    cfg: h.profileConfig,
    agent: h.agent,
    sessions: h.sessions,
    workspaces: h.workspaces,
    controls: h.controls,
    ...(h.profileDir
      ? {
          appPaths: {
            profileDir: h.profileDir,
            secretsFile: join(h.profileDir, 'secrets.enc'),
            keystoreSaltFile: join(h.profileDir, 'keystore.salt'),
            mediaDir: join(h.profileDir, 'media'),
          },
        }
      : {}),
  });
  cleanups.push(() => bridge.disconnect());
}

function createFakeLarkChannel(options: {
  chatMode?: 'group' | 'topic';
  quotedMessages?: Record<string, string>;
  rawThreadIds?: Record<string, string>;
  threadMessages?: Array<Record<string, unknown>>;
  chatMessages?: Array<Record<string, unknown>>;
} = {}):FakeLarkChannel & { handlers: MessageHandlerMap } {
  const handlers: MessageHandlerMap = {};
  const sent: Array<{ chatId: string; content: unknown; options: unknown }> = [];
  const streams: Array<{ chatId: string; options: unknown }> = [];
  const chatMode = options.chatMode ?? 'topic';
  const quotedMessages = options.quotedMessages ?? {
    om_topic_root: 'topic root content',
  };
  const rawThreadIds = options.rawThreadIds ?? {};
  const threadMessages = options.threadMessages ?? [];
  const chatMessages = options.chatMessages;
  return {
    handlers,
    sent,
    streams,
    botIdentity: { openId: 'ou_bot', name: 'Bridge' },
    rawClient: {
      request: vi.fn(async () => ({ data: { items: [] } })),
      im: {
        v1: {
          message: {
            list: vi.fn(async ({ params }: { params?: { container_id_type?: string } } = {}) => ({
              data: {
                // chat 容器单独给话题首轮的群顶层回溯用；未指定时沿用旧行为（同一批）
                items: params?.container_id_type === 'chat' && chatMessages
                  ? chatMessages
                  : threadMessages,
                has_more: false,
              },
            })),
          },
          messageReaction: {
            create: vi.fn(async () => ({ data: { reaction_id: 'reaction_1' } })),
            delete: vi.fn(async () => ({})),
          },
        },
      },
    },
    getAppInfo: vi.fn(async () => ({ ownerId: 'ou_owner' })),
    listChats: vi.fn(async () => []),
    fetchRawMessage: vi.fn(async (messageId: string) => [
      {
        message_id: messageId,
        msg_type: 'text',
        body: {
          content: JSON.stringify({
            text: quotedMessages[messageId] ?? 'quoted content',
          }),
        },
        create_time: '1760000000000',
        sender: { id: 'ou_quote_sender' },
        ...(rawThreadIds[messageId] ? { thread_id: rawThreadIds[messageId] } : {}),
      },
    ]),
    on(nextHandlers) {
      Object.assign(handlers, nextHandlers);
    },
    async connect() {},
    async disconnect() {},
    async getChatMode() {
      return chatMode;
    },
    getConnectionStatus() {
      return { state: 'connected', reconnectAttempts: 0 };
    },
    async send(chatId, content, options) {
      sent.push({ chatId, content, options });
      return { messageId: `om_sent_${sent.length}` };
    },
    async stream(chatId, input, options) {
      streams.push({ chatId, options });
      if (isMarkdownStreamInput(input)) {
        await input.markdown({ setContent: async () => {} });
      }
      return { messageId: `om_stream_${streams.length}` };
    },
    recallMessage: vi.fn(async () => {}),
  };
}

function createControls(profileConfig: ReturnType<typeof createDefaultProfileConfig>) {
  return {
    profile: 'test',
    profileConfig,
    ownerRefreshState: 'unknown' as const,
    async refreshOwner() {},
    async restart() {},
    async exit() {},
    configPath: '/tmp/config.json',
    cfg: profileConfig,
    processId: 'proc_test',
  };
}

function message(input: {
  messageId: string;
  rootId: string;
  parentId: string;
  threadId?: string;
  content: string;
  rawContentType?: string;
  mentionedBot?: boolean;
  createTime?: number;
  mentions?: Array<{ key: string; openId: string; name: string; isBot: boolean }>;
}): NormalizedMessage {
  const mentionedBot = input.mentionedBot ?? true;
  return {
    messageId: input.messageId,
    chatId: 'oc_topic_chat',
    chatType: 'group',
    senderId: 'ou_user',
    senderName: 'User',
    content: input.content,
    rawContentType: input.rawContentType ?? 'text',
    resources: [],
    mentions:
      input.mentions ??
      (mentionedBot
        ? [{ key: '@_user_1', openId: 'ou_bot', name: 'Bridge', isBot: true }]
        : [{ key: '@_user_1', openId: 'ou_human', name: '同事', isBot: false }]),
    mentionAll: false,
    mentionedBot,
    rootId: input.rootId,
    parentId: input.parentId,
    ...(input.threadId ? { threadId: input.threadId } : {}),
    replyToMessageId: input.parentId,
    createTime: input.createTime ?? 1760000001000,
  } as unknown as NormalizedMessage;
}

interface MarkdownStreamInput {
  markdown(ctrl: { setContent(markdown: string): Promise<void> }): Promise<void> | void;
}

function isMarkdownStreamInput(input: unknown): input is MarkdownStreamInput {
  return Boolean(input && typeof input === 'object' && 'markdown' in input);
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('timed out waiting for async work');
}
