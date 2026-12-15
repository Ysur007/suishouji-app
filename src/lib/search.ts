/**
 * 全文搜索纯逻辑：增量索引、多关键词 AND、字段权重排序、高亮区间、
 * 拼音首字母匹配、最近搜索。零依赖。
 *
 * 拼音首字母不用词库：GB2312 一级汉字（3755 字）本身按拼音排序，
 * 用 TextDecoder('gbk') 把 0xB0A1–0xD7F9 逐个解出来即得拼音序字表，
 * 再按各声母首字的位置切分。多音字取 GB2312 排序读音，可能与语境
 * 读音不同；首字母搜索本身容错，这点误差可接受。二级字与生僻字
 * 不在表内，不参与首字母匹配（子串匹配不受影响）。
 */

export interface SearchDoc {
  id: string;
  /** 全文（正文） */
  text: string;
  /** 文件夹名，充当标签 */
  folder: string | null;
  folderId: string | null;
  author: string | null;
  pinned: boolean;
  createdAt: number;
}

export type Range = [number, number];

export interface SearchHit {
  id: string;
  score: number;
  /** 高亮区间，基于原文下标（title 为首行、body 为全文、folder 为文件夹名） */
  highlights: { title: Range[]; body: Range[]; folder: Range[] };
}

export interface SearchOptions {
  folderId?: string | null;
  limit?: number;
}

/* ---------------- 归一化（保留原文下标映射，供高亮） ---------------- */

interface Normalized {
  text: string;
  /** normalized 下标 → 原文下标；末尾多一个哨兵 = 原文长度 */
  map: number[];
}

export function normalizeWithMap(input: string): Normalized {
  let text = '';
  const map: number[] = [];
  let i = 0;
  for (const ch of input) {
    // 快路径：ASCII 直接小写、全角转半角、CJK 原样，避免逐字 NFKC 的开销
    const code = ch.codePointAt(0) ?? 0;
    const folded =
      code < 128
        ? ch.toLowerCase()
        : code >= 0xff01 && code <= 0xff5e
          ? String.fromCharCode(code - 0xfee0).toLowerCase()
          : code >= 0x4e00 && code <= 0x9fff
            ? ch
            : ch.normalize('NFKC').toLowerCase();
    for (const c of folded) {
      text += c;
      // 代理对字符占两个 UTF-16 单元，map 要按单元对齐
      for (let k = 0; k < c.length; k++) map.push(i);
    }
    i += ch.length;
  }
  map.push(input.length);
  return { text, map };
}

export function normalize(input: string): string {
  return normalizeWithMap(input).text;
}

/* ---------------- 查询解析 ---------------- */

/** 空格分词（AND），支持 "引号短语"；去重、上限 8 个词 */
export function parseQuery(query: string): string[] {
  const terms: string[] = [];
  const re = /"([^"]+)"|“([^”]+)”|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(query)) !== null) {
    const raw = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (!raw) continue;
    const term = normalize(raw);
    if (term && !terms.includes(term)) terms.push(term);
    if (terms.length >= 8) break;
  }
  return terms;
}

/* ---------------- 拼音首字母 ---------------- */

const INITIALS = 'abcdefghjklmnopqrstwxyz';
const BOUNDARY_CHARS = '啊芭擦搭蛾发噶哈击喀垃妈拿哦啪期然撒塌挖昔压匝';
let initialByChar: Map<string, string> | null = null;

function buildInitialMap(): Map<string, string> {
  const map = new Map<string, string>();
  try {
    const dec = new TextDecoder('gbk');
    const chars: string[] = [];
    for (let hi = 0xb0; hi <= 0xd7; hi++) {
      for (let lo = 0xa1; lo <= 0xfe; lo++) {
        if (hi === 0xd7 && lo > 0xf9) continue;
        chars.push(dec.decode(new Uint8Array([hi, lo])));
      }
    }
    const bounds = [...BOUNDARY_CHARS].map((c) => chars.indexOf(c));
    if (bounds.some((b) => b < 0)) return map;
    for (let i = 0; i < chars.length; i++) {
      let k = bounds.length - 1;
      while (k > 0 && i < bounds[k]) k--;
      if (!map.has(chars[i])) map.set(chars[i], INITIALS[k]);
    }
  } catch {
    // 环境不支持 gbk 解码时首字母匹配静默降级，子串搜索不受影响
  }
  return map;
}

