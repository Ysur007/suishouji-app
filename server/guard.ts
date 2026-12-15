/**
 * 入口防护：登录限流、CORS 来源判定、AI 接口地址 SSRF 校验。
 *
 * 单独成文件是为了能被单元测试直接 import——这些都是纯判定逻辑，
 * 不该为了测一个地址表就把整个 HTTP 服务起起来。
 */
import dns from 'node:dns/promises';
import net from 'node:net';

/* ------------------------------------------------------------------ *
 * 登录 / 注册失败限流（内存实现，进程重启清零）
 * ------------------------------------------------------------------ */

interface AttemptRow {
  failures: number;
  lockedUntil: number;
  lastAt: number;
}

const MAX_FAILURES_BEFORE_LOCK = 5;
const BASE_LOCK_MS = 30_000;
const MAX_LOCK_MS = 15 * 60_000;
/** 失败记录的保鲜期：超过这么久没再失败就当没发生过 */
const ATTEMPT_TTL_MS = 60 * 60_000;

export class AuthRateLimiter {
  private rows = new Map<string, AttemptRow>();

  private prune(now: number) {
    if (this.rows.size < 10_000) return;
    for (const [key, row] of this.rows) {
      if (now - row.lastAt > ATTEMPT_TTL_MS && row.lockedUntil <= now) this.rows.delete(key);
    }
  }

  /** 尝试前查：被锁时返回还剩多少秒 */
  check(key: string, now = Date.now()): { allowed: boolean; retryAfterSec: number } {
    const row = this.rows.get(key);
    if (!row || row.lockedUntil <= now) return { allowed: true, retryAfterSec: 0 };
    return { allowed: false, retryAfterSec: Math.ceil((row.lockedUntil - now) / 1000) };
  }

  recordFailure(key: string, now = Date.now()): { locked: boolean; retryAfterSec: number } {
    this.prune(now);
    const row = this.rows.get(key) ?? { failures: 0, lockedUntil: 0, lastAt: now };
    if (now - row.lastAt > ATTEMPT_TTL_MS) row.failures = 0;
    row.failures += 1;
    row.lastAt = now;
    if (row.failures >= MAX_FAILURES_BEFORE_LOCK) {
      const lockMs = Math.min(BASE_LOCK_MS * 2 ** (row.failures - MAX_FAILURES_BEFORE_LOCK), MAX_LOCK_MS);
      row.lockedUntil = now + lockMs;
    }
    this.rows.set(key, row);
    return {
      locked: row.lockedUntil > now,
      retryAfterSec: row.lockedUntil > now ? Math.ceil((row.lockedUntil - now) / 1000) : 0,
    };
  }

  recordSuccess(key: string) {
    this.rows.delete(key);
  }
}

/* ------------------------------------------------------------------ *
 * CORS：只放行同源与移动端壳 / 本地开发来源
 * ------------------------------------------------------------------ */

const SHELL_ORIGINS = new Set(['https://localhost', 'capacitor://localhost', 'ionic://localhost']);

/**
 * 判断跨域来源是否放行。`host` 是请求自己的 Host 头（同源判定用）。
 * 移动端壳的来源是固定的 https://localhost（Android）/ capacitor://localhost（iOS）；
 * 本地开发是 localhost / 127.0.0.1 的任意端口。其余一律不放行——
 * 鉴权靠 Bearer token，本来也不该让任意网站拿着用户的 token 调接口。
 */
export function isAllowedOrigin(origin: string | undefined, host: string | undefined): boolean {
  if (!origin) return true; // 非浏览器请求（curl、服务端调用）没有 Origin，不走 CORS
  if (SHELL_ORIGINS.has(origin)) return true;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (host && url.host === host) return true;
  if ((url.protocol === 'http:' || url.protocol === 'https:') &&
      (url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '::1')) {
    return true;
  }
  return false;
}

/* ------------------------------------------------------------------ *
 * AI 接口地址 SSRF 校验
 *
 * baseUrl 是用户在界面里填的，服务端会带着 API Key 去 fetch 它。
 * 不校验的话，任何注册用户都能让服务器去打内网（路由器、云元数据
 * 169.254.169.254、同机其他服务）。默认拒绝私有地址；自部署本地
 * Ollama / vLLM 的人显式开 AI_ALLOW_PRIVATE_ENDPOINT=1 放行。
 * ------------------------------------------------------------------ */

