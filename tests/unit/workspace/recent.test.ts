import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WorkspaceStore } from '../../../src/workspace/store';

function fresh(initial: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'wrecent-'));
  const file = join(dir, 'workspaces.json');
  writeFileSync(file, initial, 'utf8');
  return file;
}

describe('工作目录历史', () => {
  it('切换后可以回到上一个目录，来回切换可以反复用', async () => {
    const store = new WorkspaceStore(fresh('{"chats":{},"named":{}}'));
    await store.load();

    store.setCwd('chat1', '/a');
    expect(store.previousCwd('chat1')).toBeUndefined();

    store.setCwd('chat1', '/b');
    expect(store.previousCwd('chat1')).toBe('/a');

    store.setCwd('chat1', '/a');
    expect(store.previousCwd('chat1')).toBe('/b');
  });

  it('重复设置同一目录不会堆历史', async () => {
    const file = fresh('{"chats":{},"named":{}}');
    const store = new WorkspaceStore(file);
    await store.load();
    store.setCwd('chat1', '/a');
    store.setCwd('chat1', '/a');
    expect(store.previousCwd('chat1')).toBeUndefined();
    await store.flush();
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    expect(saved.recent.chat1).toEqual(['/a']);
  });

  it('旧格式（没有 recent 字段）可以正常加载并写入历史', async () => {
    const file = fresh('{"chats":{"chat1":{"cwd":"/a"}},"named":{}}');
    const store = new WorkspaceStore(file);
    await store.load();
    expect(store.cwdFor('chat1')).toBe('/a');
    expect(store.previousCwd('chat1')).toBeUndefined();

    store.setCwd('chat1', '/b');
    await store.flush();
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    expect(saved.recent.chat1).toEqual(['/b']);
  });

  it('scope 未单独记录时回退到 chat 级历史', async () => {
    const store = new WorkspaceStore(
      fresh('{"chats":{},"named":{},"recent":{"oc_chat":["/a","/b"]}}'),
    );
    await store.load();
    expect(store.previousCwd('oc_chat:thread1')).toBe('/a');
  });
});
