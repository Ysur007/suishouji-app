/**
 * 客户端图片 blob：本机 IndexedDB 缓存 + 服务端内容寻址存储。
 *
 * 顺序约定（不丢图的关键）：发带图记录前，先把图片字节存进本机 IDB 并算出
 * sha256 引用，记录/Op 只带引用；同步发送 Op 前，sync.ts 会先把引用对应的
 * blob 上传到服务端，上传失败就整批 Op 留在队列里重试。游客/离线时图片只
 * 在 IDB 里，登录合并后同样走这条上传路径。
 */

import { readAuth } from './auth';
import { apiUrl } from './endpoint';
import { idbGet, idbSet } from './idb';
import { thumbnailForBlob, type PreparedThumb } from './image';
import {
  imageHashFor,
  isImageRef,
  type ImageRef,
  type ImageVariant,
  type MemoImage,
} from './types';

const cacheKey = (hash: string) => `blob:${hash}`;

/** 已确认服务端有的 hash（本会话内），避免每批 Op 重复上传 */
const uploaded = new Set<string>();
/** hash → objectURL，渲染复用，避免同一张图反复解码/请求 */
const objectUrls = new Map<string, string>();
const inflight = new Map<string, Promise<string | null>>();

export async function sha256Hex(data: ArrayBuffer | Blob): Promise<string> {
  const buf = data instanceof Blob ? await data.arrayBuffer() : data;
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function cacheBlob(hash: string, blob: Blob): Promise<void> {
  await idbSet(cacheKey(hash), blob);
}

export async function cachedBlob(hash: string): Promise<Blob | null> {
  const value = await idbGet<Blob>(cacheKey(hash));
  return value instanceof Blob ? value : null;
}

/** 把一份图片字节登记为引用并存进本机缓存（游客/离线也能看图）；缩略图一并登记 */
export async function prepareImageRef(
  blob: Blob,
  dims?: { width: number; height: number },
  thumb?: PreparedThumb,
): Promise<ImageRef> {
  const hash = await sha256Hex(blob);
  await cacheBlob(hash, blob);
  let thumbRef: ImageRef['thumb'];
  if (thumb) {
    const thumbHash = await sha256Hex(thumb.blob);
    if (thumbHash !== hash) {
      await cacheBlob(thumbHash, thumb.blob);
      thumbRef = {
        blob: thumbHash,
        mime: thumb.blob.type || 'image/jpeg',
        size: thumb.blob.size,
        width: thumb.width,
        height: thumb.height,
      };
    }
  }
  return {
    blob: hash,
    mime: blob.type || 'image/jpeg',
    size: blob.size,
    ...(dims ? { width: dims.width, height: dims.height } : {}),
    ...(thumbRef ? { thumb: thumbRef } : {}),
  };
}

/** 旧 base64 data URL → 引用（本机渐进迁移用）；解析不了返回 null */
export async function dataUrlToRef(dataUrl: string): Promise<ImageRef | null> {
  const match = dataUrl.match(/^data:(image\/(?:jpeg|png|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/);
  if (!match) return null;
  try {
    const binary = atob(match[2].replace(/\s/g, ''));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    const blob = new Blob([bytes], { type: match[1] });
    // 旧图本机迁移时顺手补缩略图，之后列表就不用加载原图了
    return await prepareImageRef(blob, undefined, await thumbnailForBlob(blob));
  } catch {
    return null;
  }
}

/**
 * 确保服务端有这个 blob。返回 true = 服务端已有/刚传好；
 * 本机没有这份字节时也返回 true（多半是别的设备传的，服务端在 Op 校验时把关，
 * 本机编辑/置顶不该因为没缓存过图片就被堵死）；网络/服务端错误返回 false 待重试。
 */
export async function ensureUploaded(hash: string): Promise<boolean> {
  if (uploaded.has(hash)) return true;
  const auth = readAuth();
  if (!auth) return false;
  const blob = await cachedBlob(hash);
  if (!blob) return true;
  try {
    const res = await fetch(apiUrl(`/api/blobs/${hash}`), {
      method: 'PUT',
      headers: { authorization: `Bearer ${auth.token}`, 'content-type': blob.type },
      body: blob,
    });
    if (!res.ok) return false;
    uploaded.add(hash);
    return true;
  } catch {
    return false;
  }
}

/** 从服务端取图并落本机缓存；未登录/无权/离线返回 null */
export async function fetchBlob(hash: string): Promise<Blob | null> {
  const auth = readAuth();
  if (!auth) return null;
  try {
    const res = await fetch(apiUrl(`/api/blobs/${hash}`), {
      headers: { authorization: `Bearer ${auth.token}` },
    });
    if (!res.ok) return null;
    const blob = await res.blob();
    await cacheBlob(hash, blob);
    uploaded.add(hash);
    return blob;
  } catch {
    return null;
  }
}

/**
 * 把记录里的图片解析成可渲染的 src：
 * 旧 base64 原样返回；引用先查内存 objectURL → IDB 缓存 → 服务端取图。
 * 解析不了（离线且没缓存）返回 null，界面显示占位。
 */
export function resolveImageSrc(
  image: MemoImage,
  variant: ImageVariant = 'thumb',
): Promise<string | null> {
  if (typeof image === 'string') return Promise.resolve(image);
  if (!isImageRef(image)) return Promise.resolve(null);
  const hash = imageHashFor(image, variant);
  if (!hash) return Promise.resolve(null);
  const ready = objectUrls.get(hash);
  if (ready) return Promise.resolve(ready);
  const pending = inflight.get(hash);
  if (pending) return pending;
  const task = (async () => {
    let blob = (await cachedBlob(hash)) ?? (await fetchBlob(hash));
    // 缩略图拿不到（旧备份导入/服务端缺文件）时回退原图，不显示占位
    if (!blob && hash !== image.blob) {
      blob = (await cachedBlob(image.blob)) ?? (await fetchBlob(image.blob));
    }
    if (!blob) return null;
    const url = URL.createObjectURL(blob);
    objectUrls.set(hash, url);
    return url;
  })().finally(() => inflight.delete(hash));
  inflight.set(hash, task);
  return task;
}

/** 导出备份用：拿到图片字节（本机缓存优先，其次服务端），拿不到返回 null */
export async function imageBytes(image: MemoImage): Promise<{ mime: string; data: string } | null> {
  if (typeof image === 'string') {
    const match = image.match(/^data:(image\/[a-z]+);base64,(.+)$/);
    return match ? { mime: match[1], data: match[2] } : null;
  }
  if (!isImageRef(image)) return null;
  const blob = (await cachedBlob(image.blob)) ?? (await fetchBlob(image.blob));
  if (!blob) return null;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return { mime: image.mime, data: btoa(binary) };
}

/** 导入备份的 blobs 段 → 本机缓存，之后同步会按需上传到服务端 */
export async function importBlobs(
  blobs: Record<string, { mime: string; data: string }> | undefined,
): Promise<number> {
  if (!blobs) return 0;
  let count = 0;
  for (const [hash, entry] of Object.entries(blobs)) {
    if (!/^[0-9a-f]{64}$/.test(hash) || !entry?.data) continue;
    try {
      const binary = atob(entry.data);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      // 备份文件可能被改过：hash 对不上就不收，避免引用指向错误内容
      if ((await sha256Hex(bytes.buffer as ArrayBuffer)) !== hash) continue;
      await cacheBlob(hash, new Blob([bytes], { type: entry.mime || 'image/jpeg' }));
      count += 1;
    } catch {
      /* 单张坏图不影响整批导入 */
    }
  }
  return count;
}
