import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  isLocalImageTarget,
  resolveReplyImages,
  stripLocalImageRefs,
  stripStateImageRefs,
  MAX_REPLY_IMAGES,
} from '../../../src/bot/reply-images';
import { initialState, reduce } from '../../../src/card/run-state';

const dirs: string[] = [];
function makeDir() {
  const dir = mkdtempSync(join(tmpdir(), 'reply-images-'));
  dirs.push(dir);
  return dir;
}
function touchPng(dir: string, rel: string, bytes = 4) {
  const full = join(dir, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, Buffer.alloc(bytes, 1));
  return full;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('stripLocalImageRefs', () => {
  it('removes local image refs and keeps remote ones', () => {
    const text = [
      '优化后的界面：',
      '',
      '![待办页](.playwright-mcp/a.png)',
      '![远程图](https://example.com/b.png)',
      '',
      '说明文字',
    ].join('\n');
    const out = stripLocalImageRefs(text);
    expect(out).toBe('优化后的界面：\n\n![远程图](https://example.com/b.png)\n\n说明文字');
  });

  it('handles angle-bracket targets and windows paths', () => {
    expect(stripLocalImageRefs('见 ![图](<.playwright-mcp/带 空格.png>)')).toBe('见');
    expect(stripLocalImageRefs('见 ![图](C:\\shots\\a.png)')).toBe('见');
  });

  it('leaves non-image syntax untouched', () => {
    const text = '普通 [链接](https://example.com) 与 `![x](a.png)`';
    expect(stripLocalImageRefs(text)).toBe(text);
  });
});

describe('isLocalImageTarget', () => {
  it('distinguishes local paths from urls', () => {
    expect(isLocalImageTarget('.playwright-mcp/a.png')).toBe(true);
    expect(isLocalImageTarget('C:/tmp/a.png')).toBe(true);
    expect(isLocalImageTarget('https://x/a.png')).toBe(false);
    expect(isLocalImageTarget('data:image/png;base64,xx')).toBe(false);
    expect(isLocalImageTarget('//host/a.png')).toBe(false);
  });
});

describe('resolveReplyImages', () => {
  it('collects valid images relative to cwd and ignores remote refs', () => {
    const dir = makeDir();
    const abs = touchPng(dir, '.playwright-mcp/a.png');
    touchPng(dir, 'b.png');
    const { images, rejected } = resolveReplyImages(
      '![a](.playwright-mcp/a.png)\n![b](b.png)\n![r](https://example.com/x.png)',
      dir,
    );
    expect(images.map((i) => i.absPath)).toEqual([abs, join(dir, 'b.png')]);
    expect(images.map((i) => i.caption)).toEqual(['a', 'b']);
    expect(rejected).toEqual([]);
  });

  it('falls back to the nearest preceding line when alt is empty', () => {
    const dir = makeDir();
    touchPng(dir, 'a.png');
    touchPng(dir, 'b.png');
    touchPng(dir, 'c.png');
    const text = [
      '**改前** 首页截图：',
      '- ![](a.png)',
      '没有 alt 的图在下面',
      '',
      '![](b.png)',
      '![](c.png)',
    ].join('\n');
    const { images } = resolveReplyImages(text, dir);
    expect(images.map((i) => i.caption)).toEqual([
      '改前 首页截图：',
      '没有 alt 的图在下面',
      '没有 alt 的图在下面',
    ]);
  });

  it('dedupes repeated refs and reports bad targets', () => {
    const dir = makeDir();
    const outside = makeDir();
    const outsideFile = touchPng(outside, 'secret.png');
    touchPng(dir, 'a.png');
    writeFileSync(join(dir, 'note.txt'), 'x');
    mkdirSync(join(dir, 'folder.png'));
    const text = [
      '![a](a.png)',
      '![again](a.png)',
      '![missing](missing.png)',
      '![txt](note.txt)',
      `![out](${outsideFile})`,
      '![dir](folder.png)',
    ].join('\n');
    const { images, rejected } = resolveReplyImages(text, dir);
    expect(images).toHaveLength(1);
    expect(rejected).toEqual([
      { target: 'missing.png', reason: 'missing' },
      { target: 'note.txt', reason: 'not-image' },
      { target: outsideFile, reason: 'outside-workspace' },
      { target: 'folder.png', reason: 'not-file' },
    ]);
  });

  it('caps image count', () => {
    const dir = makeDir();
    for (let i = 0; i < MAX_REPLY_IMAGES + 2; i += 1) touchPng(dir, `i${i}.png`);
    const text = Array.from({ length: MAX_REPLY_IMAGES + 2 }, (_, i) => `![x](i${i}.png)`).join('\n');
    const { images, rejected } = resolveReplyImages(text, dir);
    expect(images).toHaveLength(MAX_REPLY_IMAGES);
    expect(rejected.map((r) => r.reason)).toEqual(['too-many', 'too-many']);
  });
});

describe('stripStateImageRefs', () => {
  it('strips refs from text blocks and drops blocks that become empty', () => {
    const state = reduce(
      reduce(initialState, { type: 'text', delta: '正文说明' }),
      { type: 'text', delta: '\n\n![图](a.png)' },
    );
    const onlyImage = reduce(initialState, { type: 'text', delta: '![图](a.png)' });
    expect(stripStateImageRefs(state).blocks[0]).toMatchObject({ kind: 'text', content: '正文说明' });
    expect(stripStateImageRefs(onlyImage).blocks).toEqual([]);
  });
});
