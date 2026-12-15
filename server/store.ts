import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BlobFiles, MAX_BLOB_BYTES, blobHash, isBlobHash, parseImageDataUrl, sniffImageMime } from './blobs.js';
import type {
  BlobRow,
  GroupPublic,
  GroupRow,
  ImageRef,
  Op,
  PublicUser,
  StoredOp,
  StoredRecord,
  TokenRow,
  UserRow,
} from './types.js';

interface DB {
  v: 3;
  seq: number;
  minSeq: number;
  users: Record<string, UserRow>;
  tokens: Record<string, TokenRow>;
  groups: Record<string, GroupRow>;
  /** 键：`${spaceId}|${entity}:${entityId}`，spaceId 为 `u:<userId>` 或 `g:<groupId>` */
  records: Record<string, StoredRecord>;
  ops: StoredOp[];
  /** 图片 blob 元数据，键为 sha256；二进制在 data/blobs/<hash>。旧库没有此字段 */
  blobs: Record<string, BlobRow>;
}

const MAX_OPS = 8000;
const TRIM_TO = 4000;
const USERNAME_RE = /^[a-zA-Z0-9_\u4e00-\u9fa5-]{2,24}$/;
const MIN_PASSWORD = 6;
const MAX_MEMBERS = 32;

/* Op 校验上限：都给得很宽，正常使用碰不到，挡的是投毒与撑爆 db.json */
export const MAX_OPS_PER_MESSAGE = 500;
const MAX_OP_BYTES = 8 * 1024 * 1024;
const MAX_TEXT_CHARS = 100_000;
const MAX_IMAGE_CHARS = 4 * 1024 * 1024;
const MAX_IMAGES_PER_MEMO = 8;
const MAX_RECORDS_PER_USER = 100_000;
const MAX_BYTES_PER_USER = 2 * 1024 * 1024 * 1024;
/** HLC 时间戳允许领先服务器的容忍窗口（设备时钟不准） */
const HLC_FUTURE_TOLERANCE_MS = 5 * 60_000;
const ENTITY_KINDS = new Set(['memo', 'folder']);
const HLC_RE = /^(\d{16})-(\d{4})-(.{1,64})$/;


/** 规范化 JSON（键递归排序），与客户端 src/lib/backup-format.ts 保持一致，备份校验和靠它对齐 */
function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalStringify(v)}`).join(',')}}`;
}

export interface RejectedOp {
  id: string;
  error: string;
}

export interface ApplyResult {
  accepted: StoredOp[];
  /** 应回 ack 的 op id：已接受 + 已存在/已被更新版本覆盖的（客户端可放心清掉） */
  ackIds: string[];
  rejected: RejectedOp[];
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** token 落库只存哈希：db.json 泄露时在线会话不能被直接冒用 */
function tokenKey(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export type AuthResult = { ok: true; token: string; user: PublicUser } | { ok: false; error: string; code: number };
export type GroupResult = { ok: true; group: GroupPublic } | { ok: false; error: string; code: number };

function hashPassword(password: string, salt: string): string {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'hex');
  const bufB = Buffer.from(b, 'hex');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

const recordKey = (spaceId: string, entity: string, entityId: string) => `${spaceId}|${entity}:${entityId}`;

/**
 * 「操作日志 + 快照 + 账号 + 群组」的单文件存储。
 *
 * 分区规则：每条记录归某个空间，个人空间 `u:<userId>` 只有本人可读写，
 * 群空间 `g:<groupId>` 由 members 共享。任何读取路径都必须先算出
 * 当前用户可见的空间集合，再做过滤——这是账号之间、群与群之间的唯一隔离边界。
 */
export class Store {
  private db: DB;
  private file: string;
  private blobs: BlobFiles;
  private saveTimer: NodeJS.Timeout | null = null;
  private dirty = false;
  private seen = new Set<string>();
  /** 每用户记录数 / 估算字节（配额用，启动时按个人空间播种，运行中增量维护） */
  private userRecordCounts = new Map<string, number>();
  private userBytes = new Map<string, number>();
  /** 每用户拥有的 blob 字节（去重后按 owner 计一次，计入同一配额） */
  private userBlobBytes = new Map<string, number>();

  constructor(dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, 'db.json');
    this.blobs = new BlobFiles(dir);
    this.db = this.load();
    this.migrateInlineImages();
    for (const op of this.db.ops) this.seen.add(op.id);
    for (const record of Object.values(this.db.records)) {
      if (!record.spaceId.startsWith('u:')) continue;
      const userId = record.spaceId.slice(2);
      this.userRecordCounts.set(userId, (this.userRecordCounts.get(userId) ?? 0) + 1);
      this.userBytes.set(
        userId,
        (this.userBytes.get(userId) ?? 0) + Buffer.byteLength(JSON.stringify(record)),
      );
    }
    for (const row of Object.values(this.db.blobs)) {
      for (const owner of row.owners) {
        this.userBlobBytes.set(owner, (this.userBlobBytes.get(owner) ?? 0) + row.size);
      }
    }
    // 旧版本数据刚迁移完，尽早在磁盘上落成新结构
    if (this.dirty) this.scheduleSave();
  }

  /**
   * 读 db.json。失败模式是这里的重点：
   * - 文件不存在 = 首次启动，空库；
   * - 文件存在但读不了 / 解析不了 / 结构不对 = 拒绝启动，把坏文件改名保留，
   *   绝不静默重置成空库（那会让下一次写入把原数据彻底覆盖掉）。
   */
  private load(): DB {
    let raw: string;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { v: 3, seq: 0, minSeq: 0, users: {}, tokens: {}, groups: {}, records: {}, ops: [], blobs: {} };
      }
      throw new Error(
        `[store] 读取数据文件失败：${this.file}（${(err as Error).message}）。` +
          '为避免覆盖原数据已拒绝启动，请检查文件权限后重试。',
      );
    }

    let parsed: { v?: number; [key: string]: unknown };
    try {
      parsed = JSON.parse(raw) as { v?: number; [key: string]: unknown };
    } catch (err) {
      throw this.corruptError(`JSON 解析失败（${(err as Error).message}）`);
    }
    if (!isPlainObject(parsed)) throw this.corruptError('顶层结构不是对象');

