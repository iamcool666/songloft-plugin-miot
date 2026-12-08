// MIoT 智能音箱插件 - 点歌时压住小爱的回答
// 复刻 TrackFerry internal/takeover（quiet.go / takeover.go）的闭环：
//   1. 听到点歌口令，第一时间把音箱音量压到 0，并记下原音量（落盘：崩溃/热重载后也能恢复）；
//   2. 同时做两轮 pause+stop，截断小爱已经开口的回答，以及她回答后自己接着放的歌单；
//   3. 歌推下去以后，等音箱真的在放我们的流（或超时）才把音量放回来；
//   4. 守护窗口内如果音箱又在放别人的流，停掉并重推一次；
//   5. 任何结局（没匹配、失败、被新口令取代、插件卸载）都必须把音量放回去。

/// <reference types="@songloft/plugin-sdk" />

import type { AccountManager } from '../account/manager';
import type { MinaService } from '../service/service';
import type { MinaHTTPClient } from '../mina/client';
import type { PlaylistManagerMap } from '../player/manager';
import { getDeviceStatusCache, updateDeviceStatusCache } from '../handlers/playlist';

const STORAGE_KEY = 'answer_hush:v1';
/** 守护窗口内读设备状态的间隔；每次都是一次云端往返，不宜更密（#500/#503 的退避约定）。 */
const POLL_MS = 900;
/** 推歌后最久等多久还没确认出声就把音量放回来（冷启动下载/转码可能很慢）。 */
const UNMUTE_MAX_MS = 6000;
/** 推歌后守护多久。 */
const GUARD_MS = 7000;
/** 小爱反复抢回播放时，最多重推几次。 */
const MAX_REPLAYS = 2;
/** 状态缓存里的音量多新才直接信，不再读一次设备。 */
const VOLUME_FRESH_MS = 60_000;
/** 上次恢复时记下的音量多新才直接信。 */
const VOLUME_KNOWN_MS = 5 * 60_000;
const RECOVER_FIRST_MS = 8_000;
const RECOVER_EVERY_MS = 20_000;
const RESTORE_TRIES = 3;

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

export interface HushLease {
  /** 歌已经下发：等音箱确认出声（或超时）后恢复音量，并在守护窗口内对付小爱抢回播放。 */
  handOff(): void;
  /** 这条口令不是我们回答（没匹配、失败、被取代）：立即恢复音量。可重复调用。 */
  release(): Promise<void>;
}

interface PendingEntry {
  account: string;
  device: string;
  volume: number;
  since: number;
}

interface DeviceHush {
  account: string;
  device: string;
  /** 还没结束的口令数；归零才恢复音量，所以后来的口令不会被先结束的口令把音量放回去。 */
  holds: number;
  /** 每次 begin 递增；守护任务据此发现自己已被新口令取代。 */
  gen: number;
  muted: boolean;
  /** 要恢复到的音量。 */
  volume: number;
  muting: Promise<void> | null;
  restoring: Promise<void> | null;
}

export class AnswerHush {
  private devices = new Map<string, DeviceHush>();
  private known = new Map<string, { volume: number; at: number }>();
  private pending = new Map<string, PendingEntry>();
  private loaded: Promise<void> | null = null;
  private writing: Promise<void> = Promise.resolve();
  private timer: any = null;
  private attached = false;
  private closed = false;

  constructor(
    private accounts: AccountManager,
    private mina: MinaService,
    private players: PlaylistManagerMap,
    private enabledFn: () => Promise<boolean> | boolean = () => true,
  ) {}

  // ===== 生命周期 =====

  /** 挂上音量/TTS 钩子，并开始定期找回「被留在静音里」的音箱。 */
  start(): void {
    this.attach();
    const tick = async (): Promise<void> => {
      if (this.closed) return;
      try {
        await this.recoverOnce();
      } catch (e) {
        songloft.log.warn('[AnswerHush] recover failed: ' + String(e));
      }
      if (!this.closed) this.timer = setTimeout(tick, RECOVER_EVERY_MS);
    };
    this.timer = setTimeout(tick, RECOVER_FIRST_MS);
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const muted = Array.from(this.devices.values()).filter(d => d.muted);
    await Promise.race([Promise.all(muted.map(d => this.restore(d))), sleep(4000)]);
  }

