/**
 * 备份文件格式与完整性校验（纯逻辑，可单测）。
 *
 * 新导出带 manifest：格式版本、导出时间、计数、缺失图片与 SHA-256 校验和。
 * 校验和覆盖 {records, blobs, groups} 的规范化 JSON（键排序），
 * 任何一处被改动都会对不上。旧格式（无 manifest）仍可导入，只做结构与图片 hash 校验。
 *
 * 冲突策略（可预期、幂等）：
 *   - 同 id 且备份 HLC <= 本机 HLC：跳过（重复导入第二次全是跳过）
 *   - 同 id 且备份 HLC > 本机 HLC：以备份为准更新（导入时盖新 HLC 广播）
 *   - 本机没有该 id：新增；无 HLC 的旧记录同 id 视为重复跳过
 */

export interface BackupManifest {
  format: 'suishouji-backup';
  formatVersion: 1;
  exportedAt: string;
  counts: { records: number; memos: number; folders: number; images: number; blobs: number };
  missingBlobs: string[];
  checksum: string;
}

export interface BackupFile {
  version?: number;
  exportedAt?: string;
  records: Array<Record<string, unknown>>;
  blobs?: Record<string, { mime: string; size?: number; data: string }>;
  groups?: unknown[];
  missingBlobs?: string[];
  manifest?: BackupManifest;
  [key: string]: unknown;
}

export interface ImportPreview {
  total: number;
  memos: number;
  folders: number;
  images: number;
  blobs: number;
  missingBlobs: string[];
  badBlobs: string[];
  added: number;
  updated: number;
  skipped: number;
  legacy: boolean;
  exportedAt: string | null;
}

export type ValidateResult =
  | { ok: true; backup: BackupFile; preview: ImportPreview }
  | { ok: false; error: string };

/** 规范化 JSON：对象键递归排序，数组保序。校验和的输入必须与导出端一致。 */
export function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalStringify(v)}`).join(',')}}`;
}

