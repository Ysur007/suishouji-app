/**
 * 列表窗口化纯逻辑：聊天式记录流只渲染尾部最近 N 条，
 * 上滑到顶部再逐批展开更早的。几千条记录时 DOM 数量有上限，
 * 又不用真虚拟列表（气泡高度不定、要贴底跟随、展开时要保持滚动锚点，
 * 虚拟列表在这三点上都更难做对）。
 */

export const INITIAL_VISIBLE = 60;
export const PAGE_SIZE = 60;

/** 把可见条数夹在 [0, total] 内；total 为 0 时为 0。 */
export function clampVisible(visible: number, total: number): number {
  if (total <= 0) return 0;
  return Math.min(Math.max(Math.floor(visible) || 0, 0), total);
}

/** 尾部窗口的起始下标：渲染 list.slice(start)。 */
export function windowStart(total: number, visible: number): number {
  return total - clampVisible(visible, total);
}

/** 再展开一批更早的记录，返回新的可见条数（不超过 total）。 */
export function growVisible(visible: number, total: number, step = PAGE_SIZE): number {
  return clampVisible(visible + step, total);
}

/**
 * 展开到能包含下标 index 的那条为止（定位到某条记录时用）。
 * 窗口是尾部对齐的，所以需要 total - index 条；按整批向上取整，
 * 避免展开后目标正好贴在窗口最顶部。
 */
export function visibleForIndex(
  index: number,
  total: number,
  step = PAGE_SIZE,
): number {
  if (total <= 0) return 0;
  const needed = total - Math.min(Math.max(index, 0), total - 1);
  const batches = Math.ceil(needed / step) * step;
  return clampVisible(Math.max(batches, INITIAL_VISIBLE), total);
}

/**
 * 头部窗口（搜索结果/卡片墙从最新往下排）：渲染 list.slice(0, headVisible)。
 * 与尾部窗口共用同一套条数常量，只是方向相反。
 */
export function headVisible(visible: number, total: number): number {
  return clampVisible(visible, total);
}

/**
 * 按节点预算截取分组列表（时间线按天分组）：从头累加每组节点数，
 * 超出预算的那组只保留预算内的一部分。返回截取后的分组与是否还有剩余。
 */
export function takeByNodeBudget<T extends { nodes: unknown[] }>(
  groups: T[],
  budget: number,
): { groups: T[]; hasMore: boolean; shown: number } {
  const out: T[] = [];
  let shown = 0;
  for (const group of groups) {
    if (shown >= budget) break;
    const room = budget - shown;
    if (group.nodes.length <= room) {
      out.push(group);
      shown += group.nodes.length;
    } else {
      out.push({ ...group, nodes: group.nodes.slice(0, room) });
      shown += room;
    }
  }
  const total = groups.reduce((sum, g) => sum + g.nodes.length, 0);
  return { groups: out, hasMore: shown < total, shown };
}