  async isEnabled(): Promise<boolean> {
    try {
      return await this.enabledFn();
    } catch {
      return true;
    }
  }

  // ===== 对外接口 =====

  /**
   * 听到一条点歌口令：立刻静音并截断小爱的回答。
   * 返回的租约必须以 handOff()（歌已下发）或 release()（不是我们回答）收尾。
   */
  begin(account: string, device: string, current: () => boolean = () => true): HushLease {
    if (this.closed) return { handOff() {}, release: async () => {} };
    const d = this.device(account, device);
    d.holds++;
    const gen = ++d.gen;
    if (!d.muting) {
      const run: Promise<void> = this.mute(d)
        .catch(e => songloft.log.warn('[AnswerHush] mute failed: ' + String(e)))
        .finally(() => { if (d.muting === run) d.muting = null; });
      d.muting = run;
    }
    // 与静音并行：两轮 pause+stop。第二轮覆盖「回答讲完后小爱自己接着放歌单」；
    // 一旦我们自己下发播放，interruptAnswer 的票据被作废，第二轮不会误伤新歌。
    void this.mina.interruptAnswer(account, device, () => current() && d.gen === gen)
      .catch(e => songloft.log.warn('[AnswerHush] interrupt failed: ' + String(e)));

    let state: 'open' | 'handed' | 'done' = 'open';
    const finish = async (): Promise<void> => {
      d.holds = Math.max(0, d.holds - 1);
      if (d.holds > 0) return; // 后来的口令还拿着，由它收尾
      await d.muting;
      await this.restore(d);
    };
    return {
      handOff: () => {
        if (state !== 'open') return;
        state = 'handed';
        void this.settle(d, gen)
          .catch(e => songloft.log.warn('[AnswerHush] settle failed: ' + String(e)))
          .then(finish);
      },
      release: async () => {
        if (state !== 'open') return;
        state = 'done';
        await finish();
      },
    };
  }

  // ===== 静音 / 恢复 =====

  private key(account: string, device: string): string {
    return JSON.stringify([account, device]);
  }

  private device(account: string, device: string): DeviceHush {
    const key = this.key(account, device);
    let d = this.devices.get(key);
    if (!d) {
      d = { account, device, holds: 0, gen: 0, muted: false, volume: -1, muting: null, restoring: null };
      this.devices.set(key, d);
    }
    return d;
  }

  private client(account: string): MinaHTTPClient | null {
    return this.accounts.getMinaClient(account) as MinaHTTPClient | null;
  }

  /** 静音并记住原音量。已经静音（别的口令或上一个进程留下的）则沿用那份原音量。 */
  private async mute(d: DeviceHush): Promise<void> {
    if (d.muted) return;
    const client = this.client(d.account);
    if (!client) return;
    const key = this.key(d.account, d.device);
    let volume = this.pending.get(key)?.volume;
    if (volume === undefined) volume = await this.currentVolume(d, client);
    if (volume === undefined || volume <= 0) return; // 读不到，或本来就是静音：不动
    d.volume = volume;
    d.muted = true;
    // 先记下原音量再发静音。落盘不等待：多等一次存储写入，静音就慢一拍。
    this.pending.set(key, { account: d.account, device: d.device, volume, since: Date.now() });
    this.persist();
    this.lockUi(d);
    // 直接走 client：MinaService.setVolume 会把 0 写进设备配置。
    const ok = await client.setVolume(d.device, 0);
    if (!ok) songloft.log.warn(`[AnswerHush] 静音没有成功 device=${d.device}，音量保持原样`);
    else songloft.log.info(`[AnswerHush] 已静音 device=${d.device} 原音量=${volume}`);
  }

  /** 现在的音量：状态缓存和上次恢复时记下的值优先（省一次云端往返），都没有才读设备。 */
  private async currentVolume(d: DeviceHush, client: MinaHTTPClient): Promise<number | undefined> {
    const cached = getDeviceStatusCache(d.account, d.device);
    if (cached && cached.volume > 0 && Date.now() - cached.timestamp < VOLUME_FRESH_MS) return cached.volume;
    const known = this.known.get(this.key(d.account, d.device));
    if (known && Date.now() - known.at < VOLUME_KNOWN_MS) return known.volume;
    try {
      const volume = await client.getVolume(d.device);
      return volume >= 0 ? volume : undefined;
    } catch {
      return undefined;
    }
  }

