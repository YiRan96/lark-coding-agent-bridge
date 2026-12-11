import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { access, mkdir, writeFile } from 'node:fs/promises';
import * as lockfile from 'proper-lockfile';
import { dirname } from 'node:path';
import { paths } from '../config/paths';
import { log } from '../core/logger';
import { writeFileAtomic } from '../platform/atomic-write';
import type { AgentCapabilityId } from '../agent/capability';

export type CatalogAgentId = AgentCapabilityId;
export type SessionCatalogStatus = 'active' | 'archived';

export interface SessionCatalogIdentity {
  scopeId: string;
  agentId: CatalogAgentId;
  cwdRealpath: string;
  policyFingerprint: string;
}

export interface SessionCatalogEntry extends SessionCatalogIdentity {
  key: string;
  status: SessionCatalogStatus;
  updatedAt: number;
  sessionId?: string;
  threadId?: string;
  lastSummary?: string;
}

export interface UpsertSessionCatalogInput extends SessionCatalogIdentity {
  now?: number;
  sessionId?: string;
  threadId?: string;
  lastSummary?: string;
}

export interface ArchiveSessionCatalogInput extends SessionCatalogIdentity {
  now?: number;
}

export interface SessionCatalogGcOptions {
  now?: number;
  maxArchivedAgeMs?: number;
  maxEntriesPerScope?: number;
  maxEntriesPerProfile?: number;
}

const DEFAULT_MAX_ARCHIVED_AGE_MS = 90 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_ENTRIES_PER_SCOPE = 20;
const DEFAULT_MAX_ENTRIES_PER_PROFILE = 1000;
const KEY_SEPARATOR = '\x1f';

export function sessionCatalogKey(input: SessionCatalogIdentity): string {
  return [
    input.scopeId,
    input.agentId,
    input.cwdRealpath,
    input.policyFingerprint,
  ].join(KEY_SEPARATOR);
}

export class SessionCatalog {
  private data = new Map<string, SessionCatalogEntry>();
  private saving: Promise<void> = Promise.resolve();
  private readonly path: string;
  /**
   * 当前内存内容对应的磁盘内容哈希。
   *
   * 用内容哈希而不是 mtime：mtime 在 Windows/网络盘上精度只有 1 秒，同一秒内两次写看不出变化；
   * 而且 `readFile` 之后再 `stat` 存在 TOCTOU——中间被外部写一次，会把「新指纹」配上「旧内容」
   * 记下来，下次就漏重载。hash 没有这两个问题，小文件多算一次 sha1 完全可以接受。
   */
  private lastHash: string | null = null;
  /**
   * 本地改动序号与已落盘序号。两者不等说明还有改动没写进磁盘，此时不能按
   * 磁盘内容重载——磁盘还是旧快照，重载会冲掉刚 upsert 的 sessionId/threadId，
   * 紧接着的 persist 再把旧快照写回去（实测：连续两轮评论共用文档会话时，
   * 第二轮刚写入的 Codex thread 会被第三轮的 lookup 冲掉）。
   */
  private mutationSeq = 0;
  private persistedSeq = 0;

  constructor(path = `${paths.sessionsFile}.catalog.json`) {
    this.path = path;
  }

  private static hashOf(bytes: Buffer | string): string {
    return createHash('sha1').update(bytes).digest('hex');
  }

  /** load 与热重载共用：解析失败抛错，顶层不是数组返回 null（调用方按「空目录」处理）。 */
  private static parse(bytes: Buffer): Map<string, SessionCatalogEntry> | null {
    const raw = JSON.parse(bytes.toString('utf8')) as unknown;
    if (!Array.isArray(raw)) return null;
    const next = new Map<string, SessionCatalogEntry>();
    for (const item of raw) {
      const entry = normalizeEntry(item);
      if (entry) next.set(entry.key, entry);
    }
    return next;
  }

