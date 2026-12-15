import type { ServerResponse } from 'node:http';

/**
 * 安全响应头（静态页面与 API 共用，纵深防御）。
 *
 * CSP 取舍说明，逐项对过现有功能：
 * - script-src 'self'：Vite 产物与 public/theme-init.js 都是同源外部脚本，无内联脚本；
 * - style-src 'unsafe-inline'：React/framer-motion 会写 style 属性，不放行界面会塌；
 * - img-src data:/blob:：旧记录的 base64 图片与 blob objectURL 预览都要；
 * - connect-src 'self' ws: wss:：API 同源 fetch + 同源 WebSocket 同步；
 *   移动端壳里页面来自 capacitor 本地源、接口指向用户服务器，文档不经本服务下发，
 *   因此不受这份 CSP 约束；Web 端若手动把接口地址改到跨源，会被 connect-src 拦下
 *   （该入口本就是为壳准备的）。
 * - AI 接口是服务端出站请求，不受浏览器 CSP 影响。
 * - 语音输入走浏览器 Web Speech API（厂商语音服务），不经本服务，
 *   CSP 无需放行；但 Permissions-Policy 必须给 microphone=(self)，
 *   写 () 会在浏览器层直接禁掉本站麦克风。摄像头/定位仍全禁。
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' ws: wss:",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

export const SECURITY_HEADERS: Record<string, string> = {
  'content-security-policy': CONTENT_SECURITY_POLICY,
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'same-origin',
  'cross-origin-opener-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(self), geolocation=()',
};

/** 给任意响应打上安全头；在路由分发前调用，静态/API/SSE/导出全覆盖 */
export function applySecurityHeaders(res: ServerResponse): void {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    res.setHeader(name, value);
  }
}
