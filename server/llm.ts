/**
 * 模型接入层：配置、服务商识别、三种主流协议适配。
 *
 * 支持三类接口规范：
 *
 * | provider    | 端点                        | 鉴权                        | 流式                        |
 * | ----------- | --------------------------- | --------------------------- | --------------------------- |
 * | openai      | `POST /v1/chat/completions`  | `Authorization: Bearer`     | SSE `choices[].delta`       |
 * | anthropic   | `POST /v1/messages`          | `x-api-key` + 版本头         | SSE `content_block_delta`   |
 * | gemini      | `POST /v1beta/models/…`      | `?key=`                     | SSE `alt=sse`               |
 *
 * `openai` 这一类同时覆盖所有 OpenAI 兼容网关：DeepSeek、Kimi、通义、OpenRouter、
 * Ollama、vLLM、OneAPI / New API 等，它们只是 base URL 与模型名不同。
 *
 * 配置来源优先级：`DATA_DIR/ai.json`（界面里保存的） > 环境变量 > 默认值。
 * 之所以让文件优先，是因为界面上的「保存」必须真的生效，否则用户会以为配置没起作用。
 */

import dns from 'node:dns/promises';
import fs from 'node:fs';
import path from 'node:path';
import { assertAiUrlAllowed, validateAiBaseUrl } from './guard.js';
import type { AiUsage } from '../src/lib/ai-organize.js';

export type { AiUsage };

export type Provider = 'auto' | 'openai' | 'anthropic' | 'gemini';
export type ResolvedProvider = Exclude<Provider, 'auto'>;

export interface LlmConfig {
  provider: Provider;
  baseUrl: string;
  apiKey: string;
  model: string;
  maxTokens: number;
}

export interface PublicConfig {
  provider: Provider;
  resolved: ResolvedProvider;
  baseUrl: string;
  model: string;
  maxTokens: number;
  hasKey: boolean;
  keyHint: string;
  source: 'file' | 'env' | 'default';
}