  async load(): Promise<void> {
    let bytes: Buffer;
    try {
      bytes = readFileSync(this.path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        this.lastHash = null;
        return;
      }
      log.fail('session-catalog', err, { step: 'load' });
      return;
    }
    try {
      const next = SessionCatalog.parse(bytes);
      this.data = next ?? new Map();
      // 只有解析成功之后才更新指纹：读失败/格式坏了要保持旧值，
      // 否则下一次会把「没读成功的状态」当成「已同步」
      this.lastHash = SessionCatalog.hashOf(bytes);
    } catch (err) {
      log.fail('session-catalog', err, { step: 'load' });
    }
  }

  /**
   * 外部进程会直接改这个文件（桌面会话接管：handoff 把某条记录的 sessionId 换掉）。
   * 写法与 `SessionStore.reloadIfChanged` / `WorkspaceStore.reloadIfChanged` 保持一致，
   * 但**指纹用内容哈希而不是 mtime**：mtime 在 Windows / 网络盘上精度只有 1 秒，
   * 同一秒内两次写看不出变化；`readFile` 之后再 `stat` 还有 TOCTOU（中间被外部写一次，
   * 会把「新指纹」配「旧内容」记下来，下次就漏了）。
   */
  reloadIfChanged(): boolean {
    // 有未落盘的本地改动：磁盘快照是旧的，重载会把它当成「外部更新」覆盖内存。
    if (this.mutationSeq !== this.persistedSeq) return false;
    let bytes: Buffer;
    try {
      bytes = readFileSync(this.path);
    } catch {
      return false; // 文件被删/读不到：保持内存原样
    }
    const hash = SessionCatalog.hashOf(bytes);
    if (hash === this.lastHash) return false;
    try {
      const next = SessionCatalog.parse(bytes);
      if (!next) return false;
      this.data = next;
      this.lastHash = hash;
      log.info('session-catalog', 'store-reloaded', { entries: next.size });
      return true;
    } catch {
      // 写了一半或格式坏了：保持内存原样 + 保留旧指纹，等下一次改动再试
      return false;
    }
  }

  activeFor(input: SessionCatalogIdentity): SessionCatalogEntry | undefined {
    const reloaded = this.reloadIfChanged();
    const entry = this.data.get(sessionCatalogKey(input));
    // 接管「改了 catalog 却 resume 了旧会话」时靠这行定位：reloaded=false 说明没重载
    // （hash 没变或文件读不到），reloaded=true 而 hit=false 说明重载了但 key 对不上。
    log.info('session-catalog', 'lookup', {
      scope: input.scopeId.slice(0, 8),
      reloaded,
      hit: Boolean(entry),
      status: entry?.status ?? '-',
      sid: (entry?.sessionId ?? '').slice(0, 8) || '-',
      hash: (this.lastHash ?? '').slice(0, 8) || '-',
      entries: this.data.size,
    });
    if (!entry || entry.status !== 'active') return undefined;
    if (!matchesIdentity(entry, input)) return undefined;
    if (!isValidAgentEntry(entry)) {
      log.warn('session-catalog', 'damaged-entry', {
        key: entry.key,
        agentId: entry.agentId,
      });
      return undefined;
    }
    return { ...entry };
  }

