import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startIdleExitMonitor } from '../../../src/runtime/local-control';

describe('空闲后退出', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('有任务时不退出；任务结束后静默 3 秒只触发一次', () => {
    let idle = false;
    let calls = 0;
    const stop = startIdleExitMonitor({ isIdle: () => idle, onIdle: () => calls++ });

    vi.advanceTimersByTime(10_000);
    expect(calls).toBe(0);

    idle = true;
    vi.advanceTimersByTime(3_000);
    expect(calls).toBe(0);

    vi.advanceTimersByTime(1_000);
    expect(calls).toBe(1);

    vi.advanceTimersByTime(5_000);
    expect(calls).toBe(1);
    stop();
  });

  it('静默期内又开始新任务会重置计时', () => {
    let idle = true;
    let calls = 0;
    const stop = startIdleExitMonitor({ isIdle: () => idle, onIdle: () => calls++ });

    vi.advanceTimersByTime(2_000);
    idle = false;
    vi.advanceTimersByTime(1_000);
    idle = true;
    vi.advanceTimersByTime(2_000);
    expect(calls).toBe(0);

    vi.advanceTimersByTime(2_000);
    expect(calls).toBe(1);
    stop();
  });

  it('停止后不再触发', () => {
    let idle = true;
    let calls = 0;
    const stop = startIdleExitMonitor({ isIdle: () => idle, onIdle: () => calls++ });
    stop();
    vi.advanceTimersByTime(10_000);
    expect(calls).toBe(0);
  });
});
