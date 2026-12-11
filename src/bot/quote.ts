import type {
  ApiMessageItem,
  LarkChannel,
  NormalizedMessage,
  RawMessageEvent,
} from '@larksuite/channel';
import { normalize } from '@larksuite/channel';
import { log } from '../core/logger';
import { expandInteractiveCard } from './interactive-card';
import { HARD_TASK_RE } from './topic-rules';

export interface QuotedContext {
  messageId: string;
  senderId: string;
  senderName?: string;
  /** Human vs bot, derived from the Feishu `sender.sender_type`. Undefined when
   * the source item didn't carry it (single-quote fetch path). */
  senderType?: 'user' | 'bot';
  /** ISO timestamp of the quoted message's creation. Empty when SDK can't
   * resolve it from the fetched item. */
  createdAt: string;
  /** Normalized human-readable content. For text/post this is plain text;
   * for merge_forward the SDK expands the tree into `<forwarded_messages>...
   * </forwarded_messages>` (capped at 50 items by the SDK). */
  content: string;
  rawContentType: string;
  /** 这条消息所在的线程（`omt_...`）。引用链靠它找到「前因所在的那段讨论」。 */
  threadId?: string;
}

/**
 * Fetch and normalize the content of a message that the user is reply-quoting.
 *
 * Why this is non-trivial: `im.v1.message.get` returns a flat `ApiMessageItem`
 * list (parent + descendants for merge_forward), but the bot intake pipeline
 * deals in `NormalizedMessage`. We synthesize a `RawMessageEvent` from the
 * parent item and feed it through the SDK's `normalize` so merge_forward gets
 * the same `<forwarded_messages>` expansion path that live events do.
 *
 * `chatId` / `chatType` on the synthesized raw event don't have to be real —
 * normalize doesn't validate them, and downstream only uses the resulting
 * `content`. Same for mentions (we don't pass any).
 */
/**
 * Rewrite an interactive sub-message's body.content so the SDK's
 * `convertInteractive` → `walkCard` finds a text node and emits real card
 * content instead of the literal `[interactive card]` placeholder. We wrap
 * our expanded `<interactive_card>` block as a `plain_text` node — that's
 * one of the three tags walkCard treats as text-bearing
 * (plain_text / lark_md / markdown).
 *
 * This is the merge_forward fix: sub-messages bypass the parent-level
 * expansion because the SDK assembles `<forwarded_messages>` internally from
 * each sub's flattened form, so we have to inject expansion at the sub-fetch
 * layer.
 */
function preExpandInteractive(item: ApiMessageItem): ApiMessageItem {
  if (item.msg_type !== 'interactive') return item;
  const raw = item.body?.content;
  if (typeof raw !== 'string' || raw.length === 0) return item;
  const expanded = expandInteractiveCard('[interactive card]', raw);
  // expandInteractiveCard returns the placeholder unchanged when there's
  // nothing to expand — skip rewriting in that case to avoid double wrapping.
  if (expanded === '[interactive card]') return item;
  const wrapper = JSON.stringify({ tag: 'plain_text', content: expanded });
  return { ...item, body: { ...item.body, content: wrapper } };
}

