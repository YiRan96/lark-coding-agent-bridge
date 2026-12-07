import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isExplicitNewTask, isTaskTurn, rememberTaskRoute, taskScopeFor } from '../../../src/bot/topic-rules';

let home: string;

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'topic-rules-'));
  process.env.LARK_CHANNEL_HOME = home;
});

afterAll(() => {
  delete process.env.LARK_CHANNEL_HOME;
  rmSync(home, { recursive: true, force: true });
});

describe('任务路线', () => {
  it('记住后能按「群 + 发送人」接回同一个 scope', () => {
    rememberTaskRoute('oc_chat', 'ou_a', 'oc_chat:om_task');
    expect(taskScopeFor('oc_chat', 'ou_a')).toBe('oc_chat:om_task');
  });

  it('不同人的任务互不影响', () => {
    rememberTaskRoute('oc_chat', 'ou_b', 'oc_chat:om_other');
    expect(taskScopeFor('oc_chat', 'ou_a')).toBe('oc_chat:om_task');
    expect(taskScopeFor('oc_chat', 'ou_b')).toBe('oc_chat:om_other');
  });

  it('没开过任务的会话没有可续接的 scope', () => {
    expect(taskScopeFor('oc_fresh', 'ou_a')).toBeUndefined();
  });
});

describe('isTaskTurn', () => {
  it('长消息直接算任务', () => {
    expect(isTaskTurn('需'.repeat(150))).toBe(true);
    expect(isTaskTurn('需'.repeat(149))).toBe(false);
  });

  it('短追问不算新任务，交给任务路线续接', () => {
    expect(isTaskTurn('继续')).toBe(false);
    expect(isExplicitNewTask('换个话题，看下别的')).toBe(true);
  });
});
