import { useEffect, type RefObject } from 'react';

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

function focusableIn(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (el) => el.offsetParent !== null || el === document.activeElement,
  );
}

/**
 * 弹层焦点圈定：打开时把焦点移入弹层（优先第一个可聚焦元素，
 * 没有就聚焦容器本身），Tab/Shift+Tab 在弹层内循环，
 * 关闭（卸载）时把焦点还给打开前的元素。
 * Esc 关闭由各弹层自己处理，这里只管焦点。
 */
export function useFocusTrap(
  ref: RefObject<HTMLElement | null>,
  active = true,
  initial: 'container' | 'first' = 'container',
): void {
  useEffect(() => {
    if (!active) return;
    const root = ref.current;
    if (!root) return;
    const previouslyFocused = document.activeElement as HTMLElement | null;

    // 默认聚焦容器：抽屉里第一个可聚焦元素常是输入框，
    // 直接聚焦会在移动端把键盘弹出来；菜单则传 'first' 落到首项。
    const first = initial === 'first' ? focusableIn(root)[0] : undefined;
    if (first) first.focus();
    else {
      root.tabIndex = -1;
      root.focus();
    }

    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return;
      const items = focusableIn(root);
      if (!items.length) {
        e.preventDefault();
        return;
      }
      const firstEl = items[0];
      const lastEl = items[items.length - 1];
      const current = document.activeElement;
      if (e.shiftKey && (current === firstEl || !root.contains(current))) {
        e.preventDefault();
        lastEl.focus();
      } else if (!e.shiftKey && (current === lastEl || !root.contains(current))) {
        e.preventDefault();
        firstEl.focus();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      previouslyFocused?.focus?.();
    };
  }, [ref, active, initial]);
}
