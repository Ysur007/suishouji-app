import { useEffect, useState, type CSSProperties, type MouseEvent } from 'react';
import { resolveImageSrc } from '../lib/blob';
import { isImageRef, type MemoImage as MemoImageValue } from '../lib/types';

/**
 * 记录图片的统一渲染：旧 base64 直接显示；引用走
 * 内存 objectURL → IndexedDB 缓存 → 带鉴权取图。
 * 离线且没缓存时显示同尺寸占位，不让布局跳动。
 */
export function MemoImage({
  image,
  className,
  style,
  onClick,
}: {
  image: MemoImageValue;
  className?: string;
  style?: CSSProperties;
  onClick?: (src: string, event: MouseEvent) => void;
}) {
  const [src, setSrc] = useState<string | null>(typeof image === 'string' ? image : null);
  const [failed, setFailed] = useState(false);
  const hash = isImageRef(image) ? image.blob : null;

  useEffect(() => {
    let alive = true;
    setFailed(false);
    if (typeof image === 'string') {
      setSrc(image);
      return;
    }
    void resolveImageSrc(image).then((resolved) => {
      if (!alive) return;
      if (resolved) setSrc(resolved);
      else setFailed(true);
    });
    return () => {
      alive = false;
    };
    // image 对象身份会随记录更新变化，按 hash 判重即可
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hash, typeof image === 'string' ? image : null]);

  if (!src) {
    return (
      <span
        className={className}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: 'var(--surface-2, #eee)',
          color: 'var(--ink-4, #a3a3a3)',
          fontSize: 12,
          minHeight: 80,
          ...style,
        }}
        aria-label={failed ? '图片未缓存，联网后可查看' : '图片加载中'}
      >
        {failed ? '图片未缓存' : '…'}
      </span>
    );
  }

  return (
    <img
      className={className}
      style={style}
      src={src}
      alt=""
      loading="lazy"
      onClick={onClick ? (event) => onClick(src, event) : undefined}
    />
  );
}
