import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { Store } from './store.js';
import { MAX_BLOB_BYTES } from './blobs.js';
import { AuthRateLimiter, isAllowedOrigin } from './guard.js';
import { applySecurityHeaders } from './security.js';
import type { ClientMessage, Op, Peer, ServerMessage } from './types.js';
import {
  chatLocal,
  hasKey,
  organizeStructured,
  retrieve,
  suggestFolder,
  type AiMemo,
  type ChatMessage,
} from './ai.js';
import {
  filterByRange,
  isOrganizeKind,
  isRangePreset,
  RANGE_LABEL,
  sanitizeTemplate,
  type RangePreset,
} from '../src/lib/ai-organize.js';
import {
  accountDir,
  chatStreamText,
  clearConfig,
  listModels,
  loadConfig,
  probe,
  publicConfig,
  resolveProvider,
  saveConfig,
  statusOf,
  type Provider,
} from './llm.js';

// 三种运行形态：tsx 直跑（ESM）、Docker/Node（ESM）、Electron（esbuild 打成 CJS）
const HERE =
  typeof __dirname !== 'undefined' ? __dirname : path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.APP_ROOT ? path.resolve(process.env.APP_ROOT) : path.resolve(HERE, '..');
const DIST = path.join(ROOT, 'dist');
const PORT = Number(process.env.PORT ?? 8787);
/** 监听地址：不设 = 所有网卡（Docker/自部署默认）；Electron 本地模式传 127.0.0.1 */
const HOST = (process.env.HOST || '').trim() || undefined;
const DATA_DIR = path.resolve(ROOT, process.env.DATA_DIR ?? 'data');
/** 开放注册开关：默认开（保持旧行为），自用部署建议 ALLOW_REGISTRATION=0 关掉 */
const ALLOW_REGISTRATION = !['0', 'false', 'no', 'off'].includes(
  (process.env.ALLOW_REGISTRATION || '').trim().toLowerCase(),
);
/** 只有明确部署在可信反代后面才开，否则 X-Forwarded-For 可被伪造绕过限流 */
const TRUST_PROXY = ['1', 'true', 'yes'].includes((process.env.TRUST_PROXY || '').trim().toLowerCase());
const authLimiter = new AuthRateLimiter();

function clientIp(req: IncomingMessage): string {
  if (TRUST_PROXY) {
    const forwarded = req.headers['x-forwarded-for'];
    const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(',')[0]?.trim();
    if (first) return first;
  }
  return req.socket.remoteAddress ?? 'unknown';
}

const store = new Store(DATA_DIR);

// blob 回收：启动时扫一次，之后每天一次。只删超过 7 天宽限期且无人引用的图
const runBlobGc = () => {
  try {
    const r = store.gcBlobs();
    if (r.deleted || r.marked) {
      console.log(`[gc] blob 回收：标记 ${r.marked}，删除 ${r.deleted}，释放 ${r.freedBytes}B`);
    }
  } catch (err) {
    console.error('[gc] blob 回收失败', err);
  }
};
runBlobGc();
setInterval(runBlobGc, 24 * 3600_000).unref?.();
const startedAt = Date.now();

/** 某个账号的 AI 配置目录 */
const aiDir = (userId: string) => accountDir(DATA_DIR, userId);

/** 有几个账号配了模型（/api/health 用，不含任何账号信息） */
function aiConfigured(): number {
  try {
    return fs
      .readdirSync(path.join(DATA_DIR, 'ai'))
      .filter((name) => fs.existsSync(path.join(DATA_DIR, 'ai', name, 'ai.json'))).length;
  } catch {
    return 0;
  }
}

/**
 * 早期那份全站共用的 `data/ai.json` 不再自动套给任何账号——那正是「一个账号填了、
 * 所有账号都变成这个接口」的来源。文件留在原处（里面有 Key，不能丢），
 * 谁能用「只导入给一个账号」的方式领走一次：面板里出现一个导入入口，点一下归当前账号。
 */
const LEGACY_AI = () => path.join(DATA_DIR, 'ai.json');

function legacyAiClaimed(): boolean {
  return fs.existsSync(`${LEGACY_AI()}.claimed`);
}

function legacyAiInfo(): { available: boolean; keyHint: string } {
  const file = LEGACY_AI();
  if (legacyAiClaimed() || !fs.existsSync(file)) return { available: false, keyHint: '' };
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { apiKey?: string };
    const key = (raw.apiKey ?? '').trim();
    if (!key) return { available: false, keyHint: '' };
    return { available: true, keyHint: `${key.slice(0, 3)}…${key.slice(-4)}` };
  } catch {
    return { available: false, keyHint: '' };
  }
}

