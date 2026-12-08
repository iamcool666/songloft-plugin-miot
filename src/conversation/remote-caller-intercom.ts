import type { ConversationMessage } from '../types';
import { INTERCOM_ENTER, INTERCOM_ENTER_WORD, INTERCOM_EXIT, INTERCOM_EXIT_WORD, isIntercomCommandType } from '../voicecmd/defaults';
import { conversationQuery } from './query';
import type { ConfigManager } from '../config/manager';

const CALLER_ENTRY = 'remote-caller';
const MESSAGE_ACTION = 'miot.intercom.message';
const MODE_ACTION = 'miot.intercom.mode';
const IDLE_TIMEOUT_MS = 60_000;
/** 识别结果连续静默 3 秒后，合并为一条消息发送。 */
const MESSAGE_QUIET_MS = 3_000;

interface IntercomSession {
  accountId: string;
  deviceId: string;
  deviceName: string;
  timer: any;
  flushTimer: any;
  lastMessageAt: number;
  pendingText: string;
  pendingId: string;
  pendingTimestamp: number;
}

function normalizeCommand(text: string): string {
  return text.trim().replace(/[。！!？?，,、\\s]+$/g, '');
}

function sessionKey(accountId: string, deviceId: string): string {
  return accountId + ':' + deviceId;
}

/**
 * 对讲模式在 Miot 服务端运行，不依赖 Caller 页面是否打开。
 * 只有进入模式后的普通识别文本会转发；控制词不会进入聊天记录。
 * 连续识别片段会先缓冲，静默 3 秒后合并发送，避免一句话被拆成多条消息。
 */
export class RemoteCallerIntercom {
  private sessions = new Map<string, IntercomSession>();

  constructor(
    private config: ConfigManager,
    private speak: (accountId: string, deviceId: string, text: string) => Promise<unknown>,
  ) {}

  async handle(message: ConversationMessage): Promise<boolean> {
    const text = conversationQuery(message);
    const command = normalizeCommand(text);
    const key = sessionKey(message.account_id, message.device_id);
    let enter = command === INTERCOM_ENTER_WORD;
    let exit = command === INTERCOM_EXIT_WORD;
    if (command && !enter && !exit) {
      try {
        const aliases = (await this.loadCommands()).filter(item =>
          isIntercomCommandType(item.type) && item.enabled &&
          Array.isArray(item.keywords) &&
          item.keywords.some(word => typeof word === 'string' && normalizeCommand(word) === command));
        enter = aliases.some(item => item.type === INTERCOM_ENTER);
        exit = aliases.some(item => item.type === INTERCOM_EXIT);
      } catch (error) {
        songloft.log.warn('[RemoteCallerIntercom] loading voice commands failed: ' + String(error));
      }
    }
    const session = this.sessions.get(key);
    const voiceCommands = await this.config.getVoiceCommands();
    const matches = (type: string) => voiceCommands.some(item =>
      item.type === type && item.enabled !== false &&
      (Array.isArray(item.keywords) ? item.keywords : []).some(keyword => normalizeCommand(keyword) === command),
    );

    if (matches('remote_caller_intercom_enter')) {
      if (!session) {
        const next: IntercomSession = {
          accountId: message.account_id,
          deviceId: message.device_id,
          deviceName: message.device_name || '',
          timer: null,
          flushTimer: null,
          lastMessageAt: 0,
          pendingText: '',
          pendingId: '',
          pendingTimestamp: 0,
        };
        this.sessions.set(key, next);
        await this.sendMode(next, true, 'voice');
        void this.speak(next.accountId, next.deviceId, '已进入对讲模式，请说。')
          .catch(error => songloft.log.warn('[RemoteCallerIntercom] enter prompt failed: ' + String(error)));
        songloft.log.info('[RemoteCallerIntercom] entered device=' + next.deviceId);
      }
      return true;
    }

    if (matches('remote_caller_intercom_exit')) {
      if (session) await this.exit(key, session, 'voice');
      return true;
    }

    if (!session) return false;

    // 模式中接管该设备的识别文本，避免同时被音乐/聊天语音引擎处理。
    if (!text) return true;

    session.lastMessageAt = Date.now();
    this.armTimeout(key, session);
    this.bufferMessage(key, session, message, text);
    return true;
  }

