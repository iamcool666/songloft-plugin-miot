// MIoT 智能音箱插件 - 点歌静音接管（补齐 TrackFerry takeover 的完整生命周期）
//
// 上一版把静音做成「点歌前静音、dispatchCore 一返回就恢复」。但 dispatchCore 返回的时刻只是「推歌指令被云端受理」，
// 音箱还没去拉流，小爱的回答/歌单也还没被压完。TrackFerry（internal/takeover）是一条有头有尾的链：
//
//   1. 听到点歌就把音量压到 0（原音量落盘），还没决定谁回答也先静音；
//   2. 600ms 后再停一轮——小爱的回答讲完后会自己接着放歌单，单次 stop 压不住；
//   3. 米家深层静音（仅 OH2P 这类顽固型号）在推歌之前解除，推歌时只剩音量 0：
//      解除米家静音的暂停或结束动作不能碰到歌（LX06 实测解除后 20ms 内丢流）；
//   4. 推歌（音量仍为 0）；
//   5. 守护几秒：音箱在放别人的流就停掉重推；
//   6. 确认音箱在放我们的流才恢复音量（超时也要恢复），任何结局都恢复。
//
// 与 MinaService 的衔接用实例方法钩子（install()），不改 service.ts，也不影响 Remote Caller 对讲用的
// muteSpeakerForVoiceRecognition。

/// <reference types="@songloft/plugin-sdk" />

import type { AccountManager } from '../account/manager';
import type { MinaService } from '../service/service';
import type { MinaHTTPClient } from '../mina/client';
import type { PlaylistManagerMap } from '../player/manager';
import { MiIOClient } from '../miio/client';
import { getSpeakerHushSpec } from '../miio/speaker-hush';
import { getDeviceStatusCache } from '../handlers/playlist';

const STORAGE_KEY = 'song_hush:v1';
/** 第二轮 stop 前的落定时间（TrackFerry Timing.Settle）。 */
const SETTLE_MS = 600;
/** 推歌前最多等静音/第二轮 stop 这么久，超时不能拖住歌。 */
const PUSH_WAIT_MS = 4000;
/** 守护窗口里读状态的间隔（TrackFerry Timing.Poll）。 */
const POLL_MS = 700;
/** 推歌后守护多久（TrackFerry Timing.Guard）。 */
const GUARD_MS = 8000;
/**
 * 推歌后最久再等多久就放回音量。TrackFerry 用「音箱来取流后 2.5s」，插件拿不到取流事件，
 * 只能用状态确认，这里给冷启动留一点余量。
 */
const UNMUTE_MAX_MS = 5000;
const MAX_REPLAYS = 2;
/** 解除米家静音后再看一眼音量的等待（TrackFerry liftLag）。 */
const LIFT_LAG_MS = 400;
const VOLUME_FRESH_MS = 60_000;
const VOLUME_KNOWN_MS = 30 * 60_000;
const RECOVER_FIRST_MS = 8_000;
const RECOVER_EVERY_MS = 20_000;
const RESTORE_TRIES = 3;
/**
 * TrackFerry hush.go Stubborn()：音量设为 0 并 stop 后仍会满音量说话的型号，默认才加米家静音。
 * 其他型号默认只用「音量 0 + stop」；要对其他型号也加米家静音，把型号写进配置 speaker_hush_strong_models。
 */
const STUBBORN_MODELS = new Set(['OH2P']);

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/** 等某个任务，但最多等 ms；任务失败或为空都当作已完成。 */
function settled(task: Promise<unknown> | null, ms: number): Promise<void> {
  if (!task) return Promise.resolve();
  return Promise.race([task.then(() => {}, () => {}), sleep(ms)]);
}

/** MinaService 里我们要借用的私有方法（型号/DID 查询、米家 IO token）。 */
interface MinaInternals {
  getDeviceIdentity(client: MinaHTTPClient, deviceId: string): Promise<{ hardware: string; miotDID: string }>;
  ensureXiaomiIOToken(accountId: string, client: MinaHTTPClient): Promise<boolean>;
}

