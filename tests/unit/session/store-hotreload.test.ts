import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SessionStore } from '../../../src/session/store';
import { WorkspaceStore } from '../../../src/workspace/store';

const fresh = (name: string, initial: string) => {
  const dir = mkdtempSync(join(tmpdir(), 'bstore-'));
  const file = join(dir, name);
  writeFileSync(file, initial, 'utf8');
  return file;
};

describe('store hot reload', () => {
  it('session: 外部写入立即生效（同一秒内两次写也能看出变化）', async () => {
    const file = fresh('sessions.json', '{}');
    const store = new SessionStore(file);
    await store.load();
    expect(store.resumeFor('chat1', '/x')).toBeUndefined();
    writeFileSync(file, JSON.stringify({ chat1: { sessionId: 'sid-a', cwd: '/x', updatedAt: Date.now() } }));
    expect(store.resumeFor('chat1', '/x')).toBe('sid-a');
    writeFileSync(file, JSON.stringify({ chat1: { sessionId: 'sid-b', cwd: '/x', updatedAt: Date.now() } }));
    expect(store.resumeFor('chat1', '/x')).toBe('sid-b');
  });

  it('session: 自己写完不会被当成外部改动', async () => {
    const file = fresh('sessions.json', '{}');
    const store = new SessionStore(file);
    await store.load();
    store.set('chat1', 'sid-a', '/x');
    await store.flush();
    expect(store.resumeFor('chat1', '/x')).toBe('sid-a');
  });

  it('workspace: 外部写入立即生效', async () => {
    const file = fresh('workspaces.json', '{"chats":{},"named":{}}');
    const store = new WorkspaceStore(file);
    await store.load();
    expect(store.cwdFor('chat1')).toBeUndefined();
    writeFileSync(file, JSON.stringify({ chats: { chat1: { cwd: '/x' } }, named: {} }));
    expect(store.cwdFor('chat1')).toBe('/x');
  });
});
