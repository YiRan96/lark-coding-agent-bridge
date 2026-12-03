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
export type LocalControlCommand = 'exit' | 'reconnect';

export interface LocalControlHandlers {
  exit(): void;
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
