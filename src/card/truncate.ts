/**
 * 飞书消息有硬大小上限（文本约 150KB，卡片约 30KB）。模型偶尔会输出很长的
 * 回复，超限时发送直接失败、用户什么都收不到。
 *
 * 长回复策略（见 `planReplyPages`）：
 *   1. 首条（卡片 / markdown）承载第一页；
 *   2. 剩余内容按 markdown 结构（段落 / 代码块 / 表格）切片，顺序续发；
 *   3. 超过续发条数上限时，完整内容改发 .md 附件，避免刷屏。
 */
export const MAX_TEXT_BYTES = 24_000;
export const MAX_CARD_FINAL_BYTES = 16_000;
export const MAX_CARD_BLOCK_BYTES = 4_000;
/** 续发单条 markdown 消息的字节预算（中文约 4000 字，控制阅读与发送风险）。 */
export const MAX_CONTINUATION_BYTES = 12_000;
/** 续发消息最多条数；超过则改发附件。 */
export const MAX_CONTINUATION_MESSAGES = 6;

const LEGACY_TRUNCATED_NOTE = '\n\n_…（回复过长，已截断）_';
/** 首条预算里预留的余量：给「完整版见附件」提示和卡片结构开销。 */
const PRIMARY_NOTE_RESERVE_BYTES = 256;
/** 续发消息的「（续 n/m）」前缀预留。 */
const CONTINUATION_PREFIX_RESERVE_BYTES = 64;
const MIN_BUDGET_BYTES = 64;
export const ATTACHMENT_NOTE = '_（内容较长，完整版本见下方附件）_';

export function truncateByBytes(
  text: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, truncated: false };
  const budget = maxBytes - Buffer.byteLength(LEGACY_TRUNCATED_NOTE, 'utf8');
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= budget) lo = mid;
    else hi = mid - 1;
  }
  return { text: text.slice(0, lo) + LEGACY_TRUNCATED_NOTE, truncated: true };
}

function bytesOf(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/** 按 UTF-8 字节切前缀，保证不切断代理对（emoji 等）。 */
function slicePrefixByBytes(text: string, maxBytes: number): { text: string; rest: string } {
  if (bytesOf(text) <= maxBytes) return { text, rest: '' };
  let bytes = 0;
  let index = 0;
  for (const ch of text) {
    const chBytes = bytesOf(ch);
    if (bytes + chBytes > maxBytes) break;
    bytes += chBytes;
    index += ch.length;
  }
  return { text: text.slice(0, index), rest: text.slice(index) };
}

/** 把超长字符串硬切成若干段，每段不超过 maxBytes。 */
export function splitStringByBytes(text: string, maxBytes: number): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > 0) {
    const piece = slicePrefixByBytes(rest, Math.max(1, maxBytes));
    if (!piece.text) {
      // maxBytes 连一个字符都放不下：按码点兜底放一个字符，避免死循环。
      const first = Array.from(rest)[0] ?? '';
      out.push(first);
      rest = rest.slice(first.length);
      continue;
    }
    out.push(piece.text);
    rest = piece.rest;
  }
  return out;
}

type BlockKind = 'code' | 'table' | 'text';

interface MdToken {
  kind: 'sep' | 'block';
  raw: string;
  blockKind?: BlockKind;
}

interface Piece {
  text: string;
  /** 同一页内与上一片的连接符；新起一页时丢弃。 */
  joiner: string;
}

/**
 * 把 markdown 文本切成「块 + 原始分隔符」序列。
 * 块类型：代码围栏整体、表格整体（连续 `|` 行）、标题行、普通段落（连续非空行）。
 * 分隔符保留原始空行数量，拼接后与原文逐字一致（末尾空行除外）。
 */
function tokenizeMarkdown(text: string): MdToken[] {
  const lines = text.split('\n');
  const tokens: MdToken[] = [];
  let sepLines: string[] = [];
  let hasBlock = false;
  let i = 0;

  const flushBlock = (raw: string, blockKind: BlockKind): void => {
    if (hasBlock) {
      const sep = sepLines.length > 0 ? `\n${sepLines.join('\n')}\n` : '\n';
      tokens.push({ kind: 'sep', raw: sep });
    }
    sepLines = [];
    hasBlock = true;
    tokens.push({ kind: 'block', raw, blockKind });
  };

  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim() === '') {
      sepLines.push(line);
      i += 1;
      continue;
    }
    const trimmedStart = line.trimStart();
    if (/^(```|~~~)/.test(trimmedStart)) {
      const fence = trimmedStart.slice(0, 3);
      const collected = [line];
      i += 1;
      while (i < lines.length) {
        collected.push(lines[i]!);
        const isClose = lines[i]!.trimStart().startsWith(fence);
        i += 1;
        if (isClose) break;
      }
      flushBlock(collected.join('\n'), 'code');
      continue;
    }
    if (trimmedStart.startsWith('|')) {
      const collected: string[] = [];
      while (i < lines.length && lines[i]!.trimStart().startsWith('|')) {
        collected.push(lines[i]!);
        i += 1;
      }
      flushBlock(collected.join('\n'), 'table');
      continue;
    }
    if (/^#{1,6}\s/.test(line)) {
      flushBlock(line, 'text');
      i += 1;
      continue;
    }
    const collected: string[] = [];
    while (i < lines.length) {
      const current = lines[i]!;
      const currentTrim = current.trimStart();
      if (
        current.trim() === '' ||
        /^#{1,6}\s/.test(current) ||
        /^(```|~~~)/.test(currentTrim) ||
        currentTrim.startsWith('|')
      ) {
        break;
      }
      collected.push(current);
      i += 1;
    }
    flushBlock(collected.join('\n'), 'text');
  }
  return tokens;
}

