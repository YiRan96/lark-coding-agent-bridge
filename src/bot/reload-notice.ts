import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { log } from '../core/logger';

/**
 * `/reload` 的落地回执。
 *
 * 重启前把这个通知留在 profile 目录，新进程连上后读到并回一条「已重启完成」。
 * 没有它，用户只能靠再发一条消息猜新版本有没有起来。
 */
export interface ReloadNotice {
  chatId: string;
  threadId?: string;
  /** 原 /reload 命令消息，回执挂在它下面。 */
  messageId?: string;
  startedAt: string;
}

/** 超过这个时间的通知不再发：多半是重启失败后隔了很久才手动拉起的。 */
const MAX_AGE_MS = 10 * 60_000;

function fileOf(profileDir: string): string {
  return join(profileDir, 'reload-notice.json');
}

export function writeReloadNotice(
  profileDir: string,
  notice: Omit<ReloadNotice, 'startedAt'>,
): void {
  const payload: ReloadNotice = { ...notice, startedAt: new Date().toISOString() };
  writeFileSync(fileOf(profileDir), `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

/** 读取并删除；过期或损坏时返回 undefined（文件一并清掉）。 */
export function takeReloadNotice(profileDir: string): ReloadNotice | undefined {
  const file = fileOf(profileDir);
  if (!existsSync(file)) return undefined;
  let notice: ReloadNotice | undefined;
  try {
    notice = JSON.parse(readFileSync(file, 'utf8')) as ReloadNotice;
  } catch (err) {
    log.warn('reload', 'notice-unreadable', { err: String(err) });
  }
  try {
    rmSync(file, { force: true });
  } catch {
    // 删不掉不影响本次回执；下次启动会因过期而忽略。
  }
  if (!notice || typeof notice.chatId !== 'string' || !notice.chatId) return undefined;
  const at = Date.parse(notice.startedAt);
  if (Number.isFinite(at) && Date.now() - at > MAX_AGE_MS) return undefined;
  return notice;
}
