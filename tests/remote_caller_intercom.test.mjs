import assert from 'node:assert/strict';
import test from 'node:test';
import { loader } from './chat_loader.mjs';

const load = loader();
const { RemoteCallerIntercom } = load('../src/conversation/remote-caller-intercom.ts');

function createHarness(t, { speakerHushEnabled = true } = {}) {
  const sent = [];
  const spoken = [];
  const speakerEvents = [];
  let holdMessageSend = false;
  let releaseMessageSend;
  let messageSendStartedResolve;
  const messageSendStarted = new Promise(resolve => { messageSendStartedResolve = resolve; });
  const timers = new Map();
  const original = {
    songloft: globalThis.songloft,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  };
  t.after(() => Object.assign(globalThis, original));

  let timerId = 0;
  globalThis.songloft = {
    comm: {
      send: async (to, action, payload) => {
        sent.push({ to, action, payload });
        if (action === 'miot.intercom.message' && holdMessageSend) {
          messageSendStartedResolve();
          await new Promise(resolve => { releaseMessageSend = resolve; });
        }
      },
    },
    log: { info() {}, warn() {}, error() {} },
  };
  globalThis.setTimeout = (fn, ms) => {
    const id = ++timerId;
    timers.set(id, { fn, ms });
    return id;
  };
  globalThis.clearTimeout = id => timers.delete(id);

  const commands = [
    { type: 'remote_caller_intercom_enter', keywords: ['发信息', '开始呼唤'], enabled: true },
    { type: 'remote_caller_intercom_exit', keywords: ['退出对讲', '结束呼唤'], enabled: true },
  ];
  const intercom = new RemoteCallerIntercom(
    { getVoiceCommands: async () => commands, getConfig: async () => ({ speaker_hush_enabled: speakerHushEnabled }) },
    async (_account, _device, text) => { spoken.push(text); },
    async () => { speakerEvents.push('mute'); return { muted: false, volume: 35, muteManaged: true }; },
    async (_account, _device, original) => { speakerEvents.push('restore:' + original.muted + ':' + original.volume); return true; },
  );
  const message = text => ({
    account_id: 'account-1',
    device_id: 'device-1',
    device_name: '客厅音箱',
    message: {
      request_id: 'req-' + sent.length,
      timestamp_ms: 1700000000000 + sent.length,
      response: { answer: [{ question: text }] },
    },
  });

  return {
    intercom, sent, spoken, speakerEvents, timers, message, commands,
    holdMessageSend: () => { holdMessageSend = true; },
    messageSendStarted,
    releaseMessageSend: () => releaseMessageSend?.(),
  };
}

async function settle() {
  await new Promise(resolve => setImmediate(resolve));
}

test('enter command starts intercom and does not forward the control phrase', async t => {
  const h = createHarness(t);
  assert.equal(await h.intercom.handle(h.message('发信息。')), true);
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].action, 'miot.intercom.mode');
  assert.equal(h.sent[0].payload.active, true);
  assert.deepEqual(h.spoken, ['已进入对讲模式，请说。']);
  h.intercom.close();
});

test('speech fragments are merged and sent after three seconds of silence', async t => {
  const h = createHarness(t);
  await h.intercom.handle(h.message('发信息'));
  await h.intercom.handle(h.message('我今天'));
  await h.intercom.handle(h.message('想吃火锅'));

  const flush = [...h.timers.values()].find(timer => timer.ms === 3_000);
  assert.ok(flush, 'a three-second flush timer should be armed');
  flush.fn();
  await settle();

  const messages = h.sent.filter(item => item.action === 'miot.intercom.message');
  assert.equal(messages.length, 1);
  assert.equal(messages[0].payload.text, '我今天想吃火锅');
  h.intercom.close();
});

test('speaker is muted for a speech burst and restored while the message is being sent', async t => {
  const h = createHarness(t);
  await h.intercom.handle(h.message('发信息'));
  await h.intercom.handle(h.message('请帮我开灯'));

  const flush = [...h.timers.values()].find(timer => timer.ms === 3_000);
  assert.ok(flush);
  h.holdMessageSend();
  flush.fn();
  await h.messageSendStarted;
  await settle();

  // 消息发送仍被人为挂起时，扬声器恢复已经启动并完成。
  assert.deepEqual(h.speakerEvents, ['mute', 'restore:false:35']);
  h.releaseMessageSend();
  await settle();
  assert.equal(h.sent.some(item => item.action === 'miot.intercom.message'), true);
  h.intercom.close();
});


test('speaker hush stays disabled when the setting is off', async t => {
  const h = createHarness(t, { speakerHushEnabled: false });
  await h.intercom.handle(h.message('发信息'));
  await h.intercom.handle(h.message('请帮我开灯'));

  const flush = [...h.timers.values()].find(timer => timer.ms === 3_000);
  assert.ok(flush);
  flush.fn();
  await settle();

  assert.deepEqual(h.speakerEvents, []);
  assert.equal(h.sent.some(item => item.action === 'miot.intercom.message'), true);
  h.intercom.close();
});

test('cumulative speech recognition replaces the shorter partial result', async t => {
  const h = createHarness(t);
  await h.intercom.handle(h.message('发信息'));
  await h.intercom.handle(h.message('今天天气'));
  await h.intercom.handle(h.message('今天天气不错'));

  const flush = [...h.timers.values()].find(timer => timer.ms === 3_000);
  assert.ok(flush);
  flush.fn();
  await settle();

  const messages = h.sent.filter(item => item.action === 'miot.intercom.message');
  assert.equal(messages.length, 1);
  assert.equal(messages[0].payload.text, '今天天气不错');
  h.intercom.close();
});

test('exit flushes the final buffered sentence before leaving intercom', async t => {
  const h = createHarness(t);
  await h.intercom.handle(h.message('发信息'));
  await h.intercom.handle(h.message('最后一句话'));
  await h.intercom.handle(h.message('退出对讲！'));

  assert.deepEqual(
    h.sent.map(item => item.action),
    ['miot.intercom.mode', 'miot.intercom.message', 'miot.intercom.mode'],
  );
  assert.equal(h.sent[1].payload.text, '最后一句话');
  assert.equal(h.sent[2].payload.active, false);
  h.intercom.close();
});

test('sixty seconds after the last recognized text automatically exits mode', async t => {
  const h = createHarness(t);
  await h.intercom.handle(h.message('发信息'));
  await h.intercom.handle(h.message('我在厨房'));

  const idle = [...h.timers.values()].find(timer => timer.ms === 60_000);
  assert.ok(idle, 'the sixty-second idle timer should be armed');
  idle.fn();
  await settle();

  assert.equal(h.sent.at(-1).action, 'miot.intercom.mode');
  assert.equal(h.sent.at(-1).payload.active, false);
  assert.equal(h.sent.at(-1).payload.reason, 'timeout');
  assert.equal(h.sent.find(item => item.action === 'miot.intercom.message').payload.text, '我在厨房');
  assert.equal(h.spoken.at(-1), '对讲模式已超时退出。');
  h.intercom.close();
});

test('custom enter and exit keywords are read from the current voice command config', async t => {
  const h = createHarness(t);
  h.commands[0].keywords.push('开始家庭对讲');
  h.commands[1].keywords.push('结束家庭对讲');

  assert.equal(await h.intercom.handle(h.message('开始家庭对讲')), true);
  assert.equal(await h.intercom.handle(h.message('结束家庭对讲')), true);
  assert.deepEqual(
    h.sent.map(item => item.payload.active),
    [true, false],
  );
  h.intercom.close();
});
