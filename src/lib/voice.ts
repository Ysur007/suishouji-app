/**
 * 语音输入（Web Speech API）纯逻辑：转写拼接、状态机、错误文案、能力检测。
 *
 * 隐私边界：识别由浏览器厂商的语音服务完成（Chrome/Edge/Safari 各自的云端或
 * 本机引擎），音频不经过随手记的服务器，服务端也收不到任何音频数据。
 * 本模块只处理识别返回的文字。
 *
 * 兼容：Chrome/Edge（webkit 前缀）、Safari 14.1+ 支持；Firefox 不支持，
 * 按钮直接隐藏。Electron 的 Chromium 缺 Google 语音服务的密钥、Capacitor
 * WebView 一般没有该接口，两者都优雅降级为不显示按钮（可用系统听写输入）。
 */

/* ----------------------------- 识别接口类型 ----------------------------- */

export interface VoiceAlternative {
  transcript: string;
  confidence?: number;
}

export interface VoiceResultItem {
  isFinal: boolean;
  0: VoiceAlternative;
  length: number;
}

export interface VoiceResultEvent {
  resultIndex: number;
  results: ArrayLike<VoiceResultItem>;
}

export interface VoiceErrorEvent {
  error: string;
  message?: string;
}

export interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((e: VoiceResultEvent) => void) | null;
  onerror: ((e: VoiceErrorEvent) => void) | null;
  onend: (() => void) | null;
  onstart: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

export type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

interface VoiceWindowLike {
  SpeechRecognition?: SpeechRecognitionCtor;
  webkitSpeechRecognition?: SpeechRecognitionCtor;
  Capacitor?: { isNativePlatform?: () => boolean };
  navigator?: { userAgent?: string };
}

/** 取识别构造器（标准名优先，webkit 前缀兜底）；不支持返回 null */
export function speechRecognitionCtor(win: VoiceWindowLike): SpeechRecognitionCtor | null {
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

/**
 * 当前环境能不能用语音输入。
 * Electron / Capacitor 壳里即使接口存在也基本识别不了（缺厂商服务密钥或
 * WebView 未实现），直接判不支持，界面不显示按钮，避免点了报错的假入口。
 */
export function voiceInputSupported(win: VoiceWindowLike): boolean {
  if (!speechRecognitionCtor(win)) return false;
  if (/Electron/i.test(win.navigator?.userAgent ?? '')) return false;
  if (win.Capacitor?.isNativePlatform?.()) return false;
  return true;
}

/* ------------------------------- 状态机 ------------------------------- */

export type VoicePhase = 'idle' | 'listening' | 'stopping';

export type VoiceAction =
  | { type: 'start' }
  | { type: 'stop' }
  | { type: 'cancel' }
  | { type: 'ended' }
  | { type: 'error' };

/**
 * idle --start--> listening --stop/cancel--> stopping --ended/error--> idle。
 * 识别引擎可能在无声时自己结束（ended 直接回 idle）；stopping 期间忽略
 * 重复的 stop/cancel，避免对已结束的实例重复调用。
 */
export function voicePhaseReducer(phase: VoicePhase, action: VoiceAction): VoicePhase {
  switch (action.type) {
    case 'start':
      return phase === 'idle' ? 'listening' : phase;
    case 'stop':
    case 'cancel':
      return phase === 'listening' ? 'stopping' : phase;
    case 'ended':
    case 'error':
      return 'idle';
  }
}

/* ----------------------------- 转写拼接 ----------------------------- */

/**
 * 一次语音会话：开始时记下输入框原有文字与光标位置，转写只插入光标处，
 * 已有文字永不被覆盖；取消时回到 base 即可完整还原。
 */
export interface VoiceSession {
  /** 开始录音时输入框的原有文字 */
  base: string;
  /** 转写插入点（base 中的下标） */
  insertAt: number;
  /** 已确认（final）的转写，按顺序拼接 */
  finalText: string;
  /** 当前未确认（interim）的转写，实时刷新 */
  interimText: string;
  /** 已消费的 final 结果个数，防止同一 final 被重复计入 */
  finalCount: number;
}

export function startVoiceSession(base: string, insertAt: number): VoiceSession {
  return {
    base,
    insertAt: Math.max(0, Math.min(insertAt, base.length)),
    finalText: '',
    interimText: '',
    finalCount: 0,
  };
}

const WORD_CHAR = /[A-Za-z0-9]/;

/** 两段文字直接相接会不会粘成一个词：仅拉丁字母/数字相邻时补空格，中文不补 */
function needsSpace(before: string, after: string): boolean {
  if (!before || !after) return false;
  return WORD_CHAR.test(before[before.length - 1]) && WORD_CHAR.test(after[0]);
}

function joinSegment(acc: string, segment: string): string {
  const seg = segment.trim();
  if (!seg) return acc;
  if (!acc) return seg;
  return acc + (needsSpace(acc, seg) ? ' ' : '') + seg;
}

/**
 * 把一次 onresult 事件并入会话。results 是从会话开始累计的完整列表，
 * resultIndex 是本次变化的起点；final 只计入一次，interim 以最新为准。
 */
export function applyVoiceResults(
  session: VoiceSession,
  event: VoiceResultEvent,
): VoiceSession {
  let { finalText, finalCount } = session;
  let interimText = '';
  for (let i = 0; i < event.results.length; i++) {
    const item = event.results[i];
    const transcript = item[0]?.transcript ?? '';
    if (item.isFinal) {
      if (i >= finalCount) {
        finalText = joinSegment(finalText, transcript);
        finalCount = i + 1;
      }
    } else if (i >= event.resultIndex) {
      interimText = joinSegment(interimText, transcript);
    }
  }
  if (finalText === session.finalText && interimText === session.interimText && finalCount === session.finalCount) {
    return session;
  }
  return { ...session, finalText, interimText, finalCount };
}

/** 会话当前应显示在输入框里的完整文字（原有文字 + 光标处转写） */
export function composeVoiceText(session: VoiceSession): string {
  const spoken = joinSegment(session.finalText, session.interimText);
  if (!spoken) return session.base;
  const before = session.base.slice(0, session.insertAt);
  const after = session.base.slice(session.insertAt);
  const head = before + (needsSpace(before, spoken) ? ' ' : '') + spoken;
  return head + (needsSpace(spoken, after) ? ' ' : '') + after;
}

/** 转写结束点在合成文字中的下标（把光标放回转写末尾继续打字） */
export function voiceCursorAfter(session: VoiceSession): number {
  const spoken = joinSegment(session.finalText, session.interimText);
  if (!spoken) return session.insertAt;
  const before = session.base.slice(0, session.insertAt);
  return before.length + (needsSpace(before, spoken) ? 1 : 0) + spoken.length;
}

/* ------------------------------- 错误文案 ------------------------------- */

/**
 * 识别错误 → 用户能看懂的话。返回 null 表示不用打扰用户
 * （主动取消的 aborted、没说话的 no-speech 静默收尾）。
 */
export function voiceErrorMessage(code: string): string | null {
  switch (code) {
    case 'not-allowed':
    case 'service-not-allowed':
      return '麦克风权限被拒绝，在浏览器地址栏的站点设置里允许麦克风后再试';
    case 'audio-capture':
      return '没找到可用的麦克风，检查设备后再试';
    case 'network':
      return '语音识别服务连不上，检查网络后再试';
    case 'language-not-supported':
      return '当前浏览器不支持中文语音识别';
    case 'no-speech':
    case 'aborted':
      return null;
    default:
      return '语音识别出了点问题，再试一次';
  }
}
