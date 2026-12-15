import { useEffect, useState } from 'react';

/** 外观偏好：跟随系统 / 浅色 / 深色，持久化在本机 */
export type ThemePref = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';

const KEY = 'ssj:theme';

export function themePref(): ThemePref {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw === 'light' || raw === 'dark' || raw === 'system') return raw;
  } catch {
    /* ignore */
  }
  return 'system';
}

export function resolveTheme(pref: ThemePref): ResolvedTheme {
  if (pref !== 'system') return pref;
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

/** 把解析后的主题写到 <html data-theme>，CSS 令牌据此翻面；同时同步浏览器主题色 */
export function applyTheme(pref: ThemePref = themePref()): ResolvedTheme {
  const resolved = resolveTheme(pref);
  document.documentElement.dataset.theme = resolved;
  document.documentElement.dataset.themePref = pref;
  document
    .querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')
    .forEach((meta) => {
      meta.removeAttribute('media');
      meta.content = resolved === 'dark' ? '#111111' : '#f2f2f2';
    });
  return resolved;
}

export function setThemePref(pref: ThemePref): void {
  try {
    localStorage.setItem(KEY, pref);
  } catch {
    /* ignore */
  }
  applyTheme(pref);
  window.dispatchEvent(new CustomEvent('ssj:theme', { detail: pref }));
}

/** 启动时调用：应用偏好，并让「跟随系统」随系统切换实时跟随 */
export function initTheme(): void {
  applyTheme();
  const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
  mq?.addEventListener?.('change', () => {
    if (themePref() === 'system') applyTheme('system');
  });
}

export function useThemePref(): [ThemePref, (pref: ThemePref) => void] {
  const [pref, setPref] = useState<ThemePref>(() => themePref());
  useEffect(() => {
    const onChange = (e: Event) => setPref((e as CustomEvent<ThemePref>).detail);
    window.addEventListener('ssj:theme', onChange);
    return () => window.removeEventListener('ssj:theme', onChange);
  }, []);
  return [
    pref,
    (next: ThemePref) => {
      setPref(next);
      setThemePref(next);
    },
  ];
}
