import { PROGRESS_PARAGRAPHS } from '../core/reply-text';
import { maskEmails } from './mask-email';
import type { Block, RunState, ToolEntry } from './run-state';
import { toolHeaderText } from './tool-render';
import { MAX_TEXT_BYTES, planReplyPages } from './truncate';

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
export function renderTextFull(state: RunState): string {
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
  return maskEmails(parts.join('\n\n'));
}

/**
 * 单条消息视图：超长时只取首页（续发 / 附件由 sendReplyContinuations 统一发送）。
 * 完整内容用 `renderTextFull` 取。
 */
export function renderText(state: RunState): string {
  const full = renderTextFull(state);
  return planReplyPages(full, { primaryMaxBytes: MAX_TEXT_BYTES }).primary;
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
