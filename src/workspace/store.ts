import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { paths } from '../config/paths';
import { log } from '../core/logger';
import { writeFileAtomic } from '../platform/atomic-write';

const MAX_RECENT_CWDS = 10;

function normalizeWorkspaceData(parsed: Partial<WorkspaceData>): WorkspaceData {
  return {
    chats: parsed.chats ?? {},
    named: parsed.named ?? {},
    recent: normalizeRecent(parsed.recent),
  };
}

function normalizeRecent(raw: unknown): Record<string, string[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string[]> = {};
  for (const [scope, value] of Object.entries(raw)) {
    if (!Array.isArray(value)) continue;
    const list = value
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .slice(0, MAX_RECENT_CWDS);
    if (list.length > 0) out[scope] = list;
  }
  return out;
}

interface WorkspaceData {
  chats: Record<string, { cwd: string }>;
  named: Record<string, string>;
  /** 每个 scope 最近访问过的 cwd，新的在前；`/back` 依赖它。 */
  recent: Record<string, string[]>;
}

export class WorkspaceStore {
  private data: WorkspaceData = { chats: {}, named: {}, recent: {} };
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
   * 本地改动序号 vs 已落盘序号。不等说明内存里有还没写进磁盘的改动，此时
   * 不能按磁盘内容重载——磁盘还是旧快照，重载会冲掉刚设置的 cwd，紧接着
   * 的 persist 再把旧快照写回去。
   */
  private mutationSeq = 0;
  private persistedSeq = 0;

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
    // 有未落盘的本地改动：磁盘快照是旧的，重载会把它当成「外部更新」覆盖内存。
    if (this.mutationSeq !== this.persistedSeq) return;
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
    this.recordVisit(chatId, cwd);
    this.mutationSeq += 1;
    this.schedulePersist();
  }

  /**
   * 这个 scope 上一个访问过的工作目录（跳过当前目录）。
   * 历史只由 setCwd 维护，所以 `/cd`、自动切换、`/back` 都会进入同一条链。
   */
  previousCwd(scopeId: string): string | undefined {
    this.reloadIfChanged();
    const current = this.cwdFor(scopeId);
    const history = this.historyFor(scopeId);
    return history.find((cwd) => cwd !== current);
  }

  private historyFor(scopeId: string): string[] {
    const direct = this.data.recent[scopeId];
    if (direct) return direct;
    if (!scopeId.startsWith('oc_')) return [];
    const colon = scopeId.indexOf(':');
    if (colon < 0) return [];
    return this.data.recent[scopeId.slice(0, colon)] ?? [];
  }

  private recordVisit(scopeId: string, cwd: string): void {
    const history = this.data.recent[scopeId] ?? [];
    if (history[0] === cwd) return;
    this.data.recent[scopeId] = [cwd, ...history.filter((item) => item !== cwd)].slice(
      0,
      MAX_RECENT_CWDS,
    );
  }

  removeCwd(chatId: string): boolean {
    if (!(chatId in this.data.chats)) return false;
    delete this.data.chats[chatId];
    this.mutationSeq += 1;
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
    this.mutationSeq += 1;
    this.schedulePersist();
  }

  removeNamed(name: string): boolean {
    if (!(name in this.data.named)) return false;
    delete this.data.named[name];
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
        this.lastHash = WorkspaceStore.hashOf(payload);
        this.persistedSeq = writtenSeq;
      })
      .catch((err: unknown) => {
        log.fail('workspace', err, { step: 'persist' });
      });
  }
}