  /** 静音期间别让网页把音量显示成 0；状态缓存的音量锁定 10 秒。 */
  private lockUi(d: DeviceHush): void {
    const cached = getDeviceStatusCache(d.account, d.device);
    if (!cached) return;
    updateDeviceStatusCache(d.account, d.device, {
      volume: d.volume,
      state: cached.state,
      position: cached.position,
      duration: cached.duration,
      timestamp: cached.timestamp,
      positionFromDevice: cached.positionFromDevice,
      streamDuration: cached.streamDuration,
      lockVolume: true,
    });
  }

  /** 把音量放回去。失败的留在落盘记录里，由 recoverOnce 继续重试。 */
  private restore(d: DeviceHush): Promise<void> {
    if (!d.muted) return Promise.resolve();
    if (d.restoring) return d.restoring;
    const run: Promise<void> = (async () => {
      const client = this.client(d.account);
      for (let i = 0; client && i < RESTORE_TRIES; i++) {
        if (i > 0) await sleep(300);
        if (!d.muted) return; // 期间用户亲手改了音量，以它为准
        const target = d.volume;
        if (await client.setVolume(d.device, target)) {
          d.muted = false;
          this.known.set(this.key(d.account, d.device), { volume: target, at: Date.now() });
          this.forget(d);
          songloft.log.info(`[AnswerHush] 已恢复音量 device=${d.device} 音量=${target}`);
          return;
        }
      }
      songloft.log.warn(`[AnswerHush] 恢复音量没有成功 device=${d.device}，留待后台重试`);
    })().finally(() => { if (d.restoring === run) d.restoring = null; });
    d.restoring = run;
    return run;
  }

  private forget(d: DeviceHush): void {
    if (this.pending.delete(this.key(d.account, d.device))) this.persist();
  }

  // ===== 推歌之后：确认出声、守护 =====

  /**
   * 歌已下发之后：每隔一小会儿读一次状态。
   * - 音箱在放我们的流：把音量放回来；再看一眼没被抢回就收工；
   * - 音箱在放别人的流（小爱的歌单抢回来了）：连续两次都是，就停掉并重推，最多两次；
   * - 迟迟没有确认：到点也把音量放回来，不能让音箱一直哑着。
   */
  private async settle(d: DeviceHush, gen: number): Promise<void> {
    const started = Date.now();
    const pm = this.players.get(d.account, d.device);
    const revision = pm ? pm.getPlaybackRevision() : undefined;
    let confirmed = false;
    let foreign = 0;
    let replays = 0;
    while (!this.closed && Date.now() - started < GUARD_MS) {
      await sleep(POLL_MS);
      if (this.closed || d.gen !== gen) return; // 新口令接手了
      let status = -1;
      let duration = 0;
      try {
        const state = await this.mina.getPlayState(d.account, d.device, { verify: true });
        status = state.status;
        duration = state.duration;
      } catch { /* 读不到这一轮，下一轮再看 */ }
      const playing = status === 1;
      // 只有我们这边确实推了歌、且期间没有被别的操作换掉，才有资格判断「别人的流」。
      const ours = !!pm && pm.isPlaying() && pm.getPlaybackRevision() === revision;
      const isForeign = playing && ours && pm!.matchDeviceStream({ status: 1, duration }) === 'foreign';
      if (isForeign) {
        confirmed = false;
        foreign++;
        if (foreign >= 2 && replays < MAX_REPLAYS) {
          replays++;
          foreign = 0;
          songloft.log.warn(`[AnswerHush] 小爱抢回了播放，停掉重推 device=${d.device} 第${replays}次`);
          await this.mina.stopPlay(d.account, d.device).catch(() => false);
          if (this.closed || d.gen !== gen) return;
          try {
            await pm!.replayCurrent(0);
          } catch (e) {
            songloft.log.warn('[AnswerHush] replay failed: ' + String(e));
          }
        }
        continue;
      }
      foreign = 0;
      if (confirmed) return; // 确认出声后又看了一眼，没有被抢回
      if (playing && ours) {
        confirmed = true;
        if (d.holds <= 1) await this.restore(d);
        continue;
      }
      if (Date.now() - started >= UNMUTE_MAX_MS && d.holds <= 1) await this.restore(d);
    }
  }

