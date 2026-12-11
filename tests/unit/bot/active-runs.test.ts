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
});
