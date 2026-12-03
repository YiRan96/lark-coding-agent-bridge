import { existsSync, readFileSync } from 'node:fs';
import { writeFileAtomicSync } from '../platform/atomic-write';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { log } from '../core/logger';

/** 团队授权档位：edit 等同本人能力，read 只能只读查询。 */
export interface TeamMember {
  name: string;
  access: 'edit' | 'read';
}

interface AccessFile {
  members?: Record<string, TeamMember>;
}

/**
 * 授权名单放在 bridge 自己的目录里，不再读中控台的文件。
 *
 * 为什么：中控台（agent-autoloop-console）是可以不启动的——群消息的角色判定不该
 * 因为另一个进程没跑就退化成「所有人都是访客」。两份数据从首次导入后各自独立：
 * 中台改它的授权表不会影响群里，反过来也一样。
 */
function bridgeHome(): string {
  return process.env.LARK_CHANNEL_HOME ?? join(homedir(), '.lark-channel');
}

/** 旧中控台的授权表，只在首次导入时读一次。 */
function legacyTeamFile(): string {
  const home = process.env.AGENT_AUTOLOOP_HOME ?? join(homedir(), '.agent-autoloop');
  return join(home, 'console', 'team-access.json');
}

export function accessFile(): string {
  return join(bridgeHome(), 'access.json');
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 从旧授权表生成新结构；读不到就返回 null，不抛错。 */
function importLegacy(): AccessFile | null {
  const legacy = legacyTeamFile();
  if (!existsSync(legacy)) return null;
  try {
    const raw = JSON.parse(readFileSync(legacy, 'utf8')) as {
      allowed?: Record<string, { name?: string; access?: string }>;
    };
    const members: Record<string, TeamMember> = {};
    for (const [openId, info] of Object.entries(raw.allowed ?? {})) {
      if (!openId) continue;
      members[openId] = {
        name: info?.name || openId.slice(-6),
        access: info?.access === 'read' ? 'read' : 'edit',
      };
    }
    return { members };
  } catch (err) {
    log.warn('access', 'legacy-import-failed', { err: describe(err) });
    return null;
  }
}

let warnedUnreadable = false;

export function readAccess(): AccessFile {
  const file = accessFile();
  if (!existsSync(file)) {
    const imported = importLegacy();
    if (!imported) return { members: {} };
    try {
      writeFileAtomicSync(file, `${JSON.stringify(imported, null, 2)}\n`);
      log.info('access', 'imported-legacy', { members: Object.keys(imported.members ?? {}).length });
    } catch (err) {
      // 写不进去也照样生效：这一轮用的是内存里的导入结果，下次再试
      log.warn('access', 'import-write-failed', { err: describe(err) });
    }
    return imported;
  }
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as AccessFile;
    return { members: raw?.members ?? {} };
  } catch (err) {
    // 文件坏了当没有授权：判不出角色时不放开写权限
    if (!warnedUnreadable) {
      warnedUnreadable = true;
      log.warn('access', 'unreadable', { file, err: describe(err) });
    }
    return { members: {} };
  }
}

export function memberOf(openId: string): TeamMember | null {
  if (!openId) return null;
  return readAccess().members?.[openId] ?? null;
}

function writeAccess(data: AccessFile): void {
  writeFileAtomicSync(accessFile(), `${JSON.stringify(data, null, 2)}\n`);
}

/**
 * 增改成员。这是群里的授权入口（`/grant`）写入的唯一位置，
 * 不经过任何外部进程——中控台开不开都一样。
 */
export function upsertMember(
  openId: string,
  member: { name?: string; access?: 'edit' | 'read' },
): TeamMember {
  const current = readAccess();
  const prev = current.members?.[openId];
  const next: TeamMember = {
    name: member.name || prev?.name || openId.slice(-6),
    access: member.access === 'read' ? 'read' : (member.access ?? prev?.access ?? 'edit'),
  };
  writeAccess({ members: { ...(current.members ?? {}), [openId]: next } });
  log.info('access', 'member-upserted', { openId: openId.slice(-6), access: next.access });
  return next;
}

/** 撤销成员。返回是否真的删掉了（不在名单里也算成功，避免重复点报错）。 */
export function removeMember(openId: string): boolean {
  const current = readAccess();
  if (!current.members?.[openId]) return false;
  const members = { ...current.members };
  delete members[openId];
  writeAccess({ members });
  log.info('access', 'member-removed', { openId: openId.slice(-6) });
  return true;
}

/** 名单快照，供 `/team` 展示。 */
export function listMembers(): Array<{ openId: string; member: TeamMember }> {
  const members = readAccess().members ?? {};
  return Object.entries(members).map(([openId, member]) => ({ openId, member }));
}
