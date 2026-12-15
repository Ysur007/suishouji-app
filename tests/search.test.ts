import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  SearchIndex,
  addRecentSearch,
  clearRecentSearches,
  highlightSegments,
  loadRecentSearches,
  makeSnippet,
  mergeRanges,
  parseQuery,
  pinyinInitials,
  type SearchDoc,
} from '../src/lib/search.js';

function doc(partial: Partial<SearchDoc> & { id: string; text: string }): SearchDoc {
  return {
    folder: null,
    folderId: null,
    author: null,
    pinned: false,
    createdAt: 0,
    ...partial,
  };
}

describe('查询解析', () => {
  test('空格分词、引号短语、去重与上限', () => {
    assert.deepEqual(parseQuery('  会议  纪要  会议 '), ['会议', '纪要']);
    assert.deepEqual(parseQuery('"周会 纪要" 预算'), ['周会 纪要', '预算']);
    assert.deepEqual(parseQuery('“中文 引号”'), ['中文 引号']);
    assert.equal(parseQuery('a b c d e f g h i j').length, 8);
    assert.deepEqual(parseQuery('   '), []);
  });

  test('全角与大小写归一', () => {
    assert.deepEqual(parseQuery('Ｈｅｌｌｏ'), ['hello']);
  });
});

describe('拼音首字母', () => {
  test('常用字首字母正确', () => {
    assert.equal(pinyinInitials('随手记'), 'ssj');
    assert.equal(pinyinInitials('搜索记录'), 'ssjl');
    assert.equal(pinyinInitials('会议'), 'hy');
    assert.equal(pinyinInitials('买菜'), 'mc');
    assert.equal(pinyinInitials('学习工作'), 'xxgz');
    assert.equal(pinyinInitials('Hello 世界 2026'), 'hello sj 2026'.replace(/ /g, ''));
  });
});

describe('索引与排序', () => {
  const idx = new SearchIndex();
  idx.sync([
    doc({ id: 'body', text: '今天聊了预算的事情', createdAt: 300 }),
    doc({ id: 'title', text: '预算方案\n细节在下面', createdAt: 100 }),
    doc({ id: 'folder', text: '随手一记', folder: '预算', folderId: 'f1', createdAt: 200 }),
    doc({ id: 'none', text: '完全无关的内容', createdAt: 400 }),
  ]);

  test('标题/文件夹命中权重高于正文', () => {
    const hits = idx.search('预算');
    assert.deepEqual(
      hits.map((h) => h.id),
      ['title', 'folder', 'body'],
    );
  });

  test('多关键词 AND：任一词不命中即排除', () => {
    const hits = idx.search('预算 方案');
    assert.deepEqual(
      hits.map((h) => h.id),
      ['title'],
    );
    assert.equal(idx.search('预算 不存在词').length, 0);
  });

  test('文件夹筛选与关键词组合', () => {
    assert.deepEqual(
      idx.search('预算', { folderId: 'f1' }).map((h) => h.id),
      ['folder'],
    );
    assert.equal(idx.search('', { folderId: 'f1' }).length, 1);
  });

  test('空查询按置顶+时间倒序', () => {
    const i2 = new SearchIndex();
    i2.sync([
      doc({ id: 'a', text: 'x', createdAt: 1 }),
      doc({ id: 'b', text: 'x', createdAt: 3 }),
      doc({ id: 'c', text: 'x', createdAt: 2, pinned: true }),
    ]);
    assert.deepEqual(
      i2.search('').map((h) => h.id),
      ['c', 'b', 'a'],
    );
  });

  test('拼音首字母可搜中文', () => {
    const i2 = new SearchIndex();
    i2.sync([
      doc({ id: 'a', text: '明天开会讨论预算', createdAt: 1 }),
      doc({ id: 'b', text: '周末去爬山', createdAt: 2 }),
    ]);
    assert.deepEqual(
      i2.search('mkh').map((h) => h.id),
      [],
    );
    assert.deepEqual(
      i2.search('mtkh').map((h) => h.id),
      ['a'],
    );
    assert.deepEqual(
      i2.search('zm').map((h) => h.id),
      ['b'],
    );
  });

  test('中文散列匹配：词序不同也能找到但排在子串之后', () => {
    const i2 = new SearchIndex();
    i2.sync([
      doc({ id: 'exact', text: '会议纪要整理好了', createdAt: 1 }),
      doc({ id: 'scattered', text: '纪要和会议都整理好了', createdAt: 2 }),
    ]);
    const hits = i2.search('会议纪要');
    assert.deepEqual(
      hits.map((h) => h.id),
      ['exact', 'scattered'],
    );
  });

  test('高亮区间基于原文下标，全角归一不偏移', () => {
    const i2 = new SearchIndex();
    i2.sync([doc({ id: 'a', text: 'Ｈｅｌｌｏ 世界，hello again', createdAt: 1 })]);
    const [hit] = i2.search('hello');
    assert.deepEqual(hit.highlights.body, [
      [0, 5],
      [9, 14],
    ]);
  });
});

