import type { LarkChannel } from '@larksuite/channel';
import { log } from '../core/logger';

export type ChatMode = 'p2p' | 'group' | 'topic';

/**
 * In-memory cache for `channel.getChatMode()` results.
 *
 * Why: chat mode (`p2p` / `group` / `topic`) doesn't change within a chat's
 * lifetime under normal use, and the SDK doesn't expose it on the message
 * event — so we cache by chatId to avoid an `im.v1.chat.get` round-trip per
 * message. Admins can still convert a regular group into a topic group: the
 * channel layer treats a message-level `threadId` as authoritative and calls
 * `invalidate(chatId)` whenever a cached non-topic answer is contradicted, so
 * the next resolve re-probes and a stale `group` entry can't outlive one
 * message.
 *
 * On lookup failure (network / permission / unknown chatId) we **fall back
 * to 'group'** — that's the conservative default: treat it as a regular
 * group, where the whole chat shares one session (`scope = chatId`) and any
 * thread reply still splits off into `chatId:threadId` by its own threadId.
 * Doesn't crash.
 */
export class ChatModeCache {
  private readonly cache = new Map<string, ChatMode>();
  /** 上次真正探测的时间。用来给「群被转成话题群」的重新探测限频。 */
  private readonly probedAt = new Map<string, number>();

  async resolve(channel: LarkChannel, chatId: string): Promise<ChatMode> {
    const hit = this.cache.get(chatId);
    if (hit) return hit;
    try {
      const mode = await channel.getChatMode(chatId);
      this.cache.set(chatId, mode);
      this.probedAt.set(chatId, Date.now());
      log.info('chat', 'mode-resolved', { chatId, mode });
      return mode;
    } catch (err) {
      log.warn('chat', 'mode-resolve-failed', {
        chatId,
        err: err instanceof Error ? err.message : String(err),
      });
      // Don't poison the cache — next message gets another try.
      return 'group';
    }
  }

  invalidate(chatId: string): void {
    this.cache.delete(chatId);
    this.probedAt.delete(chatId);
  }

  /**
   * 普通群里出现 threadId 是常态（机器人自己开的回复线程），每条都清缓存会让
   * 每次消息多一次 chat.get。这里按最小间隔探测，足够发现「群被转成话题群」。
   */
  invalidateForThread(chatId: string, minIntervalMs = 5 * 60 * 1000): boolean {
    const at = this.probedAt.get(chatId) ?? 0;
    if (Date.now() - at < minIntervalMs) return false;
    this.invalidate(chatId);
    return true;
  }
}
