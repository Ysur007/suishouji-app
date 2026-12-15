import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  advanceRepeat,
  collectReminders,
  completionPatch,
  formatReminderAt,
  isDue,
  overdueCount,
  parseReminder,
  quickOptions,
  reminderState,
  snoozeOptions,
} from '../src/lib/reminder.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../server/store.js';
import type { Op } from '../server/types.js';
import type { Memo } from '../src/lib/types.js';

// 用本地时间构造，避免测试依赖运行机器时区
const local = (y: number, mo: number, d: number, h = 0, mi = 0) =>
  new Date(y, mo - 1, d, h, mi, 0, 0).getTime();

function memo(partial: Partial<Memo>): Memo {
  return {
    id: 'm1',
    text: '交报告',
    images: [],
    folderId: null,
    pinned: false,
    createdAt: 0,
    updatedAt: 0,
    hlc: 'x',
    deleted: false,
    ...partial,
  };
}

describe('快捷时间', () => {
  test('上午设置：1 小时后 / 今晚 20 点 / 明天 9 点', () => {
    const now = local(2026, 12, 15, 10, 30);
    const opts = quickOptions(now);
    assert.equal(opts[0].at, now + 3_600_000);
    assert.equal(opts[1].label, '今晚 20:00');
    assert.equal(opts[1].at, local(2026, 12, 15, 20));
    assert.equal(opts[2].at, local(2026, 12, 16, 9));
  });

  test('晚上过了 20 点：今晚变明晚', () => {
    const now = local(2026, 12, 15, 21, 0);
    const opts = quickOptions(now);
    assert.equal(opts[1].label, '明晚 20:00');
    assert.equal(opts[1].at, local(2026, 12, 16, 20));
  });

  test('跨月跨年：12 月 31 日的明天是 1 月 1 日', () => {
    const now = local(2026, 12, 31, 22, 0);
    const opts = quickOptions(now);
    assert.equal(opts[2].at, local(2027, 1, 1, 9));
  });

  test('稍后再说三档都在未来', () => {
    const now = local(2026, 12, 15, 23, 50);
    for (const opt of snoozeOptions(now)) assert.ok(opt.at > now, opt.label);
  });
});

describe('到期判定与状态', () => {
  const now = local(2026, 12, 15, 12, 0);

  test('at <= now 即到期，未来未到期，无提醒不到期', () => {
    assert.equal(isDue({ at: now }, now), true);
    assert.equal(isDue({ at: now - 1 }, now), true);
    assert.equal(isDue({ at: now + 1 }, now), false);
    assert.equal(isDue(undefined, now), false);
  });

  test('状态分逾期 / 今天 / 以后', () => {
    assert.equal(reminderState(now - 1, now), 'overdue');
    assert.equal(reminderState(local(2026, 12, 15, 23, 59), now), 'today');
    assert.equal(reminderState(local(2026, 12, 16, 0, 0), now), 'upcoming');
  });

  test('文案：今天/明天/逾期前缀', () => {
    assert.equal(formatReminderAt(local(2026, 12, 15, 20), now), '今天 20:00');
    assert.equal(formatReminderAt(local(2026, 12, 16, 9), now), '明天 09:00');
    assert.equal(formatReminderAt(local(2026, 12, 15, 9), now), '已逾期 · 今天 09:00');
    assert.equal(formatReminderAt(local(2026, 12, 20, 9), now), '12月20日 09:00');
  });
});

describe('重复推进', () => {
  test('每天：触发后推到明天同一钟点', () => {
    const at = local(2026, 12, 15, 9);
    const next = advanceRepeat({ at, repeat: 'daily' }, at + 1000);
    assert.equal(next.at, local(2026, 12, 16, 9));
    assert.equal(next.repeat, 'daily');
  });

  test('每周：推到下周同一钟点', () => {
    const at = local(2026, 12, 15, 9);
    assert.equal(advanceRepeat({ at, repeat: 'weekly' }, at).at, local(2026, 12, 22, 9));
  });

  test('逾期很久一次跳到未来，不逐次补发', () => {
    const at = local(2026, 11, 1, 9);
    const now = local(2026, 12, 15, 12);
    const next = advanceRepeat({ at, repeat: 'daily' }, now);
    assert.ok(next.at > now);
    assert.equal(next.at, local(2026, 12, 16, 9));
  });

  test('未到期不推进；单次提醒原样返回', () => {
    const at = local(2026, 12, 20, 9);
    const now = local(2026, 12, 15, 12);
    assert.equal(advanceRepeat({ at, repeat: 'daily' }, now).at, at);
    assert.deepEqual(advanceRepeat({ at }, at + 1), { at });
  });
});

