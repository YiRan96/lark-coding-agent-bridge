import type { LarkChannel } from '@larksuite/channel';
import { log, reportMetric } from '../core/logger';

/**
 * App-level keepalive loop. Defense-in-depth against silent SDK / network
 * issues that the SDK's internal ping watchdog might miss.
 *
 * Patterns borrowed from notebook bot's `auto_reconnect`:
 *
 *  1. 15s setInterval — independent of SDK's pingInterval (server-pushed,
 *     typically 30-60s). We catch issues earlier and from a different angle.
 *
 *  2. Wake-up detection — if the timer was skipped for > SLEEP_DETECT_MS, the
 *     machine likely slept (laptop lid / hibernate / suspend). Reset counters
 *     and bail out for this tick: don't trust state captured pre-sleep.
 *
 *  3. Timer storm guard — when machine wakes, multiple intervals can fire
 *     back-to-back. If less than TIMER_STORM_GUARD_MS since last tick, skip.
 *
 *  4. HTTP probe — before force-reconnecting, hit the Feishu domain over HTTP.
 *     If even HTTP can't reach, it's a network-level outage, not a WS issue,
 *     and force-reconnect won't help. Avoid log spam.
 *
 *  5. Counter-based debounce — only force-reconnect after DEAD_THRESHOLD
 *     consecutive ticks confirm WS is not connected. Defends against
 *     transient state-read races during reconnect.
 */

const KEEPALIVE_INTERVAL_MS = 15_000;
const SLEEP_DETECT_MS = 30_000;
const TIMER_STORM_GUARD_MS = 5_000;
const HTTP_PROBE_TIMEOUT_MS = 5_000;
const DEAD_THRESHOLD = 3;
const NETWORK_DOWN_LOG_EVERY = 20; // log roughly every 5min while network is down

/**
 * 事件静默阈值：连接状态仍报 connected，但这么久没收到任何事件，就当作假死。
 *
 * 实测到的假死不固定在「空闲多久」：一次重启后 3 分钟就收不到，另一次静默 18 分钟后
 * 收不到，其间还夹着一次重启后 10 分钟仍正常。共同点是——进程活着、日志没有任何断开、
 * `getConnectionStatus().state` 一直是 connected，只能靠事件活性兜底。
 *
 * 15 分钟是折中：白天群里有消息时根本不会触发；夜里每 15 分钟检查一次，
 * 有任务在跑就跳过（`restart()` 会杀子进程），代价远小于「白天静默失联直到有人发现」。
 * 可用 KEEPALIVE_SILENT_MINUTES 覆盖（验证时设 1 分钟即可）。
 */
const SILENT_RECONNECT_MS =
  Math.max(1, Number(process.env.KEEPALIVE_SILENT_MINUTES ?? 15)) * 60 * 1000;
/** 静默重连的冷却：避免阈值刚过就每次 tick 都重连一次。 */
const SILENT_RECONNECT_COOLDOWN_MS = 60 * 60 * 1000;

export interface KeepaliveDeps {
  channel: LarkChannel;
  /** HTTP probe target, typically `https://open.feishu.cn` or lark equivalent. */
  domain: string;
  /** Force-reconnect callback. Bridge uses `controls.restart`. */
  forceReconnect: () => Promise<void>;
  /** 最近一次收到事件的时间戳（毫秒）；不给就跳过静默检测。 */
  lastEventAt?: () => number;
  /** 是否有任务正在跑。重连 = `controls.restart()`，会杀掉 claude 子进程，所以有活就先不重连。 */
  hasActiveRun?: () => boolean;
}

export interface KeepaliveHandle {
  stop(): void;
}

