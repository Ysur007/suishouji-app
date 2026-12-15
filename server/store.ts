import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  GroupPublic,
  GroupRow,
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
  private saveTimer: NodeJS.Timeout | null = null;
  private dirty = false;
  private seen = new Set<string>();
  /** 每用户记录数 / 估算字节（配额用，启动时按个人空间播种，运行中增量维护） */
  private userRecordCounts = new Map<string, number>();
  private userBytes = new Map<string, number>();

  constructor(dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, 'db.json');
    this.db = this.load();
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
        return { v: 3, seq: 0, minSeq: 0, users: {}, tokens: {}, groups: {}, records: {}, ops: [] };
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
      };
    }

    if (parsed.v === 1) {
      // v1 是无账号概念的远古格式，历史上就是忽略旧记录升级；保持原行为
      console.warn('[store] 检测到 v1 数据（无账号概念），已忽略旧记录并升级到 v3');
      return { v: 3, seq: 0, minSeq: 0, users: {}, tokens: {}, groups: {}, records: {}, ops: [] };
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
          if (typeof img !== 'string' || img.length > MAX_IMAGE_CHARS) {
            return { error: '单张图片数据过大' };
          }
        }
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
    if ((this.userBytes.get(userId) ?? 0) + bytes > MAX_BYTES_PER_USER) {
      return { error: '数据量已达上限' };
    }
    return { bytes };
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

    return {
      version: 3,
      exportedAt: new Date().toISOString(),
      account: username,
      scope: { spaceId: spaceId ?? 'all', days: days || null },
      groups,
      records,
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
