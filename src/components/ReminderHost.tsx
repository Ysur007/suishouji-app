import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { navigate } from '../lib/router';
import {
  advanceRepeat,
  collectReminders,
  formatReminderAt,
  reminderBody,
} from '../lib/reminder';
import {
  markFired,
  notifyPermission,
  requestNotifyPermission,
  showReminderNotification,
  wasFired,
} from '../lib/reminder-notify';
import { useApp } from '../lib/store';
import { useUI } from '../lib/ui';
import { IconBell, IconClose } from './Icons';

/**
 * 提醒调度 + 应用内逾期横幅，挂在 App 根部。
 *
 * 检查时机：数据变化、每 20 秒、页面重新可见。到期且没弹过的发系统通知
 * （已授权时）；没授权/不支持时靠横幅 + 导航徽标。重复提醒触发后推进到
 * 下一次并同步出去；单次提醒保留为「已逾期」，直到完成/清除/稍后再说。
 */
export function ReminderHost() {
  const memos = useApp((s) => s.memos);
  const ready = useApp((s) => s.ready);
  const openSheet = useUI((s) => s.open);
  const [now, setNow] = useState(() => Date.now());
  const [dismissedKey, setDismissedKey] = useState('');
  const [perm, setPerm] = useState(() => notifyPermission());
  const checking = useRef(false);

  const entries = useMemo(() => collectReminders(memos, now), [memos, now]);
  const overdue = useMemo(() => entries.filter((e) => e.state === 'overdue'), [entries]);

  const openMemo = useCallback(
    (memoId: string) => {
      navigate('/');
      useApp.getState().setTab('record');
      openSheet({ kind: 'editor', memoId });
    },
    [openSheet],
  );

  const check = useCallback(async () => {
    if (checking.current || !useApp.getState().ready) return;
    checking.current = true;
    try {
      const at = Date.now();
      setNow(at);
      const due = collectReminders(useApp.getState().memos, at).filter(
        (e) => e.state === 'overdue' && !wasFired(e.memo.id, e.reminder.at),
      );
      for (const entry of due) {
        // 先标记再发：多标签页同时检查时尽量只弹一次
        markFired(entry.memo.id, entry.reminder.at, at);
        await showReminderNotification(entry.memo, openMemo);
        if (entry.reminder.repeat) {
          // 推进前确认记录没被别处改过，避免覆盖更新的编辑
          const current = useApp.getState().memos[entry.memo.id];
          if (current && !current.deleted && !current.doneAt && current.reminder?.at === entry.reminder.at) {
            useApp.getState().updateMemo(entry.memo.id, {
              reminder: advanceRepeat(entry.reminder, at),
            });
          }
        }
      }
    } finally {
      checking.current = false;
    }
  }, [openMemo]);

  useEffect(() => {
    if (!ready) return;
    void check();
    const timer = window.setInterval(() => void check(), 20_000);
    const onVisible = () => {
      if (!document.hidden) void check();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [ready, check, memos]);

  // 通知点击定位：SW 发来的消息 + 冷启动时 URL 上的 ?memo=
  useEffect(() => {
    if (!ready) return;
    const params = new URLSearchParams(location.search);
    const memoId = params.get('memo');
    if (memoId) {
      params.delete('memo');
      const query = params.toString();
      history.replaceState(null, '', `${location.pathname}${query ? `?${query}` : ''}`);
      if (useApp.getState().memos[memoId]) openMemo(memoId);
    }
    if (!('serviceWorker' in navigator)) return;
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type === 'OPEN_MEMO' && typeof event.data.memoId === 'string') {
        openMemo(event.data.memoId);
      }
    };
    navigator.serviceWorker.addEventListener('message', onMessage);
    return () => navigator.serviceWorker.removeEventListener('message', onMessage);
  }, [ready, openMemo]);

  if (!overdue.length) return null;
  // 横幅按逾期集合去重关闭：有新的逾期进来会重新出现，徽标则一直保留
  const bannerKey = overdue.map((e) => `${e.memo.id}@${e.reminder.at}`).join('|');
  if (dismissedKey === bannerKey) return null;

  const first = overdue[0];
  return (
    <div className="reminder-banner" role="alert">
      <IconBell width={15} height={15} />
      <button className="reminder-banner__main" onClick={() => openSheet({ kind: 'reminders' })}>
        <span className="reminder-banner__title">
          {overdue.length === 1 ? '1 条提醒已到期' : `${overdue.length} 条提醒已到期`}
        </span>
        <span className="reminder-banner__sub">
          {reminderBody(first.memo)} · {formatReminderAt(first.reminder.at, now)}
        </span>
      </button>
      {perm === 'default' ? (
        <button
          className="reminder-banner__action"
          onClick={async () => setPerm(await requestNotifyPermission())}
        >
          开启通知
        </button>
      ) : null}
      <button
        className="reminder-banner__close"
        aria-label="关闭到期提示"
        onClick={() => setDismissedKey(bannerKey)}
      >
        <IconClose width={13} height={13} />
      </button>
    </div>
  );
}
