import { describe, expect, it, vi } from 'vitest';
import type { AgentRun } from '../../../src/agent/types';
import { ActiveRuns } from '../../../src/bot/active-runs';

function fakeRun(): AgentRun {
  return {
    runId: 'run-1',
    events: (async function* () {})(),
    stop: vi.fn(async () => {}),
    waitForExit: vi.fn(async () => true),
  };
}

describe('ActiveRuns interrupt hook', () => {
  it('reports user-initiated interrupts so the caller can drop the inflight snapshot', () => {
    const stopped: string[] = [];
    const runs = new ActiveRuns({ onUserStop: (scope) => stopped.push(scope) });
    runs.register('oc_chat', fakeRun());

    expect(runs.interrupt('oc_chat')).toBe(true);
    expect(stopped).toEqual(['oc_chat']);
  });

  it('does not report shutdown-style stopAll as a user interrupt', async () => {
    const stopped: string[] = [];
    const runs = new ActiveRuns({ onUserStop: (scope) => stopped.push(scope) });
    runs.register('oc_chat', fakeRun());

    await runs.stopAll();
    expect(stopped).toEqual([]);
  });

  it('does not fire when no run is active for the scope', () => {
    const stopped: string[] = [];
    const runs = new ActiveRuns({ onUserStop: (scope) => stopped.push(scope) });

    expect(runs.interrupt('oc_missing')).toBe(false);
    expect(stopped).toEqual([]);
  });

  it('notifies interrupt listeners immediately on interrupt and stopAll', async () => {
    const runs = new ActiveRuns();
    const handle = runs.register('oc_chat', fakeRun());
    const fired: string[] = [];
    handle.onInterrupt(() => fired.push('interrupt'));

    runs.interrupt('oc_chat');
    expect(handle.interrupted).toBe(true);
    expect(fired).toEqual(['interrupt']);

    const handle2 = runs.register('oc_chat2', fakeRun());
    const fired2: string[] = [];
    handle2.onInterrupt(() => fired2.push('stopAll'));
    await runs.stopAll();
    expect(handle2.interrupted).toBe(true);
    expect(fired2).toEqual(['stopAll']);
  });

  it('fires late subscribers registered after the interrupt', () => {
    const runs = new ActiveRuns();
    const handle = runs.register('oc_chat', fakeRun());
    handle.interrupted = true;

    let fired = false;
    handle.onInterrupt(() => {
      fired = true;
    });
    expect(fired).toBe(true);
  });
});
