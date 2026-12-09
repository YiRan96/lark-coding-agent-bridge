import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { AppPaths } from '../config/app-paths';
import { log } from '../core/logger';

/**
 * 外部脚本触发优雅动作的入口。
 *
 * Windows 上 `process.kill(pid, 'SIGTERM')` 和 `Stop-Process` 都是直接终止
 * 进程，Node 的 SIGTERM 处理器收不到，WebSocket 来不及发 close 帧，飞书侧
 * 会留下继续吃事件的僵尸连接。外部脚本无法可靠地让进程优雅退出，所以改成
 * 写 `control.request` 文件，由进程自己轮询并执行：
 * - `exit`：断开 WS、释放运行锁、退出进程
 * - `reconnect`：进程内重连，不退出
 *
 * 文件读取后立即删除，避免同一请求被重复触发。
 */
export type LocalControlCommand = 'exit' | 'exit_when_idle' | 'reconnect';

export interface LocalControlHandlers {
  exit(): void;
  /** 当前有任务时等它结束再退出；没有任务时与 `exit` 等价。 */
  exitWhenIdle(): void;
  reconnect(): void;
}

const POLL_INTERVAL_MS = 1_000;

export function startLocalControlListener(
  appPaths: AppPaths,
  handlers: LocalControlHandlers,
): () => void {
  const requestFile = join(appPaths.profileDir, 'control.request');
  const timer = setInterval(() => {
    if (!existsSync(requestFile)) return;
    let command = '';
    try {
      command = readFileSync(requestFile, 'utf8').trim().toLowerCase();
    } catch {
      return;
    }
    try {
      unlinkSync(requestFile);
    } catch {
      /* 删除失败时下次轮询会再读到；动作本身仍按本次请求执行一次 */
    }
    if (command === 'exit') {
      log.info('control', 'local-request', { command });
      handlers.exit();
      return;
    }
    if (command === 'exit_when_idle') {
      log.info('control', 'local-request', { command });
      handlers.exitWhenIdle();
      return;
    }
    if (command === 'reconnect') {
      log.info('control', 'local-request', { command });
      handlers.reconnect();
      return;
    }
    log.warn('control', 'unknown-request', { command });
  }, POLL_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}

export interface IdleExitMonitorOptions {
  /** 当前是否没有正在跑的任务。 */
  isIdle(): boolean;
  /** 连续空闲多久才退出：给最终回复的发送留出时间。 */
  graceMs?: number;
  pollMs?: number;
  onIdle(): void;
  now?: () => number;
}

const DEFAULT_IDLE_GRACE_MS = 3_000;
const DEFAULT_IDLE_POLL_MS = 1_000;

/**
 * 等任务结束后再退出。每次轮询到空闲就记一个起点，连续空闲超过 graceMs
 * 才触发；中途有新任务开始会重置起点。
 */
export function startIdleExitMonitor(opts: IdleExitMonitorOptions): () => void {
  const graceMs = opts.graceMs ?? DEFAULT_IDLE_GRACE_MS;
  const pollMs = opts.pollMs ?? DEFAULT_IDLE_POLL_MS;
  const now = opts.now ?? Date.now;
  let idleSince: number | undefined;
  let stopped = false;

  const timer = setInterval(() => {
    if (stopped) return;
    const current = now();
    if (!opts.isIdle()) {
      idleSince = undefined;
      return;
    }
    if (idleSince === undefined) {
      idleSince = current;
      return;
    }
    if (current - idleSince < graceMs) return;
    stopped = true;
    clearInterval(timer);
    opts.onIdle();
  }, pollMs);
  timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
