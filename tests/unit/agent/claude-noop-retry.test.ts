import { EventEmitter } from 'node:events';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spawnMock = vi.hoisted(() => ({
  spawnProcess: vi.fn(),
}));

vi.mock('../../../src/platform/spawn', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/platform/spawn')>();
  return { ...actual, spawnProcess: spawnMock.spawnProcess };
});

import { ClaudeAdapter } from '../../../src/agent/claude/adapter';
import { extractMessageIds, PromptRecordProbe } from '../../../src/agent/claude/prompt-record';
import type { AgentEvent } from '../../../src/agent/types';
import { isSubstantiveReply } from '../../../src/core/reply-text';

interface FakeChild extends EventEmitter {
  pid: number;
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill: ReturnType<typeof vi.fn>;
}

let nextPid = 5000;

function fakeChild(lines: object[]): FakeChild {
  const child = fakeChildManual();
  child.stdin.on('finish', () => {
    setImmediate(() => {
      for (const line of lines) child.stdout.write(`${JSON.stringify(line)}\n`);
      child.stdout.end();
      child.exitCode = 0;
      child.emit('exit', 0, null);
    });
  });
  return child;
}

function fakeChildManual(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = nextPid++;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.kill = vi.fn();
  return child;
}

function initLine(): object {
  return { type: 'system', subtype: 'init', session_id: 'sess-1', cwd: '/tmp', model: 'm' };
}

function textLine(text: string): object {
  return {
    type: 'assistant',
    message: { content: [{ type: 'text', text }] },
  };
}

function resultLine(): object {
  return { type: 'result', session_id: 'sess-1', num_turns: 1, duration_api_ms: 400 };
}

async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const evt of events) out.push(evt);
  return out;
}

const tempDirs: string[] = [];
const originalConfigDir = process.env.CLAUDE_CONFIG_DIR;

beforeEach(() => {
  spawnMock.spawnProcess.mockReset();
});

