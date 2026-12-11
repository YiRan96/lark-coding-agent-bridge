import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { takeReloadNotice, writeReloadNotice } from '../../../src/bot/reload-notice';

function tmpProfile(): string {
  return mkdtempSync(join(tmpdir(), 'reload-notice-'));
}

describe('reload notice', () => {
  it('round-trips a notice and removes the file on take', () => {
    const dir = tmpProfile();
    writeReloadNotice(dir, { chatId: 'oc_1', messageId: 'om_1', threadId: 'omt_1' });

    const notice = takeReloadNotice(dir);
    expect(notice).toMatchObject({ chatId: 'oc_1', messageId: 'om_1', threadId: 'omt_1' });
    expect(existsSync(join(dir, 'reload-notice.json'))).toBe(false);
    expect(takeReloadNotice(dir)).toBeUndefined();
  });

  it('ignores stale notices', () => {
    const dir = tmpProfile();
    writeFileSync(
      join(dir, 'reload-notice.json'),
      JSON.stringify({
        chatId: 'oc_1',
        startedAt: new Date(Date.now() - 11 * 60_000).toISOString(),
      }),
    );

    expect(takeReloadNotice(dir)).toBeUndefined();
  });

  it('ignores unreadable notices without throwing', () => {
    const dir = tmpProfile();
    writeFileSync(join(dir, 'reload-notice.json'), '{not json');

    expect(takeReloadNotice(dir)).toBeUndefined();
    expect(existsSync(join(dir, 'reload-notice.json'))).toBe(false);
  });
});
