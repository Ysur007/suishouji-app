import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  INITIAL_VISIBLE,
  PAGE_SIZE,
  clampVisible,
  growVisible,
  headVisible,
  takeByNodeBudget,
  visibleForIndex,
  windowStart,
} from '../src/lib/window.js';

describe('列表窗口化', () => {
  test('几千条时首屏只渲染尾部 INITIAL_VISIBLE 条', () => {
    const total = 5000;
    assert.equal(windowStart(total, INITIAL_VISIBLE), total - INITIAL_VISIBLE);
  });

  test('记录少于一页时全部渲染', () => {
    assert.equal(windowStart(12, INITIAL_VISIBLE), 0);
    assert.equal(clampVisible(INITIAL_VISIBLE, 12), 12);
    assert.equal(clampVisible(INITIAL_VISIBLE, 0), 0);
  });

  test('逐批展开更早记录且不超过总数', () => {
    let visible = INITIAL_VISIBLE;
    visible = growVisible(visible, 5000);
    assert.equal(visible, INITIAL_VISIBLE + PAGE_SIZE);
    assert.equal(growVisible(visible, 100), 100);
    assert.equal(growVisible(100, 100), 100);
  });

  test('定位到某条记录时展开到包含它为止', () => {
    const total = 5000;
    // 最新一条：初始窗口就够
    assert.equal(visibleForIndex(total - 1, total), INITIAL_VISIBLE);
    // 最早一条：必须全部展开
    assert.equal(visibleForIndex(0, total), total);
    // 中间一条：展开后窗口起点不晚于目标下标
    const index = 4000;
    const visible = visibleForIndex(index, total);
    assert.ok(windowStart(total, visible) <= index);
    assert.ok(visible >= total - index);
  });

  test('头部窗口（搜索结果）同样有上限', () => {
    assert.equal(headVisible(INITIAL_VISIBLE, 5000), INITIAL_VISIBLE);
    assert.equal(headVisible(INITIAL_VISIBLE, 3), 3);
  });

  test('时间线按节点预算截取分组，超出部分留待展开', () => {
    const days = [
      { key: 'a', nodes: [1, 2, 3] },
      { key: 'b', nodes: [4, 5, 6, 7] },
      { key: 'c', nodes: [8] },
    ];
    const first = takeByNodeBudget(days, 5);
    assert.equal(first.shown, 5);
    assert.equal(first.hasMore, true);
    assert.deepEqual(
      first.groups.map((g) => g.nodes.length),
      [3, 2],
    );
    const all = takeByNodeBudget(days, 100);
    assert.equal(all.shown, 8);
    assert.equal(all.hasMore, false);
    assert.equal(all.groups.length, 3);
  });
});