const DEFAULTS = {
  openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  anthropic: { baseUrl: 'https://api.anthropic.com', model: 'claude-3-5-sonnet-latest' },
  gemini: { baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-1.5-flash' },
};

export const PROVIDER_LABEL: Record<ResolvedProvider, string> = {
  openai: 'OpenAI 兼容',
  anthropic: 'Anthropic',
  gemini: 'Gemini',
};

/* ------------------------------------------------------------------ *
 * 配置读写
 * ------------------------------------------------------------------ */

let cached: { at: number; file: string; cfg: LlmConfig | null } = { at: 0, file: '', cfg: null };

function envConfig(): Partial<LlmConfig> {
  const out: Partial<LlmConfig> = {};
  const p = (process.env.AI_PROVIDER || '').trim().toLowerCase();
  if (p === 'auto' || p === 'openai' || p === 'anthropic' || p === 'gemini') out.provider = p as Provider;
  if (process.env.AI_BASE_URL) out.baseUrl = process.env.AI_BASE_URL.trim();
  if (process.env.AI_API_KEY || process.env.OPENAI_API_KEY) {
    out.apiKey = (process.env.AI_API_KEY || process.env.OPENAI_API_KEY || '').trim();
  }
  if (process.env.AI_MODEL) out.model = process.env.AI_MODEL.trim();
  if (process.env.AI_MAX_TOKENS) out.maxTokens = Number(process.env.AI_MAX_TOKENS) || 1024;
  return out;
}

function filePath(dataDir: string) {
  return path.join(dataDir, 'ai.json');
}

/**
 * 每个账号自己的配置目录：`DATA_DIR/ai/<userId>/ai.json`。
 *
 * 配置原本是全站一份，结果 A 账号填的 Key 会出现在 B 账号的界面里——这既不是用户
 * 期望的「按账号隔离」，也等于把别人的 Key 借给别人用。现在各存一份，互不影响。
 */
export function accountDir(dataDir: string, userId: string) {
  return path.join(dataDir, 'ai', userId);
}

function readFileConfig(dataDir: string): Partial<LlmConfig> | null {
  const file = filePath(dataDir);
  try {
    const stat = fs.statSync(file);
    if (cached.file === file && cached.at === stat.mtimeMs) return cached.cfg as Partial<LlmConfig> | null;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<LlmConfig>;
    cached = { at: stat.mtimeMs, file, cfg: parsed as LlmConfig };
    return parsed;
  } catch {
    cached = { at: Date.now(), file, cfg: null };
    return null;
  }
}

/** 合并后的最终配置 */
export function loadConfig(dataDir: string): LlmConfig & { source: 'file' | 'env' | 'default' } {
  const file = readFileConfig(dataDir) ?? {};
  const env = envConfig();
  const merged: LlmConfig = {
    provider: (file.provider ?? env.provider ?? 'auto') as Provider,
    baseUrl: (file.baseUrl ?? env.baseUrl ?? '').trim(),
    apiKey: (file.apiKey ?? env.apiKey ?? '').trim(),
    model: (file.model ?? env.model ?? '').trim(),
    maxTokens: Number(file.maxTokens ?? env.maxTokens ?? 1024) || 1024,
  };
  const source: 'file' | 'env' | 'default' =
    file.apiKey || file.baseUrl ? 'file' : env.apiKey || env.baseUrl ? 'env' : 'default';

  const resolved = resolveProvider(merged);
  // 地址/模型留空时按服务商补默认值，用户只需要填 key
  if (!merged.baseUrl) merged.baseUrl = DEFAULTS[resolved].baseUrl;
  if (!merged.model) merged.model = DEFAULTS[resolved].model;

  return { ...merged, source };
}

export function saveConfig(dataDir: string, patch: Partial<LlmConfig>): LlmConfig {
  const current = loadConfig(dataDir);
  const next: LlmConfig = {
    provider: (patch.provider ?? current.provider) as Provider,
    baseUrl: (patch.baseUrl ?? current.baseUrl).trim(),
    // 空字符串表示「不修改」，避免前端回显掩码时把 key 覆盖掉
    apiKey: patch.apiKey === undefined || patch.apiKey === '' ? current.apiKey : patch.apiKey.trim(),
    model: (patch.model ?? current.model).trim(),
    maxTokens: Number(patch.maxTokens ?? current.maxTokens) || 1024,
  };
  // 保存时先过 SSRF 同步校验（协议/字面量内网地址），别等调用时才发现
  if (next.baseUrl) validateAiBaseUrl(next.baseUrl);
  const file = filePath(dataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(next, null, 2), { mode: 0o600 });
  cached = { at: 0, file, cfg: null };
  return next;
}

/** 清掉界面配置，回到环境变量 / 本地引擎 */
export function clearConfig(dataDir: string) {
  const file = filePath(dataDir);
  try {
    fs.unlinkSync(file);
  } catch {
    /* 本来就没有 */
  }
  cached = { at: 0, file, cfg: null };
}

export function publicConfig(dataDir: string): PublicConfig {
  const cfg = loadConfig(dataDir);
  const key = cfg.apiKey;
  return {
    provider: cfg.provider,
    resolved: resolveProvider(cfg),
    baseUrl: cfg.baseUrl,
    model: cfg.model,
    maxTokens: cfg.maxTokens,
    hasKey: Boolean(key),
    keyHint: key ? `${key.slice(0, 3)}…${key.slice(-4)}` : '',
    source: cfg.source,
  };
}

/* ------------------------------------------------------------------ *
 * 服务商识别
 * ------------------------------------------------------------------ */

/**
 * 匹配顺序：
 *   1. 显式指定（provider 不是 auto）优先；
 *   2. 按地址特征识别：含 `anthropic` → Anthropic；含 `generativelanguage` / `gemini` → Gemini；
 *   3. 其余一律按 OpenAI 兼容处理——这是覆盖面最大的一类，认错时的代价也最小
 *      （只是端点路径不同，用户改一下 base URL 即可）。
 */
export function resolveProvider(cfg: Pick<LlmConfig, 'provider' | 'baseUrl'>): ResolvedProvider {
  if (cfg.provider !== 'auto') return cfg.provider;
  const url = (cfg.baseUrl || '').toLowerCase();
  if (url.includes('anthropic')) return 'anthropic';
  if (url.includes('generativelanguage.googleapis.com') || url.includes('gemini')) return 'gemini';
  return 'openai';
}

/* ------------------------------------------------------------------ *
 * 端点拼接
 * ------------------------------------------------------------------ */

function trimEnd(s: string) {
  return s.replace(/\/+$/, '');
}

function openaiEndpoint(base: string): string {
  const b = trimEnd(base);
  if (/\/chat\/completions$/i.test(b)) return b;
  if (/\/v\d+(\.\d+)?$/i.test(b)) return `${b}/chat/completions`;
  return `${b}/v1/chat/completions`;
}

function anthropicEndpoint(base: string): string {
  const b = trimEnd(base);
  if (/\/messages$/i.test(b)) return b;
  if (/\/v\d+$/i.test(b)) return `${b}/messages`;
  return `${b}/v1/messages`;
}

function geminiEndpoint(base: string, model: string, key: string, stream: boolean): string {
  const b = trimEnd(base);
  const root = /\/v1beta$/i.test(b) ? b : `${b}/v1beta`;
  const method = stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
  return `${root}/models/${encodeURIComponent(model)}:${method}&key=${encodeURIComponent(key)}`.replace(
    ':generateContent&key=',
    ':generateContent?key=',
  );
}

/* ------------------------------------------------------------------ *
 * 消息格式转换
 * ------------------------------------------------------------------ */

export interface ChatTurn {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

function splitSystem(messages: ChatTurn[]) {
  const system = messages
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .join('\n\n')
    .trim();
  const rest = messages.filter((m) => m.role !== 'system');
  return { system, rest };
}

/* ------------------------------------------------------------------ *
 * 调用
 * ------------------------------------------------------------------ */

/**
 * 把 HTTP 错误翻译成人能判断的一句话。
 *
 * 5xx 里 520–526 是 Cloudflare 专有的「源站异常」，和 Key、模型无关；
 * 返回 HTML 说明请求根本没到 API（域名错、被网关拦、或者源站挂了），
 * 这两种情况都不能把网页源码丢给用户看。
 */
function describeHttpError(status: number, raw: string): string {
  const text = raw.trim();
  const isHtml = /^<!doctype|^<html|^<head/i.test(text);
  const title = isHtml ? (text.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] ?? '').trim() : '';

  if (status >= 520 && status <= 526) {
    return `HTTP ${status}：网关（Cloudflare）表示源站没有正常响应。这通常不是 Key 或模型的问题——服务商那边挂了，或者在维护。可以先在浏览器打开该地址看是否同样报错，或换一个服务商。`;
  }
  if (status === 502 || status === 503 || status === 504) {
    return `HTTP ${status}：上游服务暂时不可用或超时，稍后重试；持续如此就联系服务商。`;
  }
  if (isHtml) {
    return `HTTP ${status}：接口返回的是网页而不是 JSON${title ? `（${title}）` : ''}。检查接口地址是否写错（是否少了 /v1），或者这个域名被网关拦截了。`;
  }
  if (status === 401) return `HTTP 401：API Key 无效或没有权限。检查 Key 是否填错、是否过期。`;
  if (status === 403) return `HTTP 403：接口拒绝访问。可能是 Key 无权访问该模型，或需要开通权限。`;
  if (status === 404) return `HTTP 404：接口地址不存在。检查 Base URL 与服务商是否匹配（OpenAI 兼容要带 /v1）。`;
  if (status === 429) return `HTTP 429：触发限流，稍后再试或换模型。`;
  return `HTTP ${status}：${text.replace(/\s+/g, ' ').slice(0, 160) || '（无响应体）'}`;
}

/* ------------------------------------------------------------------ *
 * 网络错误解释
 *
 * undici（Node 内置 fetch）在连不上时只抛一个 `TypeError: fetch failed`，
 * 真正的原因放在 `err.cause.code` 里。不把它翻出来，界面上就只有「连接失败 /
 * fetch failed」——用户既不知道是 DNS、防火墙还是证书，也不知道该改哪里。
 *
 * 光有错误码还不够：`ENETUNREACH` 可能是「域名只有 IPv6 而本机没有 IPv6 出口」，
 * 也可能是「路由表没有这条」。所以再补一次 DNS 诊断，把 A / AAAA 的实际情况写出来。
 * ------------------------------------------------------------------ */

const NET_HINT: Record<string, string> = {
  ENOTFOUND: '域名解析失败（DNS 查不到这个地址），检查接口地址是否写错',
  EAI_AGAIN: 'DNS 暂时不可用，稍后重试',
  ECONNREFUSED: '连接被拒绝：该端口没有服务在监听，或对方只放行特定来源 IP',
  ENETUNREACH: '网络不可达：本机没有通往这个地址的路由',
  EHOSTUNREACH: '主机不可达：路由到不了这台机器',
  ETIMEDOUT: '连接超时：网络不通，或被防火墙 / 安全组拦了',
  ECONNRESET: '连接被对方重置',
  EPROTO: 'TLS 握手失败',
  CERT_HAS_EXPIRED: 'HTTPS 证书已过期',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'HTTPS 证书是自签名的，校验不通过',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'HTTPS 证书链不完整',
  UND_ERR_CONNECT_TIMEOUT: '连接超时',
  UND_ERR_SOCKET: '连接被中断',
};

/** 失败时补一条 DNS 诊断：这一句往往就是「具体原因」 */
async function diagnoseHost(rawUrl: string): Promise<string> {
  let host = '';
  try {
    host = new URL(rawUrl).hostname;
  } catch {
    return '';
  }
  if (!host || /^\d+\.\d+\.\d+\.\d+$/.test(host)) return '';
  const [v4, v6] = await Promise.all([
    dns.resolve4(host).catch(() => [] as string[]),
    dns.resolve6(host).catch(() => [] as string[]),
  ]);
  if (!v4.length && v6.length) {
    return `诊断：${host} 只有 IPv6 记录（${v6[0]}），本机没有 IPv6 出口时必然连不上。换一个提供 IPv4 的地址，或给这台机器开 IPv6 / 走代理。`;
  }
  if (!v4.length && !v6.length) {
    return `诊断：${host} 没有任何 A / AAAA 记录，域名可能写错或已失效。`;
  }
  return `诊断：${host} 解析到 IPv4 ${v4[0]}${v6.length ? `、IPv6 ${v6[0]}` : ''}，DNS 正常，问题在出口网络（防火墙 / 安全组 / 代理）。`;
}

/** 把 fetch 的异常翻成「能照着查」的一句话 */
async function explainFetchError(err: unknown, url: string, timeoutMs: number): Promise<string> {
  const e = err as Error & { cause?: { code?: string; message?: string } };
  if (e?.name === 'AbortError' || e?.name === 'TimeoutError') {
    return `请求超时：${Math.round(timeoutMs / 1000)} 秒内没有响应。检查网络，或换一个更近的接口地址。`;
  }
  // SSRF 校验的拒绝信息本身就是给用户看的，不要再包装成连接失败
  if (/已拒绝|只支持 http|格式不对|不要带用户名密码|重定向次数过多|响应过大/.test(e?.message ?? '')) {
    return e.message;
  }
  const code = e?.cause?.code ?? '';
  const hint = NET_HINT[code];
  const head = code ? `连接失败（${code}）${hint ? `：${hint}` : `：${e.cause?.message ?? ''}`}` : `连接失败：${e.message}`;
  const diag = await diagnoseHost(url);
  return diag ? `${head}。${diag}` : head;
}


/* ------------------------------------------------------------------ *
 * 出站请求防护：SSRF 校验（含重定向每一跳）+ 响应大小上限
 * ------------------------------------------------------------------ */

const MAX_JSON_BYTES = 4 * 1024 * 1024;
const MAX_STREAM_BYTES = 8 * 1024 * 1024;

/**
 * fetch 的安全包装：发请求前 assertAiUrlAllowed（DNS 解析后校验 IP），
 * 重定向手动跟随且每一跳都重新校验，防止公网地址 302 跳进内网。
 */
async function safeFetch(url: string, init: RequestInit): Promise<Response> {
  let current = url;
  let method = (init.method ?? 'GET').toUpperCase();
  let body = init.body;
  for (let hop = 0; hop <= 3; hop += 1) {
    await assertAiUrlAllowed(current);
    const res = await fetch(current, { ...init, method, body, redirect: 'manual' });
    if (res.status < 300 || res.status >= 400) return res;
    const location = res.headers.get('location');
    if (!location) return res;
    if (hop === 3) throw new Error('接口重定向次数过多');
    current = new URL(location, current).toString();
    if (res.status === 303) {
      method = 'GET';
      body = undefined;
    }
    await res.body?.cancel().catch(() => undefined);
  }
  throw new Error('接口重定向次数过多');
}

/** 带大小上限地读响应体，超限直接抛错而不是把内存吃光 */
async function readCapped(res: Response, limit: number): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`接口响应过大（超过 ${Math.round(limit / 1024 / 1024)}MB），已中断`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function postJson(url: string, headers: Record<string, string>, body: unknown, timeoutMs = 45000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    let res: Response;
    try {
      res = await safeFetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': 'suishouji/1.2', ...headers },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
    } catch (err) {
      throw new Error(await explainFetchError(err, url, timeoutMs));
    }
    const text = await readCapped(res, MAX_JSON_BYTES);
    if (!res.ok) {
      throw new Error(describeHttpError(res.status, text));
    }
    if (!text) return {};
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      // 200 但返回网页：多半是域名指到了一个门户/登录页
      throw new Error(describeHttpError(res.status, text));
    }
  } finally {
    clearTimeout(timer);
  }
}

