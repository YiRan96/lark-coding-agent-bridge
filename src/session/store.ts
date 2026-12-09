import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { paths } from '../config/paths';
import { log } from '../core/logger';
import { writeFileAtomic } from '../platform/atomic-write';

export interface SessionEntry {
  /** May be absent if the entry was created by /timeout before any run
   * recorded a session id. Treat absence as "no resumable session". */
  sessionId?: string;
  /** Pinned cwd for the resumable session. Absent for the same reason. */
  cwd?: string;
  updatedAt: number;
  /** Per-scope idle-timeout override (minutes). 0 = explicitly off for this
   * scope, undefined = follow global default. Session resets preserve this
   * scope preference while removing the resumable session id/cwd. */
  idleTimeoutMinutes?: number;
}

type SessionMap = Record<string, SessionEntry>;

/** 把磁盘上的原始 JSON 收敛成内存结构（load 与热重载共用）。 */
function normalizeSessionMap(raw: Record<string, Partial<SessionEntry>>): SessionMap {
  const next: SessionMap = {};
  for (const [chatId, entry] of Object.entries(raw)) {
    if (!entry || typeof entry.updatedAt !== 'number') continue;
    // Drop entries without a `cwd`/`sessionId` pair *unless* there's
    // some other persisted state worth keeping (e.g. an idle-timeout
    // override). Resuming a session whose cwd we don't know about
    // would hang claude on a missing jsonl, so resume keys still need
    // the full pair; but a bare timeout override is fine on its own.
    const sessionId = typeof entry.sessionId === 'string' ? entry.sessionId : undefined;
    const cwd = typeof entry.cwd === 'string' ? entry.cwd : undefined;
    const idleTimeoutMinutes =
      typeof entry.idleTimeoutMinutes === 'number' ? entry.idleTimeoutMinutes : undefined;
    const hasSession = sessionId !== undefined && cwd !== undefined;
    if (!hasSession && idleTimeoutMinutes === undefined) continue;
    next[chatId] = {
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      updatedAt: entry.updatedAt,
      ...(idleTimeoutMinutes !== undefined ? { idleTimeoutMinutes } : {}),
    };
  }
  return next;
}

export class SessionStore {
  private data: SessionMap = {};
  private saving: Promise<void> = Promise.resolve();
  private readonly path: string;
  /**
   * 当前内存内容对应的磁盘内容哈希。
   *
   * 用内容哈希而不是 mtime：mtime 在 Windows 上精度只有 1 秒，同一秒内两次写看不出变化；
   * 也不用「自己写完 N 秒内跳过重载」那种时间窗——窗口期内外部的改动会被直接忽略。
   */
  private lastHash: string | null = null;
  /**
   * 本地改动序号 vs 已落盘序号。不等说明内存里还有没写进磁盘的改动，此时
   * 不能按磁盘内容重载——磁盘还是旧快照，重载会冲掉刚写入的 sessionId，
   * 紧接着的 persist 再把旧快照写回去（评论链路连续两轮共用文档会话可复现）。
   */
  private mutationSeq = 0;
  private persistedSeq = 0;

  constructor(path: string = paths.sessionsFile) {
    this.path = path;
  }

  private static hashOf(bytes: Buffer | string): string {
    return createHash('sha1').update(bytes).digest('hex');
  }

