import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * 「这条消息算不算一个任务，要不要开话题」的判定。
 *
 * 只影响**回复位置**（群顶层是否开新话题），不决定会话作用域——作用域见
 * `scope.ts`：普通群按人、话题群按话题、私聊按 chatId。这样追问续接不依赖
 * 任何可变状态，任务判定错了最多是话题开得不对，不会丢上下文。
 *
 * 关键词：内置 + 可选的 ~/.lark-channel/topics.json 覆盖（本地文件，不依赖中控台）。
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

/** 明确的「这是另一件事」说法，命中就当作任务。 */
const NEW_TASK_RE = /新任务|新需求|新问题|另一个问题|另一个任务|另一件事|换个话题/i;

/**
 * 纯问答（「这个接口怎么改」「群成员有哪些」）不开话题；任务特征命中才开。
 * 只在群顶层消息上用：私聊不开，已经在话题里的一律跟话题。
 */
export function isTaskTurn(text: string): boolean {
  if (!text.trim()) return false;

  // 长度兜底：几百字的消息几乎必然是任务（需求描述、报错粘贴、日志片段），
  // 而下面的关键词判据都要求特定搭配。实测踩过的漏判：
  // 「SCM 招标项目、立项和定标环节的审批事件开发…」几百字的需求描述，
  // 既不出现「新功能」，也没有编号/发版词，7 条关键词判据全部落空 → 没开话题 → 占满整群。
  // 判断「是不是任务」不该依赖措辞，长度是最客观的信号。
  if (text.trim().length >= 150) return true;

  if (NEW_TASK_RE.test(text)) return true;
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
  return false;
}
