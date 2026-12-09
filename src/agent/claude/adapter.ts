import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { log } from '../../core/logger';
import { isSubstantiveReply } from '../../core/reply-text';
import { mergeProcessEnv, spawnProcess, type SpawnedProcessByStdio } from '../../platform/spawn';
import { buildBridgeSystemPrompt } from '../bridge-system-prompt';
import { buildLarkChannelEnv, type LarkChannelEnvContext } from '../lark-channel-env';
import { checkAgentAvailability, type AgentAvailability } from '../preflight';
import {
  CLAUDE_DEFAULT_PERMISSION_MODE,
  type AgentAdapter,
  type AgentBotIdentity,
  type AgentEvent,
  type AgentRun,
  type AgentRunOptions,
} from '../types';
import { extractMessageIds, PromptRecordProbe } from './prompt-record';
import { translateEvent } from './stream-json';

export interface ClaudeAdapterOptions {
  binary?: string;
  larkChannel?: LarkChannelEnvContext;
}

type ClaudeChild = SpawnedProcessByStdio<Writable, Readable, Readable>;

export class ClaudeAdapter implements AgentAdapter {
  readonly id = 'claude';
  readonly displayName = 'Claude Code';

  private readonly binary: string;
  private readonly larkChannel: LarkChannelEnvContext | undefined;
  private botIdentity: AgentBotIdentity | undefined;

  constructor(opts: ClaudeAdapterOptions = {}) {
    this.binary = opts.binary ?? 'claude';
    this.larkChannel = opts.larkChannel;
  }

  setBotIdentity(identity: AgentBotIdentity): void {
    this.botIdentity = identity;
  }

  async isAvailable(): Promise<boolean> {
    return (await this.checkAvailability()).ok;
  }

  async checkAvailability(): Promise<AgentAvailability> {
    return checkAgentAvailability({
      agentId: 'claude',
      agentName: 'Claude Code',
      command: this.binary,
      binaryPath: this.binary,
    });
  }