/** 文本 → 首字母串：汉字取声母，字母数字保留，其余丢弃 */
const initialsCache = new Map<string, string>();

export function pinyinInitials(input: string): string {
  const cached = initialsCache.get(input);
  if (cached !== undefined) return cached;
  if (!initialByChar) initialByChar = buildInitialMap();
  let out = '';
  for (const ch of input) {
    const initial = initialByChar.get(ch);
    if (initial) out += initial;
    else if (/[a-z0-9]/i.test(ch)) out += ch.toLowerCase();
  }
  if (initialsCache.size > 2000) initialsCache.clear();
  initialsCache.set(input, out);
  return out;
}

/* ---------------- 索引 ---------------- */

interface Field {
  norm: Normalized;
  initials: string;
  weight: number;
}

interface Entry {
  doc: SearchDoc;
  title: string;
  fields: { title: Field; body: Field; folder: Field; author: Field };
}

function makeField(text: string, weight: number): Field {
  return { norm: normalizeWithMap(text), initials: pinyinInitials(text), weight };
}

function firstLine(text: string): string {
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (t) return t.slice(0, 80);
  }
  return '';
}

function sameDoc(a: SearchDoc, b: SearchDoc): boolean {
  return (
    a.text === b.text &&
    a.folder === b.folder &&
    a.folderId === b.folderId &&
    a.author === b.author &&
    a.pinned === b.pinned &&
    a.createdAt === b.createdAt
  );
}

export interface SyncStats {
  added: number;
  updated: number;
  removed: number;
  unchanged: number;
}

export class SearchIndex {
  private entries = new Map<string, Entry>();
  /** 累计真正建索引的文档数，供测试/诊断确认增量行为 */
  indexedTotal = 0;

  get size(): number {
    return this.entries.size;
  }

  private upsert(doc: SearchDoc, stats: SyncStats): void {
    const old = this.entries.get(doc.id);
    if (old && sameDoc(old.doc, doc)) {
      stats.unchanged++;
      return;
    }
    const title = firstLine(doc.text);
    this.entries.set(doc.id, {
      doc,
      title,
      fields: {
        title: makeField(title, 5),
        folder: makeField(doc.folder ?? '', 4),
        body: makeField(doc.text, 2),
        author: makeField(doc.author ?? '', 1),
      },
    });
    this.indexedTotal++;
    if (old) stats.updated++;
    else stats.added++;
  }

  private prune(seen: Set<string>, stats: SyncStats): void {
    for (const id of [...this.entries.keys()]) {
      if (!seen.has(id)) {
        this.entries.delete(id);
        stats.removed++;
      }
    }
  }

  /** 增量同步：只重建新增/变更的文档，删除消失的 */
  sync(docs: SearchDoc[]): SyncStats {
    const stats: SyncStats = { added: 0, updated: 0, removed: 0, unchanged: 0 };
    const seen = new Set<string>();
    for (const doc of docs) {
      seen.add(doc.id);
      this.upsert(doc, stats);
    }
    this.prune(seen, stats);
    return stats;
  }

  /** 分片增量同步：首次给几千条建索引时让出主线程，可取消 */
  async syncAsync(
    docs: SearchDoc[],
    opts: { chunkSize?: number; isCancelled?: () => boolean } = {},
  ): Promise<SyncStats | null> {
    const stats: SyncStats = { added: 0, updated: 0, removed: 0, unchanged: 0 };
    const seen = new Set<string>();
    const chunk = Math.max(50, opts.chunkSize ?? 400);
    for (let i = 0; i < docs.length; i++) {
      seen.add(docs[i].id);
      this.upsert(docs[i], stats);
      if ((i + 1) % chunk === 0) {
        if (opts.isCancelled?.()) return null;
        await new Promise((r) => setTimeout(r, 0));
        if (opts.isCancelled?.()) return null;
      }
    }
    this.prune(seen, stats);
    return stats;
  }