describe('收集与完成清除', () => {
  const now = local(2026, 12, 15, 12, 0);

  test('按到期升序，跳过已完成/已删除/无提醒/脏数据', () => {
    const memos: Record<string, Memo> = {
      a: memo({ id: 'a', reminder: { at: local(2026, 12, 16, 9) } }),
      b: memo({ id: 'b', reminder: { at: local(2026, 12, 15, 9) } }),
      c: memo({ id: 'c', reminder: { at: local(2026, 12, 14, 9) }, doneAt: now }),
      d: memo({ id: 'd', reminder: { at: local(2026, 12, 14, 9) }, deleted: true }),
      e: memo({ id: 'e' }),
      f: memo({ id: 'f', reminder: { at: NaN } as never }),
    };
    const entries = collectReminders(memos, now);
    assert.deepEqual(
      entries.map((e) => e.memo.id),
      ['b', 'a'],
    );
    assert.equal(entries[0].state, 'overdue');
    assert.equal(overdueCount(memos, now), 1);
  });

  test('完成补丁清除提醒；取消完成不复活提醒', () => {
    assert.deepEqual(completionPatch(true, now), { doneAt: now, reminder: undefined });
    assert.deepEqual(completionPatch(false, now), { doneAt: undefined });
    const done = memo({ reminder: { at: now - 1000 }, ...completionPatch(true, now) });
    assert.equal(collectReminders({ x: done }, now).length, 0);
  });

  test('parseReminder 校验未知数据', () => {
    assert.deepEqual(parseReminder({ at: 123, repeat: 'daily' }), { at: 123, repeat: 'daily' });
    assert.deepEqual(parseReminder({ at: 123, repeat: 'monthly' }), { at: 123 });
    assert.equal(parseReminder({ at: 'x' }), undefined);
    assert.equal(parseReminder(null), undefined);
    assert.equal(parseReminder({ at: -5 }), undefined);
  });
});

describe('服务端提醒字段校验', () => {
  const hlc = (ts: number) => `${String(ts).padStart(16, '0')}-0000-test-device`;
  const op = (id: string, ts: number, extra: Record<string, unknown>): Op => ({
    id,
    entityId: 'm-remind',
    clientId: 'test-device',
    hlc: hlc(ts),
    entity: 'memo',
    kind: 'put',
    data: {
      id: 'm-remind',
      text: '交报告',
      images: [],
      folderId: null,
      pinned: false,
      createdAt: ts,
      updatedAt: ts,
      ...extra,
    },
  });

  test('合法提醒随 Op 落库；脏提醒被拒且不影响同批合法 Op', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suishouji-remind-'));
    const store = new Store(dir);
    const reg = store.register('alice', 'secret1');
    if (!reg.ok) throw new Error('register failed');
    const user = reg.user;
    const now = Date.now();

    const ok = store.applyManyDetailed(
      [op('op-1', now, { reminder: { at: now + 3_600_000, repeat: 'daily' } })],
      user.id,
    );
    assert.equal(ok.rejected.length, 0);
    assert.equal(ok.accepted.length, 1);

    const bad = store.applyManyDetailed(
      [
        op('op-2', now + 1000, { reminder: { at: 'tomorrow' } }),
        op('op-3', now + 2000, { reminder: { at: now + 1000, repeat: 'monthly' } }),
        op('op-4', now + 3000, { doneAt: now }),
      ],
      user.id,
    );
    assert.equal(bad.rejected.length, 2);
    assert.equal(bad.accepted.length, 1);
  });
});