  private bufferMessage(key: string, session: IntercomSession, message: ConversationMessage, text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;

    // 兼容识别服务返回“累计文本”或“分段文本”两种形式。
    // 累计文本以当前缓冲区开头时直接更新；旧片段则忽略；独立片段直接拼接（中文无需插入空格）。
    if (!session.pendingText) {
      session.pendingText = trimmed;
    } else if (trimmed.startsWith(session.pendingText)) {
      session.pendingText = trimmed;
    } else if (!session.pendingText.startsWith(trimmed) && !session.pendingText.endsWith(trimmed)) {
      session.pendingText += trimmed;
    }
    session.pendingId = message.message?.request_id || session.pendingId ||
      key + ':' + String(message.message?.timestamp_ms || session.lastMessageAt);
    session.pendingTimestamp = message.message?.timestamp_ms || session.lastMessageAt;

    if (session.flushTimer) clearTimeout(session.flushTimer);
    session.flushTimer = setTimeout(() => {
      if (this.sessions.get(key) !== session) return;
      void this.flushMessage(session);
    }, MESSAGE_QUIET_MS);
  }

  private async flushMessage(session: IntercomSession): Promise<void> {
    if (session.flushTimer) clearTimeout(session.flushTimer);
    session.flushTimer = null;
    const text = session.pendingText.trim();
    if (!text) return;

    const payload = {
      id: session.pendingId || session.deviceId + ':' + String(session.lastMessageAt),
      timestamp: session.pendingTimestamp || session.lastMessageAt,
      account_id: session.accountId,
      device_id: session.deviceId,
      device_name: session.deviceName,
      text,
    };
    session.pendingText = '';
    session.pendingId = '';
    session.pendingTimestamp = 0;

    try {
      await songloft.comm.send(CALLER_ENTRY, MESSAGE_ACTION, payload);
    } catch (error) {
      songloft.log.error('[RemoteCallerIntercom] message delivery failed device=' + session.deviceId + ': ' + String(error));
    }
  }

  private armTimeout(key: string, session: IntercomSession): void {
    if (session.timer) clearTimeout(session.timer);
    session.timer = setTimeout(() => {
      const current = this.sessions.get(key);
      if (current !== session) return;
      void this.exit(key, session, 'timeout');
    }, IDLE_TIMEOUT_MS);
  }

  private async exit(key: string, session: IntercomSession, reason: 'voice' | 'timeout'): Promise<void> {
    if (this.sessions.get(key) !== session) return;
    this.sessions.delete(key);
    if (session.timer) clearTimeout(session.timer);
    if (session.flushTimer) clearTimeout(session.flushTimer);
    session.timer = null;
    session.flushTimer = null;
    // 退出前先发送尚未完成静默等待的内容，避免最后一句话丢失。
    await this.flushMessage(session);
    await this.sendMode(session, false, reason);
    const prompt = reason === 'timeout' ? '对讲模式已超时退出。' : '已退出对讲模式。';
    void this.speak(session.accountId, session.deviceId, prompt)
      .catch(error => songloft.log.warn('[RemoteCallerIntercom] exit prompt failed: ' + String(error)));
    songloft.log.info('[RemoteCallerIntercom] exited device=' + session.deviceId + ' reason=' + reason);
  }

  private async sendMode(session: IntercomSession, active: boolean, reason: string): Promise<void> {
    try {
      await songloft.comm.send(CALLER_ENTRY, MODE_ACTION, {
        account_id: session.accountId,
        device_id: session.deviceId,
        device_name: session.deviceName,
        active,
        reason,
        timestamp: Date.now(),
      });
    } catch (error) {
      songloft.log.warn('[RemoteCallerIntercom] mode event delivery failed: ' + String(error));
    }
  }

  close(): void {
    for (const session of this.sessions.values()) {
      if (session.timer) clearTimeout(session.timer);
      if (session.flushTimer) clearTimeout(session.flushTimer);
    }
    this.sessions.clear();
  }
}
