import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * 从 bridge prompt 里取出这轮要投递的飞书消息 ID（`<bridge_context>.messageIds`）。
 * 没有 bridge_context（/doctor、卡片回调等）时返回空数组，调用方据此跳过消费确认。
 */
export function extractMessageIds(prompt: string): string[] {
  const match = /"messageIds"\s*:\s*\[([^\]]*)\]/.exec(prompt);
  if (!match || match[1] === undefined) return [];
  return [...match[1].matchAll(/"(om_[A-Za-z0-9]+)"/g)].map((m) => m[1]!);
}

/** 单次增量扫描的上限：正常一轮的转录增量远小于这个值。 */
const MAX_SCAN_BYTES = 4 * 1024 * 1024;

/**
 * 会话转录里「用户消息是否真被执行了」的探针。
 *
 * 为什么需要：恢复旧会话时，Claude Code 会先把上一轮遗留的后台任务回执当成一个
 * turn 跑掉，并把它的 `result` 先吐出来。bridge 若把它当成整轮结束，用户的真实
 * 消息就永远没被执行，但界面上却是一张「✅ 已完成」。
 *
 * 判据用转录而不是回复内容，而且不能只看「user 记录已落盘」——Claude Code 会
 * 先把排队中的用户消息写进转录，再去跑手上那个回执 turn。真实事故里 bridge
 * 正是靠「messageId 出现在转录里」认领了回执 turn 的 result，随后 2 秒收进程，
 * 真正的请求刚发出就被 SIGTERM。所以这里要求这条 user 记录**之后**出现
 * assistant 记录（有 uuid 时按 parentUuid 精确匹配），才算本轮真的开始了。
 *
 * 只在 spawn 之后新增的字节里找，避免读到旧会话里同名的历史记录。
 */
export class PromptRecordProbe {
  private readonly messageIds: string[];
  private readonly cwd: string;
  private file: string | undefined;
  private offset = 0;

  constructor(cwd: string, messageIds: string[], sessionId?: string) {
    this.cwd = cwd;
    this.messageIds = messageIds;
    if (sessionId) this.attach(sessionId);
  }

  /** 会话恢复时已经知道 sessionId；新会话要等 init 事件回来才知道。 */
  attach(sessionId: string): void {
    if (this.file || !sessionId) return;
    const base = process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude');
    const slug = this.cwd.replace(/[^A-Za-z0-9]/g, '-');
    this.file = join(base, 'projects', slug, `${sessionId}.jsonl`);
    this.offset = sizeOf(this.file);
  }

  /** 转录文件存在才做确认；否则调用方退回原来的「正文/工具」启发式。 */
  get available(): boolean {
    return Boolean(this.file) && existsSync(this.file!);
  }

  get usable(): boolean {
    return this.messageIds.length > 0;
  }

  /** 本轮消息是否已经真正开始执行（转录里出现了它的 user 记录，且其后有 assistant 记录）。 */
  seen(): boolean {
    if (!this.file || this.messageIds.length === 0) return false;
    let fd: number | undefined;
    try {
      fd = openSync(this.file, 'r');
      const size = statSync(this.file).size;
      const start = Math.min(this.offset, size);
      const length = Math.min(size - start, MAX_SCAN_BYTES);
      if (length <= 0) return false;
      const buffer = Buffer.alloc(length);
      readSync(fd, buffer, 0, length, start);
      return transcriptHasReply(buffer.toString('utf8'), this.messageIds);
    } catch {
      return false;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
}

interface TranscriptRecord {
  type?: unknown;
  uuid?: unknown;
  parentUuid?: unknown;
}

/**
 * 转录增量里，本轮 messageId 的 user 记录之后是否已有 assistant 记录。
 *
 * 用顺序而不是 `parentUuid` 精确匹配：真实转录里 assistant 的父记录并不总是
 * 那条 user——中间会插进 `attachment` 之类的记录（user → attachment →
 * assistant），按 uuid 直连会永远匹配不上，把正在干活的轮次误判成回执。
 * 回执 turn 的 assistant 记录排在它的 user 记录**之前**，顺序判断能排除它。
 */
export function transcriptHasReply(text: string, messageIds: string[]): boolean {
  if (messageIds.length === 0) return false;
  let sawOurUser = false;
  for (const line of text.split('\n')) {
    if (!line.includes('"type"')) continue;
    let record: TranscriptRecord;
    try {
      record = JSON.parse(line) as TranscriptRecord;
    } catch {
      // 并发写入可能截断最后一行；截断行里的信息不完整，跳过即可。
      continue;
    }
    if (record.type === 'user') {
      if (messageIds.some((id) => line.includes(id))) sawOurUser = true;
      continue;
    }
    if (record.type === 'assistant' && sawOurUser) return true;
  }
  return false;
}

function sizeOf(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}
