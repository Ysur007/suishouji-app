import { motion } from 'motion/react';
import { memo as reactMemo, useCallback, useEffect, useState, type MouseEvent } from 'react';
import type { Memo } from '../lib/types';
import { formatTime } from '../lib/format';
import { formatReminderAt, parseReminder, repeatLabel } from '../lib/reminder';
import { BrandGlyph, IconBell, IconCheck, IconFolder, IconMore } from './Icons';
import { useLongPress } from './ContextMenu';
import { MemoImage } from './MemoImage';

interface Props {
  memo: Memo;
  index: number;
  side: 'them' | 'me';
  fresh?: boolean;
  folderLabel?: string | null;
  /** 群聊里显示对方用户名 */
  authorLabel?: string | null;
  onOpen: (memo: Memo) => void;
  onMenu: (x: number, y: number, memo: Memo) => void;
  onImage: (src: string) => void;
  /** 多选模式：点气泡是勾选，不是打开编辑器 */
  selectable?: boolean;
  picked?: boolean;
  onPick?: (id: string) => void;
}

export const MemoBubble = reactMemo(function MemoBubble({
  memo,
  index,
  side,
  fresh,
  folderLabel,
  authorLabel,
  onOpen,
  onMenu,
  onImage,
  selectable,
  picked,
  onPick,
}: Props) {
  const press = useLongPress((point) => onMenu(point.x, point.y, memo));
  const reminder = memo.doneAt ? undefined : parseReminder(memo.reminder);
  const [now, setNow] = useState(() => Date.now());
  // 有提醒的气泡每分钟刷新一次，跨过到期点能自己变成「已逾期」
  useEffect(() => {
    if (!reminder) return;
    const t = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(t);
  }, [reminder?.at]);

  // 稳定回调：MemoImage 已 memo，内联箭头函数会让它每次都重渲染
  const handleImage = useCallback(
    (src: string, e: MouseEvent) => {
      e.stopPropagation();
      // 长按图片已经弹了菜单，松手这一下不要再开预览
      if (press.longPressed.current) {
        press.longPressed.current = false;
        return;
      }
      // 纯图片消息里图片是唯一点得到的部分；多选态下这一下要算勾选，
      // 否则点图只会放大、永远选不中。非多选态仍然点开预览。
      if (selectable) {
        onPick?.(memo.id);
        return;
      }
      onImage(src);
    },
    [press.longPressed, selectable, onPick, onImage, memo.id],
  );

  return (
    <motion.div
      className={`row row--${side}${selectable ? ' row--pickable' : ''}`}
      data-picked={picked ? 'true' : undefined}
      initial={{ opacity: 0, y: 16, scale: 0.95 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={{
        type: 'spring',
        stiffness: 430,
        damping: 33,
        mass: 0.75,
        delay: Math.min(index, 14) * 0.022,
      }}
    >
      {selectable ? (
        <span className="rowPick" data-on={picked ? 'true' : 'false'} aria-hidden>
          {picked ? <IconCheck width={12} height={12} /> : null}
        </span>
      ) : null}

      {side === 'them' && (
        <div className="avatar" aria-hidden>
          <BrandGlyph width={13} height={13} />
        </div>
      )}

      <div className="row__main">
        {side === 'them' && authorLabel ? <div className="row__author">{authorLabel}</div> : null}
      <div
        className={`bubble${fresh ? ' bubble--just' : ''}${memo.doneAt ? ' bubble--done' : ''}${
          memo.text.trim() === '' && memo.images.length > 0 ? ' bubble--media' : ''
        }`}
        {...press}
        onClick={() => {
          if (selectable) {
            onPick?.(memo.id);
            return;
          }
          if (press.longPressed.current) {
            press.longPressed.current = false;
            return;
          }
          if (window.getSelection()?.toString()) return;
          onOpen(memo);
        }}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onOpen(memo);
          }
        }}
      >
        {memo.text ? <div className="bubble__text">{memo.text}</div> : null}

        {memo.images.length > 0 && (
          <div className="bubble__images" data-count={Math.min(memo.images.length, 2)}>
            {memo.images.map((image, i) => (
              <MemoImage
                key={i}
                className="bubble__img"
                image={image}
                onClick={handleImage}
              />
            ))}
          </div>
        )}

        {folderLabel ? (
          <span className="bubble__tag">
            <IconFolder />
            {folderLabel}
          </span>
        ) : null}

        {reminder ? (
          <span
            className="bubble__tag bubble__tag--reminder"
            data-overdue={reminder.at <= now ? 'true' : undefined}
          >
            <IconBell />
            {formatReminderAt(reminder.at, now)}
            {repeatLabel(reminder.repeat) ? ` · ${repeatLabel(reminder.repeat)}` : ''}
          </span>
        ) : null}

        {memo.doneAt ? (
          <span className="bubble__tag">
            <IconCheck />
            已完成
          </span>
        ) : null}

        <button
          className="bubble__more"
          aria-label="更多操作"
          onClick={(e) => {
            e.stopPropagation();
            const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
            onMenu(rect.left, rect.top, memo);
          }}
        >
          <IconMore />
        </button>
        </div>
      </div>

      <span className="row__time">{formatTime(memo.createdAt)}</span>

      {side === 'me' && (
        <div className="avatar" aria-hidden>
          <BrandGlyph width={13} height={13} />
        </div>
      )}
    </motion.div>
  );
});