  upsertActive(input: UpsertSessionCatalogInput): SessionCatalogEntry {
    assertAgentIdentity(input);
    const key = sessionCatalogKey(input);
    const entry: SessionCatalogEntry = {
      key,
      scopeId: input.scopeId,
      agentId: input.agentId,
      cwdRealpath: input.cwdRealpath,
      policyFingerprint: input.policyFingerprint,
      status: 'active',
      updatedAt: input.now ?? Date.now(),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.threadId ? { threadId: input.threadId } : {}),
      ...(input.lastSummary ? { lastSummary: input.lastSummary } : {}),
    };
    this.data.set(key, entry);
    this.mutationSeq += 1;
    this.schedulePersist();
    return { ...entry };
  }

  archiveActive(input: ArchiveSessionCatalogInput): boolean {
    const key = sessionCatalogKey(input);
    const entry = this.data.get(key);
    if (!entry || entry.status !== 'active') return false;
    this.data.set(key, {
      ...entry,
      status: 'archived',
      updatedAt: input.now ?? Date.now(),
    });
    this.mutationSeq += 1;
    this.schedulePersist();
    return true;
  }

  entries(): SessionCatalogEntry[] {
    this.reloadIfChanged();
    return [...this.data.values()].map((entry) => ({ ...entry }));
  }

  gc(options: SessionCatalogGcOptions = {}): void {
    const now = options.now ?? Date.now();
    const maxArchivedAgeMs = options.maxArchivedAgeMs ?? DEFAULT_MAX_ARCHIVED_AGE_MS;
    const maxEntriesPerScope = options.maxEntriesPerScope ?? DEFAULT_MAX_ENTRIES_PER_SCOPE;
    const maxEntriesPerProfile =
      options.maxEntriesPerProfile ?? DEFAULT_MAX_ENTRIES_PER_PROFILE;

    for (const [key, entry] of this.data.entries()) {
      if (entry.status === 'archived' && now - entry.updatedAt > maxArchivedAgeMs) {
        this.data.delete(key);
      }
    }

    for (const scopeId of new Set([...this.data.values()].map((entry) => entry.scopeId))) {
      const scoped = [...this.data.values()]
        .filter((entry) => entry.scopeId === scopeId)
        .sort((a, b) => b.updatedAt - a.updatedAt);
      for (const entry of scoped.slice(maxEntriesPerScope)) {
        this.data.delete(entry.key);
      }
    }

    const all = [...this.data.values()].sort((a, b) => b.updatedAt - a.updatedAt);
    for (const entry of all.slice(maxEntriesPerProfile)) {
      this.data.delete(entry.key);
    }
    this.mutationSeq += 1;
    this.schedulePersist();
  }

  /**
   * 删除某个 scope 的归档条目，返回删除数量。
   *
   * `/new` 只会把旧会话归档，长期下来同一 scope 会积累多条（每个 cwd / agent
   * 各一条）。`/sessions clean` 让用户显式清掉这些不再需要的记录；活跃条目
   * 不动，避免误删正在续用的会话。
   */
  pruneArchived(scopeId: string): number {
    let removed = 0;
    for (const [key, entry] of this.data) {
      if (entry.scopeId === scopeId && entry.status === 'archived') {
        this.data.delete(key);
        removed += 1;
      }
    }
    if (removed > 0) {
      this.mutationSeq += 1;
      this.schedulePersist();
    }
    return removed;
  }

  async flush(): Promise<void> {
    await this.saving;
  }

  async replaceForTest(entries: SessionCatalogEntry[]): Promise<void> {
    await this.saving;
    this.data = new Map(entries.map((entry) => [entry.key, { ...entry }]));
    this.mutationSeq += 1;
    await this.persist();
  }

  private schedulePersist(): void {
    this.saving = this.saving
      .then(() => this.persist())
      .catch((err: unknown) => {
        log.fail('session-catalog', err, { step: 'persist' });
      });
  }

  /**
   * 写回之前，先把磁盘上比内存更新的条目并进来（按 `updatedAt` 做 last-write-wins）。
   *
   * 为什么必要：catalog 是「内存 Map 全量序列化写回」，任何一次 upsert/archive/gc 都会把整个快照
   * 写出去。外部进程（桌面会话接管）改了某条的 sessionId、而本进程还没重载就先发生了别的写入，
   * 这次接管就被**静默覆盖**了。所以写之前必须做一次 CAS。
   */
  private mergeExternalChanges(): void {
    let bytes: Buffer;
    try {
      bytes = readFileSync(this.path);
    } catch {
      return; // 文件不存在：按内存写
    }
    if (SessionCatalog.hashOf(bytes) === this.lastHash) return;
    try {
      const raw = JSON.parse(bytes.toString('utf8')) as unknown;
      if (!Array.isArray(raw)) return;
      let merged = 0;
      for (const item of raw) {
        const entry = normalizeEntry(item);
        if (!entry) continue;
        const cur = this.data.get(entry.key);
        if (!cur || (entry.updatedAt ?? 0) >= (cur.updatedAt ?? 0)) {
          this.data.set(entry.key, entry);
          merged += 1;
        }
      }
      if (merged > 0) log.info('session-catalog', 'merged-external', { entries: merged });
    } catch {
      // 磁盘内容坏了：按内存写，不因为外部文件异常而卡住
    }
  }

  private async persist(): Promise<void> {
    // 记下本次写入覆盖的改动序号；写成功后内存才算与磁盘同步。
    const writtenSeq = this.mutationSeq;
    await mkdir(dirname(this.path), { recursive: true });
    // 目标文件不存在时 proper-lockfile 无法加锁；先落一个合法的空数组，
    // 万一进程崩在这里，下次 load 也不会因为格式坏而清空数据。
    try {
      await access(this.path);
    } catch {
      await writeFile(this.path, '[]\n', { mode: 0o600 });
    }

    // 与接管脚本（tools/hooks/handoff.mjs）共用 `${catalog}.lock` 目录锁。
    // 不加锁的话，「读磁盘 → 合并 → rename 覆盖」这几毫秒里外部正好改了 sessionId，
    // 这次接管就被写回覆盖掉——窗口很小但真实存在，加锁直接归零。
    const release = await lockfile.lock(this.path, {
      realpath: false,
      stale: 30_000,
      update: 10_000,
      retries: { retries: 8, minTimeout: 50, maxTimeout: 300 },
    });
    try {
      this.mergeExternalChanges();
      // 注意不能用 entries()：它会先 reloadIfChanged()，把刚改的内存状态冲掉
      const payload = `${JSON.stringify([...this.data.values()].map((e) => ({ ...e })), null, 2)}\n`;
      // 复用平台原子写：带 rename 重试（Windows 上目标被读取时偶发 EPERM/EBUSY）、
      // tmp 清理与目录 fsync，不必在这里再实现一遍
      await writeFileAtomic(this.path, payload, { mode: 0o600 });
      // 写后盖指纹，精确等于自己写出去的字节——下次 reload 才不会把自己的写入当成外部改动
      this.lastHash = SessionCatalog.hashOf(payload);
      this.persistedSeq = writtenSeq;
    } finally {
      await release().catch(() => undefined);
    }
  }
}