  run(opts: AgentRunOptions): AgentRun {
    if (!opts.cwd) {
      throw new Error('cwd is required for ClaudeAdapter.run');
    }
    const cwd = opts.cwd;

    // 消费确认探针：只有真正开始执行的 turn 才会把用户消息写进会话转录。
    // 只对 resume 的旧会话启用：回执 turn 是「恢复旧会话」的产物，新会话不会出现，
    // 而新会话的转录文件刚创建、写入滞后，用它做判据反而会把正常轮次判成回执。
    const messageIds = extractMessageIds(opts.prompt);
    const probe =
      opts.sessionId && messageIds.length > 0
        ? new PromptRecordProbe(cwd, messageIds, opts.sessionId)
        : null;

    // The prompt and bridge system prompt must NOT go through argv. On Windows,
    // `claude` resolves to a `claude.cmd` shim and cross-spawn routes it through
    // `cmd.exe /d /s /c`, which interprets `<` and `>` as redirection operators
    // — that silently eats the prompt's `<bridge_context>` XML, so claude runs
    // with an empty request and replies with its default greeting instead of a
    // stream-json response. Pass the prompt via stdin and the appended system
    // prompt via a temp file (the same approach the Codex adapter uses) so no
    // special characters ever reach the shell.
    const systemPromptFile = writeSystemPromptFile(buildBridgeSystemPrompt(this.botIdentity));

    const args = [
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--permission-mode',
      opts.permissionMode ?? CLAUDE_DEFAULT_PERMISSION_MODE,
      '--append-system-prompt-file',
      systemPromptFile.path,
    ];
    if (opts.sessionId) args.push('--resume', opts.sessionId);
    if (opts.model) args.push('--model', opts.model);

    const spawnAttempt = (attempt: number): ClaudeAttempt => {
      const child = spawnProcess(this.binary, args, {
        cwd: opts.cwd,
        env: mergeProcessEnv(process.env, buildLarkChannelEnv(this.larkChannel)),
        stdio: ['pipe', 'pipe', 'pipe'],
      }) as ClaudeChild;

      log.info('agent', 'spawn', {
        pid: child.pid ?? null,
        cwd: opts.cwd ?? process.cwd(),
        hasSession: Boolean(opts.sessionId),
        promptChars: opts.prompt.length,
        model: opts.model,
        attempt,
      });

      // Listeners MUST be attached synchronously here, before we return.
      // The 'error' and exit-related events can fire in the next tick; if we
      // defer attachment to the async-generator body, those events fire into
      // the void and the generator hangs.
      const stderrChunks: Buffer[] = [];
      let runtimeError: Error | null = null;
      let stderrBuffer = '';
      child.stderr.on('data', (chunk: Buffer) => {
        stderrChunks.push(chunk);
        stderrBuffer += chunk.toString('utf8');
        let nl = stderrBuffer.indexOf('\n');
        while (nl !== -1) {
          const line = stderrBuffer.slice(0, nl);
          stderrBuffer = stderrBuffer.slice(nl + 1);
          if (line.trim()) log.warn('agent', 'stderr', { line });
          if (isWindowsCommandNotFoundLine(line)) {
            runtimeError = new Error(`failed to spawn claude: ${line.trim()}`);
            child.stdout.destroy();
            child.kill();
          }
          nl = stderrBuffer.indexOf('\n');
        }
      });

      child.on('error', (err) => {
        runtimeError = err;
      });
      child.on('exit', (code, signal) => {
        log.info('agent', 'exit', { pid: child.pid ?? null, code, signal, attempt });
      });
      child.stdin.on('error', (err) => {
        log.warn('agent', 'stdin-error', { message: err.message });
      });
      child.stdin.end(opts.prompt, 'utf8');

      return {
        child,
        events: createEventStream(child, stderrChunks, () => runtimeError),
      };
    };

    // Default 5s if caller didn't specify — claude often has live
    // subprocesses (lark-cli waiting for OAuth, long Bash, etc.) and the
    // old 500ms was nowhere near enough for them to flush state before the
    // SIGKILL cascade. Callers (channel.ts, /doctor) override per-run with
    // a value derived from preferences.
    const stopGraceMs = opts.stopGraceMs ?? 5000;

    let current = spawnAttempt(1);

    return {
      runId: opts.runId,
      events: createRetryingEventStream({
        first: current,
        respawn: () => {
          current = spawnAttempt(2);
          return current;
        },
        cleanup: systemPromptFile.cleanup,
        probe,
      }),
      async stop() {
        const child = current.child;
        if (child.exitCode !== null || child.signalCode !== null) return;
        log.info('agent', 'stop-sigterm', { pid: child.pid ?? null, graceMs: stopGraceMs });
        child.kill('SIGTERM');
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
              log.warn('agent', 'stop-sigkill', {
                pid: child.pid ?? null,
                graceMs: stopGraceMs,
                reason: 'grace-period-expired',
              });
              child.kill('SIGKILL');
            }
            resolve();
          }, stopGraceMs);
          child.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
        });
      },
      waitForExit(timeoutMs: number): Promise<boolean> {
        return waitForChildExit(current.child, timeoutMs);
      },
    };
  }
}

interface ClaudeAttempt {
  child: ClaudeChild;
  events: AsyncGenerator<AgentEvent>;
}

function terminateChild(child: ClaudeChild): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill('SIGTERM');
  } catch (err) {
    log.warn('agent', 'terminate-failed', {
      pid: child.pid ?? null,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

function waitForChildExit(child: ClaudeChild, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolve) => {
    const onExit = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      child.removeListener('exit', onExit);
      resolve(false);
    }, timeoutMs);
    child.once('exit', onExit);
  });
}

/** 单个 turn 里出现这些事件，才算 Claude 真的在为用户干活。 */
function isWorkEvent(evt: AgentEvent): boolean {
  return evt.type === 'tool_use' || (evt.type === 'text' && isSubstantiveReply(evt.delta));
}

/** 一段 turn 缓冲的上限：超出说明这轮不是我们的一行回执，放弃缓冲即可。 */
const SEGMENT_BUFFER_LIMIT_BYTES = 2 * 1024 * 1024;