afterEach(() => {
  if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = originalConfigDir;
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTranscript(options: { sessionId: string; cwd: string; existing?: string }) {
  const root = mkdtempSync(join(tmpdir(), 'lark-probe-'));
  tempDirs.push(root);
  process.env.CLAUDE_CONFIG_DIR = root;
  const slug = options.cwd.replace(/[^A-Za-z0-9]/g, '-');
  const file = join(root, 'projects', slug, `${options.sessionId}.jsonl`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, options.existing ?? '');
  return file;
}

function transcriptUserLine(content: string): string {
  return `${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`;
}

describe('isSubstantiveReply', () => {
  it('treats a bare stats footer as empty', () => {
    expect(isSubstantiveReply('第 7 轮 · deepseek-flash[1m] · 4s')).toBe(false);
    expect(isSubstantiveReply('ai-srm · 第 8 轮 · deepseek-flash[1m] · 26% · 4m46s')).toBe(false);
  });

  it('treats progress-only text as empty', () => {
    expect(isSubstantiveReply('⏳')).toBe(false);
    expect(isSubstantiveReply('（还在跑，这一步比较慢，不用重复发）')).toBe(false);
  });

  it('keeps real answers, including answers with a stats footer', () => {
    expect(isSubstantiveReply('已修复 #267 并推送。')).toBe(true);
    expect(isSubstantiveReply('已修复 #267 并推送。\nai-srm · 第 8 轮 · m · 26% · 4m46s')).toBe(true);
  });
});

describe('PromptRecordProbe', () => {
  it('extracts message ids from a bridge prompt', () => {
    expect(
      extractMessageIds('<bridge_context>\n{"messageIds":["om_abc","om_def"]}\n</bridge_context>'),
    ).toEqual(['om_abc', 'om_def']);
    expect(extractMessageIds('no context here')).toEqual([]);
  });

  it('only counts user entries appended after the probe was created', () => {
    const cwd = '/tmp/probe-work';
    const file = makeTranscript({
      sessionId: 'sess-probe',
      cwd,
      existing: transcriptUserLine('om_abc in an older turn'),
    });
    const probe = new PromptRecordProbe(cwd, ['om_abc'], 'sess-probe');
    expect(probe.seen()).toBe(false);

    appendFileSync(file, transcriptUserLine('om_abc in this turn'));
    expect(probe.seen()).toBe(true);
  });
});

describe('ClaudeAdapter no-op retry', () => {
  it('keeps reading the same process when a replayed turn is not ours', async () => {
    const cwd = '/tmp/probe-work-2';
    const sessionId = 'sess-probe';
    const prompt = '处理 #267\n<bridge_context>\n{"messageIds":["om_test123"]}\n</bridge_context>';
    const file = makeTranscript({ sessionId, cwd, existing: transcriptUserLine('old turn') });

    // 模拟 resume 的真实行为：先跑后台任务回执，再从同一个进程继续处理真实消息。
    const child = fakeChildManual();
    child.stdin.on('finish', () => {
      setImmediate(() => {
        child.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId })}\n`);
        child.stdout.write(`${JSON.stringify(textLine('收到，上一轮的后台任务被中断了'))}\n`);
        child.stdout.write(`${JSON.stringify(resultLine())}\n`);
        setTimeout(() => {
          // 第二个 turn 开始执行时，用户消息才会出现在转录里
          appendFileSync(file, transcriptUserLine(prompt));
          child.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId })}\n`);
          child.stdout.write(`${JSON.stringify(textLine('已修复 #267，验证路径:工作台 → 财务确认'))}\n`);
          child.stdout.write(`${JSON.stringify(resultLine())}\n`);
          child.stdout.end();
          child.exitCode = 0;
          child.emit('exit', 0, null);
        }, 500);
      });
    });
    spawnMock.spawnProcess.mockReturnValueOnce(child);

    const run = new ClaudeAdapter().run({ runId: 'r1', prompt, cwd, sessionId });
    const events = await collect(run.events);

    expect(spawnMock.spawnProcess).toHaveBeenCalledTimes(1);
    const texts = events.filter((e) => e.type === 'text').map((e) => (e as { delta: string }).delta);
    expect(texts).toEqual(['已修复 #267，验证路径:工作台 → 财务确认']);
    expect(events.some((e) => e.type === 'done')).toBe(true);
  });

  it('retries once when a run ends with only a stats footer', async () => {
    const empty = fakeChild([initLine(), textLine('第 7 轮 · m · 4s'), resultLine()]);
    const real = fakeChild([initLine(), textLine('已修复 #267，验证路径:工作台 → 财务确认'), resultLine()]);
    spawnMock.spawnProcess.mockReturnValueOnce(empty).mockReturnValueOnce(real);

    const run = new ClaudeAdapter().run({ runId: 'r1', prompt: '处理 #267', cwd: '/tmp' });
    const events = await collect(run.events);

    expect(spawnMock.spawnProcess).toHaveBeenCalledTimes(2);
    expect(events.filter((e) => e.type === 'text').map((e) => (e as { delta: string }).delta)).toEqual([
      '已修复 #267，验证路径:工作台 → 财务确认',
    ]);
    expect(events.some((e) => e.type === 'done')).toBe(true);
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });

  it('does not retry once a tool call proves the run is doing work', async () => {
    const working = fakeChild([
      initLine(),
      textLine('第 7 轮 · m · 4s'),
      {
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] },
      },
      resultLine(),
    ]);
    spawnMock.spawnProcess.mockReturnValueOnce(working);

    const run = new ClaudeAdapter().run({ runId: 'r1', prompt: '处理 #267', cwd: '/tmp' });
    const events = await collect(run.events);

    expect(spawnMock.spawnProcess).toHaveBeenCalledTimes(1);
    expect(events.some((e) => e.type === 'tool_use')).toBe(true);
  });

  it('surfaces an error instead of a fake completion when both attempts are empty', async () => {
    spawnMock.spawnProcess
      .mockReturnValueOnce(fakeChild([initLine(), textLine('第 7 轮 · m · 4s'), resultLine()]))
      .mockReturnValueOnce(fakeChild([initLine(), textLine('第 8 轮 · m · 4s'), resultLine()]));

    const run = new ClaudeAdapter().run({ runId: 'r1', prompt: '处理 #267', cwd: '/tmp' });
    const events = await collect(run.events);

    expect(spawnMock.spawnProcess).toHaveBeenCalledTimes(2);
    expect(events.some((e) => e.type === 'done')).toBe(false);
    expect(events.find((e) => e.type === 'error')).toMatchObject({
      type: 'error',
      terminationReason: 'failed',
    });
  });
});