  async load(): Promise<void> {
    try {
      const bytes = await readFile(this.path);
      this.data = normalizeSessionMap(JSON.parse(bytes.toString('utf8')) as Record<
        string,
        Partial<SessionEntry>
      >);
      this.lastHash = SessionStore.hashOf(bytes);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
  }

  /**
   * 外部改了 sessions.json（手工编辑、别的进程写入）时重新加载。
   * 用同步 IO —— 调用点是同步读方法，不能 await。
   * 写盘完成后会把指纹设为自己写出的字节，所以不会出现「把自己的写入当成外部改动」。
   */
  reloadIfChanged(): void {
    // 有未落盘的本地改动：磁盘快照是旧的，重载会把它当成「外部更新」覆盖内存。
    if (this.mutationSeq !== this.persistedSeq) return;
    let bytes: Buffer;
    try {
      bytes = readFileSync(this.path);
    } catch {
      return;
    }
    const hash = SessionStore.hashOf(bytes);
    if (hash === this.lastHash) return;
    try {
      const raw = JSON.parse(bytes.toString('utf8')) as Record<string, Partial<SessionEntry>>;
      this.data = normalizeSessionMap(raw);
      this.lastHash = hash;
      log.info('session', 'store-reloaded', { entries: Object.keys(this.data).length });
    } catch {
      // 写了一半或格式坏了：保持内存原样 + 保留旧指纹，等下一次改动再试
    }
  }

  /**
   * Return the session id for this chat if it was created in the given cwd.
   * Sessions recorded in a different cwd are stale — claude can't resume
   * them from a different working directory.
   */
  resumeFor(chatId: string, cwd: string): string | undefined {
    this.reloadIfChanged();
    const entry = this.data[chatId];
    if (!entry) return undefined;
    if (entry.cwd !== cwd) return undefined;
    return entry.sessionId;
  }

  getRaw(chatId: string): SessionEntry | undefined {
    this.reloadIfChanged();
    return this.data[chatId];
  }

  set(chatId: string, sessionId: string, cwd: string): void {
    // Preserve idleTimeoutMinutes across run starts — it's a per-scope
    // preference, not per-run-instance state. /new (clear) wipes it.
    const prev = this.data[chatId];
    this.data[chatId] = {
      sessionId,
      cwd,
      updatedAt: Date.now(),
      ...(prev?.idleTimeoutMinutes !== undefined
        ? { idleTimeoutMinutes: prev.idleTimeoutMinutes }
        : {}),
    };
    this.mutationSeq += 1;
    this.schedulePersist();
  }

  /**
   * 会话代次：/new 或清空会话时递增。正在跑的 run 在启动时捕获代次，收到
   * system 事件写回前比对——否则旧任务收尾会把旧 sessionId 写回刚重置的会话，
   * 下一轮 resume 到旧上下文。
   */
  private readonly generations = new Map<string, number>();

  generationOf(chatId: string): number {
    return this.generations.get(chatId) ?? 0;
  }

  clear(chatId: string): void {
    this.generations.set(chatId, this.generationOf(chatId) + 1);
    const prev = this.data[chatId];
    if (!prev) return;
    if (prev.idleTimeoutMinutes !== undefined) {
      this.data[chatId] = {
        idleTimeoutMinutes: prev.idleTimeoutMinutes,
        updatedAt: Date.now(),
      };
    } else {
      delete this.data[chatId];
    }
    this.mutationSeq += 1;
    this.schedulePersist();
  }

  /** Per-scope idle-timeout override. `undefined` means no override set. */
  getIdleTimeoutMinutes(chatId: string): number | undefined {
    this.reloadIfChanged();
    return this.data[chatId]?.idleTimeoutMinutes;
  }

  setIdleTimeoutMinutes(chatId: string, minutes: number): void {
    const clamped = Math.min(Math.max(Math.floor(minutes), 0), 120);
    const prev = this.data[chatId];
    this.data[chatId] = {
      ...(prev ?? { updatedAt: Date.now() }),
      idleTimeoutMinutes: clamped,
      updatedAt: Date.now(),
    };
    this.mutationSeq += 1;
    this.schedulePersist();
  }

  /** Remove the override so this scope falls back to the global default.
   * Returns true if something was actually removed. */
  clearIdleTimeoutOverride(chatId: string): boolean {
    const prev = this.data[chatId];
    if (!prev || prev.idleTimeoutMinutes === undefined) return false;
    const { idleTimeoutMinutes: _, ...rest } = prev;
    this.data[chatId] = { ...rest, updatedAt: Date.now() };
    this.mutationSeq += 1;
    this.schedulePersist();
    return true;
  }

  async flush(): Promise<void> {
    await this.saving;
  }

  private schedulePersist(): void {
    this.saving = this.saving
      .then(async () => {
        const writtenSeq = this.mutationSeq;
        const payload = `${JSON.stringify(this.data, null, 2)}\n`;
        await writeFileAtomic(this.path, payload, { mode: 0o600 });
        // 写后盖指纹，精确等于自己写出去的字节——下次 reload 才不会把自己的写入当成外部改动
        this.lastHash = SessionStore.hashOf(payload);
        this.persistedSeq = writtenSeq;
      })
      .catch((err: unknown) => {
        log.fail('session', err, { step: 'persist' });
      });
  }
}
