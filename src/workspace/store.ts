import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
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
  /**
   * 当前内存内容对应的磁盘内容哈希。
   *
   * 用内容哈希而不是 mtime：mtime 在 Windows 上精度只有 1 秒，同一秒内两次写看不出变化；
   * 也不用「自己写完 N 秒内跳过重载」那种时间窗——窗口期内外部的改动会被直接忽略。
   */
  private lastHash: string | null = null;

  constructor(path: string = paths.workspacesFile) {
    this.path = path;
  }

  private static hashOf(bytes: Buffer | string): string {
    return createHash('sha1').update(bytes).digest('hex');
  }

  async load(): Promise<void> {
    try {
      const bytes = await readFile(this.path);
      this.data = normalizeWorkspaceData(JSON.parse(bytes.toString('utf8')) as Partial<WorkspaceData>);
      this.lastHash = WorkspaceStore.hashOf(bytes);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
  }

  /**
   * 外部改了 workspaces.json（手工编辑、别的进程写入）时重新加载。
   * 同步 IO：调用点是同步读方法，不能 await。写盘完成后指纹设为自己写出的字节。
   */
  reloadIfChanged(): void {
    let bytes: Buffer;
    try {
      bytes = readFileSync(this.path);
    } catch {
      return;
    }
    const hash = WorkspaceStore.hashOf(bytes);
    if (hash === this.lastHash) return;
    try {
      const parsed = JSON.parse(bytes.toString('utf8')) as Partial<WorkspaceData>;
      this.data = normalizeWorkspaceData(parsed);
      this.lastHash = hash;
      log.info('workspace', 'store-reloaded', { chats: Object.keys(this.data.chats).length });
    } catch {
      // 写了一半或格式坏了：保持内存原样 + 保留旧指纹，等下一次改动再试
    }
  }

  /**
   * 取这个 scope 的工作目录。
   *
   * 旧的 /cd 存在 chatId 下；scope 改成 `chatId:user:<sender>` / `chatId:threadId`
   * 之后直接查会查不到。这里按「具体 scope → chat 级设置」回退，避免升级后
   * 每个人已有的 cwd 一次性失效。非 IM scope（doc:... 等）不做回退。
   */
  cwdFor(scopeId: string): string | undefined {
    this.reloadIfChanged();
    const direct = this.data.chats[scopeId]?.cwd;
    if (direct || !scopeId.startsWith('oc_')) return direct;
    const colon = scopeId.indexOf(':');
    if (colon < 0) return undefined;
    return this.data.chats[scopeId.slice(0, colon)]?.cwd;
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
    this.saving = this.saving
      .then(async () => {
        const payload = `${JSON.stringify(this.data, null, 2)}\n`;
        await writeFileAtomic(this.path, payload, { mode: 0o600 });
        // 写后盖指纹，精确等于自己写出去的字节——下次 reload 才不会把自己的写入当成外部改动
        this.lastHash = WorkspaceStore.hashOf(payload);
      })
      .catch((err: unknown) => {
        log.fail('workspace', err, { step: 'persist' });
      });
  }
}
