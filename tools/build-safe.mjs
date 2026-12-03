#!/usr/bin/env node
// 带备份与失败恢复的构建入口。
//
// tsup 直接覆盖 dist/：构建失败（类型错误、依赖缺失）时，dist 可能处于半写状态，
// 而守护进程会在旧进程退出后立刻加载这份产物，坏构建就会把 bridge 打挂。
// 所以先进 dist 到 .dist-backup/<时间戳>/，构建失败则整目录还原，成功只保留最近 5 份。
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, cpSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const BACKUP_ROOT = path.join(ROOT, '.dist-backup');
const KEEP_BACKUPS = 5;

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const backupDir = path.join(BACKUP_ROOT, stamp);

function pruneOldBackups() {
  if (!existsSync(BACKUP_ROOT)) return;
  const dirs = readdirSync(BACKUP_ROOT, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  for (const name of dirs.slice(0, Math.max(0, dirs.length - KEEP_BACKUPS))) {
    rmSync(path.join(BACKUP_ROOT, name), { recursive: true, force: true });
  }
}

function restoreBackup() {
  if (!existsSync(backupDir)) return false;
  rmSync(DIST, { recursive: true, force: true });
  cpSync(backupDir, DIST, { recursive: true });
  return true;
}

let hasBackup = false;
if (existsSync(DIST)) {
  mkdirSync(BACKUP_ROOT, { recursive: true });
  cpSync(DIST, backupDir, { recursive: true });
  hasBackup = true;
  console.log(`[build-safe] 已备份 dist → ${path.relative(ROOT, backupDir)}`);
}

try {
  execSync('pnpm exec tsup', { cwd: ROOT, stdio: 'inherit' });
} catch (err) {
  if (hasBackup && restoreBackup()) {
    console.error('[build-safe] 构建失败，已还原上一份 dist；bridge 仍可运行旧产物。');
  } else {
    console.error('[build-safe] 构建失败，且没有可用备份；dist 可能不完整。');
  }
  process.exit(typeof err?.status === 'number' ? err.status : 1);
}

pruneOldBackups();
console.log('[build-safe] 构建成功。');
