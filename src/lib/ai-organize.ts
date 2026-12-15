/**
 * AI 整理增强的纯逻辑：范围筛选、提示词构建、结构化结果解析、
 * 本地文档拼装、文件夹/标签建议的本地规则。
 *
 * 客户端与服务端共用这一份（服务端 import 本文件），保证「本地兜底」
 * 和「模型结果」长一个样、校验规则只有一处。无 DOM / Node 依赖，可单测。
 */

export type OrganizeKind = 'topics' | 'daily' | 'weekly' | 'todos' | 'meeting' | 'ideas';
export type RangePreset = 'today' | 'week' | 'month' | 'all' | 'selected';

export interface OrganizeMemoLike {
  id: string;
  text: string;
  createdAt: number;
  folderId?: string | null;
}

export interface DocRef {
  memoId: string;
  text: string;
  createdAt: number;
}

export interface DocItem {
  text: string;
  refs: DocRef[];
}

export interface DocSection {
  heading: string;
  items: DocItem[];
}

export interface OrganizeDocument {
  kind: OrganizeKind;
  title: string;
  sections: DocSection[];
  /** 可直接存为新记录 / 复制的 Markdown 全文 */
  markdown: string;
}

export interface AiUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export const KIND_META: Record<
  OrganizeKind,
  { label: string; instruction: string; sections: string[] }
> = {
  topics: {
    label: '主题归类',
    instruction: '按主题归类，概括每个主题的要点',
    sections: ['主题要点', '待办', '值得回看'],
  },
  daily: {
    label: '日报',
    instruction: '整理成日报：今天做了什么、有什么进展、明天要做什么',
    sections: ['今日完成', '进展与发现', '明日计划'],
  },
  weekly: {
    label: '周报',
    instruction: '整理成周报：本周成果、关键进展、问题与下周计划',
    sections: ['本周成果', '关键进展', '问题与风险', '下周计划'],
  },
  todos: {
    label: '待办清单',
    instruction: '只抽取真正要执行的事项，按紧急程度分组，不要把已完成或纯感想列进来',
    sections: ['尽快处理', '后续跟进', '待确认'],
  },
  meeting: {
    label: '会议纪要',
    instruction: '整理成会议纪要：议题、结论、行动项（尽量写清负责人与时间，记录里没有就不要编）',
    sections: ['议题与讨论', '结论', '行动项'],
  },
  ideas: {
    label: '灵感归类',
    instruction: '把灵感和想法按方向归类，每条保留原意并补一句可落地的下一步',
    sections: ['灵感归类', '可立刻尝试', '待发酵'],
  },
};

export const ORGANIZE_KINDS = Object.keys(KIND_META) as OrganizeKind[];

export function isOrganizeKind(v: unknown): v is OrganizeKind {
  return typeof v === 'string' && v in KIND_META;
}

export function isRangePreset(v: unknown): v is RangePreset {
  return v === 'today' || v === 'week' || v === 'month' || v === 'all' || v === 'selected';
}

/** 范围起点（本地时区）：今天 00:00 / 本周一 00:00 / 本月 1 日 00:00；all/selected 返回 null */
export function rangeStart(preset: RangePreset, now = Date.now()): number | null {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  if (preset === 'today') return d.getTime();
  if (preset === 'week') {
    const dow = (d.getDay() + 6) % 7; // 周一=0
    d.setDate(d.getDate() - dow);
    return d.getTime();
  }
  if (preset === 'month') {
    d.setDate(1);
    return d.getTime();
  }
  return null;
}

export const RANGE_LABEL: Record<RangePreset, string> = {
  today: '今天',
  week: '本周',
  month: '本月',
  all: '全部',
  selected: '选中的记录',
};

/** 按范围预设 + 可选 id 集合筛选（selected 时只认 id 集合）；结果按时间升序 */
export function filterByRange<T extends OrganizeMemoLike>(
  memos: T[],
  preset: RangePreset,
  opts: { now?: number; selectedIds?: string[] } = {},
): T[] {
  const start = rangeStart(preset, opts.now);
  const selected = preset === 'selected' ? new Set(opts.selectedIds ?? []) : null;
  return memos
    .filter((m) => m.text.trim().length > 0)
    .filter((m) => (selected ? selected.has(m.id) : start === null || m.createdAt >= start))
    .sort((a, b) => a.createdAt - b.createdAt);
}