export async function fetchQuotedContext(
  channel: LarkChannel,
  messageId: string,
): Promise<QuotedContext | undefined> {
  let items: ApiMessageItem[];
  try {
    // Ask for the original card JSON (incl. v2 user_dsl) instead of the
    // default v1-canonical fallback that strips it.
    items = await channel.fetchRawMessage(messageId, {
      cardContentType: 'user_card_content',
    });
  } catch (err) {
    log.warn('quote', 'fetch-failed', {
      messageId,
      err: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
  const parent = items[0];
  if (!parent || !parent.message_id) return undefined;

  // Reuse the already-fetched items when the SDK re-asks for sub-messages of
  // this same id (merge_forward case). For nested merge_forwards inside, fetch
  // fresh — and let a fetch failure throw so it surfaces as a fetch_failed
  // forward rather than a silently-empty one (see fetchSubTreeItems).
  const fetchSubMessages = async (mid: string): Promise<ApiMessageItem[]> => {
    if (mid === parent.message_id) return items.map(preExpandInteractive);
    const subItems = await fetchSubTreeItems(channel, mid);
    return subItems.map(preExpandInteractive);
  };

  return normalizeItemToQuoted(channel, parent, fetchSubMessages);
}

function mapSenderType(raw: unknown): 'user' | 'bot' | undefined {
  if (raw === 'user') return 'user';
  if (raw === 'app' || raw === 'bot') return 'bot';
  return undefined;
}

/**
 * Normalize a single fetched message item (from `im.v1.message.get` or
 * `im.v1.message.list`) into a {@link QuotedContext}. Shared by the reply-quote
 * path and the topic-context path. `fetchSubMessages` resolves merge_forward
 * children — callers decide whether to reuse an already-fetched batch or fetch
 * fresh.
 */
async function normalizeItemToQuoted(
  channel: LarkChannel,
  parent: ApiMessageItem,
  fetchSubMessages: (mid: string) => Promise<ApiMessageItem[]>,
): Promise<QuotedContext | undefined> {
  if (!parent.message_id) return undefined;
  const senderOpenId = parent.sender?.id;
  const fakeRaw: RawMessageEvent = {
    sender: { sender_id: { open_id: senderOpenId } },
    message: {
      message_id: parent.message_id,
      // chat_id / chat_type aren't actually used by normalize's converters,
      // but the field is required by the type. Empty strings are safe.
      chat_id: '',
      chat_type: 'group',
      message_type: parent.msg_type ?? 'text',
      content: parent.body?.content ?? '',
      create_time: parent.create_time !== undefined ? String(parent.create_time) : undefined,
      mentions: parent.mentions,
    },
  };

  const botIdentity = channel.botIdentity ?? { openId: '', name: '' };
  try {
    const normalized = await normalize(fakeRaw, {
      botIdentity,
      fetchSubMessages,
      // We want the raw content here, not the trimmed @bot mention form.
      stripBotMentions: false,
    });
    const createMs = parent.create_time
      ? Number.parseInt(String(parent.create_time), 10)
      : 0;
    return {
      messageId: parent.message_id,
      senderId: senderOpenId ?? '',
      senderName: normalized.senderName,
      senderType: mapSenderType(parent.sender?.sender_type),
      createdAt: Number.isFinite(createMs) && createMs > 0
        ? new Date(createMs).toISOString()
        : '',
      // For zero-text interactive cards the SDK gave us "[interactive card]"
      // — substitute the raw JSON so Claude can still see what was quoted.
      content: expandInteractiveCard(normalized.content, parent.body?.content),
      rawContentType: parent.msg_type ?? 'text',
      // ApiMessageItem 的类型省略了 thread_id，但 API 实际会返回。
      ...((parent as { thread_id?: string }).thread_id
        ? { threadId: (parent as { thread_id?: string }).thread_id }
        : {}),
    };
  } catch (err) {
    log.warn('quote', 'normalize-failed', {
      messageId: parent.message_id,
      err: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

/**
 * Fetch a Feishu topic's upstream messages (chronological) so the agent has the
 * conversation it's being pulled into. Feishu's `im.v1.message.list` with
 * `container_id_type=thread` returns every message in the topic — including the
 * root that may never have @-mentioned the bot. Used only on the bot's first
 * engagement in a topic (an already-engaged topic keeps its history in the
 * resumed session).
 *
 * `excludeIds` drops the triggering messages and any explicit reply-quotes so
 * they aren't duplicated. Capped at `maxMessages` (keeps the most recent when
 * the topic is longer). Returns `[]` on any error — context is best-effort.
 */
/**
 * 拉取群最近的消息（含每个顶层消息下的 `thread_replies`），按时间升序返回。
 *
 * 飞书的 chat 容器列表会带上线程回复，所以一次请求就能拿到群里顶层讨论和
 * 线程里的问答，不需要再按 thread 单独拉。返回原始 item，由调用方决定过滤规则。
 * 失败返回 `[]`：上下文是 best-effort，不能挡住 run。
 *
 * `anchorMs` 是时间窗口的锚点：取**触发消息的发送时间**而不是「现在」。
 * 消息可能排队（前面的长任务没跑完）或被用户隔了一阵才 @ 过来，用当前时间
 * 往前推会把真正的前因整段排除在外。
 */
async function listRecentChatItems(
  channel: LarkChannel,
  chatId: string,
  opts: {
    windowMs?: number;
    endMs?: number;
    excludeIds?: Set<string>;
    anchorMs?: number;
    pageSize?: number;
    /** 原始条目的翻页上限，防止没有时间窗时一直翻。 */
    maxItems?: number;
  },
): Promise<ApiMessageItem[]> {
  const cutoff = opts.windowMs
    ? (opts.anchorMs && Number.isFinite(opts.anchorMs) ? opts.anchorMs : Date.now()) -
      opts.windowMs
    : 0;
  const pageSize = Math.min(opts.pageSize ?? 50, 50);
  const maxItems = opts.maxItems ?? 200;
  const items: ApiMessageItem[] = [];
  let pageToken: string | undefined;
  try {
    do {
      const res = await channel.rawClient.im.v1.message.list({
        params: {
          container_id_type: 'chat',
          container_id: chatId,
          sort_type: 'ByCreateTimeDesc',
          page_size: pageSize,
          ...(opts.endMs && Number.isFinite(opts.endMs)
            ? { end_time: String(Math.floor(opts.endMs / 1000)) }
            : {}),
          ...(pageToken ? { page_token: pageToken } : {}),
        },
      });
      const data = (res as {
        data?: {
          items?: ApiMessageItem[];
          messages?: ApiMessageItem[];
          has_more?: boolean;
          page_token?: string;
        };
      }).data;
      items.push(...(data?.items ?? data?.messages ?? []));
      pageToken = data?.has_more ? data.page_token : undefined;
      // 按时间倒序翻页，最早一条已越过窗口就停；没时间窗时按条数封顶。
      const oldest = items.reduce((min, item) => {
        const created = Number(item.create_time);
        return Number.isFinite(created) ? Math.min(min, created) : min;
      }, Number.POSITIVE_INFINITY);
      if (cutoff && Number.isFinite(oldest) && oldest < cutoff) break;
    } while (pageToken && items.length < maxItems);
  } catch (err) {
    log.warn('topic', 'group-context-fetch-failed', {
      chatId,
      err: err instanceof Error ? err.message : String(err),
    });
    return [];
  }

  // 顶层消息与它的线程回复平铺到同一条时间线上。
  const flat: ApiMessageItem[] = [];
  for (const item of items) {
    flat.push(item);
    const replies = (item as { thread_replies?: ApiMessageItem[] }).thread_replies;
    if (replies && replies.length > 0) flat.push(...replies);
  }

  const exclude = opts.excludeIds ?? new Set<string>();
  const endMs = opts.endMs && Number.isFinite(opts.endMs) ? opts.endMs : 0;
  return flat
    .filter((m) => {
      if (!m.message_id || exclude.has(m.message_id)) return false;
      if ((m as { deleted?: boolean }).deleted) return false;
      const created = Number(m.create_time);
      if (endMs && Number.isFinite(created) && created > endMs) return false;
      if (!cutoff) return true;
      return Number.isFinite(created) && created >= cutoff;
    })
    .sort((a, b) => Number(a.create_time) - Number(b.create_time));
}

/**
 * 建话题回溯：话题首轮没有历史时，把群里和这次发起相关的对话补进来。
 *
 * 「群顶层一问一答 → 回复进话题 → 在话题里继续追问」这条链路里，话题是独立
 * 会话（scope=chatId:threadId），拿不到群顶层那段的 session 历史。
 *
 * 取法不是「只筛发起人」——那样会漏掉一问一答里对方的回答，而那往往才是
 * 真正前因。改成「对话邻域」：以发起人发言为锚，把它前后 N 条（含线程的
 * 直接回复）一并纳入，邻域外的闲聊仍被排除。`radius` 默认 2，可配。
 *
 * 时间只做防呆上限（调用方传 windowMs，如 24h），不做相关性判据；右边界
 * `anchorMs` 必须是触发消息的发送时间——消息排队或隔一阵才回复进话题时，
 * 用「现在」会把真正的前因整段落空。
 */
export async function fetchGroupContext(
  channel: LarkChannel,
  chatId: string,
  senderId: string,
  opts: {
    maxMessages: number;
    windowMs: number;
    anchorMs?: number;
    radius?: number;
    excludeIds?: Set<string>;
  },
): Promise<QuotedContext[]> {
  const radius = opts.radius ?? 2;
  const items = await listRecentChatItems(channel, chatId, {
    windowMs: opts.windowMs,
    anchorMs: opts.anchorMs,
    endMs: opts.anchorMs,
    excludeIds: opts.excludeIds,
    pageSize: 50,
    maxItems: 300,
  });

  // 时间线已按 create_time 升序、顶层消息与线程回复平铺。以发起人发言为锚
  // 标出需要保留的下标窗口，再把窗口内的其他人消息一起带上。
  const keep = new Set<number>();
  items.forEach((m, idx) => {
    if (m.sender?.id !== senderId) return;
    for (let i = Math.max(0, idx - radius); i <= Math.min(items.length - 1, idx + radius); i++) {
      keep.add(i);
    }
  });
  const relevant = [...keep]
    .sort((a, b) => a - b)
    .map((idx) => items[idx]!)
    .slice(-opts.maxMessages);

  log.info('topic', 'group-context-scan', {
    chatId,
    matched: relevant.length,
    windowMs: opts.windowMs,
    radius,
  });

  const out: QuotedContext[] = [];
  for (const item of relevant) {
    const quoted = await normalizeItemToQuoted(channel, item, async (mid) => {
      const source = mid === item.message_id ? [item] : await fetchSubTreeItems(channel, mid);
      return source.map(preExpandInteractive);
    });
    if (quoted) out.push(quoted);
  }
  return out;
}

/**
 * 普通群的兜底上下文：取**触发消息之前**最近的 N 条群消息（含 thread_replies）。
 *
 * 不用时间窗判断「相关性」——时间近不等于同一话题，消息还可能排队或隔很久才
 * 被 @，时间窗换多大都会误伤。范围改成「条数」，右边界是触发消息本身，
 * 所以无论延迟多久，前因都在窗口里。
 *
 * `excludeSenderId` 用来把「这个人自己刚说的话」挡掉——它们已经在这个人的
 * session 里，重复注入只会浪费 prompt 预算。
 */
export async function fetchChatContext(
  channel: LarkChannel,
  chatId: string,
  opts: {
    maxMessages: number;
    /** 右边界：触发消息的发送时间（毫秒）。缺省用当前时间。 */
    anchorMs?: number;
    excludeIds?: Set<string>;
    excludeSenderId?: string;
  },
): Promise<QuotedContext[]> {
  const items = (
    await listRecentChatItems(channel, chatId, {
      endMs: opts.anchorMs,
      ...(opts.excludeIds ? { excludeIds: opts.excludeIds } : {}),
      maxItems: Math.max(opts.maxMessages * 4, 50),
    })
  )
    .filter((m) => !opts.excludeSenderId || m.sender?.id !== opts.excludeSenderId)
    .slice(-opts.maxMessages);

  const out: QuotedContext[] = [];
  for (const item of items) {
    const quoted = await normalizeItemToQuoted(channel, item, async (mid) => {
      const source = mid === item.message_id ? [item] : await fetchSubTreeItems(channel, mid);
      return source.map(preExpandInteractive);
    });
    if (quoted && quoted.content.trim()) out.push(quoted);
  }
  return out;
}

export async function fetchTopicContext(
  channel: LarkChannel,
  threadId: string,
  opts: { maxMessages: number; excludeIds?: Set<string> },
): Promise<QuotedContext[]> {
  const collected: ApiMessageItem[] = [];
  let pageToken: string | undefined;
  try {
    do {
      const res = await channel.rawClient.im.v1.message.list({
        params: {
          container_id_type: 'thread',
          container_id: threadId,
          sort_type: 'ByCreateTimeAsc',
          page_size: 50,
          ...(pageToken ? { page_token: pageToken } : {}),
        },
      });
      const data = (res as {
        data?: { items?: ApiMessageItem[]; messages?: ApiMessageItem[]; has_more?: boolean; page_token?: string };
      }).data;
      const items = data?.items ?? data?.messages ?? [];
      collected.push(...items);
      pageToken = data?.has_more ? data.page_token : undefined;
    } while (pageToken && collected.length < opts.maxMessages * 4);
  } catch (err) {
    log.warn('topic', 'context-fetch-failed', {
      threadId,
      err: err instanceof Error ? err.message : String(err),
    });
    return [];
  }

  const exclude = opts.excludeIds ?? new Set<string>();
  const relevant = collected
    .filter(
      (m) => m.message_id && !exclude.has(m.message_id) && !(m as { deleted?: boolean }).deleted,
    )
    .slice(-opts.maxMessages);

  const out: QuotedContext[] = [];
  for (const item of relevant) {
    const fetchSubMessages = async (mid: string): Promise<ApiMessageItem[]> => {
      const source = mid === item.message_id ? [item] : await fetchSubTreeItems(channel, mid);
      return source.map(preExpandInteractive);
    };
    const quoted = await normalizeItemToQuoted(channel, item, fetchSubMessages);
    if (quoted) out.push(quoted);
  }
  return out;
}

/**
 * Fetch a nested sub-message's items for merge_forward expansion. Unlike a
 * best-effort context fetch, this RE-THROWS on failure: the SDK's
 * convertMergeForward turns a throw into the `<forwarded_messages
 * status="fetch_failed"/>` sentinel, so a transient fetch failure surfaces as
 * fetch_failed instead of being silently flattened to an empty forward — the
 * same distinction @larksuite/channel makes on the live-event path. Passed into
 * `normalize` as `fetchSubMessages`.
 */
async function fetchSubTreeItems(
  channel: LarkChannel,
  messageId: string,
): Promise<ApiMessageItem[]> {
  try {
    return await channel.fetchRawMessage(messageId, { cardContentType: 'user_card_content' });
  } catch (err) {
    log.warn('quote', 'sub-fetch-failed', {
      messageId,
      err: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

/**
 * Render one or more quoted contexts as an XML block intended to sit at the
 * top of the prompt body (after `<bridge_context>`, before the user's actual
 * question). Returns empty string when there are no quotes — keeps callers
 * concatenating without conditional checks.
 */
export function renderQuotedBlock(quotes: QuotedContext[]): string {
  if (quotes.length === 0) return '';
  const parts = quotes.map((q) => {
    const attrs = [
      `id="${q.messageId}"`,
      q.senderId ? `sender_id="${q.senderId}"` : '',
      q.senderName ? `sender_name="${q.senderName}"` : '',
      q.createdAt ? `created_at="${q.createdAt}"` : '',
      `type="${q.rawContentType}"`,
    ]
      .filter(Boolean)
      .join(' ');
    return `<quoted_message ${attrs}>\n${q.content}\n</quoted_message>`;
  });
  return parts.join('\n');
}

/**
 * 话题内消息缓存。开了「获取群组中所有消息」(im:message.group_msg) 之后，
 * 话题里没 @ bot 的消息也会以事件到达——这些正是 agent 被拉进话题时最需要的上下文，
 * 但它们不会触发 run。按 scope 在内存里攒一份，等新 session 建起来时注入。
 *
 * 纯内存不落盘：bridge 重启后缓存为空，调用方回落到 fetchTopicContext 的 API 拉取。
 */
const TOPIC_BUFFER_MAX = 100;
/** 缓存桶数量上限：超过时按最后活跃时间淘汰最旧的桶。 */
const TOPIC_BUFFER_MAX_SCOPES = 200;
/** 话题超过这个时间没有新消息就不再保留历史（内容仍可由 API 回拉）。 */
const TOPIC_BUFFER_TTL_MS = 6 * 60 * 60_000;
const TOPIC_CONTEXT_MAX = 40;
/** 注入话题上下文的字符预算。条数之外再设一道字数上限，避免几条长消息把 prompt 撑爆。 */
const TOPIC_CONTEXT_MAX_CHARS = 12_000;

interface TopicBufferBucket {
  items: QuotedContext[];
  updatedAt: number;
}

const topicBufferByScope = new Map<string, TopicBufferBucket>();

/**
 * 清掉长期没有新消息的话题桶，并把桶总数收敛到上限。
 * 话题只增不减时（长跑进程里一个群几十个没人 @ 的线程），缓存会一直涨。
 */
export function sweepTopicBuffer(now = Date.now()): void {
  for (const [scope, bucket] of topicBufferByScope) {
    if (now - bucket.updatedAt > TOPIC_BUFFER_TTL_MS) topicBufferByScope.delete(scope);
  }
  if (topicBufferByScope.size <= TOPIC_BUFFER_MAX_SCOPES) return;
  const oldest = [...topicBufferByScope.entries()].sort(
    (a, b) => a[1].updatedAt - b[1].updatedAt,
  );
  const excess = topicBufferByScope.size - TOPIC_BUFFER_MAX_SCOPES;
  for (const [scope] of oldest.slice(0, excess)) topicBufferByScope.delete(scope);
}

export function recordTopicBuffer(scope: string, msg: NormalizedMessage, botOpenId?: string): void {
  if (botOpenId && msg.senderId === botOpenId) return;
  if (!msg.content || !msg.content.trim()) return;
  const now = Date.now();
  sweepTopicBuffer(now);
  let bucket = topicBufferByScope.get(scope);
  if (!bucket) {
    bucket = { items: [], updatedAt: now };
    topicBufferByScope.set(scope, bucket);
  } else {
    bucket.updatedAt = now;
  }
  if (bucket.items.some((item) => item.messageId === msg.messageId)) return;
  bucket.items.push({
    messageId: msg.messageId,
    senderId: msg.senderId,
    ...(msg.senderName ? { senderName: msg.senderName } : {}),
    createdAt:
      Number.isFinite(msg.createTime) && msg.createTime > 0
        ? new Date(msg.createTime).toISOString()
        : '',
    rawContentType: msg.rawContentType,
    content: msg.content,
  });
  if (bucket.items.length > TOPIC_BUFFER_MAX) {
    bucket.items.splice(0, bucket.items.length - TOPIC_BUFFER_MAX);
  }
}

/**
 * 读取话题缓存，但不消费。缓存里是「机器人被拉进话题前」那段没有 @bot 的历史，
 * 只有新会话首轮才注入；是否真的用掉，要等这一轮 run 确认开始执行后由
 * `commitTopicBuffer` 决定。读取与消费分开，是为了让 run 被拒绝、打断、回执
 * 抢占或进程崩溃时，下一轮重试还能拿到同一段历史——否则一次瞬时的审批拒绝
 * 或重启就会永久丢掉话题前因，而 agent 那时根本没见过这段内容。
 */
export function peekTopicBuffer(scope: string, excludeIds: Set<string>): QuotedContext[] {
  const bucket = topicBufferByScope.get(scope);
  if (!bucket || bucket.items.length === 0) return [];
  return limitContextChars(
    bucket.items.filter((item) => !excludeIds.has(item.messageId)).slice(-TOPIC_CONTEXT_MAX),
  );
}

/**
 * 按已注入的 messageId 消费话题缓存。只删真正进了 prompt 的条目：run 执行期间
 * 新到达的话题消息会继续 recordTopicBuffer 进来，它们属于下一轮，不能在这里
 * 一起清掉。全部消费完就释放整个 scope 的桶。
 */
export function commitTopicBuffer(scope: string, consumedIds: string[]): void {
  const bucket = topicBufferByScope.get(scope);
  if (!bucket || bucket.items.length === 0 || consumedIds.length === 0) return;
  const consumed = new Set(consumedIds);
  bucket.items = bucket.items.filter((item) => !consumed.has(item.messageId));
  if (bucket.items.length === 0) topicBufferByScope.delete(scope);
}

/** 仅供测试 teardown 清理模块级缓存，避免用例间 scope 复用导致上下文串味。 */
export function clearTopicBufferForTest(): void {
  topicBufferByScope.clear();
}

/**
 * 按字符预算保留最近的条目。单条自身超过预算时仍然保留，
 * 否则一条长消息就能把整段上下文挤空。
 */
export function limitContextChars(
  items: QuotedContext[],
  maxChars = TOPIC_CONTEXT_MAX_CHARS,
): QuotedContext[] {
  if (items.length === 0) return items;
  const kept: QuotedContext[] = [];
  let used = 0;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]!;
    const len = item.content.length;
    if (kept.length > 0 && used + len > maxChars) break;
    kept.push(item);
    used += len;
  }
  return kept.reverse();
}

/**
 * 超长内容保留头尾：开头通常是结论/背景，结尾是问题或最新进展。中间省略，
 * 而不是直接砍掉尾巴——直接截断会丢掉用户真正在问的那句。
 */
export function clipQuotedContent(content: string, maxChars: number): string {
  if (content.length <= maxChars) return content;
  const head = Math.floor(maxChars * 0.6);
  const tail = maxChars - head;
  const omitted = content.length - maxChars;
  return `${content.slice(0, head)}\n…（中间省略 ${omitted} 字）…\n${content.slice(-tail)}`;
}

export interface QuotedContextFitOptions {
  /** 单条引用最多注入的字符数。 */
  messageMaxChars?: number;
  /** 一轮里所有引用的总字符预算。 */
  totalMaxChars?: number;
}

/**
 * 引用消息注入前的预算控制。merge_forward 的子树可以到几万字，长文粘贴同理；
 * 原样注入会让引用盖过本轮真正说的话。超出总预算的后续引用直接省略。
 */
export function fitQuotedContexts(
  quotes: QuotedContext[],
  opts: QuotedContextFitOptions = {},
): QuotedContext[] {
  const messageMaxChars = opts.messageMaxChars ?? 4_000;
  const totalMaxChars = opts.totalMaxChars ?? 12_000;
  const out: QuotedContext[] = [];
  let used = 0;
  for (const q of quotes) {
    const remaining = totalMaxChars - used;
    if (remaining <= 0) break;
    // 整条放不进剩余预算时直接停：截一半的引用比没有更费解。第一条例外——
    // 它是本轮唯一的指向，按总预算截断保留头尾。
    if (out.length > 0 && q.content.length > remaining) break;
    const content = clipQuotedContent(q.content, Math.min(messageMaxChars, remaining));
    out.push({ ...q, content });
    used += content.length;
  }
  return out;
}

export interface TopicContextFitOptions {
  /** 总是保留的最近消息条数（全文，按单条上限截断）。 */
  recent?: number;
  /** 额外保留的锚点消息条数（带单号/链接/路径/代码块的旧消息）。 */
  extraAnchors?: number;
  recentMaxChars?: number;
  anchorMaxChars?: number;
}

/**
 * 首轮话题上下文注入前做一次「锚点优先」裁剪。
 *
 * 原始取法只有条数与总字符两道限制，按时间截断会把话题早期的关键需求挤掉，
 * 而大量寒暄和「收到」又同样占预算。这里改成：
 *   - 最近 N 条一定保留（当前讨论的直接前因）；
 *   - 更早的消息里，带单号、链接、本地路径、代码块的保留（任务锚点）；
 *   - 其余丢弃，单条再按字符上限截断。
 * 输出保持原时间顺序，调用方仍可安全地按 messageId 消费缓存。
 */
export function fitTopicContext(
  items: QuotedContext[],
  opts: TopicContextFitOptions = {},
): QuotedContext[] {
  if (items.length === 0) return items;
  const recent = opts.recent ?? 12;
  const extraAnchors = opts.extraAnchors ?? 8;
  const recentMaxChars = opts.recentMaxChars ?? 600;
  const anchorMaxChars = opts.anchorMaxChars ?? 800;

  const anchorIdx = new Set<number>();
  let anchors = 0;
  for (let i = items.length - 1; i >= 0 && anchors < extraAnchors; i -= 1) {
    if (!HARD_TASK_RE.test(items[i]!.content)) continue;
    anchorIdx.add(i);
    anchors += 1;
  }

  const out: QuotedContext[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const isRecent = items.length - i <= recent;
    const isAnchor = anchorIdx.has(i);
    if (!isRecent && !isAnchor) continue;
    out.push({
      ...item,
      content: clipQuotedContent(item.content, isAnchor ? anchorMaxChars : recentMaxChars),
    });
  }
  return out;
}
