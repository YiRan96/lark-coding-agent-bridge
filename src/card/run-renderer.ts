import { splitStatsTail } from '../core/reply-text';
import { deepMaskEmails } from './mask-email';
import type { Block, FooterStatus, RunState, ToolEntry } from './run-state';
import { toolBodyMd, toolHeaderText } from './tool-render';

const REASONING_MAX = 1500;
const COLLAPSE_TOOL_THRESHOLD = 3;
/** 排队超过这个时长才值得在标题里提一句；秒级抖动不用打扰。 */
const QUEUE_NOTE_THRESHOLD_MS = 3000;
/**
 * 折叠面板里每个工具保留的正文字数，以及最多保留几个工具的正文。
 *
 * 全量正文会把卡片顶过飞书单元素 30KB 限制（原来干脆全丢，只留工具名列表）。
 * 折中：最近 N 个工具各留一段截断正文，更早的只留标题行。20 次工具调用
 * 大约多 4-6KB，离限制还有富余，但足够看出「它到底改了什么 / 报了什么错」。
 */
const SUMMARY_BODY_MAX = 400;
const SUMMARY_BODY_KEEP = 10;

/**
 * 卡片标题。
 *
 * 排队时长只在「真的等了一会儿」时才写进标题：池被占满的那几秒用户是完全没有
 * 反馈的（表情早在收到消息时就加了，看不出是在跑还是在等），事后告诉他
 * 「刚才排了 12 秒」比什么都不说好。
 */
function cardHeaderTitle(state: RunState, queueWaitMs = 0): string {
  if (state.terminal === 'interrupted') return '⏹ 已中断';
  if (state.terminal === 'idle_timeout') return '⏱ 已超时';
  if (state.terminal === 'error') return '❌ 执行失败';
  if (state.terminal === 'done') return '✅ 已完成';
  const waited = Math.round(queueWaitMs / 1000);
  if (queueWaitMs >= QUEUE_NOTE_THRESHOLD_MS && waited > 0) {
    return `▶️ 正在执行（排队 ${waited}s 后开始）`;
  }
  return '▶️ 正在执行';
}

function cardHeaderTemplate(state: RunState): string {
  if (state.terminal === 'error') return 'red';
  if (state.terminal === 'interrupted' || state.terminal === 'idle_timeout') return 'grey';
  if (state.terminal === 'done') return 'green';
  return 'blue';
}

/**
 * 把正文最后一行的统计尾行拆出来（`仓库 · 第 N 轮 · 模型 · 92% · 15s`）。
 * 判据取行为特征而不是固定前缀：含「第 N 轮」或占比「N%」，或末尾是耗时「Ns / NmNs」。
 * 正文最后一行碰巧长得像统计行才会误判，代价是那一行变小字，不影响内容。
 */
export const splitStatsNote = splitStatsTail;

interface ToolGroup {
  kind: 'tools';
  tools: ToolEntry[];
}
interface TextGroup {
  kind: 'text';
  content: string;
}
type Group = ToolGroup | TextGroup;

export interface TodoProgress {
  done: number;
  total: number;
}

export interface RunCardRenderOptions {
  signCallback?: (action: string) => string;
  /** 发起这一轮的人；按钮回调靠它判断「谁能点终止」。 */
  senderId?: string;
  /** 在进程池里排队的时间（毫秒）。>= 3s 会在标题里说明「刚才在排队」。 */
  queueWaitMs?: number;
  /** 这一轮开始执行的时间戳。用来在进度行里显示「已跑多久」，让它看起来在动。 */
  startedAt?: number;
  /**
   * 最近一次 TodoWrite 的完成度。当前 Claude Code 工具集里通常没有
   * TodoWrite，拿不到时退回 `phase`。
   *
   * 必须在 `filterForPrefs` **之前**算好传进来：showToolCalls=false 时工具块
   * 会被整块过滤掉，渲染器就再也看不到那条 TodoWrite 了。
   */
  todo?: TodoProgress;
  /**
   * 当前在做什么的动作短语（`正在修改文件` 这类），由最近一次工具调用映射。
   *
   * 与 `todo` 一样必须在 `filterForPrefs` 之前算：工具块被过滤后这里就空了。
   */
  phase?: string;
  /**
   * 动作短语后面追加的对象（文件名）。只对文件类工具给值，命令类工具不展示参数。
   */
  detail?: string;
  /**
   * 本轮改动过的文件。
   *
   * 必须在 `filterForPrefs` **之前**算好传进来：showToolCalls=false 时工具块会被
   * 整个过滤掉，渲染器里就再也看不到它们是哪几个文件了。而「改了哪些文件」
   * 恰恰是不看工具过程的人唯一需要的信息。
   */
  changed?: { created: string[]; modified: string[] };
  /** 话题内自动 @ 的 open_id 列表（卡片用 `<at id=...>` 语法）。 */
  mentions?: string[];
}

