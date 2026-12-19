import type { AgentRun } from '../agent/types';

export interface RunHandle {
  run: AgentRun;
  interrupted: boolean;
  /**
   * 订阅打断信号，返回取消订阅函数。打断时必须立即通知：事件流可能卡在
   * 等下一个事件/等 stdout EOF，不主动唤醒的话消费方永远走不到收尾，
   * 队列锁（pending/runningBatchByScope）会一直占着。
   */
  onInterrupt(listener: () => void): () => void;
}

export interface ActiveRunsOptions {
  /**
   * 用户主动打断（`/stop`、卡片终止、切目录等命令）时回调。
   *
   * 中断快照只用于「下次启动提示上一轮没跑完」。用户自己喊停的那一轮不需要
   * 这种提示，否则进程重启会把它当成意外中断再播一遍。
   */
  onUserStop?: (scope: string) => void;
}

export class ActiveRuns {
  private readonly handles = new Map<string, RunHandle>();
  private readonly reservations = new Set<string>();
  private pauseDepth = 0;
  private pauseReason: string | undefined;

  constructor(private readonly options: ActiveRunsOptions = {}) {}

  reserve(chatId: string): (() => void) | undefined {
    if (this.handles.has(chatId) || this.reservations.has(chatId)) return undefined;
    this.reservations.add(chatId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.reservations.delete(chatId);
    };
  }

  register(chatId: string, run: AgentRun): RunHandle {
    if (this.handles.has(chatId)) {
      throw new Error(`run already active for scope: ${chatId}`);
    }
    this.reservations.delete(chatId);
    let interrupted = false;
    const interruptListeners = new Set<() => void>();
    const markInterrupted = (): void => {
      if (interrupted) return;
      interrupted = true;
      for (const listener of [...interruptListeners]) {
        try {
          listener();
        } catch {
          /* 单个监听器抛错不影响打断流程 */
        }
      }
    };
    const handle: RunHandle = {
      run,
      get interrupted() {
        return interrupted;
      },
      set interrupted(value: boolean) {
        if (value) markInterrupted();
        else interrupted = false;
      },
      onInterrupt(listener) {
        if (interrupted) {
          listener();
          return () => {};
        }
        interruptListeners.add(listener);
        return () => {
          interruptListeners.delete(listener);
        };
      },
    };
    this.handles.set(chatId, handle);
    return handle;
  }

  pauseNewRuns(reason: string): () => void {
    this.pauseDepth++;
    this.pauseReason = reason;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.pauseDepth = Math.max(0, this.pauseDepth - 1);
      if (this.pauseDepth === 0) this.pauseReason = undefined;
    };
  }

  newRunsPaused(): boolean {
    return this.pauseDepth > 0;
  }

  newRunsPauseReason(): string | undefined {
    return this.pauseReason;
  }

  get(chatId: string): RunHandle | undefined {
    return this.handles.get(chatId);
  }

  unregister(chatId: string, run: AgentRun): void {
    const existing = this.handles.get(chatId);
    if (existing?.run === run) this.handles.delete(chatId);
  }

  snapshot(): RunHandle[] {
    return [...this.handles.values()];
  }

  scopes(): string[] {
    return [...this.handles.keys()];
  }

  /**
   * Interrupt the current run for this chat, if any. Returns true if an
   * interrupt was issued. Fires stop() fire-and-forget — the old run's
   * generator exits on its own as the subprocess dies.
   */
  interrupt(chatId: string): boolean {
    const h = this.handles.get(chatId);
    if (!h) return false;
    this.reservations.delete(chatId);
    h.interrupted = true;
    this.handles.delete(chatId);
    void h.run.stop().catch(() => {
      /* stop errors are non-fatal */
    });
    this.options.onUserStop?.(chatId);
    return true;
  }

  async stopAll(): Promise<void> {
    const all = [...this.handles.values()];
    this.handles.clear();
    this.reservations.clear();
    for (const h of all) h.interrupted = true;
    await Promise.allSettled(all.map((h) => h.run.stop()));
  }

  async waitForAll(timeoutMs = 300_000): Promise<void> {
    const all = [...this.handles.values()];
    await Promise.allSettled(all.map((h) => h.run.waitForExit(timeoutMs)));
  }
}
