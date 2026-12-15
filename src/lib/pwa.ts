/**
 * PWA 注册：只在普通 Web 环境注册 Service Worker。
 * Electron / Capacitor 壳里页面本就是本地打包的，再注册 SW 只会多一层缓存麻烦；
 * 开发模式也不注册，避免缓存干扰热更新。
 */
export function registerServiceWorker(): void {
  if (!import.meta.env.PROD) return;
  if (!('serviceWorker' in navigator)) return;
  if (!/^https?:$/.test(location.protocol)) return;
  if (/Electron/i.test(navigator.userAgent)) return;
  const capacitor = (window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } })
    .Capacitor;
  if (capacitor?.isNativePlatform?.()) return;
  // 移动端壳构建会把服务器地址写进 meta，出现非空值说明不是同源 Web 部署
  const apiMeta = document.querySelector<HTMLMetaElement>('meta[name="ssj-api"]')?.content?.trim();
  if (apiMeta && !apiMeta.startsWith('%')) return;

  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('/sw.js', { scope: '/' })
      .then((registration) => {
        registration.addEventListener('updatefound', () => {
          const installing = registration.installing;
          if (!installing) return;
          installing.addEventListener('statechange', () => {
            // 已有旧 SW 在控制页面 + 新版装好 = 有更新，提示用户刷新（不静默换版）
            if (installing.state === 'installed' && navigator.serviceWorker.controller) {
              showUpdatePrompt(registration);
            }
          });
        });
      })
      .catch(() => undefined);
  });
}

let reloading = false;

function showUpdatePrompt(registration: ServiceWorkerRegistration): void {
  if (document.getElementById('ssj-update-prompt')) return;
  const bar = document.createElement('div');
  bar.id = 'ssj-update-prompt';
  bar.setAttribute('role', 'status');
  bar.style.cssText =
    'position:fixed;left:50%;bottom:calc(96px + env(safe-area-inset-bottom,0px));' +
    'transform:translateX(-50%);z-index:120;display:flex;align-items:center;gap:10px;' +
    'padding:9px 10px 9px 16px;border-radius:999px;font-size:13px;' +
    'background:var(--float-bg);color:var(--float-ink);box-shadow:var(--shadow-lg)';
  const text = document.createElement('span');
  text.textContent = '有新版本可用';
  const refresh = document.createElement('button');
  refresh.textContent = '刷新更新';
  refresh.style.cssText =
    'padding:5px 12px;border-radius:999px;font-size:12.5px;font-weight:600;' +
    'background:var(--float-ink);color:var(--float-bg);cursor:pointer;border:none';
  refresh.onclick = () => {
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (reloading) return;
      reloading = true;
      location.reload();
    });
    registration.waiting?.postMessage({ type: 'SKIP_WAITING' });
    // 等不到 controllerchange（异常情况）就直接刷新兜底
    window.setTimeout(() => {
      if (!reloading) location.reload();
    }, 1500);
  };
  const dismiss = document.createElement('button');
  dismiss.textContent = '稍后';
  dismiss.style.cssText =
    'padding:5px 8px;font-size:12.5px;background:none;border:none;cursor:pointer;color:inherit;opacity:.75';
  dismiss.onclick = () => bar.remove();
  bar.append(text, refresh, dismiss);
  document.body.appendChild(bar);
}
