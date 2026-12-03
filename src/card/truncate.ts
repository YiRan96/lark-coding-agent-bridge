/**
 * 飞书消息有硬大小上限（文本约 150KB，卡片约 30KB）。模型偶尔会输出很长的
 * 回复，超限时发送直接失败、用户什么都收不到。这里按 UTF-8 字节预算截断，
 * 并在末尾明确标注，避免「静默丢消息」。
 */
export const MAX_TEXT_BYTES = 24_000;
export const MAX_CARD_FINAL_BYTES = 16_000;
export const MAX_CARD_BLOCK_BYTES = 4_000;

const TRUNCATED_NOTE = '\n\n_…（回复过长，已截断）_';

export function truncateByBytes(
  text: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, truncated: false };
  const budget = maxBytes - Buffer.byteLength(TRUNCATED_NOTE, 'utf8');
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= budget) lo = mid;
    else hi = mid - 1;
  }
  return { text: text.slice(0, lo) + TRUNCATED_NOTE, truncated: true };
}