  // ===== 与 MinaService 的衔接 =====

  /**
   * 给 MinaService 的实例方法挂钩子（不改 service.ts）：
   * - textToSpeech：播报前先放回音量，否则「未找到歌曲」之类的提示是哑的；
   * - setVolume：用户亲手设了音量，以它为准，不再恢复旧值；
   * - getVolume：静音期间返回原音量，别让 syncVolumeFromDevice 把 0 当成设备音量写进配置。
   */
  private attach(): void {
    if (this.attached) return;
    this.attached = true;
    const mina = this.mina as any;
    const speak = mina.textToSpeech.bind(mina);
    mina.textToSpeech = async (account: string, device: string, text: string, current?: () => boolean) => {
      await this.liftForSpeech(account, device);
      return speak(account, device, text, current);
    };
    const setVolume = mina.setVolume.bind(mina);
    mina.setVolume = (account: string, device: string, volume: number) => {
      this.override(account, device);
      return setVolume(account, device, volume);
    };
    const getVolume = mina.getVolume.bind(mina);
    mina.getVolume = async (account: string, device: string) => {
      const d = this.devices.get(this.key(account, device));
      return d && d.muted ? d.volume : getVolume(account, device);
    };
  }

  private async liftForSpeech(account: string, device: string): Promise<void> {
    const d = this.devices.get(this.key(account, device));
    if (!d || !d.muted) return;
    await d.muting;
    await this.restore(d);
  }

  private override(account: string, device: string): void {
    const d = this.devices.get(this.key(account, device));
    if (!d || !d.muted) return;
    d.muted = false;
    this.forget(d);
  }

  // ===== 落盘与找回 =====

  private load(): Promise<void> {
    this.loaded ||= (async () => {
      try {
        const raw = await songloft.storage.get(STORAGE_KEY);
        if (!raw) return;
        const list = JSON.parse(raw as string) as PendingEntry[];
        if (!Array.isArray(list)) return;
        for (const entry of list) {
          if (entry && entry.account && entry.device && entry.volume > 0) {
            this.pending.set(this.key(entry.account, entry.device), entry);
          }
        }
      } catch (e) {
        songloft.log.warn('[AnswerHush] load pending failed: ' + String(e));
      }
    })();
    return this.loaded;
  }

  private persist(): void {
    const body = JSON.stringify(Array.from(this.pending.values()));
    this.writing = this.writing
      .catch(() => {})
      .then(() => songloft.storage.set(STORAGE_KEY, body))
      .then(() => {})
      .catch(e => songloft.log.warn('[AnswerHush] persist failed: ' + String(e)));
  }

  /**
   * 找回被留在静音里的音箱（上一个进程崩了、热重载、恢复一直没成功）。
   * 正被某条口令占着的设备不碰。当前音量已不低于原音量，说明有人调回去了，只清记录。
   */
  private async recoverOnce(): Promise<void> {
    await this.load();
    for (const [key, entry] of Array.from(this.pending)) {
      const d = this.devices.get(key);
      if (d && (d.holds > 0 || d.restoring)) continue;
      const client = this.client(entry.account);
      if (!client) continue;
      const current = await client.getVolume(entry.device).catch(() => -1);
      if (current < 0) continue;
      if (d && d.holds > 0) continue; // 读音量期间有新口令进来
      if (current >= entry.volume) {
        this.pending.delete(key);
        this.persist();
        if (d) d.muted = false;
        continue;
      }
      if (await client.setVolume(entry.device, entry.volume)) {
        this.pending.delete(key);
        this.persist();
        if (d) d.muted = false;
        this.known.set(key, { volume: entry.volume, at: Date.now() });
        songloft.log.info(`[AnswerHush] 已恢复留下的静音 device=${entry.device} 音量=${entry.volume}`);
      }
    }
  }
}
