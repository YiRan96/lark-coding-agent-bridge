import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * 「这条消息算不算一个任务，要不要开话题」的判定。
 *
 * 原来是读中控台的 workflows.json（关键词）和 tasks.json（活跃任务）。
 * 现在这两份都由 bridge 自己维护：
 *   - 关键词：内置 + 可选的 ~/.lark-channel/topics.json 覆盖（本地文件，不需要谁在跑）
 *   - 活跃任务：进程内记录，run 开始时标记、结束时清掉
 * 中控台只在它自己那侧另存一份，不再影响群里的判定。
 */

/** 内置任务词。前 13 个沿用中控台时代的词表，后面几个补常见说法。 */
const BUILTIN_WORDS = [
  '排查',
  '报错',
  '挂了',
  '构建失败',
  '发版失败',
  '异常',
  '超时',
  '白屏',
  '起不来',
  '没反应',
  '接口报错',
  '服务异常',
  '构建异常',
  '宕机',
  '报警',
  '崩溃',
  '打不开',
];

/** 运行中的任务：scope → 发起人与开始时间，只用于「追问留在话题里」。 */
const activeTasks = new Map<string, { senderId: string; since: number }>();

/** 超过这个时长的「活跃任务」当作过期，避免进程长跑后一直认为还有任务。 */
const ACTIVE_TASK_TTL_MS = 2 * 60 * 60 * 1000;

function bridgeHome(): string {
  return process.env.LARK_CHANNEL_HOME ?? join(homedir(), '.lark-channel');
}

/** 可在 ~/.lark-channel/topics.json 里写 { "words": ["..."] } 追加关键词。 */
export function topicWords(): string[] {
  const words = new Set(BUILTIN_WORDS);
  try {
    const raw = JSON.parse(readFileSync(join(bridgeHome(), 'topics.json'), 'utf8')) as {
      words?: unknown[];
    };
    for (const word of raw?.words ?? []) if (word) words.add(String(word));
  } catch {
    // 没有这个文件就只用内置词表
  }
  return [...words];
}

export function markTaskActive(scope: string, senderId: string): void {
  activeTasks.set(scope, { senderId, since: Date.now() });
}

export function markTaskDone(scope: string): void {
  activeTasks.delete(scope);
}

/** 同一个人在这个 scope 还有没结束的任务时，追问一律留在话题里。 */
export function hasActiveTask(scope: string, senderId: string): boolean {
  const entry = activeTasks.get(scope);
  if (!entry) return false;
  if (Date.now() - entry.since > ACTIVE_TASK_TTL_MS) {
    activeTasks.delete(scope);
    return false;
  }
  return entry.senderId === senderId;
}

/**
 * 纯问答（「这个接口怎么改」「群成员有哪些」）不开话题；任务特征命中才开。
 * 只在群顶层消息上用：私聊不开，已经在话题里的一律跟话题。
 */
export function isTaskTurn(text: string, scope: string, senderId: string): boolean {
  if (!text.trim()) return false;
  if (/新任务|新需求|新问题|另一个问题|另一个任务|另一件事|换个话题/i.test(text)) return true;
  if (
    /(?:查|排查|定位|修|修复|跟进|处理)[^。！？!?\n]{0,12}(?:bug|缺陷|故障)|(?:开发|实现|新增|加|做)[^。！？!?\n]{0,8}新功能|新功能(?:需求|开发)/i.test(
      text,
    )
  ) {
    return true;
  }
  if (topicWords().some((word) => word && text.includes(word))) return true;
  if (
    /(生产|线上|正式)[^，。]{0,8}(故障|宕机|报警|报错|异常|挂了|打不开|白屏|超时|崩溃|不可用)/.test(text) ||
    /宕机|报警|崩溃|白屏|打不开|无法使用/.test(text)
  ) {
    return true;
  }
  if (/发版|上线|发布|部署|回滚/.test(text) && !/记录|历史|情况|进度|日志|哪次/.test(text)) return true;
  if (/\b[A-Z][A-Z0-9]{1,9}(?:-\d{2,6})+\b/.test(text) || /#\d{2,6}\b/.test(text)) return true;
  return hasActiveTask(scope, senderId);
}