describe('增量索引', () => {
  test('只重建变更文档，删除消失文档', () => {
    const idx = new SearchIndex();
    const docs = Array.from({ length: 100 }, (_, i) =>
      doc({ id: `d${i}`, text: `记录 ${i}`, createdAt: i }),
    );
    let stats = idx.sync(docs);
    assert.deepEqual(stats, { added: 100, updated: 0, removed: 0, unchanged: 0 });
    const before = idx.indexedTotal;

    stats = idx.sync(docs);
    assert.deepEqual(stats, { added: 0, updated: 0, removed: 0, unchanged: 100 });
    assert.equal(idx.indexedTotal, before);

    const changed = docs.slice(0, 99).map((d, i) =>
      i === 0 ? { ...d, text: '改过的内容' } : d,
    );
    stats = idx.sync(changed);
    assert.deepEqual(stats, { added: 0, updated: 1, removed: 1, unchanged: 98 });
    assert.equal(idx.size, 99);
    assert.equal(idx.search('改过').length, 1);
  });

  test('分片异步搜索与同步结果一致，可取消', async () => {
    const idx = new SearchIndex();
    idx.sync(
      Array.from({ length: 2000 }, (_, i) =>
        doc({ id: `d${i}`, text: i % 100 === 0 ? '目标关键词' : `普通记录 ${i}`, createdAt: i }),
      ),
    );
    const hits = await idx.searchAsync('目标', { chunkSize: 100 });
    assert.equal(hits?.length, 20);
    const cancelled = await idx.searchAsync('目标', {
      chunkSize: 10,
      isCancelled: () => true,
    });
    assert.equal(cancelled, null);
  });
});

describe('高亮与片段', () => {
  test('mergeRanges 合并重叠区间', () => {
    assert.deepEqual(
      mergeRanges([
        [5, 8],
        [0, 3],
        [2, 6],
        [10, 12],
      ]),
      [
        [0, 8],
        [10, 12],
      ],
    );
  });

  test('highlightSegments 切分正确', () => {
    assert.deepEqual(highlightSegments('会议纪要', [[0, 2]]), [
      { text: '会议', hit: true },
      { text: '纪要', hit: false },
    ]);
    assert.deepEqual(highlightSegments('abc', []), [{ text: 'abc', hit: false }]);
  });

  test('长正文片段围绕首个命中截取并调整区间', () => {
    const text = 'x'.repeat(300) + '目标' + 'y'.repeat(300);
    const snip = makeSnippet(text, [[300, 302]]);
    assert.ok(snip.text.includes('目标'));
    assert.ok(snip.text.length < 200);
    const [a, b] = snip.ranges[0];
    assert.equal(snip.text.slice(a, b), '目标');
  });
});

describe('最近搜索', () => {
  test('去重、置顶、上限与清除', () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    };
    addRecentSearch('会议', storage);
    addRecentSearch('预算', storage);
    addRecentSearch('会议', storage);
    assert.deepEqual(loadRecentSearches(storage), ['会议', '预算']);
    for (let i = 0; i < 10; i++) addRecentSearch(`词${i}`, storage);
    assert.equal(loadRecentSearches(storage).length, 8);
    assert.deepEqual(clearRecentSearches(storage), []);
    assert.deepEqual(loadRecentSearches(storage), []);
    assert.deepEqual(addRecentSearch('   ', storage), []);
  });
});
