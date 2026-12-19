import { describe, expect, it } from 'vitest';
import {
  MAX_CARD_FINAL_BYTES,
  MAX_CONTINUATION_BYTES,
  ATTACHMENT_NOTE,
  planReplyPages,
  splitMarkdownChunks,
} from '../../../src/card/truncate';
import { renderText, renderTextFull } from '../../../src/card/text-renderer';
import { initialState, reduce } from '../../../src/card/run-state';
import type { AgentEvent } from '../../../src/agent/types';

function bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

function stripContinuationHeader(chunk: string): string {
  return chunk.replace(/^\*\*（续 \d+\/\d+）\*\*\n\n/, '');
}

function hasLoneSurrogate(text: string): boolean {
  return /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text);
}

function stateFrom(events: AgentEvent[]) {
  return events.reduce((state, event) => reduce(state, event), initialState);
}

describe('planReplyPages', () => {
  it('keeps short replies on a single page', () => {
    const text = '短回复内容';
    const plan = planReplyPages(text, { primaryMaxBytes: MAX_CARD_FINAL_BYTES });
    expect(plan.primary).toBe(text);
    expect(plan.continuations).toEqual([]);
    expect(plan.attachment).toBeUndefined();
  });

  it('splits long Chinese replies into page + continuations within byte budgets', () => {
    const paragraphs = Array.from({ length: 80 }, (_, i) => `段落${String(i + 1).padStart(3, '0')}：${'合同条款内容测试'.repeat(8)}`);
    const full = paragraphs.join('\n\n');
    const plan = planReplyPages(full, {
      primaryMaxBytes: 1200,
      continuationMaxBytes: 900,
      maxContinuations: 50,
    });
    expect(plan.attachment).toBeUndefined();
    expect(plan.continuations.length).toBeGreaterThan(0);
    expect(bytes(plan.primary)).toBeLessThanOrEqual(1200);
    expect(plan.primary).toBe(full.slice(0, plan.primary.length));
    for (const chunk of plan.continuations) {
      expect(bytes(chunk)).toBeLessThanOrEqual(900);
      expect(chunk).toMatch(/^\*\*（续 \d+\/\d+）\*\*\n\n/);
    }
    const pages = [plan.primary, ...plan.continuations.map(stripContinuationHeader)];
    const combined = pages.join('\n');
    for (const paragraph of paragraphs) {
      expect(combined).toContain(paragraph);
    }
    expect(combined.indexOf('段落001')).toBeGreaterThanOrEqual(0);
    expect(combined.indexOf('段落080')).toBeGreaterThan(combined.indexOf('段落001'));
  });

  it('re-opens code fences when a code block crosses pages', () => {
    const codeLines = Array.from({ length: 40 }, (_, i) => `const line${i} = '${'x'.repeat(20)}';`);
    const full = `前言\n\n\`\`\`ts\n${codeLines.join('\n')}\n\`\`\`\n\n结尾`;
    const plan = planReplyPages(full, {
      primaryMaxBytes: 500,
      continuationMaxBytes: 400,
      maxContinuations: 50,
    });
    const pages = [plan.primary, ...plan.continuations.map(stripContinuationHeader)];
    expect(pages.length).toBeGreaterThan(2);
    for (const page of pages) {
      const fences = page.match(/^```/gm) ?? [];
      expect(fences.length % 2).toBe(0);
    }
    const joined = pages.join('\n');
    for (const line of codeLines) expect(joined).toContain(line);
  });

  it('repeats table header on every table page', () => {
    const rows = Array.from({ length: 30 }, (_, i) => `| 行${i} | ${'数据'.repeat(10)} |`);
    const table = ['| 名称 | 内容 |', '| --- | --- |', ...rows].join('\n');
    const chunks = splitMarkdownChunks(table, 300, 300);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.startsWith('| 名称 | 内容 |\n| --- | --- |')).toBe(true);
      expect(bytes(chunk)).toBeLessThanOrEqual(300);
    }
    const joined = chunks.join('\n');
    for (const row of rows) expect(joined).toContain(row);
  });

  it('falls back to attachment when continuations exceed the limit', () => {
    const full = Array.from({ length: 120 }, (_, i) => `第${i}段：${'内容'.repeat(20)}`).join('\n\n');
    const plan = planReplyPages(full, {
      primaryMaxBytes: 800,
      continuationMaxBytes: 600,
      maxContinuations: 2,
      fileName: 'full.md',
    });
    expect(plan.continuations).toEqual([]);
    expect(plan.attachment).toEqual({ content: full, fileName: 'full.md' });
    expect(plan.primaryNotice).toBe(ATTACHMENT_NOTE);
    expect(bytes(plan.primary)).toBeLessThanOrEqual(800);
  });

  it('hard-splits a single long line without breaking surrogate pairs', () => {
    const full = `😀${'长行内容'.repeat(600)}`;
    const chunks = splitMarkdownChunks(full, 400, 400);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(bytes(chunk)).toBeLessThanOrEqual(400);
      expect(hasLoneSurrogate(chunk)).toBe(false);
    }
    expect(chunks.join('')).toBe(full);
  });
});

describe('text renderer long replies', () => {
  it('keeps the full body available while renderText stays within a single message budget', () => {
    const longText = Array.from({ length: 400 }, (_, i) => `第${i}行：${'很长的回复内容'.repeat(3)}`).join('\n');
    const state = stateFrom([
      { type: 'text', delta: longText },
      { type: 'done', terminationReason: 'normal' },
    ]);
    expect(renderTextFull(state)).toContain(longText);
    const primary = renderText(state);
    expect(bytes(primary)).toBeLessThanOrEqual(24_000);
    expect(longText.startsWith(primary)).toBe(true);
  });

  it('does not truncate normal-length replies', () => {
    const state = stateFrom([
      { type: 'text', delta: '普通回复' },
      { type: 'done', terminationReason: 'normal' },
    ]);
    expect(renderText(state)).toBe(renderTextFull(state));
    expect(renderText(state)).toContain('普通回复');
  });

  it('continuation budget matches exported constant', () => {
    expect(MAX_CONTINUATION_BYTES).toBeLessThan(24_000);
  });
});
