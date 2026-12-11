import { describe, expect, it } from 'vitest';
import {
  clipQuotedContent,
  fitQuotedContexts,
  fitTopicContext,
  type QuotedContext,
} from '../../../src/bot/quote';

function item(id: string, content: string): QuotedContext {
  return {
    messageId: id,
    senderId: 'ou_sender',
    createdAt: '',
    content,
    rawContentType: 'text',
  };
}

describe('clipQuotedContent', () => {
  it('未超上限时原样返回', () => {
    expect(clipQuotedContent('很短', 100)).toBe('很短');
  });

  it('超上限时保留头尾并标注省略字数', () => {
    const content = 'A'.repeat(1000) + 'B'.repeat(1000);
    const clipped = clipQuotedContent(content, 400);
    expect(clipped.startsWith('A')).toBe(true);
    expect(clipped.endsWith('B')).toBe(true);
    expect(clipped).toContain('中间省略 1600 字');
    expect(clipped.length).toBeLessThanOrEqual(400 + 30);
  });
});

describe('fitQuotedContexts', () => {
  it('单条引用按 4k 截断，保留头尾', () => {
    const long = item('om_long', '头'.repeat(3000) + '尾'.repeat(3000));
    const [fitted] = fitQuotedContexts([long], { messageMaxChars: 1000 });
    expect(fitted?.content.startsWith('头')).toBe(true);
    expect(fitted?.content.endsWith('尾')).toBe(true);
    expect(fitted?.content).toContain('中间省略');
  });

  it('总预算用尽后不再注入后续引用', () => {
    const fitted = fitQuotedContexts(
      [item('om_1', 'x'.repeat(800)), item('om_2', 'y'.repeat(800)), item('om_3', 'z')],
      { messageMaxChars: 1000, totalMaxChars: 900 },
    );
    expect(fitted.map((q) => q.messageId)).toEqual(['om_1']);
  });
});

describe('fitTopicContext', () => {
  it('保留最近 12 条，丢弃更早的闲聊', () => {
    const items = Array.from({ length: 15 }, (_, i) => item(`om_${i}`, `消息 ${i}`));
    const fitted = fitTopicContext(items);
    expect(fitted).toHaveLength(12);
    expect(fitted[0]?.messageId).toBe('om_3');
    expect(fitted.at(-1)?.messageId).toBe('om_14');
  });

  it('更早的任务锚点（单号/链接/路径）不被条数窗口挤掉', () => {
    const items = [
      item('om_anchor', '处理登记问题#226'),
      item('om_link', '参考 https://example.com/doc'),
      ...Array.from({ length: 14 }, (_, i) => item(`om_keep_${i}`, `闲聊 ${i}`)),
    ];
    const fitted = fitTopicContext(items);
    const ids = fitted.map((q) => q.messageId);
    expect(ids).toContain('om_anchor');
    expect(ids).toContain('om_link');
    // 输出保持原时间顺序
    expect(ids.slice(0, 2)).toEqual(['om_anchor', 'om_link']);
  });

  it('锚点与最近消息的单条上限不同', () => {
    const items = [
      item('om_anchor', `#226 ${'a'.repeat(2000)}`),
      item('om_recent', `最近 ${'b'.repeat(2000)}`),
    ];
    const fitted = fitTopicContext(items, {
      recent: 1,
      anchorMaxChars: 800,
      recentMaxChars: 600,
    });
    const byId = new Map(fitted.map((q) => [q.messageId, q.content]));
    expect((byId.get('om_anchor') ?? '').length).toBeLessThanOrEqual(830);
    expect((byId.get('om_recent') ?? '').length).toBeLessThanOrEqual(630);
  });

  it('空输入原样返回', () => {
    expect(fitTopicContext([])).toEqual([]);
  });
});
