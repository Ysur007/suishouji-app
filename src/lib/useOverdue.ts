import { useEffect, useMemo, useState } from 'react';
import { overdueCount } from './reminder';
import { useApp } from './store';

/** 逾期提醒数，数据变化或每分钟刷新，供导航徽标用 */
export function useOverdueCount(): number {
  const memos = useApp((s) => s.memos);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(t);
  }, []);
  return useMemo(() => overdueCount(memos, now), [memos, now]);
}
