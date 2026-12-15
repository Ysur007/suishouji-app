import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  applyVoiceResults,
  composeVoiceText,
  speechRecognitionCtor,
  startVoiceSession,
  voiceCursorAfter,
  voiceErrorMessage,
  voiceInputSupported,
  voicePhaseReducer,
  type SpeechRecognitionLike,
  type VoiceResultEvent,
} from '../src/lib/voice.js';

/** 造一个 mock onresult 事件：results 为 [转写, 是否final] 列表 */
function resultEvent(items: Array<[string, boolean]>, resultIndex = 0): VoiceResultEvent {
  return {
    resultIndex,
    results: items.map(([transcript, isFinal]) => ({
      isFinal,
      length: 1,
      0: { transcript },
    })),
  };
}

describe('语音转写拼接', () => {
  test('interim 实时显示、final 落定后不重复计入', () => {
    let s = startVoiceSession('', 0);
    s = applyVoiceResults(s, resultEvent([['明天', false]]));
    assert.equal(composeVoiceText(s), '明天');
    s = applyVoiceResults(s, resultEvent([['明天开会', false]]));
    assert.equal(composeVoiceText(s), '明天开会');
    s = applyVoiceResults(s, resultEvent([['明天开会。', true]]));
    assert.equal(composeVoiceText(s), '明天开会。');
    // 同一 final 随后续事件再次出现，不应重复
    s = applyVoiceResults(s, resultEvent([['明天开会。', true], ['带上电脑', false]], 1));
    assert.equal(composeVoiceText(s), '明天开会。带上电脑');
    s = applyVoiceResults(s, resultEvent([['明天开会。', true], ['带上电脑。', true]], 1));
    assert.equal(composeVoiceText(s), '明天开会。带上电脑。');
    assert.equal(s.interimText, '');
  });

  test('光标处插入，不覆盖已有文字', () => {
    let s = startVoiceSession('记得买牛奶和鸡蛋', 5);
    s = applyVoiceResults(s, resultEvent([['面包、', true]]));
    assert.equal(composeVoiceText(s), '记得买牛奶面包、和鸡蛋');
    assert.equal(voiceCursorAfter(s), 5 + '面包、'.length);
  });

  test('追加到已有文字末尾，取消可还原 base', () => {
    let s = startVoiceSession('今天的想法：', 6);
    s = applyVoiceResults(s, resultEvent([['先做语音输入', false]]));
    assert.equal(composeVoiceText(s), '今天的想法：先做语音输入');
    assert.equal(s.base, '今天的想法：');
  });

  test('拉丁词相邻补空格，中文不补', () => {
    let s = startVoiceSession('hello', 5);
    s = applyVoiceResults(s, resultEvent([['world', true]]));
    assert.equal(composeVoiceText(s), 'hello world');

    let s2 = startVoiceSession('', 0);
    s2 = applyVoiceResults(s2, resultEvent([['hello', true], ['world', true]], 1));
    assert.equal(composeVoiceText(s2), 'hello world');

    let s3 = startVoiceSession('', 0);
    s3 = applyVoiceResults(s3, resultEvent([['你好', true], ['世界', true]], 1));
    assert.equal(composeVoiceText(s3), '你好世界');
  });

  test('insertAt 越界被夹回合法范围，空转写不改变文字', () => {
    const s = startVoiceSession('abc', 99);
    assert.equal(s.insertAt, 3);
    const s2 = applyVoiceResults(s, resultEvent([['  ', false]]));
    assert.equal(composeVoiceText(s2), 'abc');
    assert.equal(voiceCursorAfter(s2), 3);
  });
});

describe('语音状态机', () => {
  test('idle → listening → stopping → idle，重复操作不乱跳', () => {
    let p = voicePhaseReducer('idle', { type: 'stop' });
    assert.equal(p, 'idle');
    p = voicePhaseReducer(p, { type: 'start' });
    assert.equal(p, 'listening');
    p = voicePhaseReducer(p, { type: 'start' });
    assert.equal(p, 'listening');
    p = voicePhaseReducer(p, { type: 'stop' });
    assert.equal(p, 'stopping');
    p = voicePhaseReducer(p, { type: 'cancel' });
    assert.equal(p, 'stopping');
    p = voicePhaseReducer(p, { type: 'ended' });
    assert.equal(p, 'idle');
  });

  test('引擎无声自停或报错直接回 idle', () => {
    assert.equal(voicePhaseReducer('listening', { type: 'ended' }), 'idle');
    assert.equal(voicePhaseReducer('listening', { type: 'error' }), 'idle');
    assert.equal(voicePhaseReducer('listening', { type: 'cancel' }), 'stopping');
  });
});

describe('能力检测与错误文案', () => {
  class FakeRecognition implements SpeechRecognitionLike {
    lang = '';
    continuous = false;
    interimResults = false;
    maxAlternatives = 1;
    onresult = null;
    onerror = null;
    onend = null;
    onstart = null;
    start() {}
    stop() {}
    abort() {}
  }

  test('标准名与 webkit 前缀都能取到，不支持返回 null', () => {
    assert.equal(speechRecognitionCtor({ SpeechRecognition: FakeRecognition }), FakeRecognition);
    assert.equal(speechRecognitionCtor({ webkitSpeechRecognition: FakeRecognition }), FakeRecognition);
    assert.equal(speechRecognitionCtor({}), null);
    assert.equal(voiceInputSupported({}), false);
    assert.equal(
      voiceInputSupported({ webkitSpeechRecognition: FakeRecognition, navigator: { userAgent: 'Chrome' } }),
      true,
    );
  });

  test('Electron / Capacitor 壳优雅降级为不支持', () => {
    assert.equal(
      voiceInputSupported({
        webkitSpeechRecognition: FakeRecognition,
        navigator: { userAgent: 'Mozilla/5.0 Electron/45.0' },
      }),
      false,
    );
    assert.equal(
      voiceInputSupported({
        webkitSpeechRecognition: FakeRecognition,
        Capacitor: { isNativePlatform: () => true },
      }),
      false,
    );
    assert.equal(
      voiceInputSupported({
        webkitSpeechRecognition: FakeRecognition,
        Capacitor: { isNativePlatform: () => false },
      }),
      true,
    );
  });

  test('权限被拒等错误有友好文案，主动取消/没说话静默', () => {
    assert.match(voiceErrorMessage('not-allowed') ?? '', /麦克风权限/);
    assert.match(voiceErrorMessage('audio-capture') ?? '', /麦克风/);
    assert.match(voiceErrorMessage('network') ?? '', /网络/);
    assert.equal(voiceErrorMessage('aborted'), null);
    assert.equal(voiceErrorMessage('no-speech'), null);
    assert.ok(voiceErrorMessage('something-else'));
  });
});