/** 把若干行按字节预算分组（每组行间用 \n 连接），单行超预算时硬切。 */
function packLines(lines: string[], budget: number): string[] {
  const out: string[] = [];
  let buf = '';
  let bufBytes = 0;
  for (const line of lines) {
    if (bytesOf(line) > budget) {
      if (buf) {
        out.push(buf);
        buf = '';
        bufBytes = 0;
      }
      for (const part of splitStringByBytes(line, budget)) out.push(part);
      continue;
    }
    const nextBytes = buf ? bufBytes + 1 + bytesOf(line) : bytesOf(line);
    if (buf && nextBytes > budget) {
      out.push(buf);
      buf = line;
      bufBytes = bytesOf(line);
    } else {
      buf = buf ? `${buf}\n${line}` : line;
      bufBytes = nextBytes;
    }
  }
  if (buf) out.push(buf);
  return out;
}

function splitTextBlock(raw: string, budget: number): Piece[] {
  const lines = raw.split('\n');
  const pieces: Piece[] = [];
  let buf = '';
  for (const line of lines) {
    if (bytesOf(line) > budget) {
      if (buf) {
        pieces.push({ text: buf, joiner: '\n' });
        buf = '';
      }
      const parts = splitStringByBytes(line, budget);
      parts.forEach((part, idx) => {
        pieces.push({ text: part, joiner: idx === 0 ? '\n' : '' });
      });
      continue;
    }
    const candidate = buf ? `${buf}\n${line}` : line;
    if (buf && bytesOf(candidate) > budget) {
      pieces.push({ text: buf, joiner: '\n' });
      buf = line;
    } else {
      buf = candidate;
    }
  }
  if (buf) pieces.push({ text: buf, joiner: '\n' });
  return pieces;
}

function splitCodeBlock(raw: string, budget: number): Piece[] {
  const lines = raw.split('\n');
  const opening = lines[0]!;
  const marker = opening.trimStart().slice(0, 3);
  let closing = marker;
  let contentEnd = lines.length;
  if (lines.length > 1 && lines[lines.length - 1]!.trimStart().startsWith(marker)) {
    closing = lines[lines.length - 1]!;
    contentEnd = lines.length - 1;
  }
  const contentLines = lines.slice(1, contentEnd);
  const overhead = bytesOf(`${opening}\n\n${closing}`);
  const contentBudget = budget - overhead;
  if (contentBudget < 64) {
    return splitStringByBytes(raw, budget).map((part, idx) => ({
      text: part,
      joiner: idx === 0 ? '\n' : '',
    }));
  }
  const groups = packLines(contentLines, contentBudget);
  return groups.map((group) => ({
    text: `${opening}\n${group}\n${closing}`,
    joiner: '\n',
  }));
}

function splitTableBlock(raw: string, budget: number): Piece[] {
  const lines = raw.split('\n');
  const isSeparator = (line: string): boolean => /^\s*\|?\s*:?-{3,}/.test(line);
  const hasHeaderSeparator = lines.length >= 2 && isSeparator(lines[1]!);
  const headerLines = hasHeaderSeparator ? lines.slice(0, 2) : lines.slice(0, 1);
  const rows = hasHeaderSeparator ? lines.slice(2) : lines.slice(1);
  const headerText = headerLines.join('\n');
  const rowBudget = budget - bytesOf(headerText) - 1;
  if (rows.length === 0 || rowBudget < 64) {
    return splitStringByBytes(raw, budget).map((part, idx) => ({
      text: part,
      joiner: idx === 0 ? '\n' : '',
    }));
  }
  const groups = packLines(rows, rowBudget);
  return groups.map((group) => ({
    text: `${headerText}\n${group}`,
    joiner: '\n',
  }));
}

function blockPieces(raw: string, kind: BlockKind | undefined, budget: number): Piece[] {
  if (bytesOf(raw) <= budget) return [{ text: raw, joiner: '\n' }];
  if (kind === 'code') return splitCodeBlock(raw, budget);
  if (kind === 'table') return splitTableBlock(raw, budget);
  return splitTextBlock(raw, budget);
}

