import { maskEmails } from './mask-email';
import type { Block, RunState, ToolEntry } from './run-state';
import { toolHeaderText } from './tool-render';
import { MAX_TEXT_BYTES, truncateByBytes } from './truncate';

/**
 * 进度提示（⏳ / 「还在跑」）留在正文开头会把会话列表的预览占住：
 * 结果出来后开头若还是「还在跑」，就分不清这一轮跑完没有。
 * 所以把这些段落抽出来，统一放到消息最上面的状态行。
 */
const PROGRESS_PARAGRAPHS = new Set([
  '⏳',
  '（还在跑，这一步比较慢，不用重复发）',
  '（这一步在跑工具，需要点时间，稍等一下～结果我会接着发在这里）',
]);

function splitProgressText(content: string): { text: string; progress: string[] } {
  const kept: string[] = [];
  const progress: string[] = [];
  for (const paragraph of String(content).split(/\n{2,}/)) {
    const trimmed = paragraph.trim();
    if (!trimmed) continue;
    if (PROGRESS_PARAGRAPHS.has(trimmed)) progress.push(trimmed);
    else kept.push(paragraph.replace(/\s+$/, ''));
  }
  return { text: kept.join('\n\n'), progress };
}

function progressStatusLine(progress: string[], terminal: RunState['terminal']): string {
  if (terminal === 'done') return '_✅ 已完成_';
  const detail = progress
    .filter((item) => item !== '⏳')
    .map((item) => item.replace(/^（|）$/g, ''))
    .join(' ');
  return detail ? `_⏳ ${detail}_` : '_⏳ 处理中…_';
}

/**
 * Render `RunState` as plain markdown text — used in `messageReply: 'text'`
 * mode where we stream a markdown message instead of a card.
 *
 * Differences vs `renderCard`:
 *   - No collapsible panels, no buttons (markdown messages have neither)
 *   - Tool calls collapse to a single short line each (no body)
 *   - No reasoning / thinking output (no place to fold it; would be noise)
 *   - Footer is appended inline at the bottom while running
 */
export function renderText(state: RunState): string {
  const parts: string[] = [];
  const progress: string[] = [];

  for (const block of state.blocks) {
    if (block.kind === 'text') {
      const split = splitProgressText(block.content);
      progress.push(...split.progress);
      if (split.text) parts.push(split.text);
      continue;
    }
    const piece = renderBlock(block);
    if (piece) parts.push(piece);
  }

  const finishedNormally =
    state.terminal !== 'interrupted' && state.terminal !== 'idle_timeout' && state.terminal !== 'error';
  // 正文为空时不单独留「✅ 已完成」状态行：整条消息交给 recallIfEmptyStreamedReply 召回，
  // 否则群里会留下一条只有状态、正文在别处的空壳。
  if (parts.length > 0 && progress.length > 0 && finishedNormally) {
    parts.unshift(progressStatusLine(progress, state.terminal));
  }

  if (state.terminal === 'interrupted') {
    parts.push('_⏹ 已被中断_');
  } else if (state.terminal === 'idle_timeout') {
    const mins = state.idleTimeoutMinutes ?? 0;
    parts.push(`_⏱ ${mins} 分钟无响应,已自动终止_`);
  } else if (state.terminal === 'error' && state.errorMsg) {
    parts.push(`⚠️ agent 失败:${state.errorMsg}`);
  } else if (state.terminal === 'running' && state.footer) {
    parts.push(footerLine(state.footer));
  }

  // Strip raw emails so the Feishu tenant audit doesn't reject the message
  // (see mask-email.ts). Never removes content, so emptiness checks upstream
  // still behave.
  // 超长回复按字节预算截断：飞书对单条消息有硬上限，超限会直接发送失败。
  return truncateByBytes(maskEmails(parts.join('\n\n')), MAX_TEXT_BYTES).text;
}

function renderBlock(block: Block): string {
  if (block.kind === 'text') {
    return block.content.trim();
  }
  return toolLine(block.tool);
}

/**
 * One-line summary for a tool call:
 *   `> ⏳ **Bash** — git status`
 *   `> ✅ **Read** — ~/code/foo.ts`
 * Reuses `toolHeaderText` so the format matches the card mode header.
 */
function toolLine(tool: ToolEntry): string {
  return `> ${toolHeaderText(tool)}`;
}

function footerLine(status: 'thinking' | 'tool_running' | 'streaming'): string {
  if (status === 'thinking') return '_🧠 正在思考…_';
  if (status === 'tool_running') return '_🧰 正在调用工具…_';
  return '_✍️ 正在输出…_';
}
