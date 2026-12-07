/**
 * 模型回复里的两类「非正文」约定，渲染层和运行判定层共用。
 */

/**
 * 进度提示（⏳ / 「还在跑」）留在正文开头会把会话列表的预览占住：
 * 结果出来后开头若还是「还在跑」，就分不清这一轮跑完没有。
 * 所以把这些段落抽出来，统一放到消息最上面的状态行。
 */
export const PROGRESS_PARAGRAPHS = new Set([
  '⏳',
  '（还在跑，这一步比较慢，不用重复发）',
  '（这一步在跑工具，需要点时间，稍等一下～结果我会接着发在这里）',
]);

/**
 * 模型自己附加在回复末尾的统计尾行（`ai-srm · 第 8 轮 · 模型 · 26% · 4m46s`）。
 *
 * 判据取行为特征而不是固定前缀：含「第 N 轮」或占比「N%」，或末尾是耗时「Ns / NmNs」。
 * 正文最后一行碰巧长得像统计行才会误判，代价是那一行变小字，不影响内容。
 */
export function splitStatsTail(content: string): { body: string; stats: string } {
  const text = String(content ?? '');
  const idx = text.lastIndexOf('\n');
  const body = idx >= 0 ? text.slice(0, idx) : '';
  const last = (idx >= 0 ? text.slice(idx + 1) : text).trim();
  const looksStats =
    last.length > 0 &&
    last.includes(' · ') &&
    (/第 \d+ 轮/.test(last) || /\d+%/.test(last) || /\d+(?:m\d+)?s$/.test(last));
  if (!looksStats) return { body: text, stats: '' };
  return { body, stats: last };
}

/**
 * 这轮回复有没有实质内容（能证明 agent 真的处理了用户消息）。
 *
 * 只有统计尾行 / 进度提示的回复是空壳：模型在处理「系统事件」而不是用户提问时
 * 会这么回。把它当正文，用户会收到一张「✅ 已完成」的卡片，以为任务处理完了。
 */
export function isSubstantiveReply(text: string): boolean {
  const { body } = splitStatsTail(String(text ?? ''));
  return body
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.trim())
    .some((paragraph) => paragraph.length > 0 && !PROGRESS_PARAGRAPHS.has(paragraph));
}