export function startKeepalive(deps: KeepaliveDeps): KeepaliveHandle {
  const { channel, domain, forceReconnect, lastEventAt, hasActiveRun } = deps;

  let lastTick = 0;
  let consecutiveDown = 0;
  let networkDownTicks = 0;
  let lastStaleReconnect = 0;
  let staleDeferredLogged = false;
  let stopped = false;

  const tick = async (): Promise<void> => {
    if (stopped) return;
    const now = Date.now();
    const sinceLast = lastTick > 0 ? now - lastTick : 0;

    // (3) Timer storm — multiple intervals firing at once on wake-up.
    if (sinceLast > 0 && sinceLast < TIMER_STORM_GUARD_MS) {
      return;
    }
    // (2) Sleep detection — machine likely just woke from sleep.
    if (sinceLast > SLEEP_DETECT_MS) {
      log.info('keepalive', 'wake-up', { sleptMs: sinceLast });
      consecutiveDown = 0;
      networkDownTicks = 0;
      lastTick = now;
      return;
    }
    lastTick = now;

    const status = channel.getConnectionStatus();
    if (!status) {
      // Channel not initialized yet (pre-connect). Skip.
      return;
    }
    if (status.state === 'connected') {
      if (consecutiveDown > 0) {
        log.info('keepalive', 'recovered', { afterTicks: consecutiveDown });
      }
      consecutiveDown = 0;
      networkDownTicks = 0;

      // 活性检测：状态正常、但很久没有事件 → 半死连接，主动重连一次
      const silentSince = lastEventAt?.() ?? 0;
      const silentMs = silentSince > 0 ? now - silentSince : 0;
      if (silentMs < SILENT_RECONNECT_MS) {
        staleDeferredLogged = false;
        return;
      }
      if (now - lastStaleReconnect < SILENT_RECONNECT_COOLDOWN_MS) return;
      // 有任务在跑就先不动：restart() 会连子进程一起杀掉，宁可晚几十秒恢复连接
      if (hasActiveRun?.()) {
        if (!staleDeferredLogged) {
          staleDeferredLogged = true;
          log.info('keepalive', 'silent-stale-deferred', {
            silentMinutes: Math.round(silentMs / 60_000),
            reason: 'run-active',
          });
        }
        return;
      }
      lastStaleReconnect = now;
      log.warn('keepalive', 'silent-stale', {
        silentMinutes: Math.round(silentMs / 60_000),
        state: status.state,
      });
      // 先确认网络/域名可达：不可达就是网络问题，重连也没用，等它自己恢复
      if (await httpProbe(domain)) {
        reportMetric('ws_reconnect', 1, { kind: 'silent-stale' });
        try {
          await forceReconnect();
        } catch (err) {
          log.fail('keepalive', err, { step: 'silent-reconnect' });
        }
      }
      return;
    }

    // (4) Probe whether the network can even reach Feishu. If not, it's not
    //     a WS-level problem and force-reconnect won't help.
    const reachable = await httpProbe(domain);
    if (!reachable) {
      networkDownTicks++;
      // Rate-limit log: first hit + every NETWORK_DOWN_LOG_EVERY ticks.
      if (networkDownTicks === 1 || networkDownTicks % NETWORK_DOWN_LOG_EVERY === 0) {
        log.warn('network', 'unreachable', { domain, networkDownTicks });
      }
      // Reset WS-side counter — we're blocked by network, not WS.
      consecutiveDown = 0;
      return;
    }
    if (networkDownTicks > 0) {
      log.info('network', 'reachable-again', { afterTicks: networkDownTicks });
      networkDownTicks = 0;
    }

    // Network reachable but WS not connected → WS is stuck.
    consecutiveDown++;
    log.warn('keepalive', 'ws-stuck', {
      state: status.state,
      reconnectAttempts: status.reconnectAttempts,
      consecutiveDown,
    });

    // (5) Counter-based debounce — wait for DEAD_THRESHOLD ticks before
    //     force-reconnecting.
    if (consecutiveDown >= DEAD_THRESHOLD) {
      log.warn('keepalive', 'force-reconnect', { state: status.state });
      reportMetric('ws_reconnect', 1, { kind: 'keepalive' });
      consecutiveDown = 0;
      try {
        await forceReconnect();
      } catch (err) {
        log.fail('keepalive', err, { step: 'force-reconnect' });
      }
    }
  };

  // (1) 15s independent timer, untied from SDK's internal ping cadence.
  const timer = setInterval(() => {
    void tick().catch((err) => log.fail('keepalive', err, { step: 'tick' }));
  }, KEEPALIVE_INTERVAL_MS);

  return {
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}

async function httpProbe(domain: string): Promise<boolean> {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), HTTP_PROBE_TIMEOUT_MS);
    try {
      // HEAD on root is cheap and harmless; any HTTP response counts as "reachable".
      const res = await fetch(domain, { method: 'HEAD', signal: ctrl.signal });
      // Even a 4xx/5xx means the host answered → reachable.
      return res.status > 0;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return false;
  }
}
