import { existsSync, readFileSync } from 'node:fs';
import { log } from '../core/logger';
import { writeFileAtomicSync } from '../platform/atomic-write';

/**
 * 正在执行的 run 的落盘快照。
 *
 * run 只存在进程内存里：bridge 重启（升级、手动重启、崩溃）后，上一轮究竟在
 * 做什么无从得知，用户只会看到进度卡停在「正在输出…」。这里在 run 开始/结束时
 * 同步维护一个小文件；下次启动把残留条目通知回原会话，让用户知道那一轮被中断。
 *
 * profile 锁保证同一时刻只有一个进程写这个文件，因此直接同步覆盖写即可。
 */
export interface InflightEntry {
  scopeId: string;
  chatId: string;
  chatType?: string;
  /** 原 run 的 chat mode；自动继续时按它决定 topic/group/p2p。 */
  chatMode?: 'p2p' | 'group' | 'topic';
  threadId?: string;
  messageId: string;
  /** 中断通知里的短预览（80 字）。 */
  promptPreview: string;
  /** 原用户需求（截断 4000 字），auto 继续时重新提交。旧快照没有这个字段。 */
  prompt?: string;
  /** 中断通知/自动继续要 @ 的发起人。旧快照没有这个字段。 */
  senderId?: string;
  senderName?: string;
  startedAt: string;
  sessionId?: string;
  /**
   * `queued`：还排在待处理队列里、没开始跑；重启后直接重新投递，不打扰用户。
   * `running`（缺省，兼容旧快照）：已经开始跑；重启后走「被中断」通知/自动继续。
   */
  status?: 'queued' | 'running';
}

interface InflightFile {
  entries: InflightEntry[];
}

export class InflightStore {
  private entries: InflightEntry[] = [];

  constructor(private readonly file: string) {}

  /** 取走上一次进程留下的条目并清空文件；调用方负责通知后不再重复处理。 */
  takeAll(): InflightEntry[] {
    if (this.entries.length === 0 && existsSync(this.file)) {
      try {
        const raw = JSON.parse(readFileSync(this.file, 'utf8')) as InflightFile;
        this.entries = Array.isArray(raw.entries) ? raw.entries : [];
      } catch (err) {
        log.warn('inflight', 'read-failed', { err: String(err) });
        this.entries = [];
      }
    }
    const taken = [...this.entries];
    this.entries = [];
    this.flush();
    return taken;
  }

  /**
   * 消息进入待处理队列时落一条 `queued` 快照。
   *
   * 没有它，重启窗口正好落在「入队后、开跑前」时消息会静默消失——用户 @ 了
   * bot，bot 什么都不说。同一 scope 的多条排队消息合并成一条（只保留最新的
   * messageId，正文拼接），重启后按原文重新投递。
   */
  queue(entry: InflightEntry): void {
    const idx = this.entries.findIndex(
      (e) => e.scopeId === entry.scopeId && e.status === 'queued',
    );
    const queued: InflightEntry = { ...entry, status: 'queued' };
    if (idx >= 0) {
      const prev = this.entries[idx]!;
      queued.promptPreview = `${prev.promptPreview} / ${queued.promptPreview}`.slice(0, 200);
      queued.prompt = `${prev.prompt ?? ''}\n${queued.prompt ?? ''}`.slice(0, 4000);
    }
    if (idx >= 0) this.entries[idx] = queued;
    else this.entries.push(queued);
    this.flush();
  }

  start(entry: InflightEntry): void {
    // run 开始：这条消息已经被本次 run 取走，删掉它的 queued 快照；已有的
    // running 快照被新 run 覆盖。
    this.entries = this.entries.filter((e) => e.scopeId !== entry.scopeId);
    this.entries.push({ ...entry, status: 'running' });
    this.flush();
  }

  setSession(scopeId: string, sessionId: string): void {
    const entry = this.entries.find((e) => e.scopeId === scopeId && e.status !== 'queued');
    if (!entry || entry.sessionId === sessionId) return;
    entry.sessionId = sessionId;
    this.flush();
  }

  /**
   * 删掉某 scope 的排队快照。fork 到新话题后 run 用的是新 scope，
   * `start()` 清不到旧 scope 的 queued，需要显式收掉，否则重启会重复投递。
   */
  dropQueued(scopeId: string): void {
    const next = this.entries.filter((e) => !(e.scopeId === scopeId && e.status === 'queued'));
    if (next.length === this.entries.length) return;
    this.entries = next;
    this.flush();
  }

  done(scopeId: string): void {
    // 只删 running：run 期间可能又有新消息排进了 queued。
    const next = this.entries.filter((e) => !(e.scopeId === scopeId && e.status !== 'queued'));
    if (next.length === this.entries.length) return;
    this.entries = next;
    this.flush();
  }

  private flush(): void {
    try {
      writeFileAtomicSync(this.file, JSON.stringify({ entries: this.entries }, null, 2));
    } catch (err) {
      // 快照只用于重启后的提示，写失败不能影响 run 本身。
      log.warn('inflight', 'write-failed', { err: String(err) });
    }
  }
}
