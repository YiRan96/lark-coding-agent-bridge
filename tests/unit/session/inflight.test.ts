import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { InflightStore, type InflightEntry } from '../../../src/session/inflight';

const dirs: string[] = [];

function makeStore(): { store: InflightStore; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'inflight-'));
  dirs.push(dir);
  const file = join(dir, 'inflight.json');
  return { store: new InflightStore(file), file };
}

function entry(patch: Partial<InflightEntry> = {}): InflightEntry {
  return {
    scopeId: 'oc_chat',
    chatId: 'oc_chat',
    chatType: 'group',
    chatMode: 'group',
    messageId: 'om_1',
    promptPreview: '第一条',
    prompt: '第一条',
    senderId: 'ou_user',
    startedAt: new Date().toISOString(),
    ...patch,
  };
}

function read(file: string): InflightEntry[] {
  return (JSON.parse(readFileSync(file, 'utf8')) as { entries: InflightEntry[] }).entries;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('InflightStore queued 快照', () => {
  it('入队时落一条 queued 快照', () => {
    const { store, file } = makeStore();
    store.queue(entry());
    expect(read(file)).toMatchObject([{ scopeId: 'oc_chat', status: 'queued' }]);
  });

  it('同一 scope 的多条排队消息合并成一条', () => {
    const { store, file } = makeStore();
    store.queue(entry({ messageId: 'om_1', promptPreview: '第一条', prompt: '第一条' }));
    store.queue(entry({ messageId: 'om_2', promptPreview: '第二条', prompt: '第二条' }));

    const entries = read(file);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ messageId: 'om_2', status: 'queued' });
    expect(entries[0]?.prompt).toContain('第一条');
    expect(entries[0]?.prompt).toContain('第二条');
  });

  it('run 开始后 queued 升级为 running', () => {
    const { store, file } = makeStore();
    store.queue(entry());
    store.start(entry({ messageId: 'om_run' }));

    const entries = read(file);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ messageId: 'om_run', status: 'running' });
  });

  it('run 结束只清 running，保留排队中的新消息', () => {
    const { store, file } = makeStore();
    store.start(entry({ messageId: 'om_run' }));
    store.queue(entry({ messageId: 'om_next', promptPreview: '下一轮', prompt: '下一轮' }));
    store.done('oc_chat');

    const entries = read(file);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ messageId: 'om_next', status: 'queued' });
  });

  it('fork 到新话题后可以收掉旧 scope 的 queued', () => {
    const { store, file } = makeStore();
    store.queue(entry({ scopeId: 'oc_chat' }));
    store.queue(entry({ scopeId: 'oc_chat:omt_1', chatId: 'oc_chat' }));
    expect(read(file)).toHaveLength(2);

    store.dropQueued('oc_chat');
    expect(read(file).map((e) => e.scopeId)).toEqual(['oc_chat:omt_1']);
  });

  it('启动恢复能区分 queued 与 running', () => {
    const { store, file } = makeStore();
    store.start(entry({ scopeId: 'oc_a', chatId: 'oc_a' }));
    store.queue(entry({ scopeId: 'oc_b', chatId: 'oc_b' }));
    expect(read(file)).toHaveLength(2);

    const taken = store.takeAll();
    expect(taken.map((e) => e.status).sort()).toEqual(['queued', 'running']);
    expect(read(file)).toHaveLength(0);
  });
});
