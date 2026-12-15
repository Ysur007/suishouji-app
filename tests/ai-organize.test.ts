import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildOrganizePrompt,
  composeLocalDocument,
  extractTags,
  filterByRange,
  formatUsage,
  parseOrganizeResult,
  parseSuggestResult,
  rangeStart,
  sanitizeTemplate,
  suggestFolderLocal,
} from '../src/lib/ai-organize.ts';
import { extractUsage } from '../server/llm.ts';
import { organizeLocal, organizeStructured, suggestFolder } from '../server/ai.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 2026-12-15 是周二；本地时区构造，避免 CI 时区差异
const NOW = new Date(2026, 11, 15, 15, 0, 0).getTime();
const at = (y: number, mo: number, d: number, h = 10) => new Date(y, mo, d, h).getTime();

const MEMOS = [
  { id: 'a', text: '今天完成了登录页重构，明天要提交测试报告', createdAt: at(2026, 11, 15, 9) },
  { id: 'b', text: '周一开会定了新版排期，记得跟进设计稿', createdAt: at(2026, 11, 14, 9) },
  { id: 'c', text: '上周去露营，拍了很多照片', createdAt: at(2026, 11, 6, 9) },
  { id: 'd', text: '月初交了房租，报销还没到账', createdAt: at(2026, 11, 1, 9) },
  { id: 'e', text: '   ', createdAt: at(2026, 11, 15, 10) },
];

test('范围筛选：今天/本周(周一起)/本月/全部/选中', () => {
  assert.deepEqual(filterByRange(MEMOS, 'today', { now: NOW }).map((m) => m.id), ['a']);
  assert.deepEqual(filterByRange(MEMOS, 'week', { now: NOW }).map((m) => m.id), ['b', 'a']);
  assert.deepEqual(filterByRange(MEMOS, 'month', { now: NOW }).map((m) => m.id), ['d', 'c', 'b', 'a']);
  assert.equal(filterByRange(MEMOS, 'all', { now: NOW }).length, 4);
  assert.deepEqual(
    filterByRange(MEMOS, 'selected', { now: NOW, selectedIds: ['c', 'a', '不存在'] }).map((m) => m.id),
    ['c', 'a'],
  );
  assert.equal(rangeStart('week', NOW), at(2026, 11, 14, 0));
});

test('提示词构建：占位符替换、缺 {records} 自动附记录、模板限长清洗', () => {
  const prompt = buildOrganizePrompt({ kind: 'daily', memos: MEMOS.slice(0, 2), rangeLabel: '今天' });
  assert.match(prompt, /2 条随手记（今天）/);
  assert.match(prompt, /1\. \[12 月 15 日\] 今天完成了登录页重构/);
  assert.match(prompt, /memoIndexes/);

  const custom = buildOrganizePrompt({
    kind: 'weekly',
    memos: MEMOS.slice(0, 1),
    rangeLabel: '本周',
    template: '用我自己的话整理 {count} 条',
  });
  assert.match(custom, /用我自己的话整理 1 条/);
  assert.match(custom, /记录：\n1\./);

  assert.equal(sanitizeTemplate('x'.repeat(5000), 'daily').length, 2000);
  assert.match(sanitizeTemplate('', 'todos'), /\{records\}/);
});

