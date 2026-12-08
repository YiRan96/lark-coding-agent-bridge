import { describe, expect, it } from 'vitest';
import {
  changedFiles,
  changeSummary,
  renderCard,
  todoProgress,
  toolDetail,
  toolPhase,
} from '../../../src/card/run-renderer';
import { initialState, reduce } from '../../../src/card/run-state';
import type { ToolEntry } from '../../../src/card/run-state';

function tool(name: string, input: unknown): ToolEntry {
  return { id: `${name}-1`, name, input, status: 'done' };
}

function contentOf(summary: object | undefined): string {
  return (summary as { content?: string } | undefined)?.content ?? '';
}

describe('changeSummary', () => {
  it('提示被截掉的文件数，而不是只列前 15 个', () => {
    const modified = Array.from({ length: 20 }, (_, i) => `/repo/src/file-${i}.ts`);
    const text = contentOf(changeSummary({ created: [], modified }, 'done'));
    expect(text).toContain('本次改动 20 个文件');
    expect(text).toContain('另有 5 个');
  });

  it('没有记录到改动时说清楚，而不是断言没改', () => {
    const text = contentOf(changeSummary({ created: [], modified: [] }, 'done'));
    expect(text).toContain('没有记录到文件改动');
  });

  it('运行中不提前下结论', () => {
    expect(changeSummary({ created: [], modified: [] }, 'running')).toBeUndefined();
  });

  it('Write 标为写入，不谎称新建', () => {
    const text = contentOf(changeSummary({ created: ['/repo/src/new.ts'], modified: [] }, 'done'));
    expect(text).toContain('（写入）');
  });
});

describe('changedFiles', () => {
  it('识别 Edit / MultiEdit / Write 并过滤临时产物', () => {
    const result = changedFiles([
      tool('Edit', { file_path: '/repo/src/a.ts' }),
      tool('MultiEdit', { file_path: '/repo/src/b.ts' }),
      tool('Write', { file_path: '/repo/src/c.ts' }),
      tool('Write', { file_path: '/repo/.temp/probe.mjs' }),
      tool('Write', { file_path: '/repo/node_modules/x/index.js' }),
      tool('Bash', { command: 'echo hi' }),
    ]);
    expect(result.modified).toEqual(['/repo/src/a.ts', '/repo/src/b.ts']);
    expect(result.created).toEqual(['/repo/src/c.ts']);
  });

  it('同一文件先 Write 后 Edit 按修改算', () => {
    const result = changedFiles([
      tool('Write', { file_path: '/repo/src/a.ts' }),
      tool('Edit', { file_path: '/repo/src/a.ts' }),
    ]);
    expect(result.created).toEqual([]);
    expect(result.modified).toEqual(['/repo/src/a.ts']);
  });
});

describe('todoProgress', () => {
  const todo = (items: Array<'pending' | 'in_progress' | 'completed'>) =>
    tool('TodoWrite', { todos: items.map((status, i) => ({ content: `t${i}`, status })) });

  it('取最后一次 TodoWrite 的完成度，不累加历史调用', () => {
    const result = todoProgress([
      todo(['completed', 'pending']),
      todo(['completed', 'completed', 'in_progress']),
    ]);
    expect(result).toEqual({ done: 2, total: 3 });
  });

  it('没有 TodoWrite 时不显示', () => {
    expect(todoProgress([tool('Read', { file_path: '/repo/a.ts' })])).toBeUndefined();
  });

  it('空列表或结构对不上时不猜', () => {
    expect(todoProgress([tool('TodoWrite', { todos: [] })])).toBeUndefined();
    expect(todoProgress([tool('TodoWrite', {})])).toBeUndefined();
  });
});

describe('进度行', () => {
  const runningWithTool = reduce(initialState, {
    type: 'tool_use',
    id: 'tool-1',
    name: 'Edit',
    input: { file_path: '/repo/a.ts' },
  });

  it('有 todo 完成度时显示分母，替代步数', () => {
    const json = JSON.stringify(
      renderCard(runningWithTool, {
        todo: { done: 1, total: 2 },
        phase: '正在修改文件',
        startedAt: Date.now(),
      }),
    );
    expect(json).toContain('1/2 项');
    expect(json).not.toContain('第 1 步');
    // 完成度是比动作短语更直接的分母，两者同时可用时只显示完成度
    expect(json).not.toContain('正在修改文件');
  });

  it('没有 todo 时退回动作短语', () => {
    const json = JSON.stringify(
      renderCard(runningWithTool, { phase: '正在修改文件', startedAt: Date.now() }),
    );
    expect(json).toContain('正在修改文件');
    expect(json).not.toContain('正在处理');
  });

  it('短语也拿不到时只说正在处理', () => {
    const json = JSON.stringify(renderCard(runningWithTool, { startedAt: Date.now() }));
    expect(json).toContain('正在处理');
  });
});

describe('toolPhase', () => {
  it('把最近一次工具映射成动作短语', () => {
    expect(toolPhase([tool('Read', {})])).toBe('正在读取代码');
    expect(toolPhase([tool('Read', {}), tool('Edit', {})])).toBe('正在修改文件');
    expect(toolPhase([tool('Bash', {})])).toBe('正在运行命令');
  });

  it('未收录的工具不硬凑', () => {
    expect(toolPhase([tool('mcp__dbx__dbx_execute_query', {})])).toBeUndefined();
    expect(toolPhase([])).toBeUndefined();
  });
});

describe('toolDetail', () => {
  it('文件类工具取文件名，Windows 与 POSIX 路径都认', () => {
    expect(toolDetail([tool('Read', { file_path: '/repo/src/order/OrderList.vue' })])).toBe(
      'OrderList.vue',
    );
    expect(toolDetail([tool('Edit', { file_path: 'C:\\repo\\src\\a.ts' })])).toBe('a.ts');
  });

  it('命令类工具不暴露参数', () => {
    expect(toolDetail([tool('Bash', { command: 'curl -H "token: xxx"' })])).toBeUndefined();
    expect(
      toolDetail([tool('mcp__dbx__dbx_execute_query', { sql: 'select 1' })]),
    ).toBeUndefined();
  });

  it('进度行显示动作与文件名', () => {
    const state = reduce(initialState, {
      type: 'tool_use',
      id: 'tool-1',
      name: 'Edit',
      input: { file_path: '/repo/src/OrderList.vue' },
    });
    const json = JSON.stringify(
      renderCard(state, {
        phase: '正在修改文件',
        detail: 'OrderList.vue',
        startedAt: Date.now(),
      }),
    );
    expect(json).toContain('正在修改文件 · OrderList.vue');
  });
});
