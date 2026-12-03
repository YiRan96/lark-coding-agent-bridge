import { readFileSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { paths } from '../config/paths';
import { log } from '../core/logger';
import { writeFileAtomic } from '../platform/atomic-write';

function normalizeWorkspaceData(parsed: Partial<WorkspaceData>): WorkspaceData {
  return { chats: parsed.chats ?? {}, named: parsed.named ?? {} };
}

interface WorkspaceData {
  chats: Record<string, { cwd: string }>;
  named: Record<string, string>;
}

export class WorkspaceStore {
  private data: WorkspaceData = { chats: {}, named: {} };
  private saving: Promise<void> = Promise.resolve();
  private readonly path: string;
  /** 上次读到/写到的文件 mtime，用来判断磁盘文件有没有被别人改过。 */
  private mtimeMs = 0;
  /** 本进程最后一次落盘时间；5 秒内的读取跳过热重载，避免自我覆盖。 */
  private lastLocalWriteAt = 0;

  constructor(path: string = paths.workspacesFile) {
    this.path = path;
  }

  async load(): Promise<void> {
    try {
      const text = await readFile(this.path, 'utf8');
      this.data = normalizeWorkspaceData(JSON.parse(text) as Partial<WorkspaceData>);
      this.mtimeMs = statSync(this.path).mtimeMs;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
  }

  /**
   * 外部改了 workspaces.json（手工编辑、别的进程写入）时重新加载。
   * 同步 IO：调用点是同步读方法，不能 await。自己刚写完的 5 秒内跳过。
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
      const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as Partial<WorkspaceData>;
      this.data = normalizeWorkspaceData(parsed);
      this.mtimeMs = mtimeMs;
      log.info('workspace', 'store-reloaded', { chats: Object.keys(this.data.chats).length });
    } catch {
      // 写了一半或格式坏了：保持内存原样，等下一次改动再试
    }
  }

  cwdFor(chatId: string): string | undefined {
    this.reloadIfChanged();
    return this.data.chats[chatId]?.cwd;
  }

  setCwd(chatId: string, cwd: string): void {
    this.data.chats[chatId] = { cwd };
    this.schedulePersist();
  }

  removeCwd(chatId: string): boolean {
    if (!(chatId in this.data.chats)) return false;
    delete this.data.chats[chatId];
    this.schedulePersist();
    return true;
  }

  listCwds(prefix?: string): Record<string, string> {
    this.reloadIfChanged();
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(this.data.chats)) {
      if (prefix && !key.startsWith(prefix)) continue;
      out[key] = value.cwd;
    }
    return out;
  }

  listNamed(): Record<string, string> {
    this.reloadIfChanged();
    return { ...this.data.named };
  }

  getNamed(name: string): string | undefined {
    this.reloadIfChanged();
    return this.data.named[name];
  }

  saveNamed(name: string, cwd: string): void {
    this.data.named[name] = cwd;
    this.schedulePersist();
  }

  removeNamed(name: string): boolean {
    if (!(name in this.data.named)) return false;
    delete this.data.named[name];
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
        log.fail('workspace', err, { step: 'persist' });
      });
  }
}
