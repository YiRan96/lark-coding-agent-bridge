import { realpathSync, statSync } from 'node:fs';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { RunState } from '../card/run-state';

/**
 * 回复附图的约定：模型在正文里写 Markdown 图片语法 `![说明](本地路径)`，
 * bridge 把它从展示文本里去掉，并在回复之后按顺序补发成飞书图片消息；
 * 每张图片前面先发一条说明（优先取 alt，alt 为空时取引用前最近一行正文），
 * 图片多了也能一眼对上哪张图是什么。
 *
 * 只接受当前工作目录内的 png/jpg/jpeg/webp/gif；路径必须落回 cwd（解析
 * realpath 之后再比），避免一句回复就把 `~/.ssh` 或项目外的文件发出去。
 */
export const MAX_REPLY_IMAGE_BYTES = 25 * 1024 * 1024;
export const MAX_REPLY_IMAGES = 10;
export const MAX_REPLY_IMAGE_CAPTION_CHARS = 120;

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

// ![alt](target "title")；target 可写成 <带空格的路径>
const MD_IMAGE_RE =
  /!\[([^\]\n]*)\]\(\s*(?:<([^>\n]+)>|([^\s)\n]+))(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g;

export interface LocalReplyImage {
  /** 正文里写的原始路径。 */
  target: string;
  /** 解析到 cwd 下的真实文件路径。 */
  absPath: string;
  size: number;
  /** 图片说明：优先 alt，其次引用前最近一行正文；可能为空字符串。 */
  caption: string;
}

export interface ReplyImageResolution {
  images: LocalReplyImage[];
  rejected: Array<{ target: string; reason: string }>;
}

/** 本地路径判定：排除 http(s)/data 等带协议的 URI 与 `//host/...`，但保留 Windows 盘符。 */
export function isLocalImageTarget(target: string): boolean {
  const trimmed = target.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('//')) return false;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed) && !/^[A-Za-z]:[\\/]/.test(trimmed)) return false;
  return true;
}

/** 从展示文本里去掉本地图片引用；远端图片与代码块/行内代码里的示例保持原样。 */
export function stripLocalImageRefs(text: string): string {
  if (!text.includes('![')) return text;
  let changed = false;
  const stripSegment = (segment: string): string =>
    segment.replace(
      MD_IMAGE_RE,
      (match, _alt: string | undefined, angle: string | undefined, plain: string | undefined) => {
        const target = angle ?? plain ?? '';
        if (!isLocalImageTarget(target)) return match;
        changed = true;
        return '';
      },
    );

  let fence: string | null = null;
  const outLines = text.split('\n').map((line) => {
    const fenceStart = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceStart) {
      const marker = fenceStart[1]!.charAt(0);
      if (fence === null) fence = marker;
      else if (fence === marker) fence = null;
      return line;
    }
    if (fence !== null) return line;
    // 行内代码原样保留：`` `![x](a.png)` `` 是文档示例，不是要发的图
    const parts = line.split(/(`+[^`]*`+)/);
    return parts.map((part, idx) => (idx % 2 === 1 ? part : stripSegment(part))).join('');
  });
  if (!changed) return text;
  return outLines
    .join('\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 去掉状态里文本块的本地图片引用；指向引用被清空的文本块整块移除。 */
export function stripStateImageRefs(state: RunState): RunState {
  let changed = false;
  const blocks: RunState['blocks'] = [];
  for (const block of state.blocks) {
    if (block.kind !== 'text') {
      blocks.push(block);
      continue;
    }
    if (!block.content.includes('![')) {
      blocks.push(block);
      continue;
    }
    const next = stripLocalImageRefs(block.content);
    if (next === block.content) {
      blocks.push(block);
      continue;
    }
    changed = true;
    if (next) blocks.push({ ...block, content: next });
  }
  return changed ? { ...state, blocks } : state;
}

/** 从正文里收集可发送的本地图片；不合格的记入 rejected 供日志排查。 */
export function resolveReplyImages(text: string, cwd: string): ReplyImageResolution {
  const images: LocalReplyImage[] = [];
  const rejected: Array<{ target: string; reason: string }> = [];
  if (!cwd || !text.includes('![')) return { images, rejected };

  let rootReal: string;
  try {
    rootReal = realpathSync(cwd);
  } catch {
    return { images, rejected };
  }

  const seen = new Set<string>();
  for (const match of text.matchAll(MD_IMAGE_RE)) {
    const alt = match[1] ?? '';
    const target = (match[2] ?? match[3] ?? '').trim();
    if (!isLocalImageTarget(target)) continue;

    if (!IMAGE_EXTENSIONS.has(extname(target).toLowerCase())) {
      rejected.push({ target, reason: 'not-image' });
      continue;
    }

    const resolved = isAbsolute(target) ? resolve(target) : resolve(rootReal, target);
    let real: string;
    try {
      real = realpathSync(resolved);
    } catch {
      rejected.push({ target, reason: 'missing' });
      continue;
    }

    const rel = relative(rootReal, real);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      rejected.push({ target, reason: 'outside-workspace' });
      continue;
    }
    if (seen.has(real)) continue;

    let fileStat: ReturnType<typeof statSync>;
    try {
      fileStat = statSync(real);
    } catch {
      rejected.push({ target, reason: 'missing' });
      continue;
    }
    if (!fileStat.isFile()) {
      rejected.push({ target, reason: 'not-file' });
      continue;
    }
    if (fileStat.size > MAX_REPLY_IMAGE_BYTES) {
      rejected.push({ target, reason: 'too-large' });
      continue;
    }
    if (images.length >= MAX_REPLY_IMAGES) {
      rejected.push({ target, reason: 'too-many' });
      continue;
    }

    seen.add(real);
    images.push({
      target,
      absPath: real,
      size: fileStat.size,
      caption: imageCaption(alt, text, match.index ?? 0),
    });
  }

  return { images, rejected };
}

/** 图片说明：优先用 alt 文本；alt 为空时退回引用前最近一行正文（去掉列表/标题/加粗等 Markdown 标记）。 */
export function imageCaption(alt: string, text: string, matchIndex: number): string {
  const fromAlt = collapseWhitespace(alt);
  if (fromAlt) return clipCaption(fromAlt);

  const lines = text.slice(0, matchIndex).split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const raw = lines[i]!.trim();
    if (!raw) continue;
    const plain = raw.replace(MD_IMAGE_RE, '').trim();
    if (!plain) continue;
    const cleaned = plain
      .replace(/^[-*+](?:\s+|$)/, '')
      .replace(/^\d+[.)](?:\s+|$)/, '')
      .replace(/^#{1,6}(?:\s+|$)/, '')
      .replace(/\*\*|__/g, '')
      .trim();
    if (!cleaned || /^[-*+#>]+$/.test(cleaned)) continue;
    const collapsed = collapseWhitespace(cleaned);
    if (collapsed) return clipCaption(collapsed);
  }
  return '';
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function clipCaption(value: string): string {
  return value.length > MAX_REPLY_IMAGE_CAPTION_CHARS
    ? `${value.slice(0, MAX_REPLY_IMAGE_CAPTION_CHARS)}…`
    : value;
}