export async function sha256HexText(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function checksumPayload(backup: Pick<BackupFile, 'records' | 'blobs' | 'groups'>) {
  return canonicalStringify({
    records: backup.records ?? [],
    blobs: backup.blobs ?? {},
    groups: backup.groups ?? [],
  });
}

export async function buildManifest(
  backup: Pick<BackupFile, 'records' | 'blobs' | 'groups'>,
  exportedAt: string,
  missingBlobs: string[],
): Promise<BackupManifest> {
  const records = backup.records ?? [];
  let images = 0;
  for (const r of records) if (Array.isArray(r.images)) images += r.images.length;
  return {
    format: 'suishouji-backup',
    formatVersion: 1,
    exportedAt,
    counts: {
      records: records.length,
      memos: records.filter((r) => r.entity !== 'folder').length,
      folders: records.filter((r) => r.entity === 'folder').length,
      images,
      blobs: Object.keys(backup.blobs ?? {}).length,
    },
    missingBlobs: [...missingBlobs],
    checksum: await sha256HexText(checksumPayload(backup)),
  };
}

const HLC_RE = /^\d{16}-\d{4}-.+$/;
const HASH_RE = /^[0-9a-f]{64}$/;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function decodeBase64(data: string): Uint8Array | null {
  try {
    const binary = atob(data);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

/**
 * 导入计划：按冲突策略把每条记录分类。existing 为本机 id -> hlc。
 * 同一备份内重复 id 只保留 HLC 最大的一条，其余计跳过。
 */
export function planImport(
  records: Array<Record<string, unknown>>,
  existing: Map<string, string>,
): { added: number; updated: number; skipped: number; accepted: Array<Record<string, unknown>> } {
  const byId = new Map<string, Record<string, unknown>>();
  let skipped = 0;
  for (const raw of records) {
    const id = String(raw.id ?? '');
    if (!id) { skipped += 1; continue; }
    const prev = byId.get(id);
    if (!prev) { byId.set(id, raw); continue; }
    skipped += 1;
    if (String(raw.hlc ?? '') > String(prev.hlc ?? '')) byId.set(id, raw);
  }
  let added = 0;
  let updated = 0;
  const accepted: Array<Record<string, unknown>> = [];
  for (const [id, raw] of byId) {
    const localHlc = existing.get(id);
    if (localHlc === undefined) {
      added += 1;
      accepted.push(raw);
    } else if (typeof raw.hlc === 'string' && HLC_RE.test(raw.hlc) && raw.hlc > localHlc) {
      updated += 1;
      accepted.push(raw);
    } else {
      skipped += 1;
    }
  }
  return { added, updated, skipped, accepted };
}

/**
 * 导入前全量校验：先校验后写入，任何一步失败都不动现有数据。
 * 带 manifest 的新备份严格校验（校验和/计数/图片 hash 不符整份拒绝）；
 * 旧格式宽容处理，坏图片单独列出跳过、记录照常导入。
 */
export async function validateBackup(
  parsed: unknown,
  existing: Map<string, string>,
  onProgress?: (done: number, total: number) => void,
): Promise<ValidateResult> {
  if (!isObject(parsed)) return { ok: false, error: '备份文件不是 JSON 对象' };
  if (!Array.isArray(parsed.records)) return { ok: false, error: '备份文件缺少 records 数组' };
  const backup = parsed as BackupFile;
  const records = backup.records;
  for (const [i, r] of records.entries()) {
    if (!isObject(r) || !String(r.id ?? '')) {
      return { ok: false, error: `第 ${i + 1} 条记录结构损坏（缺少 id），已取消导入` };
    }
    if (r.entity !== undefined && r.entity !== 'memo' && r.entity !== 'folder') {
      return { ok: false, error: `第 ${i + 1} 条记录类型未知（${String(r.entity)}），已取消导入` };
    }
  }
  const blobs = isObject(backup.blobs) ? backup.blobs : {};
  const manifest = isObject(backup.manifest) ? (backup.manifest as BackupManifest) : undefined;
  const strict = Boolean(manifest);

  if (manifest) {
    if (manifest.format !== 'suishouji-backup' || manifest.formatVersion !== 1) {
      return { ok: false, error: '备份格式版本不受支持，已取消导入' };
    }
    const actual = await sha256HexText(checksumPayload(backup));
    if (actual !== manifest.checksum) {
      return { ok: false, error: '校验和不符：备份文件可能已损坏或被改动，已取消导入，现有数据未受影响' };
    }
    if (manifest.counts?.records !== records.length || manifest.counts?.blobs !== Object.keys(blobs).length) {
      return { ok: false, error: '备份清单计数与内容不符，已取消导入' };
    }
  }

  // 图片 hash 逐张校验（分片让出主线程，大备份不卡死界面）
  const badBlobs: string[] = [];
  const entries = Object.entries(blobs);
  for (let i = 0; i < entries.length; i += 1) {
    const [hash, entry] = entries[i];
    const bytes = isObject(entry) && typeof entry.data === 'string' ? decodeBase64(entry.data) : null;
    const valid = HASH_RE.test(hash) && bytes !== null && (await sha256HexBytes(bytes)) === hash
      && (entry.size === undefined || entry.size === bytes.length);
    if (!valid) badBlobs.push(hash);
    if (i % 20 === 19) {
      onProgress?.(i + 1, entries.length);
      await new Promise((r) => setTimeout(r, 0));
    }
  }
  onProgress?.(entries.length, entries.length);
  if (strict && badBlobs.length) {
    return { ok: false, error: `有 ${badBlobs.length} 张图片校验不通过，已取消导入，现有数据未受影响` };
  }

  const referenced = new Set<string>();
  let images = 0;
  for (const r of records) {
    if (!Array.isArray(r.images)) continue;
    images += r.images.length;
    for (const img of r.images as unknown[]) {
      if (isObject(img) && typeof img.blob === 'string') referenced.add(img.blob);
    }
  }
  const missingBlobs = [...referenced].filter((h) => !(h in blobs) || badBlobs.includes(h));
  const plan = planImport(records, existing);
  return {
    ok: true,
    backup,
    preview: {
      total: records.length,
      memos: records.filter((r) => r.entity !== 'folder').length,
      folders: records.filter((r) => r.entity === 'folder').length,
      images,
      blobs: entries.length - badBlobs.length,
      missingBlobs,
      badBlobs,
      added: plan.added,
      updated: plan.updated,
      skipped: plan.skipped,
      legacy: !strict,
      exportedAt: manifest?.exportedAt ?? backup.exportedAt ?? null,
    },
  };
}
