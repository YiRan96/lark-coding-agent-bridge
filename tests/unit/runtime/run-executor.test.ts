import { describe, expect, it } from 'vitest';
import type { AgentEvent, AgentRun } from '../../../src/agent/types';
import { ActiveRuns } from '../../../src/bot/active-runs';
import { ProcessPool } from '../../../src/bot/process-pool';
import type { RunPolicyAllow } from '../../../src/policy/run-policy';
import { RunExecutor } from '../../../src/runtime/run-executor';
import { FakeAgentAdapter } from '../../helpers/fake-agent';

describe('RunExecutor policy runtime options', () => {
  it('passes policy sandbox and permission mode into each agent run', async () => {
    const agent = new FakeAgentAdapter({
      events: [{ type: 'done', terminationReason: 'normal' }],
    });
    const executor = new RunExecutor({
      agent,
      pool: new ProcessPool(() => 1),
      activeRuns: new ActiveRuns(),
      createRunId: () => 'run-policy',
      now: () => 1000,
      postDoneExitGraceMs: 10,
    });

    const execution = await executor.submit({
      scopeId: 'scope-policy',
      policy: policy({
        sandbox: 'workspace-write',
        permissionMode: 'acceptEdits',
      }),
    });

    expect(agent.runOptions[0]).toMatchObject({
      runId: 'run-policy',
      sandbox: 'workspace-write',
      permissionMode: 'acceptEdits',
    });

    await collect(execution.subscribe());
  });

  it('cancels a stalled event stream and releases the pool slot on interrupt', async () => {
    const activeRuns = new ActiveRuns();
    const pool = new ProcessPool(() => 1);
    let stopCalls = 0;
    const stalledAgent = {
      id: 'stalled',
      displayName: 'Stalled',
      async isAvailable() {
        return true;
      },
      run(): AgentRun {
        return {
          runId: 'run-stalled',
          // 永远不产出事件也不结束：模拟子进程 stdout 句柄没关的卡死场景。
          events: {
            [Symbol.asyncIterator]: () => ({
              next: () => new Promise<IteratorResult<AgentEvent>>(() => {}),
            }),
          } as AsyncIterable<AgentEvent>,
          async stop() {
            stopCalls += 1;
          },
          async waitForExit() {
            return true;
          },
        };
      },
    };
    const executor = new RunExecutor({
      agent: stalledAgent,
      pool,
      activeRuns,
      createRunId: () => 'run-stalled',
      now: () => 1000,
      postDoneExitGraceMs: 10,
    });

    const execution = await executor.submit({
      scopeId: 'scope-stalled',
      policy: policy(),
    });
    expect(pool.snapshot().active).toBe(1);

    const iterator = execution.subscribe()[Symbol.asyncIterator]();
    const pending = iterator.next();
    activeRuns.interrupt('scope-stalled');

    await expect(pending).resolves.toEqual({ done: true, value: undefined });
    expect(pool.snapshot().active).toBe(0);
    expect(activeRuns.snapshot()).toHaveLength(0);
    expect(stopCalls).toBe(1);

    // 打断后同一 scope 可以立刻再跑一轮（池槽位和 activeRuns 占用都已释放）。
    const agent2 = new FakeAgentAdapter({
      events: [{ type: 'done', terminationReason: 'normal' }],
    });
    const executor2 = new RunExecutor({
      agent: agent2,
      pool,
      activeRuns,
      createRunId: () => 'run-after',
      now: () => 1000,
      postDoneExitGraceMs: 10,
    });
    const next = await executor2.submit({
      scopeId: 'scope-stalled',
      policy: policy(),
    });
    await collect(next.subscribe());
  });
});

function policy(overrides: Partial<RunPolicyAllow> = {}): RunPolicyAllow {
  return {
    ok: true,
    prompt: 'hello',
    requestedCwd: '/tmp/repo',
    cwdRealpath: '/tmp/repo',
    accessMode: 'workspace',
    sandbox: 'workspace-write',
    permissionMode: 'acceptEdits',
    access: { ok: true, reason: 'allowed-user' },
    attachments: [],
    policyFingerprint: 'fp',
    expiresAt: 2000,
    ...overrides,
  };
}

async function collect(events: AsyncIterable<unknown>): Promise<unknown[]> {
  const out: unknown[] = [];
  for await (const event of events) out.push(event);
  return out;
}