    if (parsed.v === 3 || parsed.v === 2) {
      const db = this.validateDb(parsed);
      if (parsed.v === 3) {
        return { ...db, tokens: this.migrateTokens(db.tokens) };
      }
      // v2 → v3：记录键补上个人空间前缀
      const records: Record<string, StoredRecord> = {};
      for (const [key, value] of Object.entries(db.records)) {
        const [userId, rest] = key.split('|');
        if (!rest) continue;
        records[`u:${userId}|${rest}`] = { ...value, spaceId: `u:${userId}` };
      }
      const ops = db.ops.map((op) => ({
        ...op,
        spaceId: op.spaceId ?? `u:${op.userId}`,
      }));
      console.log(`[store] v2 → v3：${Object.keys(records).length} 条记录迁入个人空间`);
      this.dirty = true;
      return {
        v: 3,
        seq: db.seq,
        minSeq: db.minSeq,
        users: db.users,
        tokens: this.migrateTokens(db.tokens),
        groups: {},
        records,
        ops,
        blobs: db.blobs,
      };
    }

    if (parsed.v === 1) {
      // v1 是无账号概念的远古格式，历史上就是忽略旧记录升级；保持原行为
      console.warn('[store] 检测到 v1 数据（无账号概念），已忽略旧记录并升级到 v3');
      return { v: 3, seq: 0, minSeq: 0, users: {}, tokens: {}, groups: {}, records: {}, ops: [], blobs: {} };
    }

