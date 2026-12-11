import type { CardActionEvent, LarkChannel, NormalizedMessage } from '@larksuite/channel';
import type { AgentAdapter } from '../agent/types';
import type { ActiveRuns } from '../bot/active-runs';
import type { ChatModeCache } from '../bot/chat-mode-cache';
import type { PendingQueue } from '../bot/pending-queue';
import type { ProcessPool } from '../bot/process-pool';
import type { CallbackAuth } from './callback-auth';
import { runCommandHandler, type CommandContext, type Controls } from '../commands';
import { log } from '../core/logger';
import { canRunAdminCommand, canUseDm, canUseGroup } from '../policy/access';
import type { RunExecutor } from '../runtime/run-executor';
import type { SessionCatalog } from '../session/catalog';
import type { SessionStore } from '../session/store';
import type { WorkspaceStore } from '../workspace/store';
import { commandSessionCatalogIdentity } from '../bot/session-catalog-identity';
import { lookupMessageThreadId } from '../bot/thread-id';
import { handleApprovalClick, type ApprovalChannel } from './approval';
import { forwardConsoleCard } from './console-card';

/** Marker key on a button's value object that flags the cardAction as
 * a callback that should be forwarded back to the agent instead
 * of dispatched to a built-in command handler. The double-underscore
 * sigils make it virtually impossible to collide with normal payload
 * fields the agent might set.
 */
const BRIDGE_CALLBACK_MARKER = '__bridge_cb';
const LEGACY_CLAUDE_CALLBACK_MARKER = '__claude_cb';

export interface CardDispatchDeps {
  channel: LarkChannel;
  evt: CardActionEvent;
  sessions: SessionStore;
  sessionCatalog?: SessionCatalog;
  workspaces: WorkspaceStore;
  activeRuns: ActiveRuns;
  agent: AgentAdapter;
  processPool?: ProcessPool;
  runExecutor?: RunExecutor;
  controls: Controls;
  pending: PendingQueue;
  chatModeCache: ChatModeCache;
  callbackAuth?: CallbackAuth;
  callbackPolicyFingerprint?: string;
  callbackPolicyFingerprintForScope?: (scope: string) => string | undefined;
}

