/**
 * 到期通知的浏览器侧：权限、系统通知发送、已触发去重。
 *
 * 平台边界（Web 的固有限制）：没有服务端 Web Push 时，浏览器/PWA 完全关闭
 * 就无法准时弹通知；这里做的是「页面打开（含后台标签页）时定时检查 +
 * 重新打开时补报逾期」。已触发记录存在 localStorage，同一提醒（记录+时刻）
 * 只弹一次，刷新/重开不会重复轰炸；改时间或稍后再说会生成新时刻，可再弹。
 */
import { reminderBody } from './reminder';
import type { Memo } from './types';

export type NotifyPermission = 'granted' | 'denied' | 'default' | 'unsupported';

export function notifyPermission(): NotifyPermission {
  if (typeof window === 'undefined' || !('Notification' in window)) return 'unsupported';
  return Notification.permission;
}

export async function requestNotifyPermission(): Promise<NotifyPermission> {
  if (!('Notification' in window)) return 'unsupported';
  try {
    return await Notification.requestPermission();
  } catch {
    return Notification.permission;
  }
}

const FIRED_KEY = 'ssj:reminder-fired';
const FIRED_KEEP_MS = 30 * 24 * 3_600_000;

type FiredMap = Record<string, number>;

function readFired(): FiredMap {
  try {
    const raw = localStorage.getItem(FIRED_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    return parsed && typeof parsed === 'object' ? (parsed as FiredMap) : {};
  } catch {
    return {};
  }
}

export function firedKey(memoId: string, at: number): string {
  return `${memoId}@${at}`;
}

export function wasFired(memoId: string, at: number): boolean {
  return firedKey(memoId, at) in readFired();
}

export function markFired(memoId: string, at: number, now = Date.now()): void {
  const map = readFired();
  map[firedKey(memoId, at)] = now;
  // 顺手清掉过期的去重记录，避免 localStorage 无限长大
  for (const [key, ts] of Object.entries(map)) {
    if (now - ts > FIRED_KEEP_MS) delete map[key];
  }
  try {
    localStorage.setItem(FIRED_KEY, JSON.stringify(map));
  } catch {
    // 存储满/隐私模式：去重失效也只是可能多弹一次，不阻塞提醒本身
  }
}

/**
 * 发一条系统通知。优先走 Service Worker 的 showNotification（PWA 已装时
 * 通知归属应用、点击由 SW 处理定位）；没有 SW 时退回页面 Notification，
 * 点击聚焦窗口并通过回调定位记录。返回是否真的发出了。
 */
export async function showReminderNotification(
  memo: Memo,
  onOpen: (memoId: string) => void,
): Promise<boolean> {
  if (notifyPermission() !== 'granted') return false;
  const title = '随手记提醒';
  const options: NotificationOptions = {
    body: reminderBody(memo),
    tag: `ssj-reminder-${memo.id}`,
    icon: '/favicon.svg',
    data: { memoId: memo.id, url: `/?memo=${encodeURIComponent(memo.id)}` },
  };
  try {
    if ('serviceWorker' in navigator) {
      const registration = await navigator.serviceWorker.getRegistration();
      if (registration) {
        await registration.showNotification(title, options);
        return true;
      }
    }
  } catch {
    // SW 路径失败就落到页面通知
  }
  try {
    const notification = new Notification(title, options);
    notification.onclick = () => {
      window.focus();
      notification.close();
      onOpen(memo.id);
    };
    return true;
  } catch {
    return false;
  }
}