async function getJson(url: string, headers: Record<string, string>, timeoutMs = 20000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    let res: Response;
    try {
      res = await safeFetch(url, {
        method: 'GET',
        headers: { accept: 'application/json', 'user-agent': 'suishouji/1.2', ...headers },
        signal: ctrl.signal,
      });
    } catch (err) {
      throw new Error(await explainFetchError(err, url, timeoutMs));
    }
    const text = await readCapped(res, MAX_JSON_BYTES);
    if (!res.ok) throw new Error(describeHttpError(res.status, text));
    if (!text) throw new Error('接口返回为空');
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new Error(describeHttpError(res.status, text));
    }
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------ *
 * 模型列表
 * ------------------------------------------------------------------ */

/**
 * 三种协议的「列模型」端点：
 *   openai     `GET {v1}/models`        → `{ data: [{ id }] }`
 *   anthropic  `GET {v1}/models`        → `{ data: [{ id, display_name }], has_more }`
 *   gemini     `GET {v1beta}/models`    → `{ models: [{ name, displayName, supportedGenerationMethods }] }`
 *
 * OpenAI 兼容网关（DeepSeek / Kimi / 通义 / OpenRouter / Ollama / OneAPI…）大多实现了
 * `/v1/models`，但也有只做 chat 的极简网关返回 404——那种情况退回手填即可，不是故障。
 */