test('mock 模型结果解析：围栏、引用编号校验、越界与重复丢弃', () => {
  const raw = '```json\n{"title":"日报","sections":[{"heading":"今日完成","items":[' +
    '{"text":"完成登录页重构","memoIndexes":[1,1,99,0,-2]},' +
    '{"text":"没有来源的要点","memoIndexes":[]}]}]}\n```';
  const doc = parseOrganizeResult(raw, 'daily', MEMOS);
  assert.equal(doc.title, '日报');
  assert.equal(doc.sections[0].items[0].refs.length, 1);
  assert.equal(doc.sections[0].items[0].refs[0].memoId, 'a');
  assert.deepEqual(doc.sections[0].items[1].refs, []);
  assert.match(doc.markdown, /# 日报\n\n## 今日完成\n- 完成登录页重构/);
});

test('模型返回纯文本时兜底成一节，不丢内容', () => {
  const doc = parseOrganizeResult('- 第一条\n- 第二条', 'ideas', MEMOS);
  assert.equal(doc.sections[0].heading, '整理结果');
  assert.deepEqual(doc.sections[0].items.map((i) => i.text), ['第一条', '第二条']);
});

test('本地文档拼装：各类型章节与引用落到原记录', () => {
  const report = organizeLocal(MEMOS.slice(0, 4), '本周', null);
  for (const kind of ['daily', 'weekly', 'todos', 'meeting', 'ideas', 'topics'] as const) {
    const doc = composeLocalDocument(kind, report, MEMOS, '本周');
    assert.ok(doc.markdown.startsWith('# '), kind);
    const refs = doc.sections.flatMap((s) => s.items.flatMap((i) => i.refs));
    for (const r of refs) assert.ok(MEMOS.some((m) => m.id === r.memoId));
  }
  const todos = composeLocalDocument('todos', report, MEMOS, '本周');
  assert.ok(todos.sections.every((s) => ['尽快处理', '后续跟进'].includes(s.heading)));
});

test('无模型时 organizeStructured 走本地并带文档；suggestFolder 走本地规则', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssj-ai-test-'));
  try {
    const report = await organizeStructured(dir, MEMOS.slice(0, 4), {
      label: '本周',
      days: null,
      kind: 'weekly',
    });
    assert.equal(report.engine, 'local');
    assert.equal(report.kind, 'weekly');
    assert.ok(report.document?.markdown.includes('周报'));
    assert.equal(report.usage, undefined);

    const sug = await suggestFolder(dir, '明天开会讨论项目排期，记得带方案', [
      { id: 'f1', name: '工作' },
      { id: 'f2', name: '生活' },
    ]);
    assert.equal(sug.folderId, 'f1');
    assert.equal(sug.source, 'local');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('本地建议：文件夹名命中、历史用词、没把握不乱归类、标签抽取', () => {
  const folders = [
    { id: 'f1', name: '工作' },
    { id: 'f2', name: '旅行' },
  ];
  assert.equal(suggestFolderLocal('工作上要交周报', folders).folderId, 'f1');
  const history = [{ id: 'h', text: '露营装备清单帐篷睡袋', createdAt: 1, folderId: 'f2' }];
  assert.equal(suggestFolderLocal('露营装备还要买帐篷和睡袋', folders, history).folderId, 'f2');
  assert.equal(suggestFolderLocal('嗯', folders).folderId, null);
  assert.equal(suggestFolderLocal('随便写写', []).folderId, null);
  assert.deepEqual(extractTags('#灵感 一个想法，关于旅行'), ['灵感', '生活']);
});

test('mock 模型建议校验：编造的 folderId 丢弃，标签清洗', () => {
  const folders = [{ id: 'f1', name: '工作' }];
  const bad = parseSuggestResult(
    '{"folderId":"编造的","tags":["#工作","  项目  "],"reason":"x","confidence":2}',
    folders,
    '开会',
  );
  assert.equal(bad.folderId, null);
  assert.deepEqual(bad.tags, ['工作', '项目']);
  assert.equal(bad.confidence, 1);
  const good = parseSuggestResult('{"folderId":"f1","tags":[],"reason":"开会相关"}', folders, '开会讨论需求');
  assert.equal(good.folderName, '工作');
  assert.ok(good.tags.length > 0); // 模型没给标签时本地补
});

test('usage 提取：OpenAI / Anthropic / Gemini / 流式增量', () => {
  assert.deepEqual(
    extractUsage({ usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }),
    { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
  );
  assert.deepEqual(extractUsage({ usage: { input_tokens: 7, output_tokens: 3 } }), {
    promptTokens: 7,
    completionTokens: 3,
    totalTokens: 10,
  });
  assert.deepEqual(
    extractUsage({ usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2, totalTokenCount: 6 } }),
    { promptTokens: 4, completionTokens: 2, totalTokens: 6 },
  );
  assert.deepEqual(extractUsage({ type: 'message_delta', usage: { output_tokens: 9 } }), {
    promptTokens: undefined,
    completionTokens: 9,
    totalTokens: 9,
  });
  assert.equal(extractUsage({}), undefined);
  assert.equal(formatUsage({ promptTokens: 10, completionTokens: 5, totalTokens: 15 }), '15 tokens · 输入 10 · 输出 5');
  assert.equal(formatUsage(undefined), null);
});
