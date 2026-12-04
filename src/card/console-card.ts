/**
 * [patch: console-approval-card] 中台卡片回调转发。
 *
 * agent-autoloop 的 ask 卡片（选项按钮 + 「选项都不合适」的文字表单）由中台发出，
 * 但飞书应用的长连接被 bridge 独占——中台自己连不上 card.action.trigger，
 * 所以点击事件由 bridge 收到后转给中台 `/v1/cards/:id/answer`，状态机仍在中台。
 *
 * 谁能批不在 bridge 判：中台会用「渠道 answerers 白名单 + 消息 id 必须等于发出去那条」两道校验兜住。
 *
 * 返回 true 表示这张卡归中台，bridge 不要再按自己的命令/回调逻辑处理。
 */
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { CardActionEvent } from '@larksuite/channel';
import { log } from '../core/logger';

interface ConsoleSettings {
  url: string;
  key: string;
}

let cached: ConsoleSettings | null = null;

async function consoleCardSettings(): Promise<ConsoleSettings | null> {
  if (cached) return cached;
  try {
    const home = process.env.AGENT_AUTOLOOP_HOME ?? join(homedir(), '.agent-autoloop');
    const config = JSON.parse(await readFile(join(home, 'config.json'), 'utf8'));
    const key = config?.channels?.feishu?.key;
    if (!config?.url || !key) return null;
    cached = { url: config.url, key };
    return cached;
  } catch {
    // 没装中台或配置不全：bridge 照常工作，不因为这条转发失败而报错
    return null;
  }
}

type RawAction = { name?: string; form_value?: Record<string, unknown> };

export async function forwardConsoleCard(evt: CardActionEvent): Promise<boolean> {
  const raw = (evt as CardActionEvent & { raw?: { action?: RawAction } }).raw?.action;
  const value = evt.action?.value as Record<string, unknown> | undefined;

  // bridge 自己的回调标记：这些是中台之外的卡片，交给下方原有逻辑
  if (value && ('cmd' in value || '__bridge_cb' in value || '__claude_cb' in value)) return false;

  // 汇总卡「点一下接管」：value 里是 digestPick（会话 id），不是中台卡号。
  // 只有本人能点——卡片可能被转发到群里，别人点了不该接管你的终端。
  if (value && typeof value.digestPick === 'string') {
    const owner = process.env.BRIDGE_OWNER_OPEN_ID;
    if (owner && evt.operator?.openId !== owner) {
      log.warn('cardAction', 'digest-pick-denied', { by: evt.operator?.openId });
      return true;
    }

    const pick = String(value.digestPick);
    const cwd = String(value.cwd ?? '');
    const chat = String(value.chat ?? '');
    const script = String(value.script ?? '');
    // 只跑接管脚本本身，不接受任意路径
    if (!cwd || !chat || !/handoff\.mjs$/.test(script)) return true;

    try {
      // 不 await：接管要发飞书消息、写映射，不能卡住卡片事件的回调
      spawn(process.execPath, [script, '--pick', pick, '--cwd', cwd, '--chat', chat], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      }).unref();
      log.info('cardAction', 'digest-pick', { session: pick.slice(0, 8) });
    } catch (err) {
      log.warn('cardAction', 'digest-pick-failed', {
        err: err instanceof Error ? err.message : String(err),
      });
    }
    return true;
  }

  // 汇总卡「我知道了」：只把那条等待项作废，不动会话
  if (value && typeof value.digestAck === 'string') {
    const owner = process.env.BRIDGE_OWNER_OPEN_ID;
    if (owner && evt.operator?.openId !== owner) {
      log.warn('cardAction', 'digest-ack-denied', { by: evt.operator?.openId });
      return true;
    }
    const ack = String(value.digestAck);
    const script = String(value.script ?? '');
    if (!/decision-ack\.mjs$/.test(script)) return true;
    try {
      spawn(process.execPath, [script, ack], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      log.info('cardAction', 'digest-ack', { session: ack.slice(0, 8) });
    } catch (err) {
      log.warn('cardAction', 'digest-ack-failed', {
        err: err instanceof Error ? err.message : String(err),
      });
    }
    return true;
  }

  const name = String(raw?.name ?? '');
  const ask = /^ask_text_submit_(\d+)$/.exec(name);
  const note = /^handling_note_submit_(\d+)$/.exec(name);
  const cardId = Number.isInteger(value?.card)
    ? (value!.card as number)
    : ask
      ? Number(ask[1])
      : note
        ? Number(note[1])
        : null;
  if (!Number.isInteger(cardId) || cardId === null) return false;

  const settings = await consoleCardSettings();
  if (!settings) return false;

  const form = raw?.form_value;
  const text = typeof form?.note === 'string' ? form.note : undefined;
  let body: Record<string, unknown>;

  if (ask) {
    // 文字表单的空白等于没回答：不提交，但也不再交给 bridge（否则会被当成未知回调）
    if (!text || !text.trim()) return true;
    body = { text };
  } else {
    const choice = Number.isInteger(value?.choice) ? (value!.choice as number) : form ? 0 : null;
    if (choice === null) return true;
    body = { choice, ...(text !== undefined && { text }) };
  }

  try {
    const res = await fetch(`${settings.url}/v1/cards/${cardId}/answer`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${settings.key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, by: evt.operator?.openId, ref: evt.messageId }),
    });
    if (!res.ok) log.warn('cardAction', 'console-answer-failed', { card: cardId, status: res.status });
    else log.info('cardAction', 'console-answer', { card: cardId });
  } catch (err) {
    log.warn('cardAction', 'console-answer-failed', {
      card: cardId,
      err: err instanceof Error ? err.message : String(err),
    });
  }

  // 转发过就算处理完：即使中台没回 200，也不该再落到 bridge 的命令分发里
  return true;
}