/**
 * 不该出现在「本次改动」里的路径。
 *
 * agent 排查时常往 `.temp/` 写一次性脚本（`pw-check-263.mjs` 这种），提交前会删掉；
 * 把它们列进改动清单，会让「本次改动 3 个文件」看起来像改了业务代码——实际一行没动。
 *
 * 这里硬编码常见产物目录而不是去解析 .gitignore：解析要先定位项目根 + 支持 gitignore
 * 语法与多层嵌套规则，成本远高于收益。点开头目录里只放真正的工具产物，
 * 像 `.github/`、`.vscode/` 这类有意义的配置不在此列。
 */
const IGNORED_DIR_RE =
  /(?:^|\/)(?:\.temp|\.tmp|node_modules|dist|build|out|coverage|\.cache|\.next|\.nuxt|\.playwright-mcp|\.turbo|\.parcel-cache|__pycache__|\.pytest_cache|target|obj|\.git|\.idea|\.agent-autoloop)\//i;
const IGNORED_FILE_RE = /(?:^|\/)(?:\.DS_Store|Thumbs\.db)$|\.(?:log|tmp|lock|swp|bak)$/i;

/** 临时产物？按仓库内相对路径判断（磁盘前缀对规则没意义）。 */
export function isIgnoredPath(fullPath: string): boolean {
  const rel = repoRelative(fullPath);
  return IGNORED_DIR_RE.test(rel) || IGNORED_FILE_RE.test(rel);
}

/**
 * 工具名 → 用户能读懂的动作短语。
 *
 * 产品不需要知道调的是 Read 还是 Grep，但「正在读取代码」能解释为什么慢；
 * 未收录的工具返回 undefined，进度行退回「正在处理」，不硬凑。
 */
const TOOL_PHASES: Record<string, string> = {
  Read: '正在读取代码',
  Glob: '正在读取代码',
  Grep: '正在读取代码',
  ToolSearch: '正在查找工具',
  Edit: '正在修改文件',
  MultiEdit: '正在修改文件',
  Write: '正在修改文件',
  NotebookEdit: '正在修改文件',
  Bash: '正在运行命令',
  BashOutput: '正在运行命令',
  KillShell: '正在运行命令',
  Agent: '正在交给子代理',
  Workflow: '正在编排流程',
  Skill: '正在调用技能',
  TodoWrite: '正在整理任务',
  TaskCreate: '正在整理任务',
  TaskUpdate: '正在整理任务',
  WebFetch: '正在查阅资料',
  WebSearch: '正在查阅资料',
};

/** 最近一次工具调用对应的动作短语。 */
export function toolPhase(tools: ToolEntry[]): string | undefined {
  const tool = tools[tools.length - 1];
  return tool ? TOOL_PHASES[tool.name] : undefined;
}