function modelsEndpoint(base: string, resolved: ResolvedProvider, key: string): string {
  const b = trimEnd(base);
  if (resolved === 'gemini') {
    const root = /\/v1beta$/i.test(b) ? b : `${b}/v1beta`;
    return `${root}/models?pageSize=200&key=${encodeURIComponent(key)}`;
  }
  if (resolved === 'anthropic') {
    if (/\/models$/i.test(b)) return `${b}?limit=1000`;
    if (/\/v\d+$/i.test(b)) return `${b}/models?limit=1000`;
    return `${b}/v1/models?limit=1000`;
  }
  const root = b.replace(/\/chat\/completions$/i, '');
  if (/\/models$/i.test(root)) return root;
  if (/\/v\d+(\.\d+)?$/i.test(root)) return `${root}/models`;
  return `${root}/v1/models`;
}

export interface ModelOption {
  id: string;
  label: string;
}

/** 去掉 Gemini 的 `models/` 前缀；OpenAI 网关偶尔返回裸数组、或把 id 放在 name 里 */
function pickModels(resolved: ResolvedProvider, data: Record<string, unknown>): ModelOption[] {
  const out: ModelOption[] = [];
  const push = (id: unknown, label?: unknown) => {
    if (typeof id !== 'string' || !id.trim()) return;
    const clean = id.replace(/^models\//, '').trim();
    if (!clean) return;
    out.push({ id: clean, label: typeof label === 'string' && label.trim() ? label.trim() : clean });
  };

  if (resolved === 'gemini') {
    const list = (data.models ?? []) as Array<Record<string, unknown>>;
    for (const m of list) {
      // 只留能对话的：Gemini 的列表里混着 embedding / aqa 等不能 generateContent 的
      const methods = (m.supportedGenerationMethods ?? []) as string[];
      if (methods.length && !methods.includes('generateContent')) continue;
      push(m.name, m.displayName);
    }
    return out;
  }

  const list = (Array.isArray(data.data) ? data.data : Array.isArray(data) ? data : []) as Array<
    Record<string, unknown> | string
  >;
  for (const item of list) {
    if (typeof item === 'string') push(item);
    else push(item.id ?? item.name ?? item.model, item.display_name ?? item.displayName);
  }
  return out;
}

/** 这些模型拿去 chat/completions 一定失败，不该出现在选模型的列表里 */
const NON_CHAT = /embed|whisper|\btts\b|audio|dall-e|moderation|rerank|guard|ocr/;

/** 对话模型排前面：OpenAI 的列表里 60% 是 embedding / tts / whisper / 图像模型 */
function rankModel(id: string): number {
  const s = id.toLowerCase();
  if (NON_CHAT.test(s)) return 2;
  if (/chat|instruct|gpt-4|gpt-3\.5|gpt-5|claude|gemini|deepseek|qwen|kimi|moonshot|glm|llama|mistral|doubao|hunyuan|ernie|yi-/.test(s))
    return 0;
  return 1;
}

export interface ModelListResult {
  models: ModelOption[];
  provider: ResolvedProvider;
  endpoint: string;
  count: number;
  note?: string;
}

/**
 * 查询当前接口的可用模型。
 *
 * `draft` 允许前端传「还没保存」的地址/Key/服务商——用户填完 Key 就想看列表，
 * 不该被迫先保存一次。Key 留空时才回落到已保存的那份。
 */
export async function listModels(
  dataDir: string,
  draft: { provider?: Provider; baseUrl?: string; apiKey?: string } = {},
): Promise<ModelListResult> {
  const saved = loadConfig(dataDir);
  const merged: LlmConfig = {
    provider: (draft.provider ?? saved.provider) as Provider,
    baseUrl: (draft.baseUrl ?? saved.baseUrl ?? '').trim() || saved.baseUrl,
    apiKey: (draft.apiKey ?? '').trim() || saved.apiKey,
    model: saved.model,
    maxTokens: saved.maxTokens,
  };
  const resolved = resolveProvider(merged);
  if (!merged.baseUrl) merged.baseUrl = DEFAULTS[resolved].baseUrl;
  if (!merged.apiKey) {
    throw new Error('还没有 API Key：先填上（或先保存一次）再拉列表');
  }

  const url = modelsEndpoint(merged.baseUrl, resolved, merged.apiKey);
  const headers: Record<string, string> =
    resolved === 'gemini'
      ? {}
      : resolved === 'anthropic'
        ? { 'x-api-key': merged.apiKey, 'anthropic-version': '2023-06-01' }
        : { authorization: `Bearer ${merged.apiKey}` };

  let data: Record<string, unknown>;
  try {
    data = await getJson(url, headers);
  } catch (err) {
    const msg = (err as Error).message;
    // /models 不是 chat 的硬依赖：多数极简网关没实现，退手填即可
    if (/HTTP 40[45]/.test(msg)) {
      const code = msg.match(/HTTP (\d{3})/)?.[1] ?? '404';
      throw new Error(
        `这个接口没有提供模型清单（GET ${safeEndpointOf(url)} 返回 ${code}）。只能手填模型名——服务商文档或控制台里能查到。`,
      );
    }
    throw err;
  }

  const seen = new Set<string>();
  const all = pickModels(resolved, data).filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true)));
  // 过滤掉必然不能对话的；万一网关命名不规范把全部筛没了，就保留原样
  const chatOnly = all.filter((m) => !NON_CHAT.test(m.id.toLowerCase()));
  const models = (chatOnly.length ? chatOnly : all).sort(
    (a, b) => rankModel(a.id) - rankModel(b.id) || a.id.localeCompare(b.id),
  );

  return {
    models,
    provider: resolved,
    endpoint: safeEndpointOf(url),
    count: models.length,
    note: models.length ? undefined : '接口返回了空列表，只能手填模型名',
  };
}

