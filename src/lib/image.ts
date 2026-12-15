/**
 * 图片在客户端先压缩再上传，避免把原始大图塞进记录里拖慢同步。
 *
 * 关键：JPEG 没有 alpha 通道，画布上的透明像素编码成 JPEG 会变成**黑色**，
 * 于是透明背景的 PNG 一发出去四周就多了一圈黑边。所以带透明的图必须走
 * WebP / PNG，只有真正不透明的照片才用 JPEG。
 */

const MAX_EDGE = 1600;
/** 缩略图长边：列表/卡片/时间线用，点开大图才加载原图 */
export const THUMB_EDGE = 480;
const QUALITY = 0.82;
const ALPHA_QUALITY = 0.92;

export interface PreparedThumb {
  blob: Blob;
  width: number;
  height: number;
}

export interface PreparedImage {
  blob: Blob;
  width: number;
  height: number;
  /** 长边约 480px 的缩略图；原图本身不大于缩略图时为 undefined（直接用原图） */
  thumb?: PreparedThumb;
  /** 本地预览 objectURL，用完由调用方 revoke */
  preview: string;
}

function canvasBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

export async function fileToImage(file: File): Promise<PreparedImage> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });

  const img = await loadImage(dataUrl);
  const scale = Math.min(1, MAX_EDGE / Math.max(img.width, img.height));
  const width = Math.round(img.width * scale);
  const height = Math.round(img.height * scale);

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return { blob: file, width: img.width, height: img.height, preview: dataUrl };
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, width, height);

  const transparent = file.type !== 'image/jpeg' && hasAlpha(ctx, width, height);

  const supported = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(file.type);
  const finish = async (blob: Blob): Promise<PreparedImage> => ({
    blob,
    width,
    height,
    preview: URL.createObjectURL(blob),
    thumb: await makeThumbnail(img, transparent),
  });

  if (transparent) {
    // 透明优先，宁可不压那么狠，也不要把透明区压成黑块
    const webp = await canvasBlob(canvas, 'image/webp', ALPHA_QUALITY);
    if (webp && webp.type === 'image/webp') {
      return finish(webp.size < file.size || !supported ? webp : file);
    }
    const png = await canvasBlob(canvas, 'image/png');
    return finish(png ?? file);
  }

  // 不透明的图：先铺一层白底，避免边缘半透明像素在编码时发黑
  const flat = document.createElement('canvas');
  flat.width = width;
  flat.height = height;
  const flatCtx = flat.getContext('2d');
  if (!flatCtx) {
    const jpeg = await canvasBlob(canvas, 'image/jpeg', QUALITY);
    return finish(jpeg ?? file);
  }
  flatCtx.fillStyle = '#ffffff';
  flatCtx.fillRect(0, 0, width, height);
  flatCtx.drawImage(canvas, 0, 0);

  const compressed = await canvasBlob(flat, 'image/jpeg', QUALITY);
  return finish(compressed && (compressed.size < file.size || !supported) ? compressed : file);
}

/**
 * 检测是否有透明像素。
 *
 * 采样必须密：图标类 PNG 的透明区常常只在四个圆角（几十个像素），
 * 64×64 的稀疏网格容易整格落在不透明区域上，误判成"不透明"→ 压成 JPEG → 四角变黑。
 * 这里按 192×192 采样，并额外强制检查四条边（透明图几乎总有贴边像素）。
 */
function hasAlpha(ctx: CanvasRenderingContext2D, width: number, height: number): boolean {
  try {
    const data = ctx.getImageData(0, 0, width, height).data;
    const at = (x: number, y: number) => data[(y * width + x) * 4 + 3];

    const stepY = Math.max(1, Math.floor(height / 192));
    const stepX = Math.max(1, Math.floor(width / 192));
    for (let y = 0; y < height; y += stepY) {
      for (let x = 0; x < width; x += stepX) {
        if (at(x, y) < 250) return true;
      }
    }

    // 四边逐像素扫一遍（成本可控：2×(w+h)）
    for (let x = 0; x < width; x++) {
      if (at(x, 0) < 250 || at(x, height - 1) < 250) return true;
    }
    for (let y = 0; y < height; y++) {
      if (at(0, y) < 250 || at(width - 1, y) < 250) return true;
    }
    return false;
  } catch {
    // 读不到像素时按「可能透明」处理，宁可输出 webp 也不要黑边
    return true;
  }
}

/**
 * 从已解码图片生成缩略图（长边 THUMB_EDGE）。原图长边不大于缩略图时
 * 返回 undefined，列表直接用原图，不多存一份。透明图走 WebP 保 alpha。
 */
export async function makeThumbnail(
  img: HTMLImageElement,
  transparent: boolean,
): Promise<PreparedThumb | undefined> {
  const longEdge = Math.max(img.width, img.height);
  if (longEdge <= THUMB_EDGE) return undefined;
  const scale = THUMB_EDGE / longEdge;
  const width = Math.max(1, Math.round(img.width * scale));
  const height = Math.max(1, Math.round(img.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return undefined;
  ctx.imageSmoothingQuality = 'high';
  if (!transparent) {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
  }
  ctx.drawImage(img, 0, 0, width, height);
  const blob = transparent
    ? ((await canvasBlob(canvas, 'image/webp', 0.85)) ?? (await canvasBlob(canvas, 'image/png')))
    : await canvasBlob(canvas, 'image/jpeg', 0.8);
  return blob ? { blob, width, height } : undefined;
}

/** 给已有图片字节（旧图补缩略图）生成缩略图；解码失败返回 undefined */
export async function thumbnailForBlob(blob: Blob): Promise<PreparedThumb | undefined> {
  const url = URL.createObjectURL(blob);
  try {
    const img = await loadImage(url);
    return await makeThumbnail(img, blob.type !== 'image/jpeg');
  } catch {
    return undefined;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}

export async function filesToImages(files: FileList | File[]): Promise<PreparedImage[]> {
  const list = Array.from(files).filter((f) => f.type.startsWith('image/'));
  const out: PreparedImage[] = [];
  for (const file of list.slice(0, 4)) {
    try {
      out.push(await fileToImage(file));
    } catch {
      /* 单张失败不影响其他 */
    }
  }
  return out;
}
