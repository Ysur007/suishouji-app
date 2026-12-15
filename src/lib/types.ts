export type EntityKind = 'memo' | 'folder';
export type OpKind = 'put' | 'del';

/** 图片引用：二进制在服务端 data/blobs/<hash> 与本机 IndexedDB 缓存里，记录只带元数据 */
export interface ThumbRef {
  blob: string;
  mime: string;
  size: number;
  width: number;
  height: number;
}

export interface ImageRef {
  blob: string;
  mime: string;
  size: number;
  width?: number;
  height?: number;
  /** 客户端生成的缩略图（长边约 480px）独立 blob；旧图片没有，渲染回退原图 */
  thumb?: ThumbRef;
}

/** 新记录存 ImageRef；旧记录/旧备份里可能是 base64 data URL 字符串，渲染时兼容 */
export type MemoImage = string | ImageRef;

export type ImageVariant = 'thumb' | 'full';

/** 按用途挑要加载的 blob：列表用缩略图（没有就回退原图），大图用原图 */
export function imageHashFor(image: MemoImage, variant: ImageVariant): string | null {
  if (!isImageRef(image)) return null;
  if (variant === 'thumb' && image.thumb && /^[0-9a-f]{64}$/.test(image.thumb.blob)) {
    return image.thumb.blob;
  }
  return image.blob;
}

export function isImageRef(value: unknown): value is ImageRef {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as ImageRef).blob === 'string' &&
    /^[0-9a-f]{64}$/.test((value as ImageRef).blob)
  );
}

export type ReminderRepeat = 'daily' | 'weekly';

/**
 * 记录上的提醒。at 是绝对时间戳（毫秒），快捷选项按本机时区算好再存，
 * 换时区/换设备看到的仍是同一个时刻。旧客户端不认识这个字段会原样保留在
 * 快照里（服务端也不剥离未知字段），只是不展示、不触发。
 */
export interface Reminder {
  at: number;
  repeat?: ReminderRepeat;
}

export interface Memo {
  id: string;
  /** 创建者设备 id，用于「来自哪台设备」的展示 */
  authorId?: string;
  /** 创建者账号 id：气泡在左还是右按它判断，同一账号多台设备一致 */
  ownerId?: string;
  /** 创建者用户名快照，群聊里显示在气泡上方 */
  ownerName?: string;
  /** 归属空间：个人 `u:<userId>` 或群 `g:<groupId>` */
  spaceId?: string;
  /** 由哪条记录共享而来（群里的副本指向原记录） */
  sharedFrom?: string;
  /**
   * 整理页里「待办」的勾选状态：动作项文本 → 完成时间。
   * 存在记录上而不是 localStorage，是为了换设备 / 换浏览器时勾选还在（跟着 op 同步）。
   */
  todoDone?: Record<string, number>;
  /** 到期提醒；完成待办时一并清除 */
  reminder?: Reminder;
  /** 整条记录标为完成的时间；有值时不再提醒 */
  doneAt?: number;
  text: string;
  images: MemoImage[];
  folderId: string | null;
  pinned: boolean;
  createdAt: number;
  updatedAt: number;
  hlc: string;
  deleted: boolean;
}

export interface GroupMember {
  id: string;
  username: string;
}

export interface Group {
  id: string;
  name: string;
  ownerId: string;
  members: GroupMember[];
  createdAt: number;
  updatedAt: number;
}

export interface Folder {
  id: string;
  name: string;
  glyph: GlyphKey;
  tone: ToneKey;
  createdAt: number;
  updatedAt: number;
  hlc: string;
  deleted: boolean;
}

export type GlyphKey = 'book' | 'lines' | 'spark' | 'route' | 'wave' | 'check' | 'code' | 'camera';

export type ToneKey = 'sand' | 'clay' | 'stone' | 'moss' | 'ink' | 'plum';

export interface Op {
  id: string;
  entityId: string;
  /** 记录归属空间，缺省视为作者的个人空间 */
  spaceId?: string;
  clientId: string;
  hlc: string;
  entity: EntityKind;
  kind: OpKind;
  data?: Record<string, unknown>;
}

export interface Peer {
  clientId: string;
  name: string;
  platform: string;
  connectedAt: number;
}

export type SyncStatus = 'connecting' | 'online' | 'offline' | 'guest';

export interface SyncState {
  status: SyncStatus;
  peers: Peer[];
  pending: number;
  lastAt: number;
}

export interface Toast {
  id: number;
  text: string;
  tone?: 'default' | 'error';
}

export type Tab = 'record' | 'timeline' | 'space' | 'folders';

export const GLYPHS: GlyphKey[] = ['book', 'lines', 'spark', 'route', 'wave', 'check', 'code', 'camera'];
export const TONES: ToneKey[] = ['sand', 'clay', 'stone', 'moss', 'ink', 'plum'];
