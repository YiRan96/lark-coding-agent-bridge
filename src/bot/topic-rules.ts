import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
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

/** 每个「群 + 发送人」最近一次任务落在哪个会话。 */
interface TaskRoute {
  scope: string;
  since: number;
}

/**
 * 任务路线的有效期。
 *
 * 任务结束后**不能删**：追问要接回同一个 session，否则用户补一句「刚才那个再改一下」
 * 就会新开会话、把上下文全丢掉。12 小时足够覆盖一轮工作，又不会把昨天的话题续上。
 */
const TASK_ROUTE_TTL_MS = 12 * 60 * 60 * 1000;

function bridgeHome(): string {
  return process.env.LARK_CHANNEL_HOME ?? join(homedir(), '.lark-channel');
}

function routesFile(): string {
  return join(bridgeHome(), 'task-routes.json');
}

function routeKey(chatId: string, senderId: string): string {
  return `${chatId}:${senderId}`;
}

function loadRoutes(): Record<string, TaskRoute> {
  let raw: Record<string, TaskRoute>;
  try {
    raw = JSON.parse(readFileSync(routesFile(), 'utf8')) as Record<string, TaskRoute>;
  } catch {
    return {};
  }
  const now = Date.now();
  const out: Record<string, TaskRoute> = {};
  for (const [key, entry] of Object.entries(raw || {})) {
    if (!entry || typeof entry.scope !== 'string' || !Number.isFinite(entry.since)) continue;
    if (now - entry.since > TASK_ROUTE_TTL_MS) continue;
    out[key] = entry;
  }
  return out;
}

/**
 * 记住「这个人在这个群最近一次任务落在哪个会话」。
 *
 * 只在真正开新任务时写。之后的追问直接复用这个 scope，既保留上下文，
 * 又让不同人的任务各自独立、能并行。
 */
export function rememberTaskRoute(chatId: string, senderId: string, scope: string): void {
  if (!chatId || !senderId || !scope) return;
  const routes = loadRoutes();
  routes[routeKey(chatId, senderId)] = { scope, since: Date.now() };
  try {
    mkdirSync(bridgeHome(), { recursive: true });
    // 先写临时文件再改名：进程在写一半时退出，不会留下半截 JSON 把路线全丢掉
    const tmp = `${routesFile()}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(routes)}\n`, 'utf8');
    renameSync(tmp, routesFile());
  } catch {
    // 落盘失败时这一轮仍按算出的 scope 运行，只是下一条消息接不回来
  }
}

/** 这个人上一条任务所在的会话；没有或已过期返回 undefined。 */
export function taskScopeFor(chatId: string, senderId: string): string | undefined {
  return loadRoutes()[routeKey(chatId, senderId)]?.scope;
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

/** 明确表示「这是另一件事」，用来结束上一轮任务的续接。 */
const NEW_TASK_RE = /新任务|新需求|新问题|另一个问题|另一个任务|另一件事|换个话题/i;

export function isExplicitNewTask(text: string): boolean {
  return NEW_TASK_RE.test(text);
}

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