/** 端点里可能带 key（Gemini 走 query），回前端前必须洗掉 */
function safeEndpointOf(url: string): string {
  return url.replace(/key=[^&]*/i, 'key=***');
}

/** 三种协议的 usage 字段各不相同，统一成 AiUsage；接口没返回就给 undefined */
export function extractUsage(data: Record<string, unknown>): AiUsage | undefined {
  const num = (v: unknown) => (typeof v === 'number' && v >= 0 ? v : undefined);
  const usage = (data.usage ?? {}) as Record<string, unknown>;
  const meta = (data.usageMetadata ?? {}) as Record<string, unknown>;
  // Anthropic 流式 message_delta 的 usage 在顶层，message_start 在 message.usage
  const msgUsage = ((data.message as Record<string, unknown> | undefined)?.usage ?? {}) as Record<string, unknown>;
  const prompt = num(usage.prompt_tokens) ?? num(usage.input_tokens) ?? num(meta.promptTokenCount) ?? num(msgUsage.input_tokens);
  const completion =
    num(usage.completion_tokens) ?? num(usage.output_tokens) ?? num(meta.candidatesTokenCount) ?? num(msgUsage.output_tokens);
  const total = num(usage.total_tokens) ?? num(meta.totalTokenCount) ??
    (prompt !== undefined || completion !== undefined ? (prompt ?? 0) + (completion ?? 0) : undefined);
  if (prompt === undefined && completion === undefined && total === undefined) return undefined;
  return { promptTokens: prompt, completionTokens: completion, totalTokens: total };
}