/**
 * 让「恢复会话时被后台任务回执抢走的 turn」不再吞掉真实消息。
 *
 * 现象：`--resume` 恢复旧会话时，Claude Code 会先把上一轮没跑完的后台任务回执当成
 * 一个 turn 跑掉（模型回一句空壳或一句「收到」），先吐出一条 result；随后它本来会
 * 继续处理队列里我们真正发的那条消息。但 bridge 过去把**第一条 result**当成整轮
 * 结束，2 秒后把进程收掉，真实消息就永远没执行，界面上却是「✅ 已完成」。
 *
 * 现在的处理分两层：
 *
 * 1. **不提前结束**：一条 turn 结束时先判断它是不是我们的。不是就丢掉这段输出、
 *    继续读同一个进程的事件流——Claude Code 会接着处理排队中的真实消息。
 * 2. **消费确认**：判断依据优先读会话转录（本轮消息的 user 记录之后要有 assistant
 *    记录，见 PromptRecordProbe），拿不到转录时退回「有工具调用 / 有实质正文」的启发式。
 *
 * 只有进程确实没有后续 turn（旧版本行为）时才重开一次进程兜底；两次都不是我们的，
 * 发 error 而不是假完成。
 */
/** 回执 turn 结束后，等同一进程接上真实消息的上限。正常情况下是毫秒级。 */
const FOREIGN_TURN_WAIT_MS = 60_000;