  search(query: string, opts: SearchOptions = {}): SearchHit[] {
    const terms = parseQuery(query);
    const hits: SearchHit[] = [];
    for (const entry of this.entries.values()) {
      const hit = this.scoreEntry(entry, terms, opts);
      if (hit) hits.push(hit);
    }
    return sortHits(hits, this.entries, opts.limit);
  }

  /**
   * 分片搜索：每片让出主线程，避免几千条时输入卡顿。
   * isCancelled 返回 true 时提前结束并返回 null（调用方丢弃过期结果）。
   */
  async searchAsync(
    query: string,
    opts: SearchOptions & { chunkSize?: number; isCancelled?: () => boolean } = {},
  ): Promise<SearchHit[] | null> {
    const terms = parseQuery(query);
    const chunk = Math.max(50, opts.chunkSize ?? 600);
    const hits: SearchHit[] = [];
    let n = 0;
    for (const entry of this.entries.values()) {
      const hit = this.scoreEntry(entry, terms, opts);
      if (hit) hits.push(hit);
      if (++n % chunk === 0) {
        if (opts.isCancelled?.()) return null;
        await new Promise((r) => setTimeout(r, 0));
        if (opts.isCancelled?.()) return null;
      }
    }
    return sortHits(hits, this.entries, opts.limit);
  }

  private scoreEntry(entry: Entry, terms: string[], opts: SearchOptions): SearchHit | null {
    if (opts.folderId && entry.doc.folderId !== opts.folderId) return null;
    const highlights: SearchHit['highlights'] = { title: [], body: [], folder: [] };
    if (terms.length === 0) return { id: entry.doc.id, score: 0, highlights };

    let score = 0;
    for (const term of terms) {
      let termScore = 0;
      let titleMatched = false;
      for (const key of ['title', 'folder', 'body', 'author'] as const) {
        const field = entry.fields[key];
        const ranges = substringRanges(field.norm, term);
        if (ranges.length) {
          // 标题是正文首行，同一命中不重复计分（高亮仍收集）
          if (!(key === 'body' && titleMatched)) {
            termScore += field.weight * (10 + Math.min(ranges.length - 1, 4) * 2);
            if (ranges[0][0] === 0) termScore += field.weight * 3; // 开头命中
          }
          if (key === 'title') titleMatched = true;
          if (key !== 'author') highlights[key].push(...ranges);
          continue;
        }
        // 拼音首字母：纯字母词、长度 ≥2 时按首字母串匹配
        if (/^[a-z]{2,}$/.test(term) && field.initials.includes(term)) {
          termScore += field.weight * 4;
          continue;
        }
        // 中文散列匹配：词的全部二元组都在字段里出现（词序/间隔不同也能找到）
        if (term.length >= 3 && bigramCoverage(field.norm.text, term) >= 0.6) {
          termScore += field.weight * 2;
          continue;
        }
        // 拉丁子序列（如 "mtg" 匹配 meeting），权重最低
        if (/^[a-z0-9]{3,}$/.test(term) && isSubsequence(term, field.norm.text)) {
          termScore += field.weight;
        }
      }
      if (termScore === 0) return null; // AND：任一词不命中整条排除
      score += termScore;
    }
    // 整句短语加成
    if (terms.length > 1) {
      const phrase = terms.join(' ');
      if (entry.fields.body.norm.text.includes(phrase)) score += 20;
      if (entry.fields.title.norm.text.includes(phrase)) score += 30;
    }
    if (entry.doc.pinned) score += 5;
    highlights.title = mergeRanges(highlights.title);
    highlights.body = mergeRanges(highlights.body);
    highlights.folder = mergeRanges(highlights.folder);
    return { id: entry.doc.id, score, highlights };
  }
}

function sortHits(hits: SearchHit[], entries: Map<string, Entry>, limit?: number): SearchHit[] {
  hits.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const ea = entries.get(a.id)?.doc;
    const eb = entries.get(b.id)?.doc;
    if (!ea || !eb) return 0;
    if (ea.pinned !== eb.pinned) return ea.pinned ? -1 : 1;
    return eb.createdAt - ea.createdAt;
  });
  return limit ? hits.slice(0, limit) : hits;
}