function normalizeEntry(input: unknown): SessionCatalogEntry | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const raw = input as Partial<SessionCatalogEntry>;
  if (
    typeof raw.key !== 'string' ||
    typeof raw.scopeId !== 'string' ||
    (raw.agentId !== 'claude' && raw.agentId !== 'codex') ||
    typeof raw.cwdRealpath !== 'string' ||
    typeof raw.policyFingerprint !== 'string' ||
    (raw.status !== 'active' && raw.status !== 'archived') ||
    typeof raw.updatedAt !== 'number'
  ) {
    return undefined;
  }
  return {
    key: raw.key,
    scopeId: raw.scopeId,
    agentId: raw.agentId,
    cwdRealpath: raw.cwdRealpath,
    policyFingerprint: raw.policyFingerprint,
    status: raw.status,
    updatedAt: raw.updatedAt,
    ...(typeof raw.sessionId === 'string' ? { sessionId: raw.sessionId } : {}),
    ...(typeof raw.threadId === 'string' ? { threadId: raw.threadId } : {}),
    ...(typeof raw.lastSummary === 'string' ? { lastSummary: raw.lastSummary } : {}),
  };
}

function matchesIdentity(entry: SessionCatalogEntry, input: SessionCatalogIdentity): boolean {
  return (
    entry.scopeId === input.scopeId &&
    entry.agentId === input.agentId &&
    entry.cwdRealpath === input.cwdRealpath &&
    entry.policyFingerprint === input.policyFingerprint &&
    entry.key === sessionCatalogKey(input)
  );
}

function isValidAgentEntry(entry: SessionCatalogEntry): boolean {
  if (entry.agentId === 'claude') return Boolean(entry.sessionId) && !entry.threadId;
  return Boolean(entry.threadId) && !entry.sessionId;
}

function assertAgentIdentity(input: UpsertSessionCatalogInput): void {
  if (input.agentId === 'claude') {
    if (!input.sessionId || input.threadId) {
      throw new Error('Claude catalog entries require sessionId and must not include threadId');
    }
    return;
  }
  if (!input.threadId || input.sessionId) {
    throw new Error('Codex catalog entries require threadId and must not include sessionId');
  }
}