async function* createRetryingEventStream(input: {
  first: ClaudeAttempt;
  respawn: () => ClaudeAttempt;
  cleanup: () => void;
  probe: PromptRecordProbe | null;
}): AsyncGenerator<AgentEvent> {
  let attempt = input.first;
  let attemptNo = 1;
  let everWork = false;
  /** 进程退出前已确认「本轮确实执行过」：此时不能再重投，只能把结果丢失告诉用户。 */
  let alreadyExecuted = false;
  let foreignWatchdog: NodeJS.Timeout | undefined;
  const clearWatchdog = (): void => {
    if (foreignWatchdog) clearTimeout(foreignWatchdog);
    foreignWatchdog = undefined;
  };
  try {
    for (;;) {
      // 同一 turn 内的缓冲：确认是自己的之前不往外发（回执 turn 的输出要丢弃）。
      let buffer: AgentEvent[] = [];
      let bufferBytes = 0;
      let segmentWork = false;
      // done 时被判成回执、但可能在进程退出后确认其实是本轮的那段输出。
      // 不立刻丢：转录落盘慢时，done 判 false、退出时又判 true，丢了就是一张空卡。
      let foreignBuffer: AgentEvent[] = [];
      // 这段 turn 已判定的归属：null 还没判、true 是我们的、false 是回执。
      let ownership: boolean | null = null;
      let buffering = true;
      let sawDone = false;
      let sawTerminalError = false;

      for await (const evt of attempt.events) {
        clearWatchdog();
        if (evt.type === 'system') {
          if (evt.sessionId) input.probe?.attach(evt.sessionId);
          // session 元信息要立刻给上层，否则它记不住本轮用的是哪个会话。
          yield evt;
          continue;
        }
        if (evt.type === 'usage') {
          // 不管哪个 turn 花的钱都要上报，别让成本在统计里消失。
          yield evt;
          continue;
        }

        if (!buffering) {
          yield evt;
          if (evt.type === 'done' || evt.type === 'error') return;
          continue;
        }

        const work = isWorkEvent(evt);
        const firstWork = work && !segmentWork;
        if (work) {
          everWork = true;
          segmentWork = true;
        }

        // 工具调用直接决定这一段是本轮：回执 turn 只会回一句话，不会调工具。
        // 转录落盘可能比 stdout 慢（实测能慢到几分钟），一次判定失败就把整段
        // 长工具扣在 buffer 里，卡片会一直停在「思考中」。所以先给 probe 最多
        // 500ms 确认；仍确认不了也按工具调用认领。
        if (buffering && ownership === null && evt.type === 'tool_use') {
          ownership = await ownsThisTurn(input.probe, true, 5);
          if (!ownership) log.warn('agent', 'tool-turn-unconfirmed', { attempt: attemptNo });
          ownership = true;
          foreignBuffer = [];
          yield* buffer;
          buffer = [];
          bufferBytes = 0;
          buffering = false;
          yield evt;
          continue;
        }

        // 第一处「在干活」的证据就判定归属并缓存结论，后面不再重判：
        // 下一个 turn 的 user 记录可能在我们读 done 之前就写进转录，重判会认错。
        if (firstWork) {
          ownership = await ownsThisTurn(input.probe, true);
          if (ownership) {
            // 确认是本轮：立即放行并透传，不能把整轮（含大量工具输出）攒在内存里。
            foreignBuffer = [];
            yield* buffer;
            buffer = [];
            bufferBytes = 0;
            buffering = false;
            yield evt;
            continue;
          }
        }

        buffer.push(evt);
        bufferBytes += approximateBytes(evt);

        if (evt.type === 'done') {
          sawDone = evt.terminationReason === 'normal';
          if (ownership === null) ownership = await ownsThisTurn(input.probe, false, 2);
          if (ownership) {
            yield* buffer;
            return;
          }
          // 不是我们这轮（典型的：后台任务回执）——输出先留着，等进程退出时
          // 再确认一次：若最终判成本轮，这份就是真实回复，不能丢。
          log.info('agent', 'foreign-turn', {
            attempt: attemptNo,
            events: buffer.length,
            work: segmentWork,
          });
          foreignBuffer = buffer;
          buffer = [];
          bufferBytes = 0;
          segmentWork = false;
          ownership = null;
          // 回执 turn 结束后，进程应当立刻接着跑真正的消息。迟迟没有下一个事件
          // 说明它不会继续了：收掉进程，走重试/报错，别让整轮无限挂着。
          foreignWatchdog = setTimeout(() => {
            log.warn('agent', 'foreign-turn-stalled', {
              attempt: attemptNo,
              waitMs: FOREIGN_TURN_WAIT_MS,
            });
            terminateChild(attempt.child);
          }, FOREIGN_TURN_WAIT_MS);
          continue;
        }
        if (evt.type === 'error') {
          sawTerminalError = true;
          break;
        }

        if (bufferBytes > SEGMENT_BUFFER_LIMIT_BYTES) {
          // 这段明显不是一句话回执，放弃继续判定，按「我们这轮」透传。
          buffering = false;
          yield* buffer;
          buffer = [];
          bufferBytes = 0;
        }
      }

      if (sawTerminalError) {
        // 进程报错：不是「回执抢队」，原样交给上层展示。
        yield* buffer;
        return;
      }

      // 事件流结束（进程退出）：只有还没判定归属的段才需要最后确认一次。
      const ownedAtEnd =
        ownership === true || (ownership === null && (await ownsThisTurn(input.probe, segmentWork)));
      if (ownedAtEnd) {
        // 本段 buffer 可能因为在 done 时被误判成回执而清空过；那份输出还留在
        // foreignBuffer 里，此时确认是本轮就补发出去，别给用户一张空卡。
        yield* (buffer.length > 0 ? buffer : foreignBuffer);
        return;
      }

      // 重开进程会把同一条消息再投递一次；如果它其实已经执行过（转录里已有
      // 回答），重跑就会重复产生副作用。进程已退出，这里再确认一次再决定。
      const executedByNow =
        attemptNo === 1 &&
        input.probe !== null &&
        input.probe.usable &&
        (await ownsThisTurn(input.probe, segmentWork));
      if (executedByNow) alreadyExecuted = true;
      if (attemptNo === 1 && !executedByNow && (sawDone || !everWork)) {
        log.warn('agent', 'noop-retry', {
          attempt: attemptNo,
          reason: 'the queued user message was not executed by this process',
        });
        clearWatchdog();
        terminateChild(attempt.child);
        try {
          attempt = input.respawn();
          attemptNo = 2;
          continue;
        } catch (err) {
          log.warn('agent', 'noop-retry-spawn-failed', {
            err: err instanceof Error ? err.message : String(err),
          });
          break;
        }
      }
      break;
    }

    // 两次都没拿到可展示的结果：不给用户留一张「已完成」的假卡。
    log.warn('agent', 'noop-run', { attempt: attemptNo, alreadyExecuted });
    yield {
      type: 'error',
      // 已执行但输出没能取回的，明确让用户先确认再重发——重发可能重复产生副作用。
      message: alreadyExecuted
        ? '这条消息已经执行，但结果没能取回。请先确认结果是否已生效，再决定是否重发'
        : '这条消息没有被 agent 执行（本轮没有任何动作），请再发一次',
      terminationReason: 'failed',
    };
  } finally {
    clearWatchdog();
    input.cleanup();
  }
}

