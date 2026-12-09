import type { ApiMessageItem, LarkChannel } from '@larksuite/channel';
import { describe, expect, it, vi } from 'vitest';
import { fetchChatContext, fetchGroupContext } from '../../../src/bot/quote';

interface ListPage {
  items: ApiMessageItem[];
  has_more?: boolean;
  page_token?: string;
}

function item(messageId: string, createMs: number, text = messageId): ApiMessageItem {
  return {
    message_id: messageId,
    msg_type: 'text',
    body: { content: JSON.stringify({ text }) },
    create_time: String(createMs),
    sender: { id: 'ou_user', sender_type: 'user' },
  } as unknown as ApiMessageItem;
}

function fakeChannel(pages: ListPage[]): {
  channel: LarkChannel;
  list: ReturnType<typeof vi.fn>;
} {
  const list = vi.fn();
  for (const page of pages) list.mockResolvedValueOnce({ data: page });
  list.mockResolvedValue({ data: { items: [], has_more: false } });
  const channel = {
    rawClient: { im: { v1: { message: { list } } } },
    botIdentity: { openId: 'ou_bot', name: 'Bridge' },
  } as unknown as LarkChannel;
  return { channel, list };
}

describe('群消息上下文拉取', () => {
  it('按 page_token 翻页，再按时间升序合并', async () => {
    const { channel, list } = fakeChannel([
      { items: [item('om_3', 3000), item('om_2', 2000)], has_more: true, page_token: 'p2' },
      { items: [item('om_1', 1000)], has_more: false },
    ]);

    const out = await fetchChatContext(channel, 'oc_chat', { maxMessages: 10 });

    expect(list).toHaveBeenCalledTimes(2);
    expect(list.mock.calls[1]?.[0]).toMatchObject({ params: { page_token: 'p2' } });
    expect(out.map((entry) => entry.messageId)).toEqual(['om_1', 'om_2', 'om_3']);
  });

  it('最早一条已越过时间窗就停止翻页', async () => {
    const anchor = 10_000_000;
    const { channel, list } = fakeChannel([
      {
        items: [item('om_old', anchor - 10 * 60_000)],
        has_more: true,
        page_token: 'p2',
      },
      { items: [item('om_unused', anchor - 20 * 60_000)], has_more: false },
    ]);

    const out = await fetchGroupContext(channel, 'oc_chat', 'ou_user', {
      maxMessages: 5,
      windowMs: 60_000,
      anchorMs: anchor,
    });

    expect(list).toHaveBeenCalledTimes(1);
    expect(out).toEqual([]);
  });

  it('窗口内翻到更早的页，锚点前后的邻域都能拿到', async () => {
    const anchor = 10_000_000;
    const { channel, list } = fakeChannel([
      {
        items: [item('om_after', anchor + 1_000), item('om_anchor', anchor)],
        has_more: true,
        page_token: 'p2',
      },
      {
        items: [item('om_before', anchor - 1_000)],
        has_more: false,
      },
    ]);

    const out = await fetchGroupContext(channel, 'oc_chat', 'ou_user', {
      maxMessages: 5,
      windowMs: 60_000,
      anchorMs: anchor,
    });

    expect(list).toHaveBeenCalledTimes(2);
    expect(out.map((entry) => entry.messageId)).toEqual(['om_before', 'om_anchor']);
  });
});