/* ------------------------------------------------------------------ *
 * 提示词模板
 * ------------------------------------------------------------------ */

export const TEMPLATE_MAX = 2000;

export function defaultTemplate(kind: OrganizeKind): string {
  const meta = KIND_META[kind];
  return `把下面 {count} 条随手记（{range}）${meta.instruction}。\n章节依次为：${meta.sections.join('、')}。\n每条要点尽量简短，不要编造记录里没有的信息。\n\n记录：\n{records}`;
}

/** 模板清洗：限长、去控制字符；空模板回退默认 */
export function sanitizeTemplate(raw: string | undefined | null, kind: OrganizeKind): string {
  const clean = (raw ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim();
  if (!clean) return defaultTemplate(kind);
  return clean.slice(0, TEMPLATE_MAX);
}

function fmtDate(ts: number): string {
  const d = new Date(ts);
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}

export function memoDigestLines(memos: OrganizeMemoLike[], limit = 120): string {
  return memos
    .slice(0, limit)
    .map((m, i) => `${i + 1}. [${fmtDate(m.createdAt)}] ${m.text.replace(/\s+/g, ' ').slice(0, 200)}`)
    .join('\n');
}

/**
 * 构建给模型的提示词。模板支持 {records} {range} {count} 占位符；
 * 自定义模板没写 {records} 时自动把记录附在末尾，避免用户改模板把数据改丢。
 * 输出格式要求固定在末尾，不随模板变化，保证解析器稳定。
 */
export function buildOrganizePrompt(input: {
  kind: OrganizeKind;
  memos: OrganizeMemoLike[];
  rangeLabel: string;
  template?: string | null;
}): string {
  const template = sanitizeTemplate(input.template, input.kind);
  const records = memoDigestLines(input.memos);
  let body = template
    .replaceAll('{records}', records)
    .replaceAll('{range}', input.rangeLabel)
    .replaceAll('{count}', String(input.memos.length));
  if (!template.includes('{records}')) body += `\n\n记录：\n${records}`;
  const sections = KIND_META[input.kind].sections;
  return `${body}

只输出 JSON，字段：
{"title":"标题(不超过20字)","sections":[{"heading":"章节名","items":[{"text":"要点","memoIndexes":[来源记录编号]}]}]}
章节优先用：${sections.join('、')}（没有内容的章节省略）。memoIndexes 必须是上面记录的编号，不要编造编号；没有来源的要点给空数组。`;
}

/* ------------------------------------------------------------------ *
 * 结构化结果解析
 * ------------------------------------------------------------------ */

function refOf(memo: OrganizeMemoLike): DocRef {
  const line = memo.text.replace(/\s+/g, ' ').trim();
  return { memoId: memo.id, text: line.length > 40 ? `${line.slice(0, 40)}…` : line, createdAt: memo.createdAt };
}

export function documentMarkdown(title: string, sections: DocSection[]): string {
  const lines = [`# ${title}`];
  for (const s of sections) {
    if (!s.items.length) continue;
    lines.push('', `## ${s.heading}`);
    for (const item of s.items) lines.push(`- ${item.text}`);
  }
  return lines.join('\n');
}

function finalize(kind: OrganizeKind, title: string, sections: DocSection[]): OrganizeDocument {
  const clean = sections
    .map((s) => ({
      heading: s.heading.slice(0, 24) || '要点',
      items: s.items.filter((i) => i.text.trim()).slice(0, 30),
    }))
    .filter((s) => s.items.length)
    .slice(0, 8);
  const finalTitle = title.trim().slice(0, 40) || KIND_META[kind].label;
  return { kind, title: finalTitle, sections: clean, markdown: documentMarkdown(finalTitle, clean) };
}

/**
 * 解析模型返回：容忍 ```json 围栏与前后废话；编号越界/重复直接丢弃，
 * 绝不让模型编的编号变成假引用。解析不出结构时把全文当一节，不丢内容。
 */
export function parseOrganizeResult(
  raw: string,
  kind: OrganizeKind,
  memos: OrganizeMemoLike[],
): OrganizeDocument {
  const stripped = raw.replace(/```(?:json)?/gi, '').trim();
  const start = stripped.indexOf('{');
  const end = stripped.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(stripped.slice(start, end + 1)) as {
        title?: unknown;
        sections?: Array<{
          heading?: unknown;
          items?: Array<{ text?: unknown; memoIndexes?: unknown } | string>;
        }>;
      };
      const sections: DocSection[] = (Array.isArray(parsed.sections) ? parsed.sections : []).map(
        (s) => ({
          heading: typeof s.heading === 'string' ? s.heading : '要点',
          items: (Array.isArray(s.items) ? s.items : []).map((item) => {
            if (typeof item === 'string') return { text: item.slice(0, 300), refs: [] };
            const idxs = Array.isArray(item.memoIndexes) ? item.memoIndexes : [];
            const seen = new Set<number>();
            const refs: DocRef[] = [];
            for (const n of idxs) {
              const i = Number(n) - 1;
              if (!Number.isInteger(i) || i < 0 || i >= memos.length || seen.has(i)) continue;
              seen.add(i);
              refs.push(refOf(memos[i]));
              if (refs.length >= 4) break;
            }
            return { text: String(item.text ?? '').slice(0, 300), refs };
          }),
        }),
      );
      const doc = finalize(kind, typeof parsed.title === 'string' ? parsed.title : '', sections);
      if (doc.sections.length) return doc;
    } catch {
      /* 落到纯文本兜底 */
    }
  }
  const lines = stripped
    .split('\n')
    .map((l) => l.replace(/^[-*•\d.、\s]+/, '').trim())
    .filter(Boolean)
    .slice(0, 40);
  return finalize(kind, KIND_META[kind].label, [
    { heading: '整理结果', items: lines.map((text) => ({ text: text.slice(0, 300), refs: [] })) },
  ]);
}

/* ------------------------------------------------------------------ *
 * 本地引擎文档拼装（无模型时）
 * ------------------------------------------------------------------ */

export interface LocalReportLike {
  topics: Array<{ title: string; summary: string; memoIds: string[] }>;
  todos: Array<{ text: string; memoId: string }>;
  quotes: Array<{ text: string; memoId: string }>;
  suggestion: string;
}

/** 用本地聚类报告拼结构化文档：各类型取不同切片，引用一律落到原记录 */
export function composeLocalDocument(
  kind: OrganizeKind,
  report: LocalReportLike,
  memos: OrganizeMemoLike[],
  rangeLabel: string,
): OrganizeDocument {
  const byId = new Map(memos.map((m) => [m.id, m]));
  const refs = (ids: string[]) =>
    ids
      .map((id) => byId.get(id))
      .filter((m): m is OrganizeMemoLike => Boolean(m))
      .slice(0, 4)
      .map(refOf);
  const topicItems: DocItem[] = report.topics.map((t) => ({
    text: t.summary ? `${t.title}：${t.summary}` : t.title,
    refs: refs(t.memoIds),
  }));
  const todoItems: DocItem[] = report.todos.map((t) => ({
    text: t.text,
    refs: refs([t.memoId]),
  }));
  const quoteItems: DocItem[] = report.quotes.map((q) => ({
    text: q.text,
    refs: refs([q.memoId]),
  }));
  const recent: DocItem[] = [...memos]
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 6)
    .map((m) => ({ text: refOf(m).text, refs: [refOf(m)] }));

  const title = `${KIND_META[kind].label} · ${rangeLabel}`;
  switch (kind) {
    case 'daily':
      return finalize(kind, title, [
        { heading: '今日完成', items: topicItems.length ? topicItems : recent },
        { heading: '进展与发现', items: quoteItems },
        { heading: '明日计划', items: todoItems },
      ]);
    case 'weekly':
      return finalize(kind, title, [
        { heading: '本周成果', items: topicItems },
        { heading: '关键进展', items: quoteItems },
        { heading: '下周计划', items: todoItems },
      ]);
    case 'todos':
      return finalize(kind, title, [
        { heading: '尽快处理', items: todoItems.slice(0, 4) },
        { heading: '后续跟进', items: todoItems.slice(4) },
      ]);
    case 'meeting':
      return finalize(kind, title, [
        { heading: '议题与讨论', items: topicItems },
        { heading: '结论', items: quoteItems },
        { heading: '行动项', items: todoItems },
      ]);
    case 'ideas':
      return finalize(kind, title, [
        { heading: '灵感归类', items: topicItems },
        { heading: '待发酵', items: quoteItems },
      ]);
    default:
      return finalize(kind, title, [
        { heading: '主题要点', items: topicItems },
        { heading: '待办', items: todoItems },
        { heading: '值得回看', items: quoteItems },
      ]);
  }
}

/* ------------------------------------------------------------------ *
 * 文件夹 / 标签建议（本地规则兜底 + 模型结果校验）
 * ------------------------------------------------------------------ */

export interface FolderLike {
  id: string;
  name: string;
}

export interface FolderSuggestion {
  folderId: string | null;
  folderName: string | null;
  tags: string[];
  reason: string;
  confidence: number;
  source: 'llm' | 'local';
}

const DOMAIN_WORDS: Array<{ tag: string; words: string[] }> = [
  { tag: '工作', words: ['工作', '项目', '会议', '需求', '上线', '版本', '客户', '汇报', '周报', '复盘', '方案', '开发', '测试', '排期', '开会'] },
  { tag: '学习', words: ['学习', '读书', '课程', '考试', '论文', '英语', '单词', '复习', '教程', '代码', '技术'] },
  { tag: '生活', words: ['周末', '旅行', '露营', '徒步', '运动', '健身', '跑步', '做饭', '餐厅', '咖啡'] },
  { tag: '健康', words: ['健康', '睡眠', '体检', '医院', '看病', '吃药', '体重', '心情', '焦虑', '冥想'] },
  { tag: '财务', words: ['预算', '记账', '报销', '工资', '房租', '还款', '理财', '基金', '股票', '花销'] },
  { tag: '购物', words: ['购物', '下单', '快递', '超市', '退货', '保修'] },
  { tag: '出行', words: ['机票', '高铁', '酒店', '行程', '签证', '打车', '地铁', '驾照'] },
  { tag: '人际', words: ['家人', '父母', '孩子', '朋友', '聚会', '生日', '礼物', '约会'] },
  { tag: '灵感', words: ['想法', '灵感', '点子', '计划', '目标', '习惯', '反思'] },
];

/** 标签抽取：显式 #标签 优先，其次领域词命中 */
export function extractTags(text: string, limit = 4): string[] {
  const tags: string[] = [];
  for (const m of text.matchAll(/#([\u4e00-\u9fa5a-zA-Z0-9_-]{1,12})/g)) {
    if (!tags.includes(m[1])) tags.push(m[1]);
  }
  for (const d of DOMAIN_WORDS) {
    if (tags.length >= limit) break;
    if (d.words.some((w) => text.includes(w)) && !tags.includes(d.tag)) tags.push(d.tag);
  }
  return tags.slice(0, limit);
}

/**
 * 本地文件夹建议：文件夹名命中 > 历史同文件夹记录的词重叠 > 领域词与文件夹名对应。
 * 没把握就返回 folderId=null，只给标签——宁可不建议，不乱归类。
 */
export function suggestFolderLocal(
  text: string,
  folders: FolderLike[],
  history: OrganizeMemoLike[] = [],
): FolderSuggestion {
  const tags = extractTags(text);
  const clean = text.trim();
  if (!clean || !folders.length) {
    return { folderId: null, folderName: null, tags, reason: folders.length ? '内容太少，先不归类' : '还没有文件夹', confidence: 0, source: 'local' };
  }
  const scores = new Map<string, { score: number; why: string[] }>();
  const bump = (id: string, n: number, why: string) => {
    const cur = scores.get(id) ?? { score: 0, why: [] };
    cur.score += n;
    cur.why.push(why);
    scores.set(id, cur);
  };
  for (const f of folders) {
    if (f.name.length >= 2 && clean.includes(f.name)) bump(f.id, 3, `提到「${f.name}」`);
    for (const d of DOMAIN_WORDS) {
      if (f.name.includes(d.tag) && d.words.some((w) => clean.includes(w))) {
        bump(f.id, 2, `内容偏${d.tag}`);
      }
    }
  }
  // 历史：与已归类记录共享的二元组越多，越像同一个文件夹
  const grams = new Set<string>();
  for (let i = 0; i < clean.length - 1; i++) grams.add(clean.slice(i, i + 2));
  const overlap = new Map<string, number>();
  for (const m of history) {
    if (!m.folderId || !folders.some((f) => f.id === m.folderId)) continue;
    let hit = 0;
    for (const g of grams) if (m.text.includes(g)) hit += 1;
    if (hit >= 3) overlap.set(m.folderId, Math.max(overlap.get(m.folderId) ?? 0, hit));
  }
  for (const [id, hit] of overlap) bump(id, Math.min(3, hit / 2), '与该文件夹已有记录用词相近');

  const best = [...scores.entries()].sort((a, b) => b[1].score - a[1].score)[0];
  if (!best || best[1].score < 2) {
    return { folderId: null, folderName: null, tags, reason: '没有足够把握，先留在原地', confidence: 0, source: 'local' };
  }
  const folder = folders.find((f) => f.id === best[0])!;
  return {
    folderId: folder.id,
    folderName: folder.name,
    tags,
    reason: [...new Set(best[1].why)].join('；'),
    confidence: Math.min(0.95, 0.45 + best[1].score * 0.12),
    source: 'local',
  };
}

export function buildSuggestPrompt(text: string, folders: FolderLike[]): string {
  return `判断这条随手记应该放进哪个文件夹，并给 1-4 个短标签。
可选文件夹：${folders.map((f) => `${f.id}=${f.name}`).join('；') || '（无）'}
只输出 JSON：{"folderId":"上面的 id 或 null","tags":["标签"],"reason":"一句话理由","confidence":0到1}
没把握时 folderId 给 null，不要硬凑。

记录：${text.slice(0, 500)}`;
}

/** 校验模型建议：folderId 不在可选列表里一律丢弃，标签清洗限长 */
export function parseSuggestResult(raw: string, folders: FolderLike[], fallbackText: string): FolderSuggestion {
  const stripped = raw.replace(/```(?:json)?/gi, '').trim();
  const start = stripped.indexOf('{');
  const end = stripped.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const p = JSON.parse(stripped.slice(start, end + 1)) as {
        folderId?: unknown;
        tags?: unknown;
        reason?: unknown;
        confidence?: unknown;
      };
      const folder = folders.find((f) => f.id === p.folderId) ?? null;
      const tags = (Array.isArray(p.tags) ? p.tags : [])
        .map((t) => String(t).replace(/^#/, '').trim().slice(0, 12))
        .filter(Boolean)
        .slice(0, 4);
      return {
        folderId: folder?.id ?? null,
        folderName: folder?.name ?? null,
        tags: tags.length ? tags : extractTags(fallbackText),
        reason: typeof p.reason === 'string' ? p.reason.slice(0, 60) : '模型建议',
        confidence: Math.max(0, Math.min(1, Number(p.confidence) || 0.6)),
        source: 'llm',
      };
    } catch {
      /* 落到本地 */
    }
  }
  return suggestFolderLocal(fallbackText, folders);
}

/* ------------------------------------------------------------------ *
 * 用量展示
 * ------------------------------------------------------------------ */

export function formatUsage(usage: AiUsage | null | undefined): string | null {
  if (!usage) return null;
  const total = usage.totalTokens ?? ((usage.promptTokens ?? 0) + (usage.completionTokens ?? 0) || undefined);
  if (!total) return null;
  const parts = [`${total} tokens`];
  if (usage.promptTokens) parts.push(`输入 ${usage.promptTokens}`);
  if (usage.completionTokens) parts.push(`输出 ${usage.completionTokens}`);
  return parts.join(' · ');
}
