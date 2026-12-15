// 首帧前定主题，避免深色用户先闪一帧白。逻辑与 src/lib/theme.ts 保持一致。
// 独立成同源外部脚本是为了过 CSP 的 script-src 'self'（不写内联脚本）。
(function () {
  try {
    var pref = localStorage.getItem('ssj:theme');
    if (pref !== 'light' && pref !== 'dark' && pref !== 'system') pref = 'system';
    var dark =
      pref === 'dark' ||
      (pref === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    document.documentElement.dataset.themePref = pref;
  } catch (e) {
    document.documentElement.dataset.theme = 'light';
  }
})();