export async function handleCardAction(deps: CardDispatchDeps): Promise<void> {
  // 中台卡片先转发：ask 的文字表单提交没有 action.value，必须赶在下面 `!value` 早退之前。
  // approval 卡与 bridge 自己的回调都不带中台的 card 字段，会被它自己排除掉。
  if (await forwardConsoleCard(deps.evt)) return;

  const value = deps.evt.action.value;
  if (!value || typeof value !== 'object') return;
  const payload = value as Record<string, unknown>;

  const operatorId = deps.evt.operator.openId;
  const chatId = deps.evt.chatId;

  // 本地审批卡优先：审批人是 bot 主人，往往不在 profile 的 allowedUsers 里，
  // 所以必须排在 access 检查之前，否则本人点「批准」会被静默吞掉。
  const approval = await handleApprovalClick({
    channel: deps.channel as unknown as ApprovalChannel,
    value: payload,
    operatorId,
  });
  if (approval !== false) return;

  // CardKit 2.0 form submits drop user-input values from action.value; they
  // arrive on raw.action.form_value. The SDK forwards the raw event when
  // includeRawEvent: true is set on the channel options.
  const raw = (deps.evt as CardActionEvent & { raw?: unknown }).raw as
    | { action?: { form_value?: Record<string, unknown> } }
    | undefined;
  const formValue = raw?.action?.form_value;

  // Resolve the click's session scope. For topic groups we need to know
  // the message's thread_id so the action targets the right topic's
  // session — look up the carrier message (the card lives on it) once.
  // Done before the access check so we know the chat mode (p2p vs group)
  // and can skip the chat allowlist for DMs.
  const resolved = await resolveScope(deps);
  const { threadId, mode } = resolved;
  const scope = resolveActiveScope(deps, payload, resolved.scope);

  const accessDecision =
    mode === 'p2p'
      ? canUseDm(deps.controls.profileConfig, deps.controls, operatorId)
      : canUseGroup(deps.controls.profileConfig, deps.controls, chatId, operatorId);
  if (!accessDecision.ok) {
    log.info('cardAction', 'skip-not-allowed-user', {
      operator: operatorId.slice(-6),
      reason: accessDecision.reason,
    });
    return;
  }

  if (LEGACY_CLAUDE_CALLBACK_MARKER in payload) {
    log.info('cardAction', 'skip-legacy-callback-marker', { scope });
    return;
  }

  const cmd = typeof payload.cmd === 'string' ? payload.cmd : '';
  if (cmd) {
    // 「终止」只认发起人：卡片在群里人人可见，别人点一下就能停掉别人的任务。
    // owner 与管理员仍可终止他人发起的任务。旧卡片没有 by 字段，按放行处理。
    //
    // 操作者判定必须排在 token 校验之前：token 里的 o 是**发起人**，
    // owner/管理员点的却是别人的卡片，先校验 o 会把这类合法点击判成
    // context-mismatch，表现为「点了终止没反应」。
    const operatorIsAdmin = canRunAdminCommand(
      deps.controls.profileConfig,
      deps.controls,
      operatorId,
    ).ok;
    const stopByOthers =
      cmd === 'stop' && typeof payload.by === 'string' && Boolean(payload.by) && operatorId !== payload.by;
    if (stopByOthers && !operatorIsAdmin) {
      log.info('cardAction', 'skip-stop-not-owner', { operator: operatorId.slice(-6) });
      return;
    }

    // 旧卡片的终止：这一轮已经结束（卡片是上一轮留下的），拿不到活跃 run
    // 时 token 校验必然失败，表现为「点了没反应」。本人点自己的旧卡时放行，
    // 由 handleStop 把这张卡原地置为已中断；非本人已在上面拦掉。
    const staleSelfStop =
      cmd === 'stop' &&
      payload.by === operatorId &&
      !deps.activeRuns.get(scope);

    if (
      isSignedBridgeCallback(payload) &&
      !verifyBridgeToken(deps, payload, scope, cmd, { allowOperatorOverride: stopByOthers })
    ) {
      if (!staleSelfStop) return;
      log.info('cardAction', 'stop-stale-self', { scope });
    }
    log.info('cardAction', 'cmd', { cmd, scope });

    const msg = makeFakeMsg(deps.evt, threadId);

    const ctx: CommandContext = {
      channel: deps.channel,
      msg,
      scope,
      chatMode: mode,
      sessions: deps.sessions,
      sessionCatalog: deps.sessionCatalog,
      sessionCatalogIdentity: await commandSessionCatalogIdentity({
        msg,
        scope,
        mode,
        workspaces: deps.workspaces,
        controls: deps.controls,
        access: accessDecision,
      }),
      workspaces: deps.workspaces,
      activeRuns: deps.activeRuns,
      agent: deps.agent,
      processPool: deps.processPool,
      runExecutor: deps.runExecutor,
      controls: deps.controls,
      formValue,
      fromCardAction: true,
    };

    const [name, ...rest] = cmd.split('.');
    const sub = rest.join(' ');
    const args = composeArgs(sub, payload);

    try {
      const ok = await runCommandHandler(name ?? '', args, ctx);
      if (!ok) log.warn('cardAction', 'unknown', { cmd });
    } catch (err) {
      log.fail('cardAction', err, { cmd });
    }
    return;
  }

  // Agent-driven callback: the button was rendered by an agent via lark-cli,
  // with `__bridge_cb` set on the value. Forward the click back into the
  // scope's pending queue so the agent resumes its session and sees the click
  // as a follow-up message, with full context of what it sent.
  if (BRIDGE_CALLBACK_MARKER in payload) {
    if (!verifyBridgeToken(deps, payload, scope, 'agent_callback')) return;
    forwardToAgent(deps, payload, formValue, scope, threadId, mode);
    return;
  }

  return;
}

async function resolveScope(
  deps: CardDispatchDeps,
): Promise<{ scope: string; threadId: string | undefined; mode: 'p2p' | 'group' | 'topic' }> {
  const chatId = deps.evt.chatId;
  const mode = await deps.chatModeCache.resolve(deps.channel, chatId);
  if (mode !== 'topic') {
    return { scope: chatId, threadId: undefined, mode };
  }
  // Topic group — need the carrier message's thread_id to compose scope.
  // One API call per click; could cache by messageId if it ever becomes hot.
  const threadId = await lookupMessageThreadId(deps.channel, deps.evt.messageId);
  if (!threadId) {
    // Fall back to plain chatId. Better to land in the chat's "default"
    // scope than fail the click silently.
    return { scope: chatId, threadId: undefined, mode };
  }
  return { scope: `${chatId}:${threadId}`, threadId, mode };
}

function forwardToAgent(
  deps: CardDispatchDeps,
  payload: Record<string, unknown>,
  formValue: Record<string, unknown> | undefined,
  scope: string,
  threadId: string | undefined,
  mode: 'p2p' | 'group' | 'topic',
): void {
  // Strip the marker so the agent only sees the meaningful fields it set.
  const {
    [BRIDGE_CALLBACK_MARKER]: _marker,
    bridge_token: _token,
    ...agentPayload
  } = payload;
  const merged = formValue ? { ...agentPayload, form_value: formValue } : agentPayload;
  log.info('cardAction', 'forward-agent', {
    scope,
    payload: JSON.stringify(merged).slice(0, 200),
  });
  const synthetic: NormalizedMessage = {
    messageId: deps.evt.messageId,
    chatId: deps.evt.chatId,
    chatType: mode === 'p2p' ? 'p2p' : 'group',
    threadId,
    senderId: deps.evt.operator.openId,
    senderName: deps.evt.operator.name,
    content: `[card-click] ${JSON.stringify(merged)}`,
    rawContentType: 'card_action',
    resources: [],
    mentions: [],
    mentionAll: false,
    mentionedBot: false,
    createTime: Date.now(),
  };
  deps.pending.push(scope, synthetic);
}