    throw this.corruptError(`未知的数据版本 v=${String(parsed.v)}`);
  }

  /** 坏文件改名保留后抛错；改名失败也要抛错，绝不带着空库继续跑 */
  private corruptError(reason: string): Error {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const kept = `${this.file}.corrupt-${stamp}`;
    let keptNote = `坏文件已改名保留为 ${kept}`;
    try {
      fs.renameSync(this.file, kept);
    } catch (err) {
      keptNote = `坏文件改名失败（${(err as Error).message}），原文件仍在 ${this.file}，请先手动备份它`;
    }
    return new Error(
      `[store] 数据文件损坏：${reason}。${keptNote}。` +
        '为避免覆盖原数据已拒绝启动。恢复方法：把同目录的 db.json.bak（或 db.json.bak-日期）' +
        '改名为 db.json 后重启；确认不需要旧数据时，删掉坏文件即可全新启动。',
    );
  }

  /** v2/v3 共通的结构校验；字段缺失可补默认，类型不对就是损坏 */
  private validateDb(parsed: { [key: string]: unknown }): DB {
    const bad = (field: string) => {
      throw this.corruptError(`字段 ${field} 结构不正确`);
    };
    if (!isPlainObject(parsed.users)) bad('users');
    if (!isPlainObject(parsed.records)) bad('records');
    if (parsed.tokens !== undefined && !isPlainObject(parsed.tokens)) bad('tokens');
    if (parsed.groups !== undefined && !isPlainObject(parsed.groups)) bad('groups');
    if (parsed.ops !== undefined && !Array.isArray(parsed.ops)) bad('ops');
    if (parsed.blobs !== undefined && !isPlainObject(parsed.blobs)) bad('blobs');
    const seq = parsed.seq === undefined ? 0 : Number(parsed.seq);
    const minSeq = parsed.minSeq === undefined ? seq : Number(parsed.minSeq);
    if (!Number.isFinite(seq) || !Number.isFinite(minSeq)) bad('seq/minSeq');
    return {
      v: 3,
      seq,
      minSeq,
      users: parsed.users as DB['users'],
      tokens: (parsed.tokens ?? {}) as DB['tokens'],
      groups: (parsed.groups ?? {}) as DB['groups'],
      records: parsed.records as DB['records'],
      ops: (parsed.ops ?? []) as DB['ops'],
      blobs: (parsed.blobs ?? {}) as DB['blobs'],
    };
  }

  /**
   * 旧库的 tokens 键是明文 token，迁移为 sha256(token)，已有会话不掉线。
   * 明文与哈希都是 64 位 hex 靠格式分不出来，所以用行上的 hashed 标记区分：
   * 没标记的一律视为明文并重新键控，迁移后打标记。
   */
  private migrateTokens(tokens: Record<string, TokenRow>): Record<string, TokenRow> {
    let migrated = 0;
    const out: Record<string, TokenRow> = {};
    for (const [key, row] of Object.entries(tokens)) {
      if (row?.hashed) {
        out[key] = row;
      } else {
        out[tokenKey(key)] = { ...row, hashed: true };
        migrated += 1;
      }
    }
    if (migrated) {
      console.log(`[store] 已把 ${migrated} 个明文 token 迁移为哈希存储（会话不受影响）`);
      this.dirty = true;
    }
    return out;
  }

  get seq(): number {
    return this.db.seq;
  }

  get minSeq(): number {
    return this.db.minSeq;
  }

  get recordCount(): number {
    return Object.keys(this.db.records).length;
  }

  get userCount(): number {
    return Object.keys(this.db.users).length;
  }

  get groupCount(): number {
    return Object.values(this.db.groups).filter((g) => !g.deleted).length;
  }

  /* ----------------------------- 账号 ----------------------------- */

  register(usernameRaw: string, password: string): AuthResult {
    const username = usernameRaw.trim();
    if (!USERNAME_RE.test(username)) {
      return { ok: false, error: '用户名需 2–24 位，仅限中英文、数字、下划线或连字符', code: 400 };
    }
    if (password.length < MIN_PASSWORD) {
      return { ok: false, error: `密码至少 ${MIN_PASSWORD} 位`, code: 400 };
    }
    const lower = username.toLowerCase();
    const exists = Object.values(this.db.users).some((u) => u.username.toLowerCase() === lower);
    if (exists) return { ok: false, error: '这个用户名已经被注册了', code: 409 };

    const salt = crypto.randomBytes(16).toString('hex');
    const user: UserRow = {
      id: `u_${crypto.randomBytes(9).toString('hex')}`,
      username,
      salt,
      hash: hashPassword(password, salt),
      createdAt: Date.now(),
    };
    this.db.users[user.id] = user;
    const token = this.issueToken(user.id);
    this.scheduleSave();
    return { ok: true, token, user: { id: user.id, username: user.username } };
  }

  login(usernameRaw: string, password: string): AuthResult {
    const username = usernameRaw.trim().toLowerCase();
    const user = Object.values(this.db.users).find((u) => u.username.toLowerCase() === username);
    if (!user) return { ok: false, error: '用户名或密码不对', code: 401 };
    if (!safeEqual(hashPassword(password, user.salt), user.hash)) {
      return { ok: false, error: '用户名或密码不对', code: 401 };
    }
    const token = this.issueToken(user.id);
    this.scheduleSave();
    return { ok: true, token, user: { id: user.id, username: user.username } };
  }

  /**
   * 改密码：校验原密码 → 换新盐重算哈希 → 把该账号在其它设备上的 token 全部作废。
   * 只留当前这台，避免"改完密码别人还挂着"。
   */
  changePassword(
    userId: string,
    oldPassword: string,
    newPassword: string,
    keepToken: string,
  ): { ok: boolean; error?: string; code?: number; dropped?: number } {
    const user = this.db.users[userId];
    if (!user) return { ok: false, error: '账号不存在', code: 404 };
    if (!safeEqual(hashPassword(oldPassword, user.salt), user.hash)) {
      return { ok: false, error: '原密码不对', code: 400 };
    }
    if (newPassword.length < MIN_PASSWORD) {
      return { ok: false, error: `新密码至少 ${MIN_PASSWORD} 位`, code: 400 };
    }
    if (newPassword === oldPassword) {
      return { ok: false, error: '新密码和原密码一样，换个别的', code: 400 };
    }
    user.salt = crypto.randomBytes(16).toString('hex');
    user.hash = hashPassword(newPassword, user.salt);
    let dropped = 0;
    for (const [token, row] of Object.entries(this.db.tokens)) {
      if (row.userId === userId && token !== tokenKey(keepToken)) {
        delete this.db.tokens[token];
        dropped += 1;
      }
    }
    this.scheduleSave();
    return { ok: true, dropped };
  }

  private issueToken(userId: string): string {
    const token = crypto.randomBytes(32).toString('hex');
    this.db.tokens[tokenKey(token)] = {
      userId,
      createdAt: Date.now(),
      hashed: true,
      id: crypto.randomBytes(6).toString('hex'),
    };
    return token;
  }

  /** 握手时把设备信息记到 token 上（老 token 顺手补一个 id） */
  touchToken(token: string, info: { name: string; platform: string; clientId: string }): void {
    const row = this.db.tokens[tokenKey(token)];
    if (!row) return;
    if (!row.id) row.id = crypto.randomBytes(6).toString('hex');
    row.name = info.name.slice(0, 40);
    row.platform = info.platform.slice(0, 24);
    row.clientId = info.clientId.slice(0, 40);
    row.lastSeenAt = Date.now();
    this.scheduleSave();
  }

  /** 在线设备列表：只给短 id，不下发 token */
  devicesOf(userId: string): Array<{
    id: string;
    name: string;
    platform: string;
    createdAt: number;
    lastSeenAt: number;
  }> {
    const out: Array<{
      id: string;
      name: string;
      platform: string;
      createdAt: number;
      lastSeenAt: number;
    }> = [];
    for (const row of Object.values(this.db.tokens)) {
      if (row.userId !== userId) continue;
      if (!row.id) {
        row.id = crypto.randomBytes(6).toString('hex');
        this.scheduleSave();
      }
      out.push({
        id: row.id,
        name: row.name || '未命名设备',
        platform: row.platform || '',
        createdAt: row.createdAt,
        lastSeenAt: row.lastSeenAt ?? row.createdAt,
      });
    }
    return out.sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  }

  /** 某个 token 对应的对外设备 id（列表里标「本机」用） */
  deviceIdOfToken(token: string): string | null {
    const row = this.db.tokens[tokenKey(token)];
    if (!row) return null;
    return row.id ?? null;
  }

  /** 下线某台设备；keepToken 这台不能踢（就是当前设备） */
  revokeDevice(userId: string, deviceId: string, keepToken: string): boolean {
    for (const [token, row] of Object.entries(this.db.tokens)) {
      if (row.userId !== userId) continue;
      if (row.id !== deviceId) continue;
      if (token === tokenKey(keepToken)) return false;
      delete this.db.tokens[token];
      this.scheduleSave();
      return true;
    }
    return false;
  }

  logout(token: string) {
    if (this.db.tokens[tokenKey(token)]) {
      delete this.db.tokens[tokenKey(token)];
      this.scheduleSave();
    }
  }

  userByToken(token: string | undefined): PublicUser | null {
    if (!token) return null;
    const row = this.db.tokens[tokenKey(token)];
    if (!row) return null;
    const user = this.db.users[row.userId];
    return user ? { id: user.id, username: user.username } : null;
  }

  userByName(username: string): UserRow | null {
    const lower = username.trim().toLowerCase();
    return Object.values(this.db.users).find((u) => u.username.toLowerCase() === lower) ?? null;
  }

  /* ----------------------------- 群组 ----------------------------- */

  private publicGroup(row: GroupRow): GroupPublic {
    return {
      id: row.id,
      name: row.name,
      ownerId: row.ownerId,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      members: row.members
        .map((id) => {
          const user = this.db.users[id];
          return user ? { id: user.id, username: user.username } : null;
        })
        .filter((m): m is { id: string; username: string } => Boolean(m)),
    };
  }

  groupsOf(userId: string): GroupPublic[] {
    return Object.values(this.db.groups)
      .filter((g) => !g.deleted && g.members.includes(userId))
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((g) => this.publicGroup(g));
  }

  groupById(groupId: string): GroupPublic | null {
    const row = this.db.groups[groupId];
    return row && !row.deleted ? this.publicGroup(row) : null;
  }

  createGroup(ownerId: string, nameRaw: string): GroupResult {
    const name = nameRaw.trim().slice(0, 24) || '未命名群';
    const now = Date.now();
    const row: GroupRow = {
      id: `g_${crypto.randomBytes(8).toString('hex')}`,
      name,
      ownerId,
      members: [ownerId],
      createdAt: now,
      updatedAt: now,
      deleted: false,
    };
    this.db.groups[row.id] = row;
    this.dirty = true;
    this.scheduleSave();
    return { ok: true, group: this.publicGroup(row) };
  }

  /** 按用户名拉人进群；已在群里的忽略，有查无此人的就整批拒绝 */
  invite(groupId: string, actorId: string, usernames: string[]): GroupResult {
    const row = this.db.groups[groupId];
    if (!row || row.deleted) return { ok: false, error: '群不存在', code: 404 };
    if (!row.members.includes(actorId)) return { ok: false, error: '你不在这个群里', code: 403 };

    const targets = usernames.map((u) => u.trim()).filter(Boolean);
    if (!targets.length) return { ok: false, error: '没有要邀请的人', code: 400 };

    const found: UserRow[] = [];
    const missing: string[] = [];
    for (const name of targets) {
      const user = this.userByName(name);
      if (!user) missing.push(name);
      else found.push(user);
    }
    if (missing.length) return { ok: false, error: `找不到用户：${missing.join('、')}`, code: 404 };

    const fresh = found.filter((u) => !row.members.includes(u.id));
    if (row.members.length + fresh.length > MAX_MEMBERS) {
      return { ok: false, error: `一个群最多 ${MAX_MEMBERS} 人`, code: 400 };
    }
    if (!fresh.length) return { ok: true, group: this.publicGroup(row) };

    row.members.push(...fresh.map((u) => u.id));
    row.updatedAt = Date.now();
    this.dirty = true;
    this.scheduleSave();
    return { ok: true, group: this.publicGroup(row) };
  }

  renameGroup(groupId: string, actorId: string, nameRaw: string): GroupResult {
    const row = this.db.groups[groupId];
    if (!row || row.deleted) return { ok: false, error: '群不存在', code: 404 };
    if (!row.members.includes(actorId)) return { ok: false, error: '你不在这个群里', code: 403 };
    const name = nameRaw.trim().slice(0, 24);
    if (!name) return { ok: false, error: '群名不能为空', code: 400 };
    row.name = name;
    row.updatedAt = Date.now();
    this.dirty = true;
    this.scheduleSave();
    return { ok: true, group: this.publicGroup(row) };
  }

  removeMember(groupId: string, actorId: string, targetId: string): GroupResult {
    const row = this.db.groups[groupId];
    if (!row || row.deleted) return { ok: false, error: '群不存在', code: 404 };
    if (row.ownerId !== actorId) return { ok: false, error: '只有群主可以移除成员', code: 403 };
    if (targetId === row.ownerId) return { ok: false, error: '群主不能移除自己，请直接退出', code: 400 };
    row.members = row.members.filter((id) => id !== targetId);
    row.updatedAt = Date.now();
    this.dirty = true;
    this.scheduleSave();
    return { ok: true, group: this.publicGroup(row) };
  }

  /** 退群；群主退出时把群主转给下一个成员，最后一个人退出则解散 */
  leaveGroup(
    groupId: string,
    userId: string,
  ): { ok: true; group: GroupPublic | null } | { ok: false; error: string; code: number } {
    const row = this.db.groups[groupId];
    if (!row || row.deleted) return { ok: false, error: '群不存在', code: 404 };
    if (!row.members.includes(userId)) return { ok: false, error: '你不在这个群里', code: 403 };

    row.members = row.members.filter((id) => id !== userId);
    if (!row.members.length) {
      row.deleted = true;
      row.updatedAt = Date.now();
      this.dirty = true;
      this.scheduleSave();
      return { ok: true, group: null };
    }
    if (row.ownerId === userId) row.ownerId = row.members[0];
    row.updatedAt = Date.now();
    this.dirty = true;
    this.scheduleSave();
    return { ok: true, group: this.publicGroup(row) };
  }

  /* ----------------------------- 空间 ----------------------------- */

  spacesOf(userId: string): Set<string> {
    const set = new Set<string>([`u:${userId}`]);
    for (const g of Object.values(this.db.groups)) {
      if (!g.deleted && g.members.includes(userId)) set.add(`g:${g.id}`);
    }
    return set;
  }

  canAccess(userId: string, spaceId: string): boolean {
    if (spaceId === `u:${userId}`) return true;
    if (!spaceId.startsWith('g:')) return false;
    const row = this.db.groups[spaceId.slice(2)];
    return Boolean(row && !row.deleted && row.members.includes(userId));
  }

  /** 某个空间的所有成员 id，用于广播 */
  membersOfSpace(spaceId: string): string[] {
    if (spaceId.startsWith('u:')) return [spaceId.slice(2)];
    if (!spaceId.startsWith('g:')) return [];
    const row = this.db.groups[spaceId.slice(2)];
    return row && !row.deleted ? [...row.members] : [];
  }

  /* ----------------------------- 图片 blob ----------------------------- */

  /**
   * 存量迁移：把记录与 Op 日志里的旧 base64 图片抽取成 blob 文件，
   * 原地替换为引用。启动时跑一次，之后 db.json / 快照 / 增量都不再带 base64。
   * 抽取失败（格式坏/超限/写盘失败）的保留原样并打日志，不阻断启动。
   */
  private migrateInlineImages() {
    let migrated = 0;
    const convert = (images: unknown, spaceId: string): unknown => {
      if (!Array.isArray(images)) return images;
      let changed = false;
      const next = images.map((img) => {
        const parsed = parseImageDataUrl(img);
        if (!parsed) return img;
        try {
          const ref = this.ingestBlob(parsed.data, parsed.mime, { spaceId });
          changed = true;
          migrated += 1;
          return ref;
        } catch (err) {
          console.error('[store] 旧图片抽取为 blob 失败，保留原样', err);
          return img;
        }
      });
      return changed ? next : images;
    };
    for (const record of Object.values(this.db.records)) {
      if (record.entity === 'memo') record.images = convert(record.images, record.spaceId);
    }
    for (const op of this.db.ops) {
      if (op.entity === 'memo' && op.data) {
        op.data = { ...op.data, images: convert(op.data.images, op.spaceId) };
      }
    }
    if (migrated) {
      console.log(`[store] 已把 ${migrated} 张内嵌 base64 图片迁移为 blob 文件`);
      this.dirty = true;
    }
  }

  /**
   * 把一份图片字节登记为 blob（内容寻址去重），并按需授予 owner / space 访问权。
   * 配额按 owner 去重计数：同一用户重复上传同一张图不重复占配额。
   */
  private ingestBlob(
    data: Buffer,
    mime: string,
    grant: { ownerId?: string; spaceId?: string },
  ): ImageRef {
    const hash = blobHash(data);
    let row = this.db.blobs[hash];
    if (!row) {
      row = { mime, size: data.length, owners: [], spaces: [], createdAt: Date.now() };
      this.db.blobs[hash] = row;
    }
    this.blobs.write(hash, data);
    if (grant.ownerId && !row.owners.includes(grant.ownerId)) {
      row.owners.push(grant.ownerId);
      this.userBlobBytes.set(
        grant.ownerId,
        (this.userBlobBytes.get(grant.ownerId) ?? 0) + row.size,
      );
    }
    if (grant.spaceId && !row.spaces.includes(grant.spaceId)) row.spaces.push(grant.spaceId);
    this.dirty = true;
    return { blob: hash, mime: row.mime, size: row.size };
  }

  /**
   * 客户端先传 blob 再发引用 Op 的上传入口。
   * 校验顺序：大小 → 魔数 → hash 与内容一致 → 配额（仅新 owner 计）。
   */
  putBlob(
    userId: string,
    hash: string,
    data: Buffer,
  ): { ok: true; ref: ImageRef; existed: boolean } | { ok: false; error: string; code: number } {
    if (!isBlobHash(hash)) return { ok: false, error: 'blob hash 不合法', code: 400 };
    if (!data.length || data.length > MAX_BLOB_BYTES) {
      return { ok: false, error: `图片大小需在 1B–${MAX_BLOB_BYTES / 1024 / 1024}MB 之间`, code: 413 };
    }
    const mime = sniffImageMime(data);
    if (!mime) return { ok: false, error: '只支持 JPEG/PNG/WebP/GIF 图片', code: 415 };
    if (blobHash(data) !== hash) return { ok: false, error: 'blob hash 与内容不一致', code: 400 };

    const existing = this.db.blobs[hash];
    const alreadyOwned = existing?.owners.includes(userId) ?? false;
    if (!alreadyOwned) {
      const used = (this.userBytes.get(userId) ?? 0) + (this.userBlobBytes.get(userId) ?? 0);
      if (used + data.length > MAX_BYTES_PER_USER) {
        return { ok: false, error: '数据量已达上限', code: 413 };
      }
    }
    const ref = this.ingestBlob(data, mime, { ownerId: userId });
    this.scheduleSave();
    return { ok: true, ref, existed: Boolean(existing) };
  }

  /** 该用户能否读这个 blob：上传者本人，或任一被授权空间的成员 */
  canReadBlob(userId: string, hash: string): boolean {
    const row = this.db.blobs[hash];
    if (!row) return false;
    if (row.owners.includes(userId)) return true;
    const spaces = this.spacesOf(userId);
    return row.spaces.some((space) => spaces.has(space));
  }

  readBlob(
    userId: string,
    hash: string,
  ): { data: Buffer; mime: string; size: number } | { error: string; code: number } {
    if (!isBlobHash(hash)) return { error: 'blob hash 不合法', code: 400 };
    const row = this.db.blobs[hash];
    // 不存在与无权都回 404：不通过状态码泄露「这张图存在」
    if (!row || !this.canReadBlob(userId, hash)) return { error: '图片不存在', code: 404 };
    const data = this.blobs.read(hash);
    if (!data) return { error: '图片文件缺失（data/blobs 未随 db.json 一起备份？）', code: 404 };
    return { data, mime: row.mime, size: data.length };
  }

  /** 所有仍被引用的 blob hash：现存记录（含已删除标记但仍带图的）+ Op 日志里的图片与缩略图 */
  private referencedBlobHashes(): Set<string> {
    const refs = new Set<string>();
    const collect = (images: unknown) => {
      if (!Array.isArray(images)) return;
      for (const img of images) {
        if (!isPlainObject(img)) continue;
        if (isBlobHash(img.blob)) refs.add(img.blob);
        const thumb = (img as unknown as ImageRef).thumb;
        if (thumb && isBlobHash(thumb.blob)) refs.add(thumb.blob);
      }
    };
    for (const record of Object.values(this.db.records)) collect(record.images);
    for (const op of this.db.ops) if (op.data) collect(op.data.images);
    return refs;
  }

  /**
   * blob 回收：扫描引用，未被任何记录/Op 日志引用的 blob 先打上
   * unreferencedSince 时间戳，超过宽限期（默认 7 天）才删文件与元数据。
   * 删除记录后图片仍在 Op 日志里被引用，日志修剪后还要再等一个宽限期，
   * 所以误删/恢复窗口内绝不会把图清掉。重新被引用会清除时间戳。
   * ownerId 限定时只回收该用户拥有的 blob（手动触发接口用），自动 GC 不限。
   */
  gcBlobs(opts?: { now?: number; graceMs?: number; ownerId?: string }): {
    scanned: number;
    referenced: number;
    marked: number;
    deleted: number;
    freedBytes: number;
  } {
    const now = opts?.now ?? Date.now();
    const graceMs = opts?.graceMs ?? 7 * 86400_000;
    const refs = this.referencedBlobHashes();
    let marked = 0;
    let deleted = 0;
    let freedBytes = 0;
    for (const [hash, row] of Object.entries(this.db.blobs)) {
      if (refs.has(hash)) {
        if (row.unreferencedSince !== undefined) {
          delete row.unreferencedSince;
          this.dirty = true;
        }
        continue;
      }
      if (opts?.ownerId && !row.owners.includes(opts.ownerId)) continue;
      if (row.unreferencedSince === undefined) {
        row.unreferencedSince = now;
        marked += 1;
        this.dirty = true;
        continue;
      }
      if (now - row.unreferencedSince < graceMs) continue;
      this.blobs.delete(hash);
      for (const owner of row.owners) {
        this.userBlobBytes.set(
          owner,
          Math.max(0, (this.userBlobBytes.get(owner) ?? 0) - row.size),
        );
      }
      freedBytes += row.size;
      deleted += 1;
      delete this.db.blobs[hash];
      this.dirty = true;
    }
    // 磁盘上有、元数据里没有的孤儿文件（崩溃窗口/手动拷入）：同样走宽限期，
    // 用文件修改时间当 unreferencedSince 的近似，太新的不动
    if (!opts?.ownerId) {
      for (const hash of this.blobs.listHashes()) {
        if (this.db.blobs[hash] || refs.has(hash)) continue;
        const mtime = this.blobs.mtimeOf(hash);
        if (mtime === null || now - mtime < graceMs) continue;
        freedBytes += this.blobs.sizeOf(hash) ?? 0;
        if (this.blobs.delete(hash)) deleted += 1;
      }
    }
    if (this.dirty) this.scheduleSave();
    return {
      scanned: Object.keys(this.db.blobs).length + deleted,
      referenced: refs.size,
      marked,
      deleted,
      freedBytes,
    };
  }

  /* ----------------------------- 数据 ----------------------------- */

  applyMany(ops: Op[], userId: string): StoredOp[] {
    return this.applyManyDetailed(ops, userId).accepted;
  }

  /**
   * 批量应用 Op。单条校验失败只拒绝该条，不影响同批合法 Op；
   * 超过单消息条数上限的部分整批尾部拒绝。拒绝原因逐条返回，
   * 调用方据此回 ack（只 ack 已接受/已存在/已被覆盖的，拒绝的单独告知客户端丢弃）。
   */
  applyManyDetailed(ops: Op[], userId: string): ApplyResult {
    const spaces = this.spacesOf(userId);
    const accepted: StoredOp[] = [];
    const ackIds: string[] = [];
    const rejected: RejectedOp[] = [];
    const list = Array.isArray(ops) ? ops : [];
    list.forEach((op, index) => {
      const id = typeof op?.id === 'string' ? op.id : '';
      if (index >= MAX_OPS_PER_MESSAGE) {
        rejected.push({ id, error: `单条消息最多 ${MAX_OPS_PER_MESSAGE} 条 Op` });
        return;
      }
      const spaceId = op?.spaceId || `u:${userId}`;
      if (!spaces.has(spaceId)) {
        rejected.push({ id, error: '无权写入这个空间' });
        return;
      }
      const result = this.apply({ ...op, spaceId }, userId);
      if (result.error) rejected.push({ id, error: result.error });
      else {
        ackIds.push(id);
        if (result.stored) accepted.push(result.stored);
      }
    });
    if (accepted.length) this.scheduleSave();
    return { accepted, ackIds, rejected };
  }

  /** Op 结构与配额校验；返回错误文案或 null（通过）。opBytes 为序列化大小 */
  private validateOp(op: Op, userId: string, isNewRecord: boolean): { error: string } | { bytes: number } {
    if (!isPlainObject(op)) return { error: 'Op 不是对象' };
    for (const field of ['id', 'entityId', 'clientId'] as const) {
      const v = op[field];
      if (typeof v !== 'string' || !v || v.length > 128) return { error: `Op.${field} 不合法` };
    }
    if (!ENTITY_KINDS.has(op.entity)) return { error: `未知实体类型：${String(op.entity)}` };
    if (op.kind !== 'put' && op.kind !== 'del') return { error: `未知 Op 类型：${String(op.kind)}` };

    const hlc = typeof op.hlc === 'string' ? op.hlc.match(HLC_RE) : null;
    if (!hlc) return { error: 'HLC 格式不正确' };
    const ts = Number(hlc[1]);
    if (!Number.isFinite(ts) || ts <= 0) return { error: 'HLC 时间戳不正确' };
    if (ts > Date.now() + HLC_FUTURE_TOLERANCE_MS) {
      return { error: 'HLC 时间戳太靠前（设备时钟可能不准），已拒绝以免锁死记录' };
    }

    let bytes: number;
    try {
      bytes = Buffer.byteLength(JSON.stringify(op));
    } catch {
      return { error: 'Op 无法序列化' };
    }
    if (bytes > MAX_OP_BYTES) return { error: `单条 Op 超过 ${MAX_OP_BYTES / 1024 / 1024}MB 上限` };

    if (op.kind === 'put') {
      if (!isPlainObject(op.data)) return { error: 'put Op 缺少 data 对象' };
      const data = op.data;
      if (typeof data.text === 'string' && data.text.length > MAX_TEXT_CHARS) {
        return { error: `文本超过 ${MAX_TEXT_CHARS} 字上限` };
      }
      if (typeof data.name === 'string' && data.name.length > 200) {
        return { error: '名称过长' };
      }
      if (data.images !== undefined) {
        if (!Array.isArray(data.images) || data.images.length > MAX_IMAGES_PER_MEMO) {
          return { error: `图片最多 ${MAX_IMAGES_PER_MEMO} 张` };
        }
        for (const img of data.images) {
          if (typeof img === 'string') {
            // 旧客户端的内嵌 base64：接受后由服务端抽取为 blob 再落库
            if (img.length > MAX_IMAGE_CHARS || !parseImageDataUrl(img)) {
              return { error: '图片数据不合法或过大' };
            }
          } else if (isPlainObject(img)) {
            // 新格式引用：{ blob: sha256, mime, size, width?, height? }
            if (!isBlobHash(img.blob)) return { error: '图片引用 hash 不合法' };
            if (!['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(String(img.mime))) {
              return { error: '图片类型不支持' };
            }
            const size = Number(img.size);
            if (!Number.isFinite(size) || size <= 0 || size > MAX_BLOB_BYTES) {
              return { error: '图片大小不合法' };
            }
            for (const dim of ['width', 'height'] as const) {
              if (img[dim] !== undefined) {
                const v = Number(img[dim]);
                if (!Number.isFinite(v) || v <= 0 || v > 20000) return { error: '图片尺寸不合法' };
              }
            }
            if (img.thumb !== undefined) {
              const thumb = img.thumb as Record<string, unknown>;
              if (!isPlainObject(thumb) || !isBlobHash(thumb.blob)) {
                return { error: '缩略图引用 hash 不合法' };
              }
              if (!['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(String(thumb.mime))) {
                return { error: '缩略图类型不支持' };
              }
              const tSize = Number(thumb.size);
              if (!Number.isFinite(tSize) || tSize <= 0 || tSize > MAX_BLOB_BYTES) {
                return { error: '缩略图大小不合法' };
              }
              for (const dim of ['width', 'height'] as const) {
                const v = Number(thumb[dim]);
                if (!Number.isFinite(v) || v <= 0 || v > 2000) return { error: '缩略图尺寸不合法' };
              }
            }
          } else {
            return { error: '图片数据不合法' };
          }
        }
      }
      // 提醒字段：结构不合法直接拒绝，避免脏数据同步到所有设备
      if (data.reminder !== undefined) {
        const r = data.reminder as Record<string, unknown>;
        const at = isPlainObject(r) ? Number(r.at) : NaN;
        if (!isPlainObject(r) || !Number.isFinite(at) || at <= 0) {
          return { error: '提醒时间不合法' };
        }
        if (r.repeat !== undefined && r.repeat !== 'daily' && r.repeat !== 'weekly') {
          return { error: '提醒重复方式不合法' };
        }
      }
      if (data.doneAt !== undefined) {
        const doneAt = Number(data.doneAt);
        if (!Number.isFinite(doneAt) || doneAt <= 0) return { error: '完成时间不合法' };
      }
      // 其余字符串字段兜底限长（images 已单独判过）
      for (const [key, value] of Object.entries(data)) {
        if (key === 'images' || key === 'text') continue;
        if (typeof value === 'string' && value.length > MAX_TEXT_CHARS) {
          return { error: `字段 ${key} 过长` };
        }
      }
    }

    if (isNewRecord && (this.userRecordCounts.get(userId) ?? 0) >= MAX_RECORDS_PER_USER) {
      return { error: `记录数已达上限（${MAX_RECORDS_PER_USER} 条）` };
    }
    if (
      (this.userBytes.get(userId) ?? 0) + (this.userBlobBytes.get(userId) ?? 0) + bytes >
      MAX_BYTES_PER_USER
    ) {
      return { error: '数据量已达上限' };
    }
    return { bytes };
  }

  /**
   * 接受 Op 前把图片归一化为引用：
   * - 旧 base64 字符串 → 抽取落盘为 blob，替换为引用（旧客户端/导入/游客合并都走这条）；
   * - 引用 → 必须已上传且引用者有权读（或本记录原本就带着它），通过后给目标空间授权，
   *   群成员才能取图。猜 hash 引用别人的图会在这里被拒，不会因此获得授权。
   */
  private normalizeOpImages(
    op: Op,
    userId: string,
    existing: StoredRecord | undefined,
  ): { op: Op } | { error: string } {
    if (op.kind !== 'put' || !op.data || !Array.isArray(op.data.images)) return { op };
    const spaceId = op.spaceId || `u:${userId}`;
    const existingHashes = new Set<string>();
    for (const img of Array.isArray(existing?.images) ? existing.images : []) {
      if (!isPlainObject(img)) continue;
      if (isBlobHash(img.blob)) existingHashes.add(img.blob);
      const t = (img as unknown as ImageRef).thumb;
      if (t && isBlobHash(t.blob)) existingHashes.add(t.blob);
    }
    const images: ImageRef[] = [];
    for (const img of op.data.images as unknown[]) {
      if (typeof img === 'string') {
        const parsed = parseImageDataUrl(img);
        if (!parsed) return { error: '图片数据不合法或过大' };
        try {
          images.push(this.ingestBlob(parsed.data, parsed.mime, { ownerId: userId, spaceId }));
        } catch (err) {
          return { error: `图片保存失败：${(err as Error).message}` };
        }
        continue;
      }
      const ref = img as ImageRef;
      const row = this.db.blobs[ref.blob];
      if (!row || !this.blobs.exists(ref.blob)) {
        return { error: '图片尚未上传完成，请重试' };
      }
      if (!this.canReadBlob(userId, ref.blob) && !existingHashes.has(ref.blob)) {
        return { error: '无权引用这张图片' };
      }
      if (!row.spaces.includes(spaceId)) {
        row.spaces.push(spaceId);
        this.dirty = true;
      }
      // 缩略图同原图一样把关：必须已上传且引用者有权读，通过后给目标空间授权；
      // 缩略图缺失/无权不拖垮整条记录，丢弃缩略图回退原图即可
      let thumb: ImageRef['thumb'];
      if (ref.thumb && isBlobHash(ref.thumb.blob)) {
        const tRow = this.db.blobs[ref.thumb.blob];
        if (
          tRow &&
          this.blobs.exists(ref.thumb.blob) &&
          (this.canReadBlob(userId, ref.thumb.blob) || existingHashes.has(ref.thumb.blob))
        ) {
          if (!tRow.spaces.includes(spaceId)) {
            tRow.spaces.push(spaceId);
            this.dirty = true;
          }
          thumb = {
            blob: ref.thumb.blob,
            mime: tRow.mime,
            size: tRow.size,
            width: Number(ref.thumb.width),
            height: Number(ref.thumb.height),
          };
        }
      }
      // 以服务端元数据为准回写 mime/size，客户端报的尺寸只留宽高
      images.push({
        blob: ref.blob,
        mime: row.mime,
        size: row.size,
        ...(ref.width ? { width: Number(ref.width) } : {}),
        ...(ref.height ? { height: Number(ref.height) } : {}),
        ...(thumb ? { thumb } : {}),
      });
    }
    return { op: { ...op, data: { ...op.data, images } } };
  }

  private apply(
    op: Op,
    userId: string,
  ): { stored: StoredOp | null; error?: string } {
    const spaceId = op.spaceId || `u:${userId}`;
    if (typeof op?.id === 'string' && this.seen.has(op.id)) {
      // 已收过：只 ack，不再进 accepted 重复广播
      return { stored: null };
    }

    const key =
      typeof op?.entity === 'string' && typeof op?.entityId === 'string'
        ? recordKey(spaceId, op.entity, op.entityId)
        : '';
    const existing = key ? this.db.records[key] : undefined;
    const check = this.validateOp(op, userId, !existing);
    if ('error' in check) return { stored: null, error: check.error };

    if (existing && existing.hlc >= op.hlc) {
      // 已被更新版本覆盖：不算拒绝，ack 掉让客户端清队列
      this.seen.add(op.id);
      return { stored: null };
    }

    const normalized = this.normalizeOpImages(op, userId, existing);
    if ('error' in normalized) return { stored: null, error: normalized.error };
    op = normalized.op;

    this.seen.add(op.id);
    this.db.seq += 1;
    const stored: StoredOp = { ...op, spaceId, seq: this.db.seq, userId };
    this.db.ops.push(stored);
    this.dirty = true;
    if (!existing) {
      this.userRecordCounts.set(userId, (this.userRecordCounts.get(userId) ?? 0) + 1);
    }
    this.userBytes.set(userId, (this.userBytes.get(userId) ?? 0) + check.bytes);

    if (op.kind === 'del') {
      this.db.records[key] = {
        id: op.entityId,
        entity: op.entity,
        spaceId,
        hlc: op.hlc,
        deleted: true,
        updatedAt: Date.now(),
      };
    } else {
      this.db.records[key] = {
        ...(op.data ?? {}),
        id: op.entityId,
        entity: op.entity,
        spaceId,
        hlc: op.hlc,
        deleted: false,
      };
    }

    if (this.db.ops.length > MAX_OPS) {
      const dropped = this.db.ops.splice(0, this.db.ops.length - TRIM_TO);
      for (const d of dropped) this.seen.delete(d.id);
      this.db.minSeq = this.db.ops[0]?.seq ?? this.db.seq;
      this.dirty = true;
    }
    return { stored };
  }

  /** 只返回该用户可见空间的增量；since 过旧时返回 null 由调用方改发快照 */
  since(seq: number, userId: string): StoredOp[] | null {
    if (seq < this.db.minSeq) return null;
    const spaces = this.spacesOf(userId);
    return this.db.ops.filter((o) => o.seq > seq && spaces.has(o.spaceId));
  }

  allRecords(userId: string): StoredRecord[] {
    const spaces = this.spacesOf(userId);
    return Object.values(this.db.records).filter((r) => spaces.has(r.spaceId));
  }

  /** 按 id 取一条记录（带鉴权）：客户端本地缺这条时用它补取 */
  findRecord(userId: string, id: string): StoredRecord | null {
    for (const r of Object.values(this.db.records)) {
      if (r.id === id) return this.canAccess(userId, r.spaceId) ? r : null;
    }
    return null;
  }

  /**
   * 整包 / 局部导出。
   *
   * `spaceId` 限定某个群或某个人的空间；`days` 限定最近 N 天。
   * 文件夹是「结构」不是「内容」，按时间裁会把目录树裁断，所以时间过滤只作用在记录上。
   * 传入无权访问的 spaceId 时返回 null，由路由层回 403。
   */
  exportAll(
    userId: string,
    username: string,
    opts?: { spaceId?: string; days?: number },
  ): Record<string, unknown> | null {
    const spaces = this.spacesOf(userId);
    const spaceId = opts?.spaceId;
    if (spaceId && !spaces.has(spaceId)) return null;

    const days = opts?.days && opts.days > 0 ? opts.days : 0;
    const since = days ? Date.now() - days * 86400_000 : 0;

    const records = Object.values(this.db.records).filter((r) => {
      if (!spaces.has(r.spaceId)) return false;
      if (spaceId && r.spaceId !== spaceId) return false;
      if (!since || r.entity === 'folder') return true;
      return Number(r.createdAt ?? r.updatedAt ?? 0) >= since;
    });

    const groups = this.groupsOf(userId).filter((g) => !spaceId || `g:${g.id}` === spaceId);

    // 备份必须自包含：记录里是引用，图片字节以 base64 放在 blobs 段，
    // 导入时客户端先把它们存回本地/上传，引用才能恢复。旧内嵌图片仍在 records 里。
    const blobs: Record<string, { mime: string; size: number; data: string }> = {};
    const missingBlobs: string[] = [];
    for (const record of records) {
      if (!Array.isArray(record.images)) continue;
      for (const img of record.images as unknown[]) {
        if (!isPlainObject(img) || !isBlobHash(img.blob)) continue;
        const hashes = [img.blob];
        const t = (img as unknown as ImageRef).thumb;
        if (t && isBlobHash(t.blob)) hashes.push(t.blob);
        for (const hash of hashes) {
        if (blobs[hash]) continue;
        const data = this.blobs.read(hash);
        const row = this.db.blobs[hash];
        if (!data || !row) {
          if (!missingBlobs.includes(hash)) missingBlobs.push(hash);
          continue;
        }
        blobs[hash] = { mime: row.mime, size: data.length, data: data.toString('base64') };
        }
      }
    }

    const exportedAt = new Date().toISOString();
    let imageCount = 0;
    for (const r of records) if (Array.isArray(r.images)) imageCount += r.images.length;
    // 完整性清单：导入端先验校验和与计数再写入，文件损坏/被改动整份拒绝
    const manifest = {
      format: 'suishouji-backup',
      formatVersion: 1,
      exportedAt,
      counts: {
        records: records.length,
        memos: records.filter((r) => r.entity !== 'folder').length,
        folders: records.filter((r) => r.entity === 'folder').length,
        images: imageCount,
        blobs: Object.keys(blobs).length,
      },
      missingBlobs,
      checksum: crypto
        .createHash('sha256')
        .update(canonicalStringify({ records, blobs, groups }))
        .digest('hex'),
    };
    return {
      version: 3,
      exportedAt,
      account: username,
      scope: { spaceId: spaceId ?? 'all', days: days || null },
      groups,
      records,
      blobs,
      ...(missingBlobs.length ? { missingBlobs } : {}),
      manifest,
    };
  }

  private scheduleSave() {
    this.dirty = true;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush();
    }, 120);
  }

  /**
   * 落盘：写临时文件 → fsync 文件 → 备份当前 db.json → rename → fsync 目录。
   * dirty 只在全部成功后清；失败保留 dirty 并记录，下次写入会重试。
   * 备份：db.json.bak 永远是上一次成功写入前的版本，另按天留一份、保留最近 3 天。
   * 备份失败不阻断主写入（主数据优先），但会打日志。
   */
  flush(): boolean {
    if (!this.dirty) return true;
    const tmp = `${this.file}.tmp-${process.pid}`;
    try {
      const payload = JSON.stringify(this.db);
      const fd = fs.openSync(tmp, 'w', 0o600);
      try {
        fs.writeFileSync(fd, payload, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      this.backupCurrent();
      fs.renameSync(tmp, this.file);
      this.fsyncDir();
      this.dirty = false;
      return true;
    } catch (err) {
      console.error('[store] 写入失败（dirty 保留，下次写入重试）', err);
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* 临时文件可能还没建出来 */
      }
      return false;
    }
  }

  private backupCurrent() {
    if (!fs.existsSync(this.file)) return;
    try {
      fs.copyFileSync(this.file, `${this.file}.bak`);
      const day = new Date().toISOString().slice(0, 10);
      const daily = `${this.file}.bak-${day}`;
      if (!fs.existsSync(daily)) fs.copyFileSync(this.file, daily);
      // 按天备份只留最近 3 份
      const dir = path.dirname(this.file);
      const prefix = `${path.basename(this.file)}.bak-`;
      const dailies = fs
        .readdirSync(dir)
        .filter((name) => name.startsWith(prefix) && /^\d{4}-\d{2}-\d{2}$/.test(name.slice(prefix.length)))
        .sort();
      for (const stale of dailies.slice(0, Math.max(0, dailies.length - 3))) {
        fs.unlinkSync(path.join(dir, stale));
      }
    } catch (err) {
      console.error('[store] 备份 db.json 失败（不影响主写入）', err);
    }
  }

  private fsyncDir() {
    try {
      const fd = fs.openSync(path.dirname(this.file), 'r');
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      /* Windows 等平台不支持目录 fsync，忽略 */
    }
  }
}