interface Pending {
  account: string;
  device: string;
  /** 要恢复到的原音量。 */
  volume: number;
  /** 设备上留有米家静音时记下，找回时一并解除。 */
  deep?: { did: string; hardware: string };
  since: number;
}

interface DeviceHush {
  account: string;
  device: string;
  /** 还没结束的口令（加上守护任务）数；归零才恢复音量，后来的口令不会被先结束的口令把音量放回去。 */
  holds: number;
  /** 每次 quiet 递增；第二轮 stop 和守护任务据此发现自己已被新口令取代。 */
  gen: number;
  muted: boolean;
  volume: number;
  muting: Promise<void> | null;
  halting: Promise<void> | null;
  restoring: Promise<void> | null;
  /** 米家静音的串行链：静音、解除都排在前一次后面。 */
  deepChain: Promise<unknown>;
  deepOn: boolean;
  deepInfo?: { did: string; hardware: string };
  /** 最近一次把歌推给音箱的时刻，0 = 还没推。 */
  pushedAt: number;
  settling: boolean;
}

export interface HushLease {
  /** 这条口令处理完了。歌已推出的情况下继续由守护任务收尾；没推歌（没匹配、失败、被取代）则立即恢复音量。可重复调用。 */
  end(): Promise<void>;
}

export class SongHush {
  private devices = new Map<string, DeviceHush>();
  private known = new Map<string, { volume: number; at: number }>();
  private pending = new Map<string, Pending>();
  private loaded: Promise<void> | null = null;
  private writing: Promise<void> = Promise.resolve();
  private timer: any = null;
  private installed = false;
  private closed = false;

  constructor(
    private accounts: AccountManager,
    private mina: MinaService,
    private players: PlaylistManagerMap,
    private strongModels: () => Promise<string[]> | string[] = () => [],
  ) {}

  // ===== 生命周期 =====

