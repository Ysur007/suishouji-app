/**
 * 图片 blob 的文件层：内容寻址（sha256）落盘到 `<dataDir>/blobs/<hash>`。
 *
 * 这里只管字节与格式校验；谁能读哪个 blob 由 store.ts 里的元数据
 * （owners / spaces 授权）决定，路由层不直接拼路径。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const MAX_BLOB_BYTES = 8 * 1024 * 1024;
export const BLOB_HASH_RE = /^[0-9a-f]{64}$/;

export const BLOB_MIMES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'] as const;
export type BlobMime = (typeof BLOB_MIMES)[number];

export function isBlobHash(value: unknown): value is string {
  return typeof value === 'string' && BLOB_HASH_RE.test(value);
}

export function blobHash(data: Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** 按魔数识别图片类型；不看扩展名、不信客户端声明的 content-type */
export function sniffImageMime(data: Buffer): BlobMime | null {
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    data.length >= 8 &&
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47 &&
    data[4] === 0x0d &&
    data[5] === 0x0a &&
    data[6] === 0x1a &&
    data[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (
    data.length >= 12 &&
    data.toString('ascii', 0, 4) === 'RIFF' &&
    data.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (data.length >= 6) {
    const head = data.toString('ascii', 0, 6);
    if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif';
  }
  return null;
}

export interface ParsedDataUrl {
  mime: BlobMime;
  data: Buffer;
}

/** 解析旧格式 `data:image/...;base64,...`；格式/魔数/大小任一不对都返回 null */
export function parseImageDataUrl(value: unknown): ParsedDataUrl | null {
  if (typeof value !== 'string') return null;
  const match = value.match(/^data:(image\/(?:jpeg|png|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/);
  if (!match) return null;
  let data: Buffer;
  try {
    data = Buffer.from(match[2], 'base64');
  } catch {
    return null;
  }
  if (!data.length || data.length > MAX_BLOB_BYTES) return null;
  const mime = sniffImageMime(data);
  if (!mime || mime !== match[1]) return null;
  return { mime, data };
}

export class BlobFiles {
  readonly dir: string;

  constructor(dataDir: string) {
    this.dir = path.join(dataDir, 'blobs');
    fs.mkdirSync(this.dir, { recursive: true });
  }

  /** hash 已校验为 64 位 hex，拼路径不存在穿越面 */
  private fileOf(hash: string): string {
    return path.join(this.dir, hash);
  }

  exists(hash: string): boolean {
    return isBlobHash(hash) && fs.existsSync(this.fileOf(hash));
  }

  sizeOf(hash: string): number | null {
    if (!isBlobHash(hash)) return null;
    try {
      return fs.statSync(this.fileOf(hash)).size;
    } catch {
      return null;
    }
  }

  /** 列出磁盘上所有 blob 文件名（只认 64 位 hex，临时文件不算） */
  listHashes(): string[] {
    try {
      return fs.readdirSync(this.dir).filter((name) => isBlobHash(name));
    } catch {
      return [];
    }
  }

  mtimeOf(hash: string): number | null {
    if (!isBlobHash(hash)) return null;
    try {
      return fs.statSync(this.fileOf(hash)).mtimeMs;
    } catch {
      return null;
    }
  }

  /** 删除 blob 文件；不存在视为已删 */
  delete(hash: string): boolean {
    if (!isBlobHash(hash)) return false;
    try {
      fs.unlinkSync(this.fileOf(hash));
      return true;
    } catch {
      return false;
    }
  }

  read(hash: string): Buffer | null {
    if (!isBlobHash(hash)) return null;
    try {
      return fs.readFileSync(this.fileOf(hash));
    } catch {
      return null;
    }
  }

  /**
   * 原子落盘：写临时文件 → fsync → rename。内容寻址天然去重：
   * 文件已存在且大小一致就跳过写入。返回是否新写入。
   */
  write(hash: string, data: Buffer): boolean {
    if (!isBlobHash(hash)) throw new Error('blob hash 不合法');
    const target = this.fileOf(hash);
    if (this.sizeOf(hash) === data.length) return false;
    const tmp = `${target}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, target);
    return true;
  }
}