function mergeUsage(a: AiUsage | undefined, b: AiUsage | undefined): AiUsage | undefined {
  if (!a) return b;
  if (!b) return a;
  const prompt = b.promptTokens ?? a.promptTokens;
  const completion = Math.max(a.completionTokens ?? 0, b.completionTokens ?? 0) || undefined;
  return {
    promptTokens: prompt,
    completionTokens: completion,
    totalTokens: b.totalTokens ?? ((prompt ?? 0) + (completion ?? 0) || undefined),
  };
}

async function postStream(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  onText: (delta: string) => void,
  opts: { timeoutMs?: number; signal?: AbortSignal; onUsage?: (u: AiUsage) => void } = {},
): Promise<boolean> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 60000);
  const onAbort = () => ctrl.abort();
  if (opts.signal) {
    if (opts.signal.aborted) ctrl.abort();
    else opts.signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    const res = await safeFetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream', 'user-agent': 'suishouji/1.2', ...headers },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (!res.ok || !res.body) return false;

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_STREAM_BYTES) {
        await reader.cancel().catch(() => undefined);
        return false;
      }
      buffer += decoder.decode(value, { stream: true });
      let idx = buffer.indexOf('\n');
      while (idx >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line.startsWith('data:')) {
          const payload = line.slice(5).trim();
          if (payload && payload !== '[DONE]') {
            try {
              const ev = JSON.parse(payload) as Record<string, unknown>;
              onText(extractStreamDelta(ev));
              const u = extractUsage(ev);
              if (u) opts.onUsage?.(u);
            } catch {
              /* 单个坏包忽略 */
            }
          }
        }
        idx = buffer.indexOf('\n');
      }
    }
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onAbort);
  }
}