  start(): void {
    this.install();
    void this.load();
    void this.seedKnown();
    const tick = async (): Promise<void> => {
      if (this.closed) return;
      try {
        await this.recoverOnce();
      } catch (e) {
        songloft.log.warn('[SongHush] recover failed: ' + String(e));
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
    const held = Array.from(this.devices.values()).filter(d => d.muted || d.deepOn);
    await Promise.race([Promise.all(held.map(d => this.restore(d))), sleep(4000)]);
  }

  // ===== 对外接口 =====

  /**
   * 听到一条点歌口令（还没决定谁回答）：立刻静音，600ms 后再停一轮。
   * 后面所有的「推歌前解除米家静音、推歌后确认再恢复、守护」都由 install() 挂的钩子完成。
   * 调用方必须在口令处理完（不论结果）时 end()。
   */
  quiet(account: string, device: string, current: () => boolean = () => true): HushLease {
    if (this.closed) return { end: async () => {} };
    const d = this.device(account, device);
    d.holds++;
    const gen = ++d.gen;
    d.pushedAt = 0;
    // 先入队音量 0，再安排第二轮 stop；第一轮 stop 由点歌流程自己的 stopPlay 完成（executePlay* 都会先停）。
    this.startMute(d);
    const state = { ended: false };
    d.halting = this.stopAgain(d, gen, current, () => state.ended);
    return {
      end: async () => {
        if (state.ended) return;
        state.ended = true;
        await this.release(d);
      },
    };
  }

  // ===== 静音 =====

  private key(account: string, device: string): string {
    return JSON.stringify([account, device]);
  }

  private device(account: string, device: string): DeviceHush {
    const key = this.key(account, device);
    let d = this.devices.get(key);
    if (!d) {
      d = {
        account, device, holds: 0, gen: 0, muted: false, volume: -1,
        muting: null, halting: null, restoring: null,
        deepChain: Promise.resolve(), deepOn: false, pushedAt: 0, settling: false,
      };
      this.devices.set(key, d);
    }
    return d;
  }

  /** 只要还有口令或守护任务拿着这台音箱，就返回它的状态。 */
  private active(account: string, device: string): DeviceHush | null {
    const d = this.devices.get(this.key(account, device));
    return d && d.holds > 0 ? d : null;
  }

  private client(account: string): MinaHTTPClient | null {
    return this.accounts.getMinaClient(account) as MinaHTTPClient | null;
  }

  private internals(): MinaInternals {
    return this.mina as unknown as MinaInternals;
  }

  private startMute(d: DeviceHush): void {
    if (d.muting) return;
    const run: Promise<void> = this.mute(d)
      .catch(e => songloft.log.warn('[SongHush] mute failed: ' + String(e)))
      .finally(() => { if (d.muting === run) d.muting = null; });
    d.muting = run;
  }

  /**
   * 音量已知就在同一个 tick 里把 setVolume(0) 入队（不能让任何 await 排在前面，否则后面的 stop 会抢在静音之前）；
   * 不知道才先读一次设备。
   */
  private mute(d: DeviceHush): Promise<void> {
    if (d.muted) return Promise.resolve();
    const client = this.client(d.account);
    if (!client) return Promise.resolve();
    const volume = this.knownVolume(d);
    if (volume !== undefined) return this.muteTo(d, client, volume);
    return (async () => {
      const read = await this.readVolume(d, client);
      if (read !== undefined) await this.muteTo(d, client, read);
    })();
  }

  private async muteTo(d: DeviceHush, client: MinaHTTPClient, volume: number): Promise<void> {
    if (volume <= 0) return; // 本来就是静音：不动
    d.volume = volume;
    d.muted = true;
    this.remember(d); // 先记下原音量再发静音；落盘不等待
    const volumeOk = client.setVolume(d.device, 0); // 同一 tick 入队
    this.deepen(d, client);
    const ok = await volumeOk;
    if (ok) songloft.log.info(`[SongHush] 已静音 device=${d.device} 原音量=${volume}`);
    else songloft.log.warn(`[SongHush] 静音没有成功 device=${d.device}（可能仍会生效，按已静音处理并在结束时恢复）`);
  }

  /**
   * 同步可得的原音量：残留的待恢复值 > 状态缓存的新鲜值 > 上次恢复/启动时记下的值。
   * 对应 TrackFerry 的 PendingVolume / e.volume(dev)：不为了一次读数延迟首个静音指令。
   */
  private knownVolume(d: DeviceHush): number | undefined {
    const key = this.key(d.account, d.device);
    const inherited = this.pending.get(key)?.volume;
    if (inherited !== undefined && inherited > 0) return inherited;
    const cached = getDeviceStatusCache(d.account, d.device) as { volume?: number; timestamp?: number } | null | undefined;
    if (cached && typeof cached.volume === 'number' && cached.volume > 0
      && typeof cached.timestamp === 'number' && Date.now() - cached.timestamp < VOLUME_FRESH_MS) {
      return cached.volume;
    }
    const known = this.known.get(key);
    if (known && Date.now() - known.at < VOLUME_KNOWN_MS) return known.volume;
    return undefined;
  }

  private async readVolume(d: DeviceHush, client: MinaHTTPClient): Promise<number | undefined> {
    try {
      const volume = await client.getVolume(d.device);
      return volume > 0 ? volume : undefined;
    } catch {
      return undefined;
    }
  }

  // ===== 米家深层静音（仅顽固型号）=====

  private async wantsDeep(hardware: string): Promise<boolean> {
    const model = (hardware || '').trim().toUpperCase();
    if (!model) return false;
    if (STUBBORN_MODELS.has(model)) return true;
    try {
      return (await this.strongModels()).some(item => item.trim().toUpperCase() === model);
    } catch {
      return false;
    }
  }

  /** 不等它：米家静音与音量归零并行，结果记在 d.deepOn。 */
  private deepen(d: DeviceHush, client: MinaHTTPClient): void {
    d.deepChain = d.deepChain.then(async () => {
      if (this.closed) return;
      const identity = await this.internals().getDeviceIdentity(client, d.device);
      if (!(await this.wantsDeep(identity.hardware))) return;
      const spec = getSpeakerHushSpec(identity.hardware);
      if (!spec || !identity.miotDID) return;
      if (!(await this.internals().ensureXiaomiIOToken(d.account, client))) return;
      const miio = new MiIOClient(client.getTokenInfo());
      // 本来就静音或读不到时不碰米家静音（解除时会把用户自己设的静音一起解掉），只靠音量。
      if (await miio.getSpeakerMute(identity.miotDID) !== false) return;
      const [muted] = await Promise.all([
        miio.setSpeakerMute(identity.miotDID, true),
        miio.pauseSpeakerForIntercom(identity.miotDID, identity.hardware),
      ]);
      if (muted) {
        d.deepOn = true;
        d.deepInfo = { did: identity.miotDID, hardware: identity.hardware };
        this.remember(d);
      } else {
        songloft.log.warn(`[SongHush] 米家静音没有成功 device=${d.device}`);
      }
    }).catch(e => songloft.log.warn('[SongHush] deep mute failed: ' + String(e)));
  }

  /** 解除米家静音（排在还在路上的静音后面）。没有静音可解除也算成功。 */
  private undeepen(d: DeviceHush): Promise<boolean> {
    const run = d.deepChain.then(async (): Promise<boolean> => {
      const info = d.deepInfo;
      if (!d.deepOn || !info) return true;
      const client = this.client(d.account);
      if (!client) return false;
      if (!(await this.internals().ensureXiaomiIOToken(d.account, client))) return false;
      const ok = await new MiIOClient(client.getTokenInfo()).setSpeakerMute(info.did, false);
      if (ok) {
        d.deepOn = false;
        d.deepInfo = undefined;
        this.remember(d);
      }
      return ok;
    }).catch((e): boolean => {
      songloft.log.warn('[SongHush] lift deep mute failed: ' + String(e));
      return false;
    });
    d.deepChain = run;
    return run;
  }

  // ===== 第二轮 stop =====

  /**
   * TrackFerry 的 stop2：第一轮由点歌流程自己的 stopPlay 完成，这里过 600ms 写再停一轮，
   * 覆盖「回答讲完后小爱自己接着放歌单」。口令已结束（未匹配、交还小爱）或被新口令取代时不再停。
   */
  private async stopAgain(d: DeviceHush, gen: number, current: () => boolean, ended: () => boolean): Promise<void> {
    const wanted = () => !this.closed && d.gen === gen && current() && !ended();
    try {
      await sleep(SETTLE_MS);
      if (!wanted()) return;
      const client = this.client(d.account);
      if (!client) return;
      const result = await client.playerStopGuarded(d.device, wanted, true);
      songloft.log.info(`[SongHush] stop2 device=${d.device} result=${result}`);
    } catch (e) {
      songloft.log.warn('[SongHush] stop2 failed: ' + String(e));
    }
  }

  // ===== 推歌前 / 推歌后 =====

  /** 推歌前：等静音和第二轮 stop 落定，再解除米家静音（推歌时只剩音量 0）。 */
  private async beforePush(d: DeviceHush): Promise<void> {
    await settled(d.muting, PUSH_WAIT_MS);
    await settled(d.halting, PUSH_WAIT_MS);
    for (let i = 0; i < 2; i++) {
      if (await this.undeepen(d)) return;
    }
    songloft.log.warn(`[SongHush] 米家静音没能在推歌前解除 device=${d.device}`);
  }

  private afterPush(d: DeviceHush, ok: boolean): void {
    if (!ok || d.holds <= 0) return;
    d.pushedAt = Date.now();
    if (d.settling) return; // 守护任务里的重推：只更新计时
    d.settling = true;
    d.holds++; // 守护任务拿着音箱，直到确认出声或超时
    const gen = d.gen;
    void this.settle(d, gen)
      .catch(e => songloft.log.warn('[SongHush] settle failed: ' + String(e)))
      .finally(() => {
        d.settling = false;
        void this.release(d);
      });
  }

  /**
   * 推歌后的守护（TrackFerry 的 guard 循环）：
   * - 音箱在放我们的流：确认，把音量放回来；再看一眼没被抢回就收工；
   * - 音箱在放别人的流（小爱的歌单抢回来了）：连续两次都是就停掉重推，最多 MAX_REPLAYS 次；
   * - 迟迟没确认：到 UNMUTE_MAX_MS 也放回音量，不能让音箱一直哑着。
   */
  private async settle(d: DeviceHush, gen: number): Promise<void> {
    const pm = this.players.get(d.account, d.device) ?? null;
    let revision = pm ? pm.getPlaybackRevision() : undefined;
    let seenPush = d.pushedAt;
    let confirmed = false;
    let foreign = 0;
    let replays = 0;
    while (!this.closed && Date.now() - d.pushedAt < GUARD_MS) {
      await sleep(POLL_MS);
      if (this.closed || d.gen !== gen) return; // 新口令接手了
      if (d.pushedAt !== seenPush) { // 别处重推过：重新计
        seenPush = d.pushedAt;
        confirmed = false;
        foreign = 0;
        revision = pm ? pm.getPlaybackRevision() : undefined;
      }
      let status = -1;
      let duration = 0;
      try {
        const state = await this.mina.getPlayState(d.account, d.device, { verify: true });
        status = state.status;
        duration = state.duration;
      } catch { /* 这一轮读不到，下一轮再看 */ }
      if (this.closed || d.gen !== gen) return;
      const playing = status === 1;
      // 只有我们这边确实在播、且期间没被别的操作换掉，才有资格说「这是别人的流」。
      const ours = !pm || (pm.isPlaying() && pm.getPlaybackRevision() === revision);
      const isForeign = playing && !!pm && ours
        && (pm as any).matchDeviceStream?.({ status: 1, duration }) === 'foreign';
      if (isForeign) {
        confirmed = false;
        foreign++;
        if (foreign >= 2 && replays < MAX_REPLAYS) {
          replays++;
          foreign = 0;
          songloft.log.warn(`[SongHush] 小爱抢回了播放，停掉重推 device=${d.device} 第${replays}次`);
          await this.mina.stopPlay(d.account, d.device).catch(() => false);
          if (this.closed || d.gen !== gen) return;
          try {
            await pm!.replayCurrent(0);
          } catch (e) {
            songloft.log.warn('[SongHush] replay failed: ' + String(e));
          }
          revision = pm ? pm.getPlaybackRevision() : undefined;
        }
        continue;
      }
      foreign = 0;
      if (confirmed) return; // 确认后又看了一眼，没有被抢回
      if (playing && ours) {
        confirmed = true;
        songloft.log.info(`[SongHush] 确认在放我们的流 device=${d.device}，恢复音量`);
        await this.restore(d);
        continue;
      }
      if (Date.now() - d.pushedAt >= UNMUTE_MAX_MS) await this.restore(d);
    }
  }

  // ===== 恢复 =====

  /** 一份持有结束：没有别的口令/守护任务拿着了才恢复。 */
  private async release(d: DeviceHush): Promise<void> {
    d.holds = Math.max(0, d.holds - 1);
    if (d.holds > 0) return;
    await settled(d.muting, PUSH_WAIT_MS);
    await this.restore(d);
  }

  private restore(d: DeviceHush): Promise<void> {
    if (!d.muted && !d.deepOn) return Promise.resolve();
    if (d.restoring) return d.restoring;
    const run: Promise<void> = this.doRestore(d)
      .catch(e => songloft.log.warn('[SongHush] restore failed: ' + String(e)))
      .finally(() => { if (d.restoring === run) d.restoring = null; });
    d.restoring = run;
    return run;
  }

  private async doRestore(d: DeviceHush): Promise<void> {
    const client = this.client(d.account);
    if (!client) return;
    // 先解除米家静音（通常推歌前已解除）：它可能顺带改音量，所以要在恢复音量之前。
    const lifted = d.deepOn ? await this.undeepen(d) : false;
    for (let i = 0; i < RESTORE_TRIES; i++) {
      if (i > 0) await sleep(300);
      if (!d.muted) return; // 期间用户亲手改了音量，以它为准
      const target = d.volume;
      if (await client.setVolume(d.device, target)) {
        d.muted = false;
        this.known.set(this.key(d.account, d.device), { volume: target, at: Date.now() });
        this.forget(d);
        if (lifted) {
          // 解除米家静音可能在应答之后才生效，再看一眼。
          await sleep(LIFT_LAG_MS);
          const now = await client.getVolume(d.device).catch(() => -1);
          if (now >= 0 && now < target) await client.setVolume(d.device, target);
        }
        songloft.log.info(`[SongHush] 已恢复音量 device=${d.device} 音量=${target}`);
        return;
      }
    }
    songloft.log.warn(`[SongHush] 恢复音量没有成功 device=${d.device}，留待后台重试`);
  }

  // ===== 与 MinaService 的衔接 =====

  /**
   * 给 MinaService 实例的方法挂钩子（不改 service.ts）：
   * - playURL / playURLs：推歌前 beforePush，推歌后 afterPush（启动守护）。分组的 playURLs 先把所有成员的
   *   beforePush 等完，再进入原实现，不影响它「先全部入队再释放占位」的时序；
   * - textToSpeech：播报前先恢复音量，否则「未找到歌曲」这类提示是哑的；
   * - setVolume：用户亲手设了音量，以它为准，不再恢复旧值；
   * - getVolume：静音期间返回原音量，避免 syncVolumeFromDevice 把 0 当成设备音量写进配置。
   */
  private install(): void {
    if (this.installed) return;
    this.installed = true;
    const mina = this.mina as any;

    const playURL = mina.playURL.bind(mina);
    mina.playURL = async (account: string, device: string, url: string, song?: unknown, current?: () => boolean) => {
      const d = this.active(account, device);
      if (d) await this.beforePush(d);
      const ok = await playURL(account, device, url, song, current);
      if (d) this.afterPush(d, ok === true);
      return ok;
    };

    const playURLs = mina.playURLs.bind(mina);
    mina.playURLs = async (targets: Array<{ account_id: string; device_id: string }>, url: string, song?: unknown, current?: () => boolean) => {
      const held = targets.map(t => this.active(t.account_id, t.device_id));
      await Promise.all(held.map(d => d ? this.beforePush(d) : Promise.resolve()));
      const results: boolean[] = await playURLs(targets, url, song, current);
      held.forEach((d, index) => { if (d) this.afterPush(d, results[index] === true); });
      return results;
    };

    const speak = mina.textToSpeech.bind(mina);
    mina.textToSpeech = async (account: string, device: string, text: string, current?: () => boolean) => {
      const d = this.active(account, device);
      if (d && (d.muted || d.deepOn)) {
        await settled(d.muting, PUSH_WAIT_MS);
        await settled(d.halting, PUSH_WAIT_MS);
        await this.restore(d);
      }
      return speak(account, device, text, current);
    };

    const setVolume = mina.setVolume.bind(mina);
    mina.setVolume = (account: string, device: string, volume: number) => {
      const d = this.devices.get(this.key(account, device));
      if (d && d.muted) {
        d.muted = false;
        this.forget(d);
      }
      return setVolume(account, device, volume);
    };

    const getVolume = mina.getVolume.bind(mina);
    mina.getVolume = async (account: string, device: string) => {
      const d = this.devices.get(this.key(account, device));
      return d && d.muted ? d.volume : getVolume(account, device);
    };
  }

  // ===== 落盘与找回 =====

  private load(): Promise<void> {
    this.loaded ||= (async () => {
      try {
        const raw = await songloft.storage.get(STORAGE_KEY);
        if (!raw) return;
        const list = JSON.parse(raw as string) as Pending[];
        if (!Array.isArray(list)) return;
        for (const entry of list) {
          if (entry && entry.account && entry.device && entry.volume > 0) {
            this.pending.set(this.key(entry.account, entry.device), entry);
          }
        }
      } catch (e) {
        songloft.log.warn('[SongHush] load pending failed: ' + String(e));
      }
    })();
    return this.loaded;
  }

  private remember(d: DeviceHush): void {
    if (d.volume <= 0) return;
    this.pending.set(this.key(d.account, d.device), {
      account: d.account, device: d.device, volume: d.volume, deep: d.deepOn ? d.deepInfo : undefined, since: Date.now(),
    });
    this.persist();
  }

  private forget(d: DeviceHush): void {
    if (this.pending.delete(this.key(d.account, d.device))) this.persist();
  }

  private persist(): void {
    const body = JSON.stringify(Array.from(this.pending.values()));
    this.writing = this.writing
      .catch(() => {})
      .then(() => songloft.storage.set(STORAGE_KEY, body))
      .then(() => {})
      .catch(e => songloft.log.warn('[SongHush] persist failed: ' + String(e)));
  }

  /** 启动时把配置里记着的音量当作「已知音量」，第一条点歌口令就不用先读一次设备再静音。 */
  private async seedKnown(): Promise<void> {
    try {
      for (const brief of await this.accounts.getAccounts()) {
        const account = await this.accounts.getAccount(brief.id);
        for (const device of account?.devices ?? []) {
          if (device.volume > 0 && !this.known.has(this.key(brief.id, device.device_id))) {
            this.known.set(this.key(brief.id, device.device_id), { volume: device.volume, at: Date.now() });
          }
        }
      }
    } catch (e) {
      songloft.log.warn('[SongHush] seed volumes failed: ' + String(e));
    }
  }

  /**
   * 找回被留在静音里的音箱（上一个进程崩了、热重载、恢复一直没成功）。
   * 正被口令或守护任务占着的设备不碰。留有米家静音的先解除（它可能改音量）；
   * 当前音量已不低于原音量，说明有人调回去了，只清记录。
   */
  private async recoverOnce(): Promise<void> {
    await this.load();
    for (const [key, entry] of Array.from(this.pending)) {
      const d = this.devices.get(key);
      if (d && (d.holds > 0 || d.restoring)) continue;
      const client = this.client(entry.account);
      if (!client) continue;
      if (entry.deep) {
        if (!(await this.internals().ensureXiaomiIOToken(entry.account, client))) continue;
        if (!(await new MiIOClient(client.getTokenInfo()).setSpeakerMute(entry.deep.did, false))) continue;
        await sleep(LIFT_LAG_MS);
      }
      const current = await client.getVolume(entry.device).catch(() => -1);
      if (current < 0) continue;
      if (d && d.holds > 0) continue; // 读音量期间有新口令进来
      if (current < entry.volume && !(await client.setVolume(entry.device, entry.volume))) continue;
      this.pending.delete(key);
      this.persist();
      if (d) {
        d.muted = false;
        d.deepOn = false;
        d.deepInfo = undefined;
      }
      this.known.set(key, { volume: entry.volume, at: Date.now() });
      songloft.log.info(`[SongHush] 已恢复留下的静音 device=${entry.device} 音量=${entry.volume}`);
    }
  }
}