interface SocketMeta {
  clientId: string;
  name: string;
  platform: string;
  connectedAt: number;
  userId: string;
  /** 这条连接用的登录凭证（下线时按它精确断开） */
  token: string;
  alive: boolean;
}

const meta = new WeakMap<WebSocket, SocketMeta>();

/* ------------------------------------------------------------------ *
 * HTTP
 * ------------------------------------------------------------------ */

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

function json(res: ServerResponse, code: number, body: unknown) {
  const payload = JSON.stringify(body);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readBody(req: IncomingMessage, limit = 16 * 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** 二进制请求体（blob 上传），超限直接断开 */
function readBodyBuffer(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function bearer(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (header?.startsWith('Bearer ')) return header.slice(7);
  return undefined;
}

function serveStatic(res: ServerResponse, pathname: string) {
  if (!fs.existsSync(DIST)) {
    const hint = `<!doctype html><meta charset="utf-8"><title>随手记 · API</title>
<body style="font:16px/1.7 -apple-system,'Segoe UI',sans-serif;padding:48px;color:#0a0a0a;background:#f2f2f2">
<h1 style="font-weight:600">随手记 · 同步服务已启动</h1>
<p>当前是开发模式，前端请访问 <b>http://localhost:5173</b>。</p>
<p>生产模式下先执行 <code>npm run build</code>，再访问 <b>http://localhost:${PORT}</b>。</p>
</body>`;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(hint);
    return;
  }

  const safe = path.normalize(pathname).replace(/^(\.\.[/\\])+/, '');
  let file = path.join(DIST, safe);
  if (!file.startsWith(DIST)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    file = path.join(DIST, 'index.html');
  }
  const ext = path.extname(file).toLowerCase();
  const cache = file.includes(`${path.sep}assets${path.sep}`)
    ? 'public, max-age=31536000, immutable'
    : 'no-cache';
  res.writeHead(200, { 'content-type': MIME[ext] ?? 'application/octet-stream', 'cache-control': cache });
  fs.createReadStream(file).pipe(res);
}


/** 把该用户可见的记录整理成 AI 需要的扁平结构 */
function memosFor(
  userId: string,
  opts: { spaceId?: string; days?: number | null; folderId?: string | null; memoIds?: string[] } = {},
): AiMemo[] {
  const now = Date.now();
  const out: AiMemo[] = [];
  for (const r of store.allRecords(userId)) {
    if (r.entity !== 'memo' || r.deleted) continue;
    const text = String((r as Record<string, unknown>).text ?? '').trim();
    if (!text) continue;
    if (opts.spaceId && r.spaceId !== opts.spaceId) continue;
    const createdAt = Number((r as Record<string, unknown>).createdAt ?? 0) || 0;
    if (opts.days && opts.days > 0 && now - createdAt > opts.days * 86400000) continue;
    const folderId = ((r as Record<string, unknown>).folderId ?? null) as string | null;
    if (opts.folderId && folderId !== opts.folderId) continue;
    if (opts.memoIds && !opts.memoIds.includes(r.id)) continue;
    out.push({
      id: r.id,
      text,
      createdAt,
      folderId,
      spaceId: r.spaceId,
      ownerName: String((r as Record<string, unknown>).ownerName ?? ''),
      pinned: Boolean((r as Record<string, unknown>).pinned),
    });
  }
  return out.sort((a, b) => a.createdAt - b.createdAt);
}

const server = http.createServer(async (req, res) => {
  applySecurityHeaders(res);
  // CORS 只放行同源与移动端壳（https://localhost 等）/ 本地开发来源，不再 *
  const origin = req.headers.origin;
  const corsAllowed = isAllowedOrigin(origin, req.headers.host);
  if (origin && corsAllowed) {
    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('vary', 'Origin');
    res.setHeader('access-control-allow-headers', 'content-type,authorization');
    res.setHeader('access-control-allow-methods', 'GET,POST,PUT,HEAD,OPTIONS');
    res.setHeader('access-control-max-age', '86400');
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(origin && !corsAllowed ? 403 : 204).end();
    return;
  }

  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  const { pathname } = url;

  if (pathname === '/api/health') {
    return json(res, 200, {
      ok: true,
      seq: store.seq,
      records: store.recordCount,
      users: store.userCount,
      groups: store.groupCount,
      ai: 'per-user',
      aiUsers: aiConfigured(),
      clients: [...wss.clients].filter((c) => c.readyState === WebSocket.OPEN).length,
      uptime: Math.round((Date.now() - startedAt) / 1000),
    });
  }

  /* ----------------------------- 账号 ----------------------------- */

  if ((pathname === '/api/auth/register' || pathname === '/api/auth/login') && req.method === 'POST') {
    try {
      const body = JSON.parse(await readBody(req, 64 * 1024)) as {
        username?: string;
        password?: string;
      };
      const username = String(body.username ?? '');
      const password = String(body.password ?? '');
      const isRegister = pathname === '/api/auth/register';
      if (isRegister && !ALLOW_REGISTRATION) {
        return json(res, 403, { error: '本站已关闭开放注册，请联系管理员' });
      }
      // 失败限流：按 IP + 账号计数，连续失败指数退避锁定（内存实现，重启清零）
      const limitKey = `${clientIp(req)}|${username.trim().toLowerCase()}`;
      const gate = authLimiter.check(limitKey);
      if (!gate.allowed) {
        res.setHeader('retry-after', String(gate.retryAfterSec));
        return json(res, 429, {
          error: `尝试太频繁，请 ${gate.retryAfterSec} 秒后再试`,
          retryAfter: gate.retryAfterSec,
        });
      }
      const result = isRegister
        ? store.register(username, password)
        : store.login(username, password);
      if (!result.ok) {
        const after = authLimiter.recordFailure(limitKey);
        if (after.locked) res.setHeader('retry-after', String(after.retryAfterSec));
        return json(res, result.code, { error: result.error });
      }
      authLimiter.recordSuccess(limitKey);
      return json(res, 200, { token: result.token, user: result.user });
    } catch (err) {
      return json(res, 400, { error: (err as Error).message });
    }
  }

  if (pathname === '/api/auth/logout' && req.method === 'POST') {
    const token = bearer(req);
    if (token) store.logout(token);
    return json(res, 200, { ok: true });
  }

  if (pathname === '/api/auth/me') {
    const me = store.userByToken(bearer(req));
    if (!me) return json(res, 401, { error: '未登录或登录已失效' });
    return json(res, 200, { user: me });
  }

  /* ----------------------------- 群组 ----------------------------- */

  const user = store.userByToken(bearer(req));

  // 改密码：要求原密码；改完把其它设备上的登录作废，只留这台
  if (pathname === '/api/auth/password' && req.method === 'POST') {
    if (!user) return json(res, 401, { error: '未登录' });
    try {
      const body = JSON.parse(await readBody(req, 8 * 1024)) as {
        oldPassword?: string;
        newPassword?: string;
      };
      const result = store.changePassword(
        user.id,
        String(body.oldPassword ?? ''),
        String(body.newPassword ?? ''),
        bearer(req) ?? '',
      );
      if (!result.ok) return json(res, result.code ?? 400, { error: result.error });
      return json(res, 200, { ok: true, dropped: result.dropped ?? 0 });
    } catch (err) {
      return json(res, 400, { error: (err as Error).message });
    }
  }


  // 在线设备：列出账号下所有登录凭证（只给短 id），可单独下线
  if (pathname === '/api/devices' && req.method === 'GET') {
    if (!user) return json(res, 401, { error: '未登录' });
    return json(res, 200, {
      devices: store.devicesOf(user.id),
      current: store.deviceIdOfToken(bearer(req) ?? ''),
    });
  }

  if (pathname === '/api/devices/revoke' && req.method === 'POST') {
    if (!user) return json(res, 401, { error: '未登录' });
    try {
      const body = JSON.parse(await readBody(req, 4 * 1024)) as { id?: string };
      const id = String(body.id ?? '');
      if (!id) return json(res, 400, { error: '缺少设备 id' });
      const ok = store.revokeDevice(user.id, id, bearer(req) ?? '');
      if (!ok) return json(res, 400, { error: '这台设备不能下线（可能是当前设备）' });
      // 只断开被下线那台的连接（同一账号的其它设备不受影响）
      for (const client of wss.clients) {
        const info = meta.get(client);
        if (!info || info.userId !== user.id) continue;
        if (store.deviceIdOfToken(info.token) !== id) continue;
        try {
          send(client, { type: 'unauthorized', reason: '这台设备已被下线' });
          client.close();
        } catch {
          /* noop */
        }
      }
      return json(res, 200, { ok: true });
    } catch (err) {
      return json(res, 400, { error: (err as Error).message });
    }
  }

  if (pathname.startsWith('/api/groups')) {
    if (!user) return json(res, 401, { error: '未登录' });

    if (pathname === '/api/groups' && req.method === 'GET') {
      return json(res, 200, { groups: store.groupsOf(user.id) });
    }

    if (req.method === 'POST') {
      try {
        const body = JSON.parse(await readBody(req, 64 * 1024)) as Record<string, unknown>;

        if (pathname === '/api/groups') {
          const result = store.createGroup(user.id, String(body.name ?? ''));
          if (!result.ok) return json(res, result.code, { error: result.error });
          pushGroups([user.id]);
          return json(res, 200, { group: result.group, groups: store.groupsOf(user.id) });
        }

        if (pathname === '/api/groups/invite') {
          const groupId = String(body.groupId ?? '');
          const before = store.groupById(groupId);
          const usernames = Array.isArray(body.usernames) ? (body.usernames as string[]) : [];
          const result = store.invite(groupId, user.id, usernames);
          if (!result.ok) return json(res, result.code, { error: result.error });
          const after = result.group;
          const added = after.members
            .map((m) => m.id)
            .filter((id) => !(before?.members.some((m) => m.id === id) ?? false));
          pushGroups(
            after.members.map((m) => m.id),
            added,
          );
          return json(res, 200, { group: after, groups: store.groupsOf(user.id) });
        }

        if (pathname === '/api/groups/rename') {
          const result = store.renameGroup(String(body.groupId ?? ''), user.id, String(body.name ?? ''));
          if (!result.ok) return json(res, result.code, { error: result.error });
          pushGroups(result.group.members.map((m) => m.id));
          return json(res, 200, { group: result.group, groups: store.groupsOf(user.id) });
        }

        if (pathname === '/api/groups/remove') {
          const groupId = String(body.groupId ?? '');
          const targetId = String(body.userId ?? '');
          const result = store.removeMember(groupId, user.id, targetId);
          if (!result.ok) return json(res, result.code, { error: result.error });
          const members = result.group.members.map((m) => m.id);
          pushGroups([...members, targetId], [targetId]);
          return json(res, 200, { group: result.group, groups: store.groupsOf(user.id) });
        }

        if (pathname === '/api/groups/leave') {
          const groupId = String(body.groupId ?? '');
          const result = store.leaveGroup(groupId, user.id);
          if (!result.ok) return json(res, result.code, { error: result.error });
          const members = result.group ? result.group.members.map((m) => m.id) : [];
          pushGroups([...members, user.id], [user.id]);
          return json(res, 200, { groups: store.groupsOf(user.id) });
        }
      } catch (err) {
        return json(res, 400, { error: (err as Error).message });
      }
      return json(res, 404, { error: 'not found' });
    }
  }


  /* ----------------------------- AI ----------------------------- */

  if (pathname === '/api/ai/status' && req.method === 'GET') {
    // 未登录就是「没配」：配置按账号存，游客没有可继承的那一份
    const st = statusOf(user ? aiDir(user.id) : path.join(DATA_DIR, 'ai', 'guest'));
    return json(res, 200, {
      engine: st.configured ? 'llm' : 'local',
      configured: st.configured,
      provider: st.provider,
      resolved: st.resolved,
      baseUrl: st.baseUrl,
      model: st.model,
      keyHint: st.keyHint,
      source: st.source,
    });
  }

  // AI 接入配置：读写都在服务端，key 不下发到前端（只回显末四位）
  if (pathname === '/api/ai/config') {
    if (!user) return json(res, 401, { error: '未登录' });
    if (req.method === 'GET') {
      return json(res, 200, { config: publicConfig(aiDir(user.id)), legacy: legacyAiInfo() });
    }
    if (req.method === 'POST') {
      try {
        const body = JSON.parse(await readBody(req, 32 * 1024)) as {
          provider?: Provider;
          baseUrl?: string;
          apiKey?: string;
          model?: string;
          maxTokens?: number;
          clear?: boolean;
        };
        if (body.clear) {
          clearConfig(aiDir(user.id));
          return json(res, 200, {
            config: publicConfig(aiDir(user.id)),
            engine: hasKey(aiDir(user.id)) ? 'llm' : 'local',
          });
        }
        const next = saveConfig(aiDir(user.id), {
          provider: body.provider,
          baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : undefined,
          apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
          model: typeof body.model === 'string' ? body.model : undefined,
          maxTokens: body.maxTokens,
        });
        return json(res, 200, {
          config: publicConfig(aiDir(user.id)),
          resolved: resolveProvider(next),
          engine: next.apiKey ? 'llm' : 'local',
        });
      } catch (err) {
        return json(res, 400, { error: (err as Error).message });
      }
    }
  }

  if (pathname === '/api/ai/config/test' && req.method === 'POST') {
    if (!user) return json(res, 401, { error: '未登录' });
    const result = await probe(aiDir(user.id));
    return json(res, 200, result);
  }

  // 领走旧版那份全站配置：只能领一次，领走后就归这个账号（其他人不再看到入口）
  if (pathname === '/api/ai/config/import-legacy' && req.method === 'POST') {
    if (!user) return json(res, 401, { error: '未登录' });
    if (legacyAiClaimed()) return json(res, 400, { error: '旧版配置已经被某个账号领走了' });
    const info = legacyAiInfo();
    if (!info.available) return json(res, 400, { error: '没有可导入的旧版配置' });
    if (hasKey(aiDir(user.id))) return json(res, 400, { error: '本账号已经有配置了，先清除再导入' });
    try {
      fs.mkdirSync(aiDir(user.id), { recursive: true });
      fs.copyFileSync(LEGACY_AI(), path.join(aiDir(user.id), 'ai.json'));
      fs.writeFileSync(`${LEGACY_AI()}.claimed`, JSON.stringify({ by: user.id, at: Date.now() }), {
        mode: 0o600,
      });
      return json(res, 200, { config: publicConfig(aiDir(user.id)), engine: 'llm' });
    } catch (err) {
      return json(res, 500, { error: `导入失败：${(err as Error).message}` });
    }
  }

  // 列模型：用当前（或表单里还没保存的）地址 + Key 去问服务商要一份模型清单
  if (pathname === '/api/ai/models' && req.method === 'POST') {
    if (!user) return json(res, 401, { error: '未登录' });
    try {
      const body = JSON.parse(await readBody(req, 32 * 1024)) as {
        provider?: Provider;
        baseUrl?: string;
        apiKey?: string;
      };
      const result = await listModels(aiDir(user.id), {
        provider: body.provider,
        baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : undefined,
        apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
      });
      return json(res, 200, result);
    } catch (err) {
      return json(res, 400, { error: (err as Error).message });
    }
  }

  if (pathname === '/api/ai/organize' && req.method === 'POST') {
    if (!user) return json(res, 401, { error: '未登录' });
    try {
      const body = JSON.parse(await readBody(req, 512 * 1024)) as {
        spaceId?: string;
        days?: number | null;
        folderId?: string | null;
        kind?: string;
        range?: string;
        memoIds?: string[];
        template?: string;
      };
      const kind = isOrganizeKind(body.kind) ? body.kind : 'topics';
      const range: RangePreset | null = isRangePreset(body.range) ? body.range : null;
      const selectedIds = Array.isArray(body.memoIds)
        ? body.memoIds.filter((x): x is string => typeof x === 'string').slice(0, 500)
        : [];
      // 选中范围只在本人可见记录里取 id，传别人的 id 也取不到（memosFor 按 user 过滤）
      let memos = memosFor(user.id, {
        spaceId: body.spaceId,
        folderId: body.folderId ?? null,
        memoIds: range === 'selected' ? selectedIds : undefined,
      });
      let label: string;
      let days: number | null = null;
      if (range) {
        memos = filterByRange(memos, range, { selectedIds });
        label = RANGE_LABEL[range];
      } else {
        // 旧客户端兼容：days 滚动窗口
        days = body.days === null || body.days === undefined ? null : Number(body.days);
        if (days && days > 0) {
          const cutoff = Date.now() - days * 86400000;
          memos = memos.filter((m) => m.createdAt >= cutoff);
          label = `最近 ${days} 天`;
        } else {
          days = null;
          label = body.spaceId?.startsWith('g:') ? '群共享' : '全部记录';
        }
      }
      const report = await organizeStructured(aiDir(user.id), memos, {
        label,
        days,
        kind,
        template: typeof body.template === 'string' ? sanitizeTemplate(body.template, kind) : null,
      });
      return json(res, 200, { report });
    } catch (err) {
      return json(res, 400, { error: (err as Error).message });
    }
  }

  // 文件夹/标签建议：只返回建议，是否生效由用户在界面确认
  if (pathname === '/api/ai/suggest' && req.method === 'POST') {
    if (!user) return json(res, 401, { error: '未登录' });
    try {
      const body = JSON.parse(await readBody(req, 64 * 1024)) as { text?: string };
      const text = typeof body.text === 'string' ? body.text.slice(0, 2000) : '';
      if (!text.trim()) return json(res, 400, { error: '内容为空' });
      const folders = store
        .allRecords(user.id)
        .filter((r) => r.entity === 'folder' && !r.deleted)
        .map((r) => ({ id: r.id, name: String((r as Record<string, unknown>).name ?? '') }))
        .filter((f) => f.name);
      const history = memosFor(user.id, {}).filter((m) => m.folderId);
      const suggestion = await suggestFolder(aiDir(user.id), text, folders, history);
      return json(res, 200, { suggestion });
    } catch (err) {
      return json(res, 400, { error: (err as Error).message });
    }
  }

  if (pathname === '/api/ai/chat' && req.method === 'POST') {
    if (!user) return json(res, 401, { error: '未登录' });
    const body = (await (async () => {
      try {
        return JSON.parse(await readBody(req, 512 * 1024)) as {
          messages?: ChatMessage[];
          spaceId?: string;
        };
      } catch {
        return {};
      }
    })()) as { messages?: ChatMessage[]; spaceId?: string };

    const messages = (Array.isArray(body.messages) ? body.messages : [])
      .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
      .slice(-10);
    if (!messages.length) return json(res, 400, { error: '消息为空' });

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const emit = (obj: unknown) => {
      if (!res.writableEnded) res.write(`data: ${JSON.stringify(obj)}\n\n`);
    };
    // 客户端点「停止」/断线时中止上游模型请求，不白烧 token
    const upstream = new AbortController();
    req.on('close', () => upstream.abort());
    const emitDelta = (text: string) => emit({ delta: text });

    try {
      const memos = memosFor(user.id, { spaceId: body.spaceId });
      const cfg = loadConfig(aiDir(user.id));

      if (cfg.apiKey) {
        // 模型路径：边收边转，前端拿到的就是真实增量
        const hits = retrieve(memos, messages[messages.length - 1]?.content ?? '', 6);
        const refs = hits.map((m) => ({
          id: m.id,
          text: m.text.replace(/\s+/g, ' ').slice(0, 40),
          createdAt: m.createdAt,
        }));
        // 上下文只给检索命中的记录，引用与回答依据严格对应
        const context = hits
          .map((m, i) => `${i + 1}. [${new Date(m.createdAt).toLocaleDateString('zh-CN')}] ${m.text.replace(/\s+/g, ' ').slice(0, 300)}`)
          .join('\n');
        const { usage } = await chatStreamText(
          aiDir(user.id),
          [
            {
              role: 'system',
              content: `你是用户私人笔记的助手。只根据下面这些记录回答，记录里没有的就直说没有，不要编造。
回答用中文，简洁，必要时分点。引用记录时写「（见 N 月 N 日那条）」。\n\n用户的相关记录：\n${context}`,
            },
            ...messages.map((m) => ({ role: m.role, content: m.content })),
          ],
          emitDelta,
          { signal: upstream.signal },
        );
        emit({ done: true, refs, engine: 'llm', model: cfg.model, usage });
      } else {
        const result = chatLocal(memos, messages);
        // 本地引擎一次算完，这里按节奏吐出来，让阅读像对话
        const chunks = result.answer.match(/[^\n]{1,18}\n?|[\n]/g) ?? [result.answer];
        for (const chunk of chunks) {
          if (upstream.signal.aborted) break;
          emit({ delta: chunk });
          await new Promise((r) => setTimeout(r, 16));
        }
        emit({ done: true, refs: result.refs, engine: 'local', model: null });
      }
    } catch (err) {
      emit({ error: (err as Error).message });
    }
    res.end();
    return;
  }

  /* ----------------------------- 数据 ----------------------------- */

  // 图片 blob：内容寻址，PUT 上传（先传图再发引用 Op）、GET/HEAD 取图。
  // 一律带 Bearer 鉴权并按空间授权，不是公开直链；无权与不存在都回 404。
  // 手动回收自己名下过期未引用的 blob（自动 GC 见启动定时器）
  if (pathname === '/api/blobs/gc' && req.method === 'POST') {
    if (!user) return json(res, 401, { error: '未登录' });
    return json(res, 200, { ok: true, ...store.gcBlobs({ ownerId: user.id }) });
  }

  if (pathname.startsWith('/api/blobs/')) {
    if (!user) return json(res, 401, { error: '未登录' });
    const hash = decodeURIComponent(pathname.slice('/api/blobs/'.length));
    if (req.method === 'PUT') {
      try {
        const data = await readBodyBuffer(req, MAX_BLOB_BYTES);
        const result = store.putBlob(user.id, hash, data);
        if (!result.ok) return json(res, result.code, { error: result.error });
        return json(res, 200, { ok: true, ref: result.ref, existed: result.existed });
      } catch {
        return json(res, 413, { error: '图片过大' });
      }
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      const result = store.readBlob(user.id, hash);
      if ('error' in result) return json(res, result.code, { error: result.error });
      const etag = `"${hash}"`;
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, { etag, 'cache-control': 'private, max-age=31536000, immutable' });
        return res.end();
      }
      res.writeHead(200, {
        'content-type': result.mime,
        'content-length': result.size,
        'cache-control': 'private, max-age=31536000, immutable',
        'x-content-type-options': 'nosniff',
        'content-disposition': 'inline',
        etag,
      });
      return res.end(req.method === 'HEAD' ? undefined : result.data);
    }
    return json(res, 404, { error: 'not found' });
  }

  // 单条记录：整理报告里点开的记录如果本机没有（同步没补齐/换设备），用它补一条
  if (pathname === '/api/memo' && req.method === 'GET') {
    if (!user) return json(res, 401, { error: '未登录' });
    const id = (url.searchParams.get('id') ?? '').trim();
    if (!id) return json(res, 400, { error: '缺少 id' });
    const memo = store.findRecord(user.id, id);
    if (!memo) return json(res, 404, { error: '记录不存在或无权访问' });
    return json(res, 200, { memo });
  }

  // 全量记录（不含 op 日志）：本机怀疑数据不全时用来对齐一次，体积只和记录数有关
  if (pathname === '/api/records' && req.method === 'GET') {
    if (!user) return json(res, 401, { error: '未登录' });
    return json(res, 200, { seq: store.seq, records: store.allRecords(user.id) });
  }

  if (pathname === '/api/snapshot') {
    if (!user) return json(res, 401, { error: '未登录' });
    const since = Number(url.searchParams.get('since') ?? 0);
    const ops = store.since(since, user.id);
    if (!ops) {
      return json(res, 200, { reset: true, seq: store.seq, records: store.allRecords(user.id) });
    }
    return json(res, 200, { seq: store.seq, ops });
  }

  if (pathname === '/api/export') {
    if (!user) return json(res, 401, { error: '未登录' });
    // ?space=g:xxx | u:xxx 限定空间；?days=30 限定最近 30 天；都可以不传
    const rawSpace = url.searchParams.get('space') ?? '';
    const spaceId = rawSpace && rawSpace !== 'all' ? rawSpace : undefined;
    const days = Number(url.searchParams.get('days') ?? 0) || 0;
    const data = store.exportAll(user.id, user.username, { spaceId, days });
    if (!data) return json(res, 403, { error: '无权导出这个空间' });

    const suffix = [spaceId ? spaceId.replace(':', '-') : '', days ? `last${days}d` : '']
      .filter(Boolean)
      .join('-');
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'content-disposition': `attachment; filename="suishouji-${user.username}${
        suffix ? `-${suffix}` : ''
      }-${new Date().toISOString().slice(0, 10)}.json"`,
    });
    return res.end(JSON.stringify(data, null, 2));
  }

  if (pathname === '/api/ops' && req.method === 'POST') {
    if (!user) return json(res, 401, { error: '未登录' });
    try {
      const body = JSON.parse(await readBody(req)) as { ops?: Op[] };
      const ops = Array.isArray(body.ops) ? body.ops : [];
      const { accepted, rejected } = store.applyManyDetailed(ops, user.id);
      if (accepted.length) {
        broadcastSpaces(
          new Set(accepted.map((op) => op.spaceId)),
          { type: 'ops', seq: store.seq, ops: accepted },
        );
      }
      return json(res, 200, { seq: store.seq, applied: accepted.length, rejected });
    } catch (err) {
      return json(res, 400, { error: (err as Error).message });
    }
  }

  if (pathname.startsWith('/api/')) return json(res, 404, { error: 'not found' });

  serveStatic(res, pathname);
});