/** 三种协议的流式增量字段各不相同，统一在这里取 */
function extractStreamDelta(ev: Record<string, unknown>): string {
  // OpenAI / 兼容网关
  const choices = ev.choices as Array<{ delta?: { content?: string } }> | undefined;
  if (choices?.[0]?.delta?.content) return choices[0].delta.content;
  // Anthropic
  const delta = ev.delta as { text?: string } | undefined;
  if (ev.type === 'content_block_delta' && delta?.text) return delta.text;
  // Gemini（alt=sse）
  const candidates = ev.candidates as
    | Array<{ content?: { parts?: Array<{ text?: string }> } }>
    | undefined;
  const parts = candidates?.[0]?.content?.parts;
  if (parts?.length) return parts.map((p) => p.text ?? '').join('');
  return '';
}

function buildOpenAi(cfg: LlmConfig, messages: ChatTurn[], json: boolean, stream: boolean) {
  return {
    url: openaiEndpoint(cfg.baseUrl),
    headers: { authorization: `Bearer ${cfg.apiKey}` },
    body: {
      model: cfg.model,
      messages: messages.map((m) => ({ role: m.role, content: m.content })),
      temperature: 0.3,
      max_tokens: cfg.maxTokens,
      ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
      ...(json ? { response_format: { type: 'json_object' } } : {}),
    },
  };
}

function buildAnthropic(cfg: LlmConfig, messages: ChatTurn[], _json: boolean, stream: boolean) {
  const { system, rest } = splitSystem(messages);
  return {
    url: anthropicEndpoint(cfg.baseUrl),
    headers: {
      'x-api-key': cfg.apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: {
      model: cfg.model,
      max_tokens: cfg.maxTokens,
      ...(system ? { system } : {}),
      messages: rest.map((m) => ({ role: m.role, content: m.content })),
      temperature: 0.3,
      ...(stream ? { stream: true } : {}),
    },
  };
}

function buildGemini(cfg: LlmConfig, messages: ChatTurn[], json: boolean, stream: boolean) {
  const { system, rest } = splitSystem(messages);
  return {
    url: geminiEndpoint(cfg.baseUrl, cfg.model, cfg.apiKey, stream),
    headers: {},
    body: {
      ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
      contents: rest.map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }],
      })),
      generationConfig: {
        temperature: 0.3,
        maxOutputTokens: cfg.maxTokens,
        ...(json ? { responseMimeType: 'application/json' } : {}),
      },
    },
  };
}

function build(cfg: LlmConfig, resolved: ResolvedProvider, messages: ChatTurn[], json: boolean, stream: boolean) {
  if (resolved === 'anthropic') return buildAnthropic(cfg, messages, json, stream);
  if (resolved === 'gemini') return buildGemini(cfg, messages, json, stream);
  return buildOpenAi(cfg, messages, json, stream);
}

