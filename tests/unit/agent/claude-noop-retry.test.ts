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

function transcriptUserLine(content: string, uuid?: string): string {
  return `${JSON.stringify({ type: 'user', ...(uuid ? { uuid } : {}), message: { role: 'user', content } })}\n`;
}

function transcriptAssistantLine(parentUuid?: string): string {
  return `${JSON.stringify({
    type: 'assistant',
    ...(parentUuid ? { parentUuid } : {}),
    message: { role: 'assistant', content: [{ type: 'text', text: '好的' }] },
  })}\n`;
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
    expect(probe.seen()).toBe(false);

    appendFileSync(file, transcriptAssistantLine());
    expect(probe.seen()).toBe(true);
  });

  it('does not claim a turn whose assistant record precedes our user record', () => {
    // 真实事故的顺序：resume 后先跑上一轮的后台任务回执（assistant 记录在前），
    // 再把排队的用户消息写进转录。此时只看「user 已落盘」会把回执的 result
    // 认成本轮完成，真正的请求随即被 SIGTERM。
    const cwd = '/tmp/probe-work-3';
    const file = makeTranscript({ sessionId: 'sess-probe', cwd });
    const probe = new PromptRecordProbe(cwd, ['om_ours'], 'sess-probe');

    appendFileSync(file, transcriptAssistantLine('uuid-of-previous-turn'));
    appendFileSync(file, transcriptUserLine('om_ours in this turn', 'uuid-ours'));
    expect(probe.seen()).toBe(false);
  });

  it('sees the reply even when an attachment record sits between user and assistant', () => {
    // 真实转录里 assistant 的 parentUuid 指向中间那条 attachment，不是 user。
    // 按 uuid 直连匹配会永远失败——必须按顺序判断。
    const cwd = '/tmp/probe-work-4';
    const file = makeTranscript({ sessionId: 'sess-probe', cwd });
    const probe = new PromptRecordProbe(cwd, ['om_ours'], 'sess-probe');

    appendFileSync(file, transcriptUserLine('om_ours in this turn', 'uuid-ours'));
    appendFileSync(
      file,
      `${JSON.stringify({ type: 'attachment', uuid: 'uuid-attachment', parentUuid: 'uuid-ours' })}\n`,
    );
    expect(probe.seen()).toBe(false);

    appendFileSync(file, transcriptAssistantLine('uuid-attachment'));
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
        // 回执 turn 的 assistant 记录先落盘，排在用户消息之前；用户消息则在
        // 回执 result 之前就已排队写进转录——正是这个顺序让「只看 user 是否
        // 落盘」的判据认错了 turn。
        appendFileSync(file, transcriptAssistantLine('uuid-of-previous-turn'));
        appendFileSync(file, transcriptUserLine(prompt, 'uuid-ours'));
        child.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId })}\n`);
        child.stdout.write(`${JSON.stringify(textLine('收到，上一轮的后台任务被中断了'))}\n`);
        child.stdout.write(`${JSON.stringify(resultLine())}\n`);
        setTimeout(() => {
          // 第二个 turn 真正开始回答，assistant 记录才会跟在用户消息后面
          appendFileSync(file, transcriptAssistantLine('uuid-ours'));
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

  it('认领回执 turn 之后的工具调用，即使转录还没落盘', async () => {
    // 长工具（jenkins --watch 之类）期间没有后续事件，如果第一处产出被扣在
    // buffer 里，卡片会一直停在「思考中」。工具调用是强信号：直接认领并透传。
    const cwd = '/tmp/probe-work-5';
    const sessionId = 'sess-probe';
    const prompt = '继续处理\n<bridge_context>\n{"messageIds":["om_tool"]}\n</bridge_context>';
    const file = makeTranscript({ sessionId, cwd, existing: transcriptUserLine('old turn') });

    const child = fakeChildManual();
    child.stdin.on('finish', () => {
      setImmediate(() => {
        appendFileSync(file, transcriptAssistantLine('uuid-prev'));
        appendFileSync(file, transcriptUserLine(prompt, 'uuid-ours'));
        child.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId })}\n`);
        child.stdout.write(`${JSON.stringify(textLine('收到，上一轮的后台任务被中断了'))}\n`);
        child.stdout.write(`${JSON.stringify(resultLine())}\n`);
        setTimeout(() => {
          // 注意：故意不写 assistant 记录，验证「转录没落盘也不卡住」。
          child.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId })}\n`);
          child.stdout.write(
            `${JSON.stringify({
              type: 'assistant',
              message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] },
            })}\n`,
          );
          child.stdout.write(`${JSON.stringify(resultLine())}\n`);
          child.stdout.end();
          child.exitCode = 0;
          child.emit('exit', 0, null);
        }, 100);
      });
    });
    spawnMock.spawnProcess.mockReturnValueOnce(child);

    const run = new ClaudeAdapter().run({ runId: 'r1', prompt, cwd, sessionId });
    const events = await collect(run.events);

    expect(spawnMock.spawnProcess).toHaveBeenCalledTimes(1);
    expect(events.some((e) => e.type === 'tool_use')).toBe(true);
    expect(events.some((e) => e.type === 'done')).toBe(true);
  });

  it('done 时判成回执、退出时才确认是本轮，输出不会丢', async () => {
    // 真实事故：模型已经回答（20:05:22），但 done 时转录还没落盘，被判成回执
    // 并清空了缓冲；进程退出时 probe 才看到 assistant，判为本轮——若缓冲已丢，
    // 卡片就是空的（用户看到「消息被撤回」）。
    const cwd = '/tmp/probe-work-6';
    const sessionId = 'sess-late';
    const prompt = '解释一下\n<bridge_context>\n{"messageIds":["om_late"]}\n</bridge_context>';
    const file = makeTranscript({ sessionId, cwd, existing: transcriptUserLine('old turn') });

    const child = fakeChildManual();
    child.stdin.on('finish', () => {
      setImmediate(() => {
        appendFileSync(file, transcriptUserLine(prompt, 'uuid-ours'));
        child.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId })}\n`);
        child.stdout.write(`${JSON.stringify(textLine('这是真实回答'))}\n`);
        child.stdout.write(`${JSON.stringify(resultLine())}\n`);
        // 落盘延迟超过 done 的 200ms 重试窗口，进程退出前才写入 assistant 记录。
        setTimeout(() => {
          appendFileSync(file, transcriptAssistantLine('uuid-ours'));
          child.stdout.end();
          child.exitCode = 0;
          child.emit('exit', 0, null);
        }, 600);
      });
    });
    spawnMock.spawnProcess.mockReturnValueOnce(child);

    const run = new ClaudeAdapter().run({ runId: 'r1', prompt, cwd, sessionId });
    const events = await collect(run.events);

    expect(spawnMock.spawnProcess).toHaveBeenCalledTimes(1);
    const texts = events.filter((e) => e.type === 'text').map((e) => (e as { delta: string }).delta);
    expect(texts).toEqual(['这是真实回答']);
    expect(events.some((e) => e.type === 'done')).toBe(true);
    expect(events.some((e) => e.type === 'error')).toBe(false);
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