/* ------------------------------------------------------------------ *
 * WebSocket：按用户分区的实时同步
 * ------------------------------------------------------------------ */

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 16 * 1024 * 1024 });

function send(ws: WebSocket, msg: ServerMessage) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function peersOf(userId: string): Peer[] {
  const peers: Peer[] = [];
  for (const ws of wss.clients) {
    const m = meta.get(ws);
    if (m && m.userId === userId && ws.readyState === WebSocket.OPEN) {
      peers.push({
        clientId: m.clientId,
        name: m.name,
        platform: m.platform,
        connectedAt: m.connectedAt,
        userId: m.userId,
      });
    }
  }
  return peers;
}

/** 广播给「能看到这些空间」的所有连接：个人空间只有本人，群空间发给全部成员 */
function broadcastSpaces(spaces: Set<string>, msg: ServerMessage, except?: WebSocket) {
  for (const ws of wss.clients) {
    if (ws === except) continue;
    const m = meta.get(ws);
    if (!m) continue;
    for (const space of spaces) {
      if (store.canAccess(m.userId, space)) {
        send(ws, msg);
        break;
      }
    }
  }
}

/** 群信息变更：给每个受影响的人推最新群列表，需要重建视图的再补一份快照 */
function pushGroups(userIds: string[], resetFor: string[] = []) {
  const resetSet = new Set(resetFor);
  for (const ws of wss.clients) {
    const m = meta.get(ws);
    if (!m || !userIds.includes(m.userId)) continue;
    send(ws, { type: 'groups', groups: store.groupsOf(m.userId) });
    if (resetSet.has(m.userId)) {
      send(ws, { type: 'reset', seq: store.seq, records: store.allRecords(m.userId) });
    }
  }
}

