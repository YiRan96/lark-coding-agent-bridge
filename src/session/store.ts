import { readFileSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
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
  /** 上次读到/写到的文件 mtime，用于判断磁盘上的文件有没有被别人改过。 */
  private mtimeMs = 0;
  /** 本进程最后一次落盘时间；5 秒内的读取跳过热重载，避免自我覆盖。 */
  private lastLocalWriteAt = 0;

  constructor(path: string = paths.sessionsFile) {
    this.path = path;
  }

  async load(): Promise<void> {
    try {
      const text = await readFile(this.path, 'utf8');
      this.data = normalizeSessionMap(JSON.parse(text) as Record<string, Partial<SessionEntry>>);
      this.mtimeMs = statSync(this.path).mtimeMs;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
  }

  /**
   * 外部改了 sessions.json（手工编辑、别的进程写入）时重新加载。
   * 用同步 IO —— 调用点是同步读方法，不能 await。
   * 自己刚写完的 5 秒内跳过，避免把内存里的新值盖回旧文件内容。
   */
  reloadIfChanged(): void {
    if (Date.now() - this.lastLocalWriteAt < 5000) return;
    let mtimeMs: number;
    try {
      mtimeMs = statSync(this.path).mtimeMs;
    } catch {
      return;
    }
    if (mtimeMs === this.mtimeMs) return;
    try {
      const raw = JSON.parse(readFileSync(this.path, 'utf8')) as Record<
        string,
        Partial<SessionEntry>
      >;
      this.data = normalizeSessionMap(raw);
      this.mtimeMs = mtimeMs;
      log.info('session', 'store-reloaded', { entries: Object.keys(this.data).length });
    } catch {
      // 写了一半或格式坏了：保持内存原样，等下一次改动再试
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
    this.schedulePersist();
  }

  /** Remove the override so this scope falls back to the global default.
   * Returns true if something was actually removed. */
  clearIdleTimeoutOverride(chatId: string): boolean {
    const prev = this.data[chatId];
    if (!prev || prev.idleTimeoutMinutes === undefined) return false;
    const { idleTimeoutMinutes: _, ...rest } = prev;
    this.data[chatId] = { ...rest, updatedAt: Date.now() };
    this.schedulePersist();
    return true;
  }

  async flush(): Promise<void> {
    await this.saving;
  }

  private schedulePersist(): void {
    this.lastLocalWriteAt = Date.now();
    this.saving = this.saving
      .then(async () => {
        await writeFileAtomic(this.path, `${JSON.stringify(this.data, null, 2)}\n`, {
          mode: 0o600,
        });
        try {
          this.mtimeMs = statSync(this.path).mtimeMs;
        } catch {
          // 文件刚被删或权限异常：交给下一次 reloadIfChanged 判断
        }
      })
      .catch((err: unknown) => {
        log.fail('session', err, { step: 'persist' });
      });
  }
}