/** 能安全展示操作对象的文件类工具。Bash 等命令类工具不展示参数（可能含凭据）。 */
const FILE_TOOLS = new Set(['Read', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit']);

/** 最近一次文件操作的文名（只取 basename，完整路径对进度行没意义）。 */
export function toolDetail(tools: ToolEntry[]): string | undefined {
  const tool = tools[tools.length - 1];
  if (!tool || !FILE_TOOLS.has(tool.name)) return undefined;
  const input = tool.input as { file_path?: unknown } | undefined;
  if (typeof input?.file_path !== 'string') return undefined;
  return input.file_path.split(/[\\/]/).pop() || undefined;
}

/**
 * 从最近一次 TodoWrite 取任务完成度。
 *
 * 步数只增不减、没有分母，用户无法据此判断还剩多少；todo 列表自带
 * 「已完成 / 总数」，是模型当前真实计划的完成度。TodoWrite 每次传完整
 * 列表，所以只认最后一条，不累加历史调用。
 */
export function todoProgress(tools: ToolEntry[]): TodoProgress | undefined {
  for (let i = tools.length - 1; i >= 0; i -= 1) {
    const tool = tools[i];
    if (!tool || tool.name !== 'TodoWrite') continue;
    const todos = (tool.input as { todos?: unknown } | undefined)?.todos;
    if (!Array.isArray(todos) || todos.length === 0) return undefined;
    const done = todos.filter(
      (t) => (t as { status?: unknown } | undefined)?.status === 'completed',
    ).length;
    return { done, total: todos.length };
  }
  return undefined;
}

/**
 * 从工具记录里提取改动过的文件（保留完整路径，显示时再缩写）。
 *
 * 「调用了什么工具」是过程，「改了哪些文件」是结果——产品/测试看到 Bash/9 次、
 * Grep/3 次没有任何信息量，但看到「改了 OverviewList.vue」就知道动的是哪个页面。
 * Write 算新建，Edit/NotebookEdit 算修改；同一个文件先 Write 后 Edit 的按修改算。
 */
export function changedFiles(tools: ToolEntry[]): { created: string[]; modified: string[] } {
  const created = new Set<string>();
  const modified = new Set<string>();
  for (const t of tools) {
    if (t.name !== 'Edit' && t.name !== 'MultiEdit' && t.name !== 'Write' && t.name !== 'NotebookEdit') continue;
    const input = t.input && typeof t.input === 'object' ? (t.input as Record<string, unknown>) : null;
    const raw =
      input && typeof input.file_path === 'string'
        ? input.file_path
        : input && typeof input.notebook_path === 'string'
          ? input.notebook_path
          : '';
    if (!raw) continue;
    const fp = raw.replace(/\\/g, '/');
    // 临时产物不算「改动」：用户关心的是项目代码被动过没有
    if (isIgnoredPath(fp)) continue;
    if (t.name === 'Write') created.add(fp);
    else modified.add(fp);
  }
  for (const f of modified) created.delete(f);
  return { created: [...created], modified: [...modified] };
}

/**
 * 显示用的文件路径：裁掉磁盘前缀，留**仓库内相对路径**。
 *
 * `E:/wwwroot/2026/ai-srm/Frontend/src/views/order/order-list.tsx` 里的
 * `E:/wwwroot/2026/ai-srm/` 是本地目录约定，对产品、对同事、甚至对另一个仓库都没意义。
 * 真正回答「动的是项目里的哪一块」的是 `Frontend/src/views/order/order-list.tsx`。
 *
 * 实测 2764 个文件：裁掉前缀后段数 p50=5、字符 p50=50，15 个文件也就 750 字符，
 * 卡片完全放得下。所以不做段数裁剪——裁短了反而丢掉「前端还是后端」这种关键信息。
 * 只在单行超 80 字符时折叠中间段（`Frontend/…/form/index.tsx`）。
 *
 * 只有跨项目改出同名相对路径（罕见）时，才退回完整路径区分。
 */
function repoRelative(p: string): string {
  const trimmed = p.replace(/^[A-Za-z]:\/+wwwroot\/+(?:20\d\d\/+)?[^/]+\/+/i, '');
  if (trimmed === p) return p; // 不在 E:/wwwroot 下（如 C:/Users/... 的工作区脚本）就原样保留
  return trimmed;
}

function clipPath(p: string, max = 80): string {
  if (p.length <= max) return p;
  const parts = p.split('/').filter(Boolean);
  if (parts.length <= 2) return p;
  return `${parts[0]}/…/${parts.slice(-2).join('/')}`;
}

/** 全部文件一次算好显示名，跨项目撞名的才退回完整路径。 */
export function displayPaths(fullPaths: string[]): Map<string, string> {
  const out = new Map<string, string>();
  const seen = new Set<string>();
  const dup = new Set<string>();

  for (const p of fullPaths) {
    const label = clipPath(repoRelative(p));
    if (seen.has(label)) dup.add(label);
    seen.add(label);
    out.set(p, label);
  }
  // 撞名只可能来自两个不同项目里同名的相对路径，用完整路径区分
  if (dup.size > 0) {
    for (const [p, label] of out) {
      if (dup.has(label)) out.set(p, clipPath(p, 120));
    }
  }
  return out;
}

/**
 * 「本次改动」摘要。
 *
 * 有改动就列文件；**没有改动就明确说没有**——产品最不确定、也最不敢问的
 * 就是「它到底动没动我的代码」，一句「本次没有改动文件（只在排查）」比沉默有用。
 */
export function changeSummary(
  changed: { created: string[]; modified: string[] } | undefined,
  terminal: RunState['terminal'],
): object | undefined {
  if (!changed) return undefined;
  const { created, modified } = changed;
  const total = created.length + modified.length;
  if (total === 0) {
    // 运行中还看不出结论，别急着断言「没改动」
    if (terminal === 'running') return undefined;
    // 只说「没有记录到」：清单来自工具调用，Bash / 子 agent 里的写入看不到，
    // 断言「没有改动」会把没观察到的事说成事实。
    return noteMd('_本次没有记录到文件改动（只在查询/排查）_');
  }

  // 全部文件一次算好显示名（仓库内相对路径）
  const label = displayPaths([...modified, ...created]);
  const shownModified = modified.slice(0, 15);
  const shownCreated = created.slice(0, 15);
  const lines = [`**本次改动 ${total} 个文件**`];
  for (const f of shownModified) lines.push(`- \`${label.get(f) || f}\``);
  // Write 也会覆盖已存在的文件，不能断言「新建」
  for (const f of shownCreated) lines.push(`- \`${label.get(f) || f}\`（写入）`);
  const hidden = total - shownModified.length - shownCreated.length;
  if (hidden > 0) lines.push(`- …另有 ${hidden} 个`);
  return markdown(lines.join('\n'));
}

/**
 * 从回复里抽一句「怎么验证」。
 *
 * 产品验收靠操作，不靠读代码。但模型常把验证路径埋在长回复中间，人要往回翻。
 * 这里把它提到卡片固定位置，翻不掉。
 *
 * 判据只有一条：**标签级**（`验证路径：` / `**怎么验证**` / `操作路径：`）。
 *
 * 试过宽松版本，两次都不行：
 *   v1「含验证字样 + 含箭头」→ 1148 个真实会话命中 82%，样本全是
 *      「技能 SKILL.md 改为单一 MCP 轨道」「| 推送 | c9d8711 → origin/master |」。
 *   v2「箭头 + 操作动词 + 排除表格」→ 命中降到 18%，样本仍是
 *      「子模块停在别的 commit → 提交历史里看不出改了什么」「key 为空但 possible_keys 有值 → 优化器认为走索引更贵」。
 * 结论：中文技术写作里箭头满地都是，靠箭头判断是不是操作路径**根本不成立**。
 *
 * 所以这里只认标签。为了让标签真的出现，`tools/lib/context-inject.mjs` 的同事档
 * 注入里规定了输出格式（回复末尾必须有一行 `验证路径：…`）——先规范输出再解析，
 * 比在自由文本里猜可靠得多。找不到就不显示，硬凑一条假的更糟。
 */
const VERIFY_LABEL =
  /(?:^|\n)\s*(?:[-*]\s*)?(?:\*\*)?(?:验证路径|验证方式|验证步骤|怎么验证|复验步骤|验收方式|操作路径|自测步骤)(?:\*\*)?\s*[：:]/;

export function verifyHint(state: RunState): object | undefined {
  if (state.terminal === 'running') return undefined;
  const texts = state.blocks.filter((b) => b.kind === 'text').map((b) => b.content);
  const text = state.finalText || texts.slice(-2).join('\n\n') || '';
  if (!text) return undefined;

  const m = VERIFY_LABEL.exec(text);
  if (!m) return undefined;

  const rest = text.slice(m.index + m[0].length);
  // 取到空行或下一个标签为止，最多 300 字
  const stop = rest.search(/\n\s*\n|\n\s*[-*]\s*(?:\*\*)?[^\n]{0,12}[：:]/);
  const body = (stop >= 0 ? rest.slice(0, stop) : rest).trim();
  if (body.length < 4) return undefined;
  return markdown(`**怎么验证**\n${body.slice(0, 300)}`);
}

export function renderCard(state: RunState, options: RunCardRenderOptions = {}): object {
  const elements: object[] = [];
  /** 统计尾行（`仓库 · 第 N 轮 · 模型 · 10% · 1m39s`）统一收集，最后再贴到卡片最末尾。 */
  const statsTail: string[] = [];

  // 运行中：进度与「终止」并排贴在最上面。卡片 header 本身放不了按钮，
  // 所以用一行 column_set：左列吃满宽度显示当前阶段，右列放按钮。
  if (state.terminal === 'running') {
    elements.push({
      tag: 'column_set',
      columns: [
        {
          tag: 'column',
          width: 'weighted',
          weight: 1,
          vertical_align: 'center',
          elements: [footerStatus(state, options.startedAt, options.todo, options.phase, options.detail)],
        },
        { tag: 'column', width: 'auto', vertical_align: 'center', elements: [stopButton(options)] },
      ],
    });
  }

  // 话题内自动 @ 当事人；放在卡片最前面，确保提醒生效
  if (options.mentions && options.mentions.length > 0) {
    elements.push(markdown(options.mentions.map((id) => `<at id=${id}></at>`).join(' ')));
  }

  // 思考过程面板已按需求下线：同事看的是结论，逐字滚动的思考会把正文挤下去。
  // 保留 reasoningPanel() 实现以便需要时恢复，但默认不进卡片。

  for (const group of groupBlocks(state.blocks)) {
    if (group.kind === 'text') {
      if (group.content.trim()) {
        // 统计尾行先攒着，最后统一放到卡片最末尾——夹在结论和改动清单中间很碍眼
        const split = splitStatsNote(group.content);
        if (split.body.trim()) elements.push(markdown(split.body));
        if (split.stats) statsTail.push(split.stats);
      }
    } else {
      elements.push(...renderToolGroup(group.tools, state.terminal !== 'running'));
    }
  }

  // 改动摘要：产品/测试唯一真正要看的「结果」。
  // 工具面板关掉（showToolCalls=false）时它依然在——changed 是在过滤前就取好的。
  const changed = changeSummary(options.changed, state.terminal);
  if (changed) elements.push(changed);

  // 注：不再单独渲染「怎么验证」块。注入已经要求模型把验证路径写成正文末尾的
  // 单独一行，再抽出来加标题就会和正文里那行重复（用户实测反馈）。
  // verifyHint() 保留实现，需要时改这里就能恢复。

  if (state.terminal === 'interrupted') {
    elements.push(noteMd('_⏹ 已被中断_'));
  } else if (state.terminal === 'idle_timeout') {
    const mins = state.idleTimeoutMinutes ?? 0;
    elements.push(noteMd(`_⏱ ${mins} 分钟无响应,已自动终止_`));
  } else if (state.terminal === 'error' && state.errorMsg) {
    elements.push(noteMd(`⚠️ agent 失败：${state.errorMsg}`));
  } else if (state.terminal === 'done' && elements.length === 0) {
    elements.push(noteMd('_（未返回内容）_'));
  }

  // 运行中的进度与终止按钮已经在卡片顶部，这里不再重复追加

  // 统计尾行放最末尾：模型名 / 轮次 / 耗时 / token 占比都是「事后参数」，
  // 夹在结论和改动清单中间会把要看的东西切开。
  for (const s of statsTail) elements.push(noteMd(`_${s}_`));

  // Mask raw emails across every text field so the Feishu tenant audit doesn't
  // reject the (streamed) card with a 400 EMAIL_ADDRESS — see mask-email.ts.
  return deepMaskEmails({
    schema: '2.0',
    config: {
      streaming_mode: state.terminal === 'running',
      summary: { content: summaryText(state) },
    },
    // 卡头用纯文本标题 + 模板色：飞书折叠后只剩这一行，状态一眼能看见
    header: {
      title: { tag: 'plain_text', content: cardHeaderTitle(state, options.queueWaitMs) },
      template: cardHeaderTemplate(state),
    },
    body: { elements },
  });
}

function* groupBlocks(blocks: Block[]): Generator<Group> {
  let toolBuf: ToolEntry[] = [];
  for (const b of blocks) {
    if (b.kind === 'tool') {
      toolBuf.push(b.tool);
    } else {
      if (toolBuf.length > 0) {
        yield { kind: 'tools', tools: toolBuf };
        toolBuf = [];
      }
      yield { kind: 'text', content: b.content };
    }
  }
  if (toolBuf.length > 0) yield { kind: 'tools', tools: toolBuf };
}

function renderToolGroup(tools: ToolEntry[], finalized: boolean): object[] {
  if (tools.length === 0) return [];
  if (tools.length < COLLAPSE_TOOL_THRESHOLD) {
    return tools.map((t) => toolPanel(t, false));
  }
  if (finalized) {
    return [collapsedToolSummary(tools, true)];
  }
  // Running: collapse prior tools, keep latest visible.
  const prior = tools.slice(0, -1);
  const latest = tools[tools.length - 1];
  const out: object[] = [];
  if (prior.length > 0) out.push(collapsedToolSummary(prior, false));
  if (latest) out.push(toolPanel(latest, true));
  return out;
}

function reasoningPanel(content: string, active: boolean): object {
  const title = active ? '🧠 **思考中**' : '🧠 **思考完成，点击查看**';
  return collapsiblePanel({
    title,
    expanded: active,
    border: 'grey',
    body: truncate(content, REASONING_MAX),
  });
}

function toolPanel(tool: ToolEntry, expanded: boolean): object {
  return collapsiblePanel({
    title: toolHeaderText(tool),
    expanded,
    border: tool.status === 'error' ? 'red' : 'grey',
    body: toolBodyMd(tool) || '_无输出_',
  });
}

/**
 * 把 N 次工具调用收进一个折叠面板。
 *
 * 原来的做法是「正文全丢，只留标题行」——因为全量正文能把序列化后的卡片顶过
 * 飞书单元素 30KB 限制，触发 400 把整个流打断。代价是用户想知道「它到底改了
 * 哪一行 / 报了什么错」时只能去翻 `/doctor`。
 *
 * 现在的折中：最近 10 个工具各带一段 400 字的截断正文，更早的仍只留标题行。
 * 展开一次能看到最近发生了什么，体积仍在安全区（20 次调用约 4-6KB）。
 */
function collapsedToolSummary(tools: ToolEntry[], finalized: boolean): object {
  const suffix = finalized ? '（已结束）' : '';
  // 标题里带文件数：产品扫一眼就知道这堆工具调用有没有实际产出，不用展开
  const { created, modified } = changedFiles(tools);
  const fileCount = created.length + modified.length;
  const fileNote = fileCount > 0 ? ` · 改了 ${fileCount} 个文件` : '';
  const title = `☕ **${tools.length} 个工具调用${fileNote}**${suffix}`;
  const detailed = tools.slice(-SUMMARY_BODY_KEEP);
  const older = tools.slice(0, Math.max(0, tools.length - SUMMARY_BODY_KEEP));

  const chunks: string[] = [];
  if (older.length > 0) {
    chunks.push(`**更早的 ${older.length} 次**\n${older.map((t) => `- ${toolHeaderText(t)}`).join('\n')}`);
  }
  for (const t of detailed) {
    const body = toolBodyMd(t) || '_无输出_';
    const clipped = body.length > SUMMARY_BODY_MAX ? `${body.slice(0, SUMMARY_BODY_MAX)}…` : body;
    chunks.push(`${toolHeaderText(t)}\n\n${clipped}`);
  }

  let content = chunks.join('\n\n---\n\n');
  // 兜底：极端情况下（超长命令 + 满额输出）仍然守住总长度
  if (content.length > SUMMARY_BODY_MAX * SUMMARY_BODY_KEEP * 1.2) {
    content = `${content.slice(0, SUMMARY_BODY_MAX * SUMMARY_BODY_KEEP)}…\n\n_（详情已截断，完整内容用 \`node tools/cli/session-digest.mjs\` 查看）_`;
  }

  return {
    tag: 'collapsible_panel',
    expanded: false,
    header: panelHeader(title),
    border: { color: 'blue', corner_radius: '5px' },
    vertical_spacing: '8px',
    padding: '8px 8px 8px 8px',
    elements: [{ tag: 'markdown', content, text_size: 'notation' }],
  };
}

interface PanelOpts {
  title: string;
  expanded: boolean;
  border: 'grey' | 'red' | 'blue';
  body: string;
}

function collapsiblePanel(opts: PanelOpts): object {
  return {
    tag: 'collapsible_panel',
    expanded: opts.expanded,
    header: panelHeader(opts.title),
    border: { color: opts.border, corner_radius: '5px' },
    vertical_spacing: '8px',
    padding: '8px 8px 8px 8px',
    elements: [{ tag: 'markdown', content: opts.body, text_size: 'notation' }],
  };
}

function panelHeader(titleMd: string): object {
  return {
    title: { tag: 'markdown', content: titleMd },
    vertical_align: 'center',
    icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' },
    icon_position: 'follow_text',
    icon_expanded_angle: -180,
  };
}

function markdown(content: string): object {
  return { tag: 'markdown', content };
}

function noteMd(content: string): object {
  return { tag: 'markdown', content, text_size: 'notation' };
}

function stopButton(options: RunCardRenderOptions): object {
  const value: Record<string, unknown> = { cmd: 'stop' };
  // 带上发起人：卡片在群里人人可见，别人点「终止」不该停掉发起人的任务
  if (options.senderId) value.by = options.senderId;
  if (options.signCallback) {
    value.__bridge_cb = true;
    value.bridge_token = options.signCallback('stop');
  }
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: '⏹ 终止' },
    type: 'danger',
    behaviors: [{ type: 'callback', value }],
  };
}

