import { AnimatePresence, motion } from 'motion/react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { prepareImageRef } from '../lib/blob';
import { filesToImages, type PreparedImage } from '../lib/image';
import { liveFolders, useApp } from '../lib/store';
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
  type VoicePhase,
  type VoiceSession,
} from '../lib/voice';
import { IconClose, IconFolder, IconImage, IconMic, IconSend } from './Icons';

export function Composer({ overlay }: { overlay?: ReactNode } = {}) {
  const [text, setText] = useState('');
  const [images, setImages] = useState<PreparedImage[]>([]);
  const [busy, setBusy] = useState(false);
  const [targetId, setTargetId] = useState<string | null>(null);
  const [picker, setPicker] = useState(false);
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const composing = useRef(false);

  // 语音输入：不支持的环境（Firefox / Electron / Capacitor 壳）不显示按钮
  const [voiceSupported] = useState(() => voiceInputSupported(window));
  const [voicePhase, setVoicePhase] = useState<VoicePhase>('idle');
  const [voiceInterim, setVoiceInterim] = useState('');
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const voiceSessionRef = useRef<VoiceSession | null>(null);
  const voicePhaseRef = useRef<VoicePhase>('idle');
  const setPhase = (action: Parameters<typeof voicePhaseReducer>[1]) => {
    voicePhaseRef.current = voicePhaseReducer(voicePhaseRef.current, action);
    setVoicePhase(voicePhaseRef.current);
  };

  const addMemo = useApp((s) => s.addMemo);
  const notify = useApp((s) => s.notify);
  const loggedIn = useApp((s) => Boolean(s.auth));
  const lastUser = useApp((s) => s.lastUser);
  const activeSpace = useApp((s) => s.activeSpace);
  const groups = useApp((s) => s.groups);
  const inGroup = activeSpace.startsWith('g:');
  const groupName = inGroup ? groups[activeSpace.slice(2)]?.name : null;
  const folders = useApp((s) => s.folders);
  const folderList = liveFolders(folders);
  const target = targetId ? folders[targetId] : null;
  const targetName = target && !target.deleted ? target.name : null;

  const resize = () => {
    const el = areaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 148)}px`;
  };

  useEffect(() => {
    const focus = () => areaRef.current?.focus();
    window.addEventListener('ssj:focus-composer', focus);
    return () => window.removeEventListener('ssj:focus-composer', focus);
  }, []);

  useEffect(() => {
    resize();
  }, [text]);

  // 卸载时别让识别在后台继续听
  useEffect(
    () => () => {
      recognitionRef.current?.abort();
      recognitionRef.current = null;
    },
    [],
  );

  const endVoiceUi = () => {
    recognitionRef.current = null;
    voiceSessionRef.current = null;
    setVoiceInterim('');
  };

  const startVoice = () => {
    const Ctor = speechRecognitionCtor(window);
    if (!Ctor || voicePhaseRef.current !== 'idle') return;
    const el = areaRef.current;
    const session = startVoiceSession(text, el?.selectionStart ?? text.length);
    const rec = new Ctor();
    rec.lang = 'zh-CN';
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    rec.onresult = (e) => {
      if (recognitionRef.current !== rec) return;
      const cur = voiceSessionRef.current;
      if (!cur) return;
      const next = applyVoiceResults(cur, e);
      voiceSessionRef.current = next;
      setVoiceInterim(next.interimText);
      setText(composeVoiceText(next));
      // 光标跟到转写末尾，说完能直接接着打字改
      requestAnimationFrame(() => {
        const area = areaRef.current;
        if (!area || document.activeElement !== area) return;
        const pos = voiceCursorAfter(next);
        area.setSelectionRange(pos, pos);
      });
    };
    rec.onerror = (e) => {
      if (recognitionRef.current !== rec) return;
      const msg = voiceErrorMessage(e.error);
      if (msg) notify(msg, 'error');
      setPhase({ type: 'error' });
      endVoiceUi();
    };
    rec.onend = () => {
      if (recognitionRef.current !== rec) return;
      // 引擎无声自停或 stop() 后走到这里：已转写的文字保留在输入框
      setPhase({ type: 'ended' });
      endVoiceUi();
    };
    recognitionRef.current = rec;
    voiceSessionRef.current = session;
    setVoiceInterim('');
    setPhase({ type: 'start' });
    try {
      rec.start();
    } catch {
      setPhase({ type: 'error' });
      endVoiceUi();
      notify('语音识别启动失败，再试一次', 'error');
    }
    el?.focus();
  };

  /** 完成：停下识别，转写留在输入框里可编辑 */
  const stopVoice = () => {
    if (voicePhaseRef.current !== 'listening') return;
    setPhase({ type: 'stop' });
    recognitionRef.current?.stop();
  };

  /** 取消：丢弃本次转写，输入框还原到录音前 */
  const cancelVoice = () => {
    if (voicePhaseRef.current !== 'listening') return;
    const session = voiceSessionRef.current;
    setPhase({ type: 'cancel' });
    recognitionRef.current?.abort();
    setPhase({ type: 'ended' });
    if (session) setText(session.base);
    endVoiceUi();
    areaRef.current?.focus();
  };

  const toggleVoice = () => {
    if (voicePhaseRef.current === 'listening') stopVoice();
    else if (voicePhaseRef.current === 'idle') startVoice();
  };

  const canSend = (text.trim().length > 0 || images.length > 0) && !busy;

  const send = async () => {
    if (!canSend) return;
    // 录音中直接发送：停下识别，当前文字（含未确认部分）照常发出
    if (voicePhaseRef.current === 'listening') {
      setPhase({ type: 'cancel' });
      recognitionRef.current?.abort();
      setPhase({ type: 'ended' });
      endVoiceUi();
    }
    setBusy(true);
    // 先把图片字节存进本机缓存并登记引用，记录/Op 只带引用；
    // 服务端上传由同步层在发 Op 前完成，失败整批留在队列重试，不丢图
    const refs = await Promise.all(
      images.map((img) => prepareImageRef(img.blob, { width: img.width, height: img.height }, img.thumb)),
    );
    addMemo({ text, images: refs, folderId: targetId });
    for (const img of images) URL.revokeObjectURL(img.preview);
    setText('');
    setImages([]);
    requestAnimationFrame(() => {
      resize();
      setBusy(false);
    });
  };

  const pickImages = async (files: FileList | File[] | null) => {
    if (!files || !files.length) return;
    const prepared = await filesToImages(files);
    if (prepared.length) {
      setImages((prev) => {
        const next = [...prev, ...prepared].slice(0, 4);
        for (const dropped of [...prev, ...prepared].slice(4)) URL.revokeObjectURL(dropped.preview);
        return next;
      });
    }
  };

  return (
    <div className="composer-wrap">
      <div className="composer-wrap__inner">
        {overlay}
        <AnimatePresence>
          {images.length > 0 && (
            <motion.div
              className="attachments"
              initial={{ opacity: 0, height: 0, marginBottom: 6 }}
              animate={{ opacity: 1, height: 'auto', marginBottom: 6 }}
              exit={{ opacity: 0, height: 0, marginBottom: 0 }}
              transition={{ type: 'spring', stiffness: 400, damping: 34 }}
            >
              {images.map((img, i) => (
                <motion.div
                  key={i}
                  className="attachment"
                  initial={{ opacity: 0, scale: 0.8 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.8 }}
                  transition={{ type: 'spring', stiffness: 500, damping: 32 }}
                >
                  <img src={img.preview} alt="" />
                  <button
                    className="attachment__x"
                    aria-label="移除图片"
                    onClick={() => {
                      URL.revokeObjectURL(img.preview);
                      setImages((prev) => prev.filter((_, idx) => idx !== i));
                    }}
                  >
                    <IconClose />
                  </button>
                </motion.div>
              ))}
            </motion.div>
          )}
        </AnimatePresence>

        <AnimatePresence>
          {voicePhase === 'listening' && (
            <motion.div
              className="voice-bar"
              role="status"
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 4 }}
              transition={{ type: 'spring', stiffness: 480, damping: 34 }}
            >
              <span className="voice-bar__dot" aria-hidden />
              <span className="voice-bar__text">{voiceInterim || '正在聆听…'}</span>
              <button className="voice-bar__btn" onClick={cancelVoice}>
                取消
              </button>
              <button className="voice-bar__btn voice-bar__btn--done" onClick={stopVoice}>
                完成
              </button>
            </motion.div>
          )}
        </AnimatePresence>

        <div className="composer">
          <textarea
            ref={areaRef}
            className="composer__input"
            value={text}
            rows={1}
            placeholder={
              voicePhase === 'listening'
                ? '正在聆听，说吧…'
                : groupName
                  ? `发到「${groupName}」…`
                  : targetName
                    ? `记点什么… 归入「${targetName}」`
                    : '记点什么…'
            }
            onChange={(e) => {
              // 录音中手动打字：停下识别，以手打内容为准，不让转写覆盖
              if (voicePhaseRef.current === 'listening') {
                setPhase({ type: 'cancel' });
                recognitionRef.current?.abort();
                setPhase({ type: 'ended' });
                endVoiceUi();
              }
              setText(e.target.value);
              resize();
            }}
            onCompositionStart={() => {
              composing.current = true;
            }}
            onCompositionEnd={() => {
              composing.current = false;
            }}
            onKeyDown={(e) => {
              if (voiceSupported && (e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'm') {
                e.preventDefault();
                toggleVoice();
                return;
              }
              if (e.key === 'Escape' && voicePhaseRef.current === 'listening') {
                e.preventDefault();
                cancelVoice();
                return;
              }
              if (e.key !== 'Enter') return;
              if (e.nativeEvent.isComposing || composing.current) return;
              if (e.metaKey || e.ctrlKey) {
                e.preventDefault();
                void send();
                return;
              }
              if (!e.shiftKey) {
                e.preventDefault();
                void send();
              }
            }}
            onPaste={(e) => {
              const files = Array.from(e.clipboardData.files);
              if (files.length) {
                e.preventDefault();
                void pickImages(files);
              }
            }}
          />

          <div className="composer__btns">
            {folderList.length > 0 && !inGroup && (
              <button
                className="circle-btn circle-btn--ghost"
                aria-label="选择文件夹"
                data-on={Boolean(targetId)}
                onClick={() => setPicker((v) => !v)}
              >
                <IconFolder />
              </button>
            )}
            <button
              className="circle-btn circle-btn--ghost"
              aria-label="添加图片"
              onClick={() => fileRef.current?.click()}
            >
              <IconImage />
            </button>
            {voiceSupported && (
              <button
                className="circle-btn circle-btn--ghost circle-btn--mic"
                aria-label={voicePhase === 'listening' ? '停止语音输入' : '语音输入'}
                aria-pressed={voicePhase === 'listening'}
                title={
                  voicePhase === 'listening'
                    ? '停止语音输入'
                    : '语音输入（Ctrl/⌘+Shift+M）· 识别由浏览器厂商服务完成，音频不经过随手记服务器'
                }
                data-listening={voicePhase === 'listening'}
                onClick={toggleVoice}
              >
                <IconMic />
              </button>
            )}
            <motion.button
              className="circle-btn circle-btn--send"
              aria-label="记录"
              disabled={!canSend}
              onClick={() => void send()}
              whileTap={{ scale: 0.88 }}
              animate={{ scale: canSend ? 1 : 0.94, opacity: canSend ? 1 : 0.4 }}
              transition={{ type: 'spring', stiffness: 480, damping: 28 }}
            >
              <IconSend />
            </motion.button>
          </div>
        </div>

        <div className="composer__hint" aria-hidden>
          <span>
            <kbd>Enter</kbd> 记录 · <kbd>Shift</kbd>+<kbd>Enter</kbd> 换行
            {voiceSupported && (
              <>
                {' '}
                · <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>M</kbd> 语音
              </>
            )}
          </span>
          <span>
            {targetName
              ? `新记录将归入 ${targetName}`
              : groupName
                ? `群内 ${groups[activeSpace.slice(2)]?.members.length ?? 0} 人可见`
                : loggedIn
                  ? '所有设备实时同步'
                : lastUser
                  ? '已退出登录 · 只写在本机'
                  : '仅保存在本机，登录后并入账号'}
          </span>
        </div>

        <AnimatePresence>
          {picker && (
            <>
              <div className="pop-scrim" onClick={() => setPicker(false)} />
              <motion.div
                className="folder-pop"
                initial={{ opacity: 0, y: 8, scale: 0.97 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: 6, scale: 0.98 }}
                transition={{ type: 'spring', stiffness: 480, damping: 34 }}
              >
                <div className="folder-pop__label">新记录归入</div>
                <button
                  className="folder-pop__item"
                  data-active={!targetId}
                  onClick={() => {
                    setTargetId(null);
                    setPicker(false);
                  }}
                >
                  <span className="folder-pop__dot" style={{ background: '#dcdcdc' }} />
                  未分类
                </button>
                {folderList.map((f) => (
                  <button
                    key={f.id}
                    className="folder-pop__item"
                    data-active={targetId === f.id}
                    onClick={() => {
                      setTargetId(f.id);
                      setPicker(false);
                    }}
                  >
                    <span
                      className="folder-pop__dot"
                      style={{ background: `var(--tone-${f.tone})` }}
                    />
                    {f.name}
                  </button>
                ))}
              </motion.div>
            </>
          )}
        </AnimatePresence>

        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={(e) => {
            void pickImages(e.target.files);
            e.target.value = '';
          }}
        />
      </div>
    </div>
  );
}