function substringRanges(norm: Normalized, term: string): Range[] {
  const ranges: Range[] = [];
  let from = 0;
  for (;;) {
    const at = norm.text.indexOf(term, from);
    if (at < 0) break;
    ranges.push([norm.map[at], norm.map[at + term.length]]);
    from = at + Math.max(1, term.length);
    if (ranges.length >= 20) break;
  }
  return ranges;
}

export function mergeRanges(ranges: Range[]): Range[] {
  if (ranges.length < 2) return ranges;
  const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: Range[] = [sorted[0]];
  for (const r of sorted.slice(1)) {
    const last = out[out.length - 1];
    if (r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else out.push([...r]);
  }
  return out;
}

function bigramCoverage(text: string, term: string): number {
  let hit = 0;
  const total = term.length - 1;
  for (let i = 0; i < total; i++) {
    if (text.includes(term.slice(i, i + 2))) hit++;
  }
  return total ? hit / total : 0;
}

function isSubsequence(needle: string, haystack: string): boolean {
  let i = 0;
  for (const ch of haystack) {
    if (ch === needle[i]) i++;
    if (i === needle.length) return true;
  }
  return false;
}

/* ---------------- 高亮片段 ---------------- */

export interface Segment {
  text: string;
  hit: boolean;
}

/** 把文本按高亮区间切成片段，供渲染 <mark> */
export function highlightSegments(text: string, ranges: Range[]): Segment[] {
  const merged = mergeRanges(ranges.filter(([a, b]) => b > a && a < text.length));
  if (!merged.length) return text ? [{ text, hit: false }] : [];
  const out: Segment[] = [];
  let pos = 0;
  for (const [a, b] of merged) {
    const start = Math.max(a, pos);
    const end = Math.min(b, text.length);
    if (start > pos) out.push({ text: text.slice(pos, start), hit: false });
    if (end > start) out.push({ text: text.slice(start, end), hit: true });
    pos = Math.max(pos, end);
  }
  if (pos < text.length) out.push({ text: text.slice(pos), hit: false });
  return out;
}

/**
 * 长正文只展示命中附近的窗口，避免高亮落在 line-clamp 之外看不见。
 * 返回截取后的文本与调整过的高亮区间；无命中或文本不长时原样返回。
 */
export function makeSnippet(
  text: string,
  ranges: Range[],
  maxLen = 160,
): { text: string; ranges: Range[] } {
  if (text.length <= maxLen || ranges.length === 0) return { text, ranges };
  const first = mergeRanges(ranges)[0];
  if (first[0] < maxLen - 40) {
    return {
      text: text.slice(0, maxLen) + '…',
      ranges: ranges.filter(([a]) => a < maxLen),
    };
  }
  const start = Math.max(0, first[0] - 40);
  const end = Math.min(text.length, start + maxLen);
  return {
    text: '…' + text.slice(start, end) + (end < text.length ? '…' : ''),
    ranges: ranges
      .filter(([a, b]) => b > start && a < end)
      .map(([a, b]) => [Math.max(a, start) - start + 1, Math.min(b, end) - start + 1] as Range),
  };
}

/* ---------------- 最近搜索 ---------------- */

export const RECENT_KEY = 'ssj:recent-searches';
export const RECENT_MAX = 8;

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

export function loadRecentSearches(storage: StorageLike | null = defaultStorage()): string[] {
  try {
    const raw = storage?.getItem(RECENT_KEY);
    const list = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(list)
      ? list.filter((x): x is string => typeof x === 'string' && !!x.trim()).slice(0, RECENT_MAX)
      : [];
  } catch {
    return [];
  }
}

export function addRecentSearch(
  query: string,
  storage: StorageLike | null = defaultStorage(),
): string[] {
  const q = query.trim();
  if (!q) return loadRecentSearches(storage);
  const next = [q, ...loadRecentSearches(storage).filter((x) => x !== q)].slice(0, RECENT_MAX);
  try {
    storage?.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    // 存储不可用时静默降级
  }
  return next;
}

export function clearRecentSearches(storage: StorageLike | null = defaultStorage()): string[] {
  try {
    storage?.removeItem(RECENT_KEY);
  } catch {
    // 同上
  }
  return [];
}