function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, '0')}`;
}

/**
 * 运行中的进度行。
 *
 * 原来只有「正在调用工具...」六个字，一个复杂问题跑 21 步、3 分钟，这行字
 * 从头到尾不变——用户看不出它是在干活还是卡死了，体感就是「怎么这么慢」。
 *
 * 现在给两个会跳动的信号：多久、在做什么。**不显示步数和工具名**：
 * 步数只增不减、没有分母，用户读不出进度，只能读出「怎么跑了这么多」；
 * 工具名对产品也没有意义，把最近一次工具映射成动作短语就够了。文件类工具
 * 附带文件名，让人知道它在动哪个文件；命令类工具不带参数（可能含凭据）。
 * 有 todo 完成度时优先显示 `3/7 项`（分母比短语更直接），没有则用短语。
 */
function footerStatus(
  state: RunState,
  startedAt?: number,
  todo?: TodoProgress,
  phase?: string,
  detail?: string,
): object {
  const status = state.footer ?? 'thinking';
  if (status === 'tool_running') {
    const bits: string[] = [];
    let head = '🧰 正在处理';
    if (todo) {
      bits.push(`${todo.done}/${todo.total} 项`);
    } else if (phase) {
      head = detail ? `🧰 ${phase} · ${detail}` : `🧰 ${phase}`;
    }
    if (startedAt) bits.push(`已 ${formatElapsed(Date.now() - startedAt)}`);
    return noteMd(`${head}${bits.length > 0 ? ` · ${bits.join(' · ')}` : '...'}`);
  }
  // 省略号表示「还在继续」，否则静态文案看起来像卡住了
  const text = status === 'thinking' ? '🧠 正在思考...' : '✍️ 正在输出...';
  return noteMd(text);
}

function summaryText(state: RunState): string {
  if (state.terminal === 'interrupted') return '已中断';
  if (state.terminal === 'idle_timeout') return '已超时';
  if (state.terminal === 'error') return '出错';
  if (state.terminal === 'done') return '已完成';
  if (state.footer === 'tool_running') return '正在调用工具';
  if (state.footer === 'streaming') return '正在输出';
  return '思考中';
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}
