/**
 * 提醒纯逻辑：不碰 DOM / Notification / store，方便单测。
 *
 * 时间一律存绝对时间戳；「今晚」「明天 9 点」这类快捷选项在设置时按本机
 * 时区换算成时间戳，之后换设备、换时区都是同一个时刻，不会漂移。
 * 重复提醒推进时保留本地钟点（每天 9 点跨夏令时仍是 9 点），用 Date 的
 * setDate 做日历推进而不是加固定毫秒数。
 */
import type { Memo, Reminder, ReminderRepeat } from './types';

export type { Reminder, ReminderRepeat };

const MINUTE = 60_000;
const HOUR = 3_600_000;

/** 校验来自同步/备份的未知数据；不合法返回 undefined（当作没设提醒） */
export function parseReminder(value: unknown): Reminder | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const v = value as Record<string, unknown>;
  const at = Number(v.at);
  if (!Number.isFinite(at) || at <= 0) return undefined;
  const repeat = v.repeat === 'daily' || v.repeat === 'weekly' ? v.repeat : undefined;
  return repeat ? { at, repeat } : { at };
}

export interface QuickOption {
  key: string;
  label: string;
  at: number;
}

function atLocalTime(base: Date, dayOffset: number, hour: number, minute = 0): number {
  const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + dayOffset, hour, minute, 0, 0);
  return d.getTime();
}

/** 快捷选项：1 小时后 / 今晚 20 点（已过则明晚）/ 明天 9 点 */
export function quickOptions(now: number): QuickOption[] {
  const d = new Date(now);
  const tonight = atLocalTime(d, 0, 20);
  const evening =
    tonight > now
      ? { key: 'tonight', label: '今晚 20:00', at: tonight }
      : { key: 'tonight', label: '明晚 20:00', at: atLocalTime(d, 1, 20) };
  return [
    { key: 'hour', label: '1 小时后', at: now + HOUR },
    evening,
    { key: 'tomorrow', label: '明天 9:00', at: atLocalTime(d, 1, 9) },
  ];
}

/** 稍后再说：从现在起推迟 */
export function snoozeOptions(now: number): QuickOption[] {
  const d = new Date(now);
  return [
    { key: 'snooze-10m', label: '10 分钟后', at: now + 10 * MINUTE },
    { key: 'snooze-1h', label: '1 小时后', at: now + HOUR },
    { key: 'snooze-tomorrow', label: '明天 9:00', at: atLocalTime(d, 1, 9) },
  ];
}

export function isDue(reminder: Reminder | undefined, now: number): boolean {
  return Boolean(reminder && reminder.at <= now);
}

/**
 * 重复提醒触发后推进到下一个未来时刻，保留本地钟点。
 * 长期没打开应用也不会逐次补发：一次跳到未来。
 */
export function advanceRepeat(reminder: Reminder, now: number): Reminder {
  if (!reminder.repeat) return reminder;
  const stepDays = reminder.repeat === 'daily' ? 1 : 7;
  const d = new Date(reminder.at);
  // 先按整步数粗跳，避免逾期很久时逐天循环
  const approxStepMs = stepDays * 24 * HOUR;
  if (d.getTime() <= now) {
    const steps = Math.floor((now - d.getTime()) / approxStepMs);
    if (steps > 0) d.setDate(d.getDate() + steps * stepDays);
    while (d.getTime() <= now) d.setDate(d.getDate() + stepDays);
  }
  return { at: d.getTime(), repeat: reminder.repeat };
}

export type ReminderState = 'overdue' | 'today' | 'upcoming';

export function reminderState(at: number, now: number): ReminderState {
  if (at <= now) return 'overdue';
  const endOfToday = atLocalTime(new Date(now), 1, 0);
  return at < endOfToday ? 'today' : 'upcoming';
}

export interface ReminderEntry {
  memo: Memo;
  reminder: Reminder;
  state: ReminderState;
}

/** 全部待提醒记录，按到期时间升序（逾期在最前）；已完成/已删除不算 */
export function collectReminders(memos: Record<string, Memo>, now: number): ReminderEntry[] {
  const out: ReminderEntry[] = [];
  for (const memo of Object.values(memos)) {
    if (memo.deleted || memo.doneAt) continue;
    const reminder = parseReminder(memo.reminder);
    if (!reminder) continue;
    out.push({ memo, reminder, state: reminderState(reminder.at, now) });
  }
  out.sort((a, b) => a.reminder.at - b.reminder.at);
  return out;
}

export function overdueCount(memos: Record<string, Memo>, now: number): number {
  return collectReminders(memos, now).filter((e) => e.state === 'overdue').length;
}

/**
 * 完成待办的补丁：记完成时间并清除提醒（提醒不会再触发）。
 * 取消完成只清 doneAt，提醒不自动恢复——避免悄悄复活一个早已过期的提醒。
 */
export function completionPatch(done: boolean, now: number): Pick<Memo, 'doneAt' | 'reminder'> {
  return done ? { doneAt: now, reminder: undefined } : { doneAt: undefined };
}

const pad = (n: number) => String(n).padStart(2, '0');

function clock(ts: number): string {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 「今天 20:00」「明天 09:00」「12月20日 09:00」「已逾期 · 今天 09:00」 */
export function formatReminderAt(at: number, now: number): string {
  const d = new Date(at);
  const todayStart = atLocalTime(new Date(now), 0, 0);
  const dayDiff = Math.round((atLocalTime(d, 0, 0) - todayStart) / (24 * HOUR));
  let day: string;
  if (dayDiff === 0) day = '今天';
  else if (dayDiff === 1) day = '明天';
  else if (dayDiff === -1) day = '昨天';
  else if (d.getFullYear() === new Date(now).getFullYear()) day = `${d.getMonth() + 1}月${d.getDate()}日`;
  else day = `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
  const base = `${day} ${clock(at)}`;
  return at <= now ? `已逾期 · ${base}` : base;
}

export function repeatLabel(repeat: ReminderRepeat | undefined): string | null {
  if (repeat === 'daily') return '每天';
  if (repeat === 'weekly') return '每周';
  return null;
}

/** 通知正文：取记录首行，纯图片记录给一句占位 */
export function reminderBody(memo: Memo): string {
  const first = memo.text.trim().split('\n')[0]?.trim();
  if (first) return first.length > 80 ? `${first.slice(0, 80)}…` : first;
  return memo.images.length ? '一条带图片的记录到提醒时间了' : '一条记录到提醒时间了';
}