/**
 * 这一段 turn 是不是在跑用户真正发的那条消息。
 *
 * 有转录就信转录；拿不到（非 bridge 调用、文件还没建、路径规则变了）就退回
 * 「有工具调用 / 有实质正文」的启发式。
 *
 * 转录落盘通常比 stdout 里的 result 晚一点，所以 done 判定允许短暂重试
 * （`retries × 100ms`），否则会把正在跑的本轮误判成回执 turn。重试有上限：
 * 真的回执 turn 不会因为多等一会儿就出现「我们这条消息的 assistant 记录」，
 * 等太久反而会把下一个 turn 算进来。
 */
async function ownsThisTurn(
  probe: PromptRecordProbe | null,
  segmentWork: boolean,
  retries = 0,
): Promise<boolean> {
  if (!probe || !probe.usable || !probe.available) return segmentWork;
  if (probe.seen()) return true;
  for (let i = 0; i < retries; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (probe.seen()) return true;
  }
  return false;
}

function approximateBytes(evt: AgentEvent): number {
  if (evt.type === 'text' || evt.type === 'thinking') return evt.delta.length;
  if (evt.type === 'tool_result') return evt.output.length;
  return 64;
}

async function* createEventStream(
  child: ClaudeChild,
  stderrChunks: Buffer[],
  getError: () => Error | null,
): AsyncGenerator<AgentEvent> {
  // If fork itself failed synchronously, child.pid is undefined. The 'error'
  // event (ENOENT etc.) fires in the next tick, so also check getError().
  if (!child.pid) {
    const err = getError();
    yield {
      type: 'error',
      message: err ? `failed to spawn claude: ${err.message}` : 'spawn returned no pid',
      terminationReason: 'failed',
    };
    return;
  }

  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let sawStdout = false;
  let silentExitTimer: ReturnType<typeof setTimeout> | undefined;
  const closeSilentStdout = (): void => {
    silentExitTimer = setTimeout(() => {
      if (!sawStdout && !child.stdout.readableEnded) child.stdout.destroy();
    }, 50);
  };
  child.once('exit', closeSilentStdout);
  try {
    for await (const line of rl) {
      sawStdout = true;
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      yield* translateEvent(parsed);
    }
  } finally {
    if (silentExitTimer) clearTimeout(silentExitTimer);
    child.removeListener('exit', closeSilentStdout);
    rl.close();
  }

  const earlyRuntimeError = getError();
  if (earlyRuntimeError && child.exitCode === null && child.signalCode === null) {
    yield {
      type: 'error',
      message: `claude runtime error: ${earlyRuntimeError.message}`,
      terminationReason: 'failed',
    };
    return;
  }

  // When the child is killed by a signal, exitCode stays null and signalCode
  // carries the name. Both must be checked or we'll attach an 'exit' listener
  // for an event that already fired and hang forever.
  const exitCode = await new Promise<number | null>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve(child.exitCode);
    } else {
      child.once('exit', (code) => resolve(code));
    }
  });

  const runtimeError = getError();
  if (exitCode !== 0 && exitCode !== null) {
    const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
    const detail = stderr ? `: ${stderr.slice(0, 500)}` : '';
    yield {
      type: 'error',
      message: `claude exited with code ${exitCode}${detail}`,
      terminationReason: 'failed',
    };
  } else if (runtimeError) {
    yield {
      type: 'error',
      message: `claude runtime error: ${runtimeError.message}`,
      terminationReason: 'failed',
    };
  }
}

/**
 * Persist the appended system prompt to a throwaway temp file so it can be
 * passed via `--append-system-prompt-file` instead of argv. Returns the path
 * plus an idempotent, best-effort cleanup that removes the temp directory.
 */
function writeSystemPromptFile(content: string): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'lark-claude-'));
  const path = join(dir, 'append-system-prompt.md');
  writeFileSync(path, content, 'utf8');
  return {
    path,
    cleanup: () => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // best-effort: the OS will reclaim the temp dir eventually
      }
    },
  };
}

function isWindowsCommandNotFoundLine(line: string): boolean {
  return (
    process.platform === 'win32' &&
    /is not recognized as an internal or external command|operable program or batch file/i.test(line)
  );
}
