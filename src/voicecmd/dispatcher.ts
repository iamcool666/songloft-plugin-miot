import type { ConversationMessage } from '../types';
import type { ConfigManager } from '../config/manager';
import type { MusicCommandService } from '../music/service';
import type { AIChatService } from '../chat/service';
import type { PlaybackCoordinator } from '../playback/coordinator';
import type { AnswerHush, HushLease } from '../playback/answer_hush';
import { DEFAULT_CHAT_CONFIG, chatScope } from '../chat/types';
import {
  conversationQuery,
  hasExplicitMusicRequest,
  traceConversation,
} from '../conversation/query';

/** 这几类口令是点歌：小爱也会接话，需要第一时间压住她的回答。 */
const PLAY_COMMAND_TYPES = new Set(['play_song', 'play_artist', 'play_playlist']);

/** 监听只提交任务；每设备最新消息使旧分析失效。 */
export class VoiceDispatcher {
  private versions = new Map<string, number>();
  private seen = new Map<string, number>();
  private closed = false;
  constructor(private config: ConfigManager, private music: MusicCommandService, private chat: AIChatService, private playback: PlaybackCoordinator, private hush?: AnswerHush) {
    playback.setOnDeviceControl?.((account, device) => this.invalidateDevice(account, device));
  }
  invalidateDevice(account: string, device: string): void {
    for (const [scope, version] of this.versions) {
      const [a, d] = JSON.parse(scope);
      if (this.playback.sameScope?.(a, d, account, device) || a === account && d === device)
        this.versions.set(scope, version + 1);
    }
    this.music.cancelPendingResume(account, device);
  }
  submit(message: ConversationMessage): void {
    if (this.closed)
      return;
    const text = conversationQuery(message);
    if (!text)
      return;
    const scope = chatScope(message.account_id, message.device_id);
    const id = `${scope}:${message.message.request_id || `${message.message.timestamp_ms}:${text}`}`;
    if (this.seen.has(id))
      return;
    this.seen.set(id, Date.now());
    if (this.seen.size > 1000)
      this.seen.delete(this.seen.keys().next().value!);
    this.invalidateDevice(message.account_id, message.device_id);
    const version = (this.versions.get(scope) || 0) + 1;
    this.versions.set(scope, version);
    this.music.cancelPendingResume(message.account_id, message.device_id);
    const current = () => !this.closed && this.versions.get(scope) === version;
    void this.dispatch(message, text, current).catch(error => songloft.log.warn(`[VoiceDispatcher] failed=${String(error)}`));
  }
  /** 点歌口令：判断得出来就立刻静音并截断小爱的回答，不等搜歌。 */
  private async beginHush(account: string, device: string, text: string, current: () => boolean): Promise<HushLease | null> {
    if (!this.hush || !this.music.isEnabled() || !(await this.hush.isEnabled()))
      return null;
    if (!hasExplicitMusicRequest(text) && !(await this.matchesPlayKeyword(text)))
      return null;
    if (!current())
      return null;
    return this.hush.begin(account, device, current);
  }
  private async matchesPlayKeyword(text: string): Promise<boolean> {
    const commands = await this.config.getVoiceCommands().catch(() => []);
    return commands.some(command => command.enabled && PLAY_COMMAND_TYPES.has(command.type)
      && command.keywords.some(keyword => !!keyword && text.includes(keyword)));
  }
  private async dispatch(message: ConversationMessage, text: string, current: () => boolean): Promise<void> {
    const account = message.account_id, device = message.device_id;
    const config = await this.config.getChatConfig().catch(error => {
      songloft.log.warn(`[VoiceDispatcher] chat_config_failed=${String(error)}`);
      return DEFAULT_CHAT_CONFIG;
    });
    if (!current())
      return;
    const active = this.chat.status(account, device);
    if (config.enabled && /^(停止回答|退出对话|结束对话)[。！!\s]*$/.test(text)) {
      await this.chat.cancel(account, device, true, true);
      return;
    }
    if (config.enabled && /^(停止|停止播放|暂停播放|暂停音乐|暂停|停一下|pause|stop)[。！!\s]*$/.test(text) && ['queued', 'preparing', 'generating', 'speaking', 'resuming'].includes(active.phase)) {
      await this.chat.cancel(account, device, true, false);
      if (current())
        await this.music.handleMessage(message, { deferResume: true, current });
      return;
    }
    if (!current())
      return;
    const fixed = await this.music.fixedControlType?.(text, config.enabled && ['queued', 'preparing', 'generating', 'speaking', 'resuming'].includes(active.phase));
    if (fixed === 'set_volume' && ['queued', 'preparing', 'generating', 'speaking', 'resuming'].includes(active.phase)) {
      if (current())
        await this.music.syncVolumeOnly(account, device);
      return;
    }
    if (fixed || await this.music.hasFixedControl(text)) {
      traceConversation(message, `固定控制：${fixed || '规则匹配'}`);
      if (!current())
        return;
      await this.chat.cancel(account, device, true, false);
      await this.music.handleMessage(message, { deferResume: true, current });
      return;
    }
    const trigger = config.trigger_words
      .filter((word) => text.startsWith(word))
      .sort((a, b) => b.length - a.length)[0];
    const musicRequest = hasExplicitMusicRequest(text);
    if (trigger && musicRequest)
      traceConversation(
        message,
        `明确点歌请求优先，跳过聊天前缀「${trigger}」`,
      );
    if (config.enabled && trigger && !musicRequest) {
      traceConversation(message, `聊天触发词：${trigger}`);
      if (!current()) return;
      const question = text
        .slice(trigger.length)
        .replace(/^[，,：:\s]+/, '')
        .trim();
      if (question)
        await this.chat.submit(account, device, question, true, current);
      return;
    }
    if (!current())
      return;
    // 点歌口令：先压住小爱，再去搜歌。租约以 handOff（歌已下发）或 release（不是我们回答）收尾。
    const lease = await this.beginHush(account, device, text, current);
    try {
      // 新语音先停止旧回答，保留 followup 快照用于分流。
      const release = this.chat.interruptForRouting
        ? await this.chat.interruptForRouting(account, device)
        : await this.chat.cancel(account, device, false, false);
      try {
        if (!current())
          return;
        const canChatFallback = () => config.enabled && (config.fallback_enabled || config.followup_enabled && config.followup_seconds > 0 && active.followup_until > Date.now());
        const handled = await this.music.handleMessage(message, { deferResume: true, current, suppressAnalysisFailureHint: canChatFallback });
        if (!current())
          return;
        if (handled) {
          lease?.handOff();
          return;
        }
        if (canChatFallback()) {
          traceConversation(message, '音乐未匹配，转入聊天（兜底或追问）');
          await this.chat.submit(account, device, text, true, current);
          return;
        }
        traceConversation(message, '未匹配，交还音箱原生处理');
        this.music.resumeUnmatched(account, device);
      }
      finally {
        if (release)
          await release();
      }
    }
    finally {
      // 已 handOff 的租约这里是空操作；其余情况（未匹配、被取代、异常）立刻把音量放回去。
      await lease?.release();
    }
  }
  invalidate(): void { this.versions.clear(); this.playback.invalidate(); }
  close(): void { this.closed = true; this.invalidate(); }
}