/**
 * 点击这次按钮真正对应的会话 scope。
 *
 * 群顶层任务 fork 到话题后挂在 `chatId:threadId` 下，而卡片消息只能还原出
 * `chatId`，按它找活跃 run 必然落空——「终止」点了没反应就是这么来的。按钮里
 * 签过名的 token 带着发起时的 scope，用它补回真实 scope。只在当前 scope 找不到
 * 活跃 run 时启用，且要求 chatId 一致；授权仍由 verifyBridgeToken 完整校验。
 */
function resolveActiveScope(
  deps: CardDispatchDeps,
  payload: Record<string, unknown>,
  scope: string,
): string {
  if (deps.activeRuns.get(scope)) return scope;
  const token = typeof payload.bridge_token === 'string' ? payload.bridge_token : '';
  if (!deps.callbackAuth || !token) return scope;
  const signed = deps.callbackAuth.decodeVerified(token);
  if (!signed || signed.c !== deps.evt.chatId || signed.s === scope) return scope;
  return deps.activeRuns.get(signed.s) ? signed.s : scope;
}

function verifyBridgeToken(
  deps: CardDispatchDeps,
  payload: Record<string, unknown>,
  scope: string,
  action: string,
  opts: { allowOperatorOverride?: boolean } = {},
): boolean {
  const token = typeof payload.bridge_token === 'string' ? payload.bridge_token : '';
  const active = deps.activeRuns.get(scope);
  if (!deps.callbackAuth || !token || !active) {
    log.info('cardAction', 'skip-callback-auth-missing', { scope, action });
    log.warn('callback', 'denied', { scope, action, reason: 'missing-token-or-run' });
    return false;
  }
  const expected = {
    runId: active.run.runId,
    scope,
    chatId: deps.evt.chatId,
    // 管理员终止他人的任务时 token 里的 o 仍是发起人；操作者授权已在
    // handleCardAction 里按 by + 管理员身份判定过，这里只校验 token 归属。
    operatorOpenId: opts.allowOperatorOverride ? null : deps.evt.operator.openId,
    action,
    policyFingerprint:
      deps.callbackPolicyFingerprintForScope?.(scope) ??
      deps.callbackPolicyFingerprint ??
      '',
  };
  const result = deps.callbackAuth.verify(token, expected);
  if (!result.ok) {
    log.info('cardAction', 'skip-callback-auth-failed', {
      scope,
      action,
      reason: result.reason,
      // 只记是哪一项对不上：context-mismatch 本身不说是哪个字段，
      // 排查时得从“点了没反应”一路翻回签名参数。
      mismatch: mismatchFields(deps, token, expected),
    });
    log.warn('callback', 'denied', { scope, action, reason: result.reason });
    return false;
  }
  return true;
}

function isSignedBridgeCallback(payload: Record<string, unknown>): boolean {
  return BRIDGE_CALLBACK_MARKER in payload || typeof payload.bridge_token === 'string';
}

/** 只返回对不上的字段名，用于把 context-mismatch 拆成可排查的线索。 */
function mismatchFields(
  deps: CardDispatchDeps,
  token: string,
  expected: {
    runId: string;
    scope: string;
    chatId: string;
    operatorOpenId: string | null;
    action: string;
    policyFingerprint: string;
  },
): string[] {
  const signed = deps.callbackAuth?.decodeVerified(token);
  if (!signed) return ['token'];
  const fields: string[] = [];
  if (signed.r !== expected.runId) fields.push('runId');
  if (signed.s !== expected.scope) fields.push('scope');
  if (signed.c !== expected.chatId) fields.push('chatId');
  if (expected.operatorOpenId !== null && signed.o !== expected.operatorOpenId) {
    fields.push('operator');
  }
  if (signed.a !== expected.action) fields.push('action');
  if (signed.fp !== expected.policyFingerprint) fields.push('policyFingerprint');
  return fields;
}

/** Turn a button payload like {cmd:'ws.use', name:'proj-a'} into the arg
 * string the text-command handler expects: 'use proj-a'. Accepts `arg`
 * (preferred, generic) or `name` (legacy ws cards). */
function composeArgs(sub: string, payload: Record<string, unknown>): string {
  if (!sub) return '';
  const arg =
    (typeof payload.arg === 'string' && payload.arg) ||
    (typeof payload.name === 'string' && payload.name) ||
    '';
  return arg ? `${sub} ${arg}` : sub;
}

function makeFakeMsg(
  evt: CardActionEvent,
  threadId: string | undefined,
): NormalizedMessage {
  return {
    messageId: evt.messageId,
    chatId: evt.chatId,
    chatType: 'p2p',
    threadId,
    senderId: evt.operator.openId,
    senderName: evt.operator.name,
    content: '',
    rawContentType: 'interactive',
    resources: [],
    mentions: [],
    mentionAll: false,
    mentionedBot: false,
    createTime: Date.now(),
  };
}