/**
 * 按 markdown 结构边界切分文本：首段用 firstBudget，后续段用 nextBudget。
 * 切片按顺序拼接可还原原文（跨段丢弃的是页间空行分隔符）；
 * 代码块跨段时自动补围栏，表格跨段时重复表头。
 */
export function splitMarkdownChunks(
  text: string,
  firstBudget: number,
  nextBudget: number = firstBudget,
): string[] {
  if (text.length === 0) return [];
  const tokens = tokenizeMarkdown(text);
  const chunks: string[] = [];
  let current = '';
  let budget = Math.max(MIN_BUDGET_BYTES, firstBudget);
  let pendingSep = '';

  const flush = (): void => {
    if (current.length === 0) return;
    chunks.push(current);
    current = '';
    budget = Math.max(MIN_BUDGET_BYTES, nextBudget);
  };

  for (const token of tokens) {
    if (token.kind === 'sep') {
      pendingSep = token.raw;
      continue;
    }
    const sep = current ? pendingSep : '';
    const wholeBytes = bytesOf(current) + (current ? bytesOf(sep) : 0) + bytesOf(token.raw);
    if (wholeBytes <= budget) {
      current += sep + token.raw;
      pendingSep = '';
      continue;
    }

    // 整块放不下：先结束当前页（若有内容），再判断整块是否能放进新页。
    if (current) {
      flush();
      pendingSep = '';
    }
    if (bytesOf(token.raw) <= budget) {
      current = token.raw;
      continue;
    }

    const pieces = blockPieces(token.raw, token.blockKind, budget);
    let firstPiece = true;
    for (const piece of pieces) {
      if (bytesOf(piece.text) > budget) {
        // 理论上 pieces 已按预算切好；预算变小时再做一次兜底硬切。
        flush();
        const parts = splitStringByBytes(piece.text, budget);
        for (let idx = 0; idx < parts.length; idx += 1) {
          const part = parts[idx]!;
          if (current && bytesOf(current) + bytesOf(part) > budget) flush();
          current += part;
          if (idx < parts.length - 1) flush();
        }
        firstPiece = false;
        continue;
      }
      const joiner = current ? (firstPiece ? '' : piece.joiner) : '';
      if (current && bytesOf(current) + bytesOf(joiner) + bytesOf(piece.text) > budget) {
        flush();
        current = piece.text;
      } else {
        current += joiner + piece.text;
      }
      firstPiece = false;
    }
    pendingSep = '';
  }
  flush();
  return chunks.length > 0 ? chunks : splitStringByBytes(text, budget);
}

export interface ReplyPlan {
  /** 首条消息承载的内容（原文前缀，逐字一致）。 */
  primary: string;
  /** 续发消息（已带「（续 n/m）」前缀）；附件模式为空。 */
  continuations: string[];
  /** 超过续发上限时的完整内容附件。 */
  attachment?: { content: string; fileName: string };
  /** 附件模式下附在首条末尾的提示文案。 */
  primaryNotice?: string;
}

export interface PlanReplyOptions {
  primaryMaxBytes: number;
  continuationMaxBytes?: number;
  maxContinuations?: number;
  fileName?: string;
}

function replyAttachmentFileName(): string {
  const now = new Date();
  const pad = (n: number): string => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `reply-full-${stamp}.md`;
}

/**
 * 把完整回复规划成「首页 + 续发消息」，或「首页 + 附件」。
 * 首页始终是 fullText 的逐字前缀，调用方据此把渲染状态裁到首页。
 */
export function planReplyPages(fullText: string, options: PlanReplyOptions): ReplyPlan {
  const { primaryMaxBytes } = options;
  const continuationMaxBytes = Math.max(
    MIN_BUDGET_BYTES,
    options.continuationMaxBytes ?? MAX_CONTINUATION_BYTES,
  );
  const maxContinuations = options.maxContinuations ?? MAX_CONTINUATION_MESSAGES;

  if (bytesOf(fullText) <= primaryMaxBytes) {
    return { primary: fullText, continuations: [] };
  }

  const firstBudget = Math.max(MIN_BUDGET_BYTES, primaryMaxBytes - PRIMARY_NOTE_RESERVE_BYTES);
  const nextBudget = Math.max(
    MIN_BUDGET_BYTES,
    continuationMaxBytes - CONTINUATION_PREFIX_RESERVE_BYTES,
  );
  const chunks = splitMarkdownChunks(fullText, firstBudget, nextBudget);
  if (chunks.length <= 1) return { primary: fullText, continuations: [] };

  if (chunks.length - 1 <= maxContinuations) {
    const continuations = chunks.slice(1).map(
      (chunk, idx) => `**（续 ${idx + 2}/${chunks.length}）**\n\n${chunk}`,
    );
    return { primary: chunks[0]!, continuations };
  }

  return {
    primary: chunks[0]!,
    continuations: [],
    attachment: {
      content: fullText,
      fileName: options.fileName ?? replyAttachmentFileName(),
    },
    primaryNotice: ATTACHMENT_NOTE,
  };
}
