import { useEffect, useMemo, useState } from 'react';
import {
  collectReminders,
  completionPatch,
  formatReminderAt,
  parseReminder,
  quickOptions,
  reminderBody,
  repeatLabel,
  snoozeOptions,
  type ReminderRepeat,
} from '../lib/reminder';
import {
  notifyPermission,
  requestNotifyPermission,
  type NotifyPermission,
} from '../lib/reminder-notify';
import { useApp } from '../lib/store';
import { useUI } from '../lib/ui';
import { IconBell, IconCheck } from './Icons';

const pad = (n: number) => String(n).padStart(2, '0');

/** datetime-local 需要本地时间的 YYYY-MM-DDTHH:mm */
function toLocalInput(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function PermissionRow() {
  const [perm, setPerm] = useState<NotifyPermission>(() => notifyPermission());
  const notify = useApp((s) => s.notify);

  if (perm === 'granted') {
    return <div className="reminder-perm">系统通知已开启，到期时会弹出提醒。</div>;
  }
  if (perm === 'unsupported') {
    return <div className="reminder-perm">这台设备不支持系统通知，到期时会在应用内横幅提示。</div>;
  }
  if (perm === 'denied') {
    return (
      <div className="reminder-perm">
        系统通知已被浏览器拒绝，到期时只在应用内提示。想开启的话到浏览器站点设置里允许通知。
      </div>
    );
  }
  return (
    <div className="reminder-perm">
      <span>开启系统通知后，到期时即使在别的标签页也能收到。</span>
      <button
        className="option"
        onClick={async () => {
          const next = await requestNotifyPermission();
          setPerm(next);
          notify(next === 'granted' ? '通知已开启' : '未开启通知，将用应用内提示', next === 'granted' ? 'default' : 'error');
        }}
      >
        开启通知
      </button>
    </div>
  );
}

/** 给一条记录设置 / 修改 / 清除提醒 */
export function ReminderBody({ memoId, onClose }: { memoId: string; onClose: () => void }) {
  const memo = useApp((s) => s.memos[memoId]);
  const updateMemo = useApp((s) => s.updateMemo);
  const notify = useApp((s) => s.notify);
  const existing = parseReminder(memo?.reminder);
  const [at, setAt] = useState<number | null>(existing?.at ?? null);
  const [repeat, setRepeat] = useState<ReminderRepeat | undefined>(existing?.repeat);
  const [custom, setCustom] = useState(() => toLocalInput(existing?.at ?? Date.now() + 3_600_000));
  const now = Date.now();
  const quick = useMemo(() => quickOptions(now), [now]);

  if (!memo || memo.deleted) {
    return (
      <>
        <div className="sheet__title">提醒</div>
        <div className="sheet__desc">这条记录不在这台设备上，可能是已经删除，或者还没同步下来。</div>
        <div className="sheet__actions">
          <button className="btn btn--primary" onClick={onClose}>
            知道了
          </button>
        </div>
      </>
    );
  }

  const save = () => {
    if (!at || at <= Date.now()) {
      notify('选一个未来的时间', 'error');
      return;
    }
    updateMemo(memoId, {
      reminder: repeat ? { at, repeat } : { at },
      // 重新设提醒说明这件事还没做完，清掉完成标记
      doneAt: undefined,
    });
    notify(`已设提醒 · ${formatReminderAt(at, Date.now())}${repeat ? ` · ${repeatLabel(repeat)}` : ''}`);
    onClose();
  };

  const clear = () => {
    updateMemo(memoId, { reminder: undefined });
    notify('已清除提醒');
    onClose();
  };

  return (
    <>
      <div className="sheet__title">提醒我</div>
      <div className="sheet__desc">{reminderBody(memo)}</div>

      <div className="sheet__body">
        <div className="field">
          <span className="field__label">什么时候</span>
          <div className="row-options">
            {quick.map((opt) => (
              <button
                key={opt.key}
                className="option"
                data-active={at === opt.at}
                onClick={() => {
                  setAt(opt.at);
                  setCustom(toLocalInput(opt.at));
                }}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <input
            type="datetime-local"
            className="field__input reminder-custom"
            aria-label="自定义提醒时间"
            value={custom}
            onChange={(e) => {
              setCustom(e.target.value);
              const ts = new Date(e.target.value).getTime();
              setAt(Number.isFinite(ts) ? ts : null);
            }}
          />
          {at ? (
            <span className="reminder-when">
              将在 {formatReminderAt(at, now)} 提醒
              {at <= now ? '（这个时间已经过了）' : ''}
            </span>
          ) : null}
        </div>

        <div className="field">
          <span className="field__label">重复</span>
          <div className="row-options">
            <button className="option" data-active={!repeat} onClick={() => setRepeat(undefined)}>
              不重复
            </button>
            <button className="option" data-active={repeat === 'daily'} onClick={() => setRepeat('daily')}>
              每天
            </button>
            <button className="option" data-active={repeat === 'weekly'} onClick={() => setRepeat('weekly')}>
              每周
            </button>
          </div>
        </div>

        <PermissionRow />
      </div>

      <div className="sheet__actions">
        {existing ? (
          <button className="btn btn--danger" style={{ flex: '0 0 96px' }} onClick={clear}>
            清除
          </button>
        ) : null}
        <button className="btn btn--primary" onClick={save} disabled={!at}>
          {existing ? '保存提醒' : '设置提醒'}
        </button>
      </div>
    </>
  );
}

/** 提醒列表：逾期在前、即将到期在后，可完成 / 稍后再说 / 改时间 */
export function RemindersBody({ onClose }: { onClose: () => void }) {
  const memos = useApp((s) => s.memos);
  const updateMemo = useApp((s) => s.updateMemo);
  const notify = useApp((s) => s.notify);
  const open = useUI((s) => s.open);
  const [now, setNow] = useState(() => Date.now());
  const [snoozingId, setSnoozingId] = useState<string | null>(null);

  // 列表开着时每 30 秒刷新一次到期状态
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(t);
  }, []);

  const entries = useMemo(() => collectReminders(memos, now), [memos, now]);
  const overdue = entries.filter((e) => e.state === 'overdue');
  const upcoming = entries.filter((e) => e.state !== 'overdue');

  const complete = (memoId: string) => {
    updateMemo(memoId, completionPatch(true, Date.now()));
    notify('已完成，提醒已清除');
  };

  const snooze = (memoId: string, at: number, repeat: ReminderRepeat | undefined) => {
    updateMemo(memoId, { reminder: repeat ? { at, repeat } : { at } });
    setSnoozingId(null);
    notify(`稍后再说 · ${formatReminderAt(at, Date.now())}`);
  };

  const renderEntry = (entry: (typeof entries)[number]) => {
    const { memo, reminder, state } = entry;
    const repeat = repeatLabel(reminder.repeat);
    return (
      <div key={memo.id} className="reminder-row" data-overdue={state === 'overdue' ? 'true' : undefined}>
        <button
          className="reminder-row__check"
          aria-label="标为完成并清除提醒"
          title="完成"
          onClick={() => complete(memo.id)}
        >
          <IconCheck width={12} height={12} />
        </button>
        <button className="reminder-row__main" onClick={() => open({ kind: 'editor', memoId: memo.id })}>
          <span className="reminder-row__text">{reminderBody(memo)}</span>
          <span className="reminder-row__when">
            <IconBell width={11} height={11} />
            {formatReminderAt(reminder.at, now)}
            {repeat ? ` · ${repeat}` : ''}
          </span>
        </button>
        <div className="reminder-row__actions">
          <button className="option" onClick={() => setSnoozingId(snoozingId === memo.id ? null : memo.id)}>
            稍后
          </button>
          <button className="option" onClick={() => open({ kind: 'reminder', memoId: memo.id })}>
            改时间
          </button>
        </div>
        {snoozingId === memo.id ? (
          <div className="row-options reminder-row__snooze">
            {snoozeOptions(Date.now()).map((opt) => (
              <button
                key={opt.key}
                className="option"
                onClick={() => snooze(memo.id, opt.at, reminder.repeat)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        ) : null}
      </div>
    );
  };

  return (
    <>
      <div className="sheet__title">提醒</div>
      <div className="sheet__desc">
        {entries.length
          ? `${overdue.length ? `${overdue.length} 条已逾期 · ` : ''}共 ${entries.length} 条待提醒`
          : '还没有设置提醒。长按一条记录，选「提醒我」就能加。'}
      </div>

      <div className="sheet__body">
        <PermissionRow />
        {overdue.length ? (
          <div className="field">
            <span className="field__label">已逾期</span>
            {overdue.map(renderEntry)}
          </div>
        ) : null}
        {upcoming.length ? (
          <div className="field">
            <span className="field__label">即将到期</span>
            {upcoming.map(renderEntry)}
          </div>
        ) : null}
      </div>

      <div className="sheet__actions">
        <button className="btn btn--primary" onClick={onClose}>
          关闭
        </button>
      </div>
    </>
  );
}