function extractText(resolved: ResolvedProvider, data: Record<string, unknown>): string {
  if (resolved === 'anthropic') {
    const blocks = data.content as Array<{ type?: string; text?: string }> | undefined;
    return (blocks ?? []).map((b) => b.text ?? '').join('').trim();
  }
  if (resolved === 'gemini') {
    const candidates = data.candidates as
      | Array<{ content?: { parts?: Array<{ text?: string }> } }>
      | undefined;
    return (candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? '').join('').trim();
  }
  const choices = data.choices as Array<{ message?: { content?: string } }> | undefined;
  return (choices?.[0]?.message?.content ?? '').trim();
}

export interface LlmStatus {
  configured: boolean;
  provider: Provider;
  resolved: ResolvedProvider;
  model: string;
  baseUrl: string;
  keyHint: string;
  source: PublicConfig['source'];
}

export function statusOf(dataDir: string): LlmStatus {
  const pub = publicConfig(dataDir);
  return {
    configured: pub.hasKey,
    provider: pub.provider,
    resolved: pub.resolved,
    model: pub.model,
    baseUrl: pub.baseUrl,
    keyHint: pub.keyHint,
    source: pub.source,
  };
}

/** 一次性调用，返回纯文本 */
export async function chatComplete(
  dataDir: string,
  messages: ChatTurn[],
  opts: { json?: boolean } = {},
): Promise<string> {
  return (await chatCompleteWithUsage(dataDir, messages, opts)).text;
}

/** 一次性调用并带回接口返回的 usage（没有就 undefined，不估算、不编造费用） */
export async function chatCompleteWithUsage(
  dataDir: string,
  messages: ChatTurn[],
  opts: { json?: boolean } = {},
): Promise<{ text: string; usage?: AiUsage }> {
  const cfg = loadConfig(dataDir);
  if (!cfg.apiKey) throw new Error('未配置 API Key');
  const resolved = resolveProvider(cfg);
  const { url, headers, body } = build(cfg, resolved, messages, Boolean(opts.json), false);
  const data = await postJson(url, headers, body);
  const text = extractText(resolved, data);
  if (!text) throw new Error('模型返回为空');
  return { text, usage: extractUsage(data) };
}

/**
 * 流式调用。失败时（端点不支持、网关不吐 SSE）自动退回一次性调用再切片，
 * 保证界面上的「流式」在最差情况下仍然能逐句出现，而不是整块蹦出来。
 */
export async function chatStreamText(
  dataDir: string,
  messages: ChatTurn[],
  onDelta: (text: string) => void,
  opts: { signal?: AbortSignal } = {},
): Promise<{ text: string; usage?: AiUsage }> {
  const cfg = loadConfig(dataDir);
  if (!cfg.apiKey) throw new Error('未配置 API Key');
  const resolved = resolveProvider(cfg);
  const { url, headers, body } = build(cfg, resolved, messages, false, true);

  let acc = '';
  let usage: AiUsage | undefined;
  const ok = await postStream(
    url,
    headers,
    body,
    (delta) => {
      if (!delta) return;
      acc += delta;
      onDelta(delta);
    },
    { signal: opts.signal, onUsage: (u) => (usage = mergeUsage(usage, u)) },
  );
  if (opts.signal?.aborted) throw new Error('已取消');
  if (ok && acc) return { text: acc, usage };

  const fallback = await chatCompleteWithUsage(dataDir, messages);
  for (const chunk of fallback.text.match(/[^\n]{1,16}\n?|[\n]/g) ?? [fallback.text]) {
    if (opts.signal?.aborted) throw new Error('已取消');
    onDelta(chunk);
    await new Promise((r) => setTimeout(r, 12));
  }
  return fallback;
}

/** 连通性测试：发一句最短的话，返回延迟与回声 */
export async function probe(dataDir: string): Promise<{
  ok: boolean;
  provider: ResolvedProvider;
  model: string;
  latency: number;
  sample: string;
  error?: string;
}> {
  const cfg = loadConfig(dataDir);
  const resolved = resolveProvider(cfg);
  if (!cfg.apiKey) {
    return { ok: false, provider: resolved, model: cfg.model, latency: 0, sample: '', error: '未填写 API Key' };
  }
  const started = Date.now();
  try {
    const text = await chatComplete(dataDir, [
      { role: 'system', content: '只回复 OK 两个字符。' },
      { role: 'user', content: 'ping' },
    ]);
    return { ok: true, provider: resolved, model: cfg.model, latency: Date.now() - started, sample: text.slice(0, 40) };
  } catch (err) {
    return {
      ok: false,
      provider: resolved,
      model: cfg.model,
      latency: Date.now() - started,
      sample: '',
      error: (err as Error).message,
    };
  }
}