function broadcastPresence(userId: string) {
  for (const ws of wss.clients) {
    const m = meta.get(ws);
    if (m?.userId === userId) send(ws, { type: 'presence', peers: peersOf(userId) });
  }
}

wss.on('connection', (ws) => {
  ws.on('message', (raw) => {
    let msg: ClientMessage;
    try {
      msg = JSON.parse(raw.toString()) as ClientMessage;
    } catch {
      return;
    }

    if (msg.type === 'hello') {
      const token = msg.token ?? '';
      const user = store.userByToken(token);
      if (!user) {
        send(ws, { type: 'unauthorized', reason: '未登录或登录已失效' });
        return;
      }

      const deviceName = msg.name || '未命名设备';
      const devicePlatform = msg.platform || 'web';
      const deviceClient = msg.clientId || 'anonymous';
      // 设备信息落在 token 上，「在线设备」才说得清是哪台、也才能单独下线
      store.touchToken(token, { name: deviceName, platform: devicePlatform, clientId: deviceClient });

      meta.set(ws, {
        clientId: deviceClient,
        name: deviceName,
        platform: devicePlatform,
        connectedAt: Date.now(),
        userId: user.id,
        token,
        alive: true,
      });

      send(ws, {
        type: 'ready',
        seq: store.seq,
        minSeq: store.minSeq,
        peers: peersOf(user.id),
        serverTime: Date.now(),
      });

      send(ws, { type: 'groups', groups: store.groupsOf(user.id) });

      const since = Number(msg.since ?? 0);
      const ops = Number.isFinite(since) ? store.since(since, user.id) : null;
      if (ops) {
        send(ws, { type: 'sync', seq: store.seq, ops });
      } else {
        send(ws, { type: 'reset', seq: store.seq, records: store.allRecords(user.id) });
      }

      broadcastPresence(user.id);
      return;
    }

    const me = meta.get(ws);
    if (!me) {
      send(ws, { type: 'unauthorized', reason: '连接未认证' });
      return;
    }

    if (msg.type === 'ops' && Array.isArray(msg.ops)) {
      const { accepted, ackIds, rejected } = store.applyManyDetailed(msg.ops, me.userId);
      if (accepted.length) {
        broadcastSpaces(
          new Set(accepted.map((op) => op.spaceId)),
          { type: 'ops', seq: store.seq, ops: accepted },
          ws,
        );
      }
      // ack 只包含已接受/已存在/已被覆盖的；被拒绝的单独列出，客户端丢弃并提示
      send(ws, { type: 'ack', seq: store.seq, ids: ackIds, rejected });
      return;
    }

    if (msg.type === 'resync') {
      send(ws, { type: 'groups', groups: store.groupsOf(me.userId) });
      send(ws, { type: 'reset', seq: store.seq, records: store.allRecords(me.userId) });
      return;
    }

    if (msg.type === 'ping') send(ws, { type: 'pong' });
  });

  ws.on('close', () => {
    const m = meta.get(ws);
    if (m) broadcastPresence(m.userId);
  });

  ws.on('pong', () => {
    const m = meta.get(ws);
    if (m) m.alive = true;
  });
});

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    const m = meta.get(ws);
    if (m && !m.alive) {
      ws.terminate();
      continue;
    }
    if (m) m.alive = false;
    try {
      ws.ping();
    } catch {
      /* ignore */
    }
  }
}, 25_000);

wss.on('close', () => clearInterval(heartbeat));

server.listen(PORT, HOST, () => {
  console.log(`\n  随手记 · 同步服务  http://${HOST ?? 'localhost'}:${PORT}`);
  console.log(`  数据文件         ${path.join(DATA_DIR, 'db.json')}`);
  console.log(`  已载入           ${store.userCount} 个账号 / ${store.recordCount} 条记录 / seq ${store.seq}\n`);
});

function shutdown(signal: string) {
  console.log(`\n收到 ${signal}，正在保存数据…`);
  store.flush();
  clearInterval(heartbeat);
  wss.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