export function allowPrivateAiEndpoint(): boolean {
  const v = (process.env.AI_ALLOW_PRIVATE_ENDPOINT || '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

function ipv4Parts(ip: string): number[] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  return nums.every((n) => n >= 0 && n <= 255) ? nums : null;
}

/** 私有 / 环回 / 链路本地 / 保留网段判定（v4 + v6，含 v4-mapped v6） */
export function isPrivateIp(ipRaw: string): boolean {
  const ip = ipRaw.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  const v4 = ipv4Parts(ip);
  if (v4) {
    const [a, b] = v4;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // 链路本地，含云元数据 169.254.169.254
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 192 && b === 0) return true; // 192.0.0.0/24、192.0.2.0/24 文档网段
    if (a === 198 && (b === 18 || b === 19)) return true; // 基准测试网段
    if (a === 198 && b === 51) return true;
    if (a === 203 && b === 0) return true;
    if (a >= 224) return true; // 组播 + 保留
    return false;
  }
  if (net.isIPv6(ip)) {
    if (ip === '::1' || ip === '::') return true;
    if (ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb')) return true; // fe80::/10
    if (ip.startsWith('fc') || ip.startsWith('fd')) return true; // fc00::/7 唯一本地
    if (ip.startsWith('ff')) return true; // 组播
    const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateIp(mapped[1]);
    const mappedHex = ip.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16);
      const lo = parseInt(mappedHex[2], 16);
      return isPrivateIp(`${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`);
    }
    return false;
  }
  return false;
}

const PRIVATE_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home', '.corp', '.intranet'];

/**
 * 同步校验：协议、凭据、字面量 IP、localhost / 内网后缀、单标签主机名。
 * 保存配置时先过这一关；真正发请求前再做 DNS 解析校验（assertAiUrlAllowed）。
 * 校验不过抛错，错误信息直接给用户看。
 */
export function validateAiBaseUrl(raw: string, allowPrivate = allowPrivateAiEndpoint()): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error('接口地址格式不对，请填写完整的 http(s) 地址');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('接口地址只支持 http / https');
  }
  if (url.username || url.password) {
    throw new Error('接口地址里不要带用户名密码，Key 填在 API Key 一栏');
  }
  if (allowPrivate) return url;

  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!host) throw new Error('接口地址缺少主机名');
  if (host === 'localhost' || PRIVATE_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new Error(
      '接口地址指向本机/内网，已拒绝。自部署本地模型（Ollama / vLLM）请在服务端设置 AI_ALLOW_PRIVATE_ENDPOINT=1 后重启',
    );
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) {
      throw new Error(
        '接口地址是私有/环回 IP，已拒绝。自部署本地模型请在服务端设置 AI_ALLOW_PRIVATE_ENDPOINT=1 后重启',
      );
    }
    return url;
  }
  if (!host.includes('.')) {
    throw new Error('接口地址的主机名不完整（疑似内网短名），已拒绝');
  }
  return url;
}

/**
 * 发请求前的完整校验：同步校验 + DNS 解析后逐个 IP 判定。
 * 解析校验只能做到「校验时」——之后 DNS 再变（rebinding）仍有窗口，
 * 这是力所能及的程度；要彻底防需要解析后直连 IP 并校验 Host/SNI。
 */
export async function assertAiUrlAllowed(
  raw: string,
  allowPrivate = allowPrivateAiEndpoint(),
): Promise<URL> {
  const url = validateAiBaseUrl(raw, allowPrivate);
  if (allowPrivate) return url;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (net.isIP(host)) return url; // 字面量已在同步校验里判过
  let addresses: Array<{ address: string }>;
  try {
    addresses = await dns.lookup(host, { all: true, verbatim: true });
  } catch {
    throw new Error(`接口域名解析失败（${host}），检查地址是否写错`);
  }
  if (!addresses.length) throw new Error(`接口域名没有解析结果（${host}）`);
  for (const { address } of addresses) {
    if (isPrivateIp(address)) {
      throw new Error(
        `接口域名 ${host} 解析到内网地址 ${address}，已拒绝。自部署本地模型请设置 AI_ALLOW_PRIVATE_ENDPOINT=1`,
      );
    }
  }
  return url;
}
