#!/usr/bin/env node
// 源码构建 + 空闲重启：本地改完 src/ 后一条命令让改动生效。
//
// 为什么单独成脚本：bridge 跑的是 dist/，源码改动不经过构建 + 重启就不生效；
// 两条命令分别落在 tools/ 和 ~/.lark-channel/daemon/，容易漏。
//
// 只适用本仓库的开发形态（源码 + dist + 外部 watchdog/launchd 拉起）。装好
// 发行包的机器没有源码，不适用。
//
// 重启走 bridge 自带的 control.request 协议（exit_when_idle）：跑完当前轮才
// 退出，本轮回复不会被打断；进程退出后由 watchdog/launchd 自动拉起。
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ACK_TIMEOUT_MS = 10_000;
const DEFAULT_RESTART_TIMEOUT_MS = 10 * 60_000;
const POLL_INTERVAL_MS = 1_000;

function parseArgs(argv) {
  const out = { profile: undefined, timeoutMs: DEFAULT_RESTART_TIMEOUT_MS };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--profile') {
      out.profile = argv[i + 1];
      i += 1;
    } else if (arg === '--timeout') {
      const seconds = Number.parseInt(argv[i + 1] ?? '', 10);
      if (Number.isFinite(seconds) && seconds > 0) out.timeoutMs = seconds * 1000;
      i += 1;
    } else if (arg === '-h' || arg === '--help') {
      console.log(
        'Usage: node tools/dev-reload.mjs [--profile <name>] [--timeout <seconds>]\n\n' +
          '  --profile   profile 名（默认取 ~/.lark-channel/active-profile）\n' +
          '  --timeout   等待新进程上线的秒数（默认 600；任务在跑时会一直等到空闲）',
      );
      process.exit(0);
    }
  }
  return out;
}

function bridgeHome() {
  return process.env.LARK_CHANNEL_HOME ?? join(homedir(), '.lark-channel');
}

function readActiveProfile(home) {
  const file = join(home, 'active-profile');
  if (!existsSync(file)) return undefined;
  const name = readFileSync(file, 'utf8').trim();
  return name || undefined;
}

/** registry 里属于该 profile 的条目；拿不到或格式异常时按「没在跑」处理。 */
function findEntry(home, profile) {
  try {
    const registry = JSON.parse(readFileSync(join(home, 'registry', 'processes.json'), 'utf8'));
    const entries = Array.isArray(registry?.entries) ? registry.entries : [];
    return entries.find((entry) => entry?.profileName === profile && Number.isInteger(entry?.pid));
  } catch {
    return undefined;
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** 排期中的任务数：只用于超时提示与旧版本兜底判断。 */
function countInflight(profileDir) {
  try {
    const data = JSON.parse(readFileSync(join(profileDir, 'inflight.json'), 'utf8'));
    const entries = Array.isArray(data?.entries) ? data.entries : [];
    return entries.length;
  } catch {
    return 0;
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(check, timeoutMs) {
  const start = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - start >= timeoutMs) return undefined;
    await delay(POLL_INTERVAL_MS);
  }
}

const args = parseArgs(process.argv.slice(2));
const home = bridgeHome();
const profile = args.profile ?? readActiveProfile(home);
if (!profile) {
  console.error('[dev-reload] 找不到当前 profile；用 --profile <name> 指定，或检查 active-profile。');
  process.exit(1);
}
const profileDir = join(home, 'profiles', profile);
const requestFile = join(profileDir, 'control.request');
const ackFile = join(profileDir, 'control.ack');

console.log(`[dev-reload] 构建 dist（profile=${profile}）...`);
execFileSync(process.execPath, [join(ROOT, 'tools', 'build-safe.mjs')], {
  cwd: ROOT,
  stdio: 'inherit',
});

const before = findEntry(home, profile);
if (!before || !isAlive(before.pid)) {
  console.log('[dev-reload] 没有运行中的 bridge，只完成构建。用 `lark-channel-bridge start` 启动。');
  process.exit(0);
}

// 旧 ack 会让本轮误以为 bridge 已经接受排期，先删掉。
rmSync(ackFile, { force: true });
writeFileSync(requestFile, 'exit_when_idle');

const acked = await waitUntil(() => existsSync(ackFile), ACK_TIMEOUT_MS);
if (!acked) {
  // 这个版本的 bridge 不认 exit_when_idle：空闲时直接退，忙时不硬来。
  const busy = countInflight(profileDir);
  if (busy > 0) {
    console.error(
      `[dev-reload] 当前 bridge 不支持空闲重启，且有 ${busy} 个任务在跑；` +
        '构建已完成，任务结束后再执行一次本命令。',
    );
    process.exit(1);
  }
  writeFileSync(requestFile, 'exit');
  console.log('[dev-reload] 旧版本 bridge 不认空闲重启，已请求直接退出。');
} else {
  rmSync(ackFile, { force: true });
  const active = countInflight(profileDir);
  console.log(
    active > 0
      ? `[dev-reload] 已排期：等 ${active} 个任务跑完后重启`
      : '[dev-reload] 已请求空闲重启',
  );
}

const next = await waitUntil(() => {
  const entry = findEntry(home, profile);
  return entry && entry.pid !== before.pid && isAlive(entry.pid) ? entry : undefined;
}, args.timeoutMs);

if (!next) {
  console.error(
    `[dev-reload] ${Math.round(args.timeoutMs / 1000)}s 内没等到新进程上线；` +
      '重启已排期，任务结束后 watchdog 会拉起新版本。',
  );
  process.exit(1);
}

console.log(
  `[dev-reload] 新进程已上线 pid=${next.pid}  version=${next.version ?? 'unknown'}  ` +
    `startedAt=${next.startedAt ?? '-'}`,
);
