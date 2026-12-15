import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { formatDateTime } from '../lib/format';
import {
  SearchIndex,
  addRecentSearch,
  clearRecentSearches,
  highlightSegments,
  loadRecentSearches,
  makeSnippet,
  type Range,
  type SearchHit,
} from '../lib/search';
import { folderName, liveFolders, liveMemos, useApp } from '../lib/store';
import type { Memo } from '../lib/types';
import { useUI } from '../lib/ui';
import { INITIAL_VISIBLE, growVisible, headVisible } from '../lib/window';
import { MenuHost, useMenu } from './ContextMenu';
import { IconClose, IconFolder, IconMore, IconPin, IconSearch } from './Icons';
import { memoActions } from './memoActions';
import { MemoImage } from './MemoImage';
import { SyncBadge } from './SyncBadge';
import { Topbar } from './Topbar';

export function SpaceView() {
  const memos = useApp((s) => s.memos);
  const folders = useApp((s) => s.folders);
  const folderFilter = useApp((s) => s.folderFilter);
  const setFolderFilter = useApp((s) => s.setFolderFilter);
  const setTab = useApp((s) => s.setTab);
  const openSheet = useUI((s) => s.open);
  const openLightbox = useUI((s) => s.openLightbox);

  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [focused, setFocused] = useState(false);
  const [recent, setRecent] = useState<string[]>(() => loadRecentSearches());
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [visibleCount, setVisibleCount] = useState(INITIAL_VISIBLE);
  const { menu, openMenu, closeMenu } = useMenu();
  const inputRef = useRef<HTMLInputElement>(null);

  const viewBucket = useApp((s) => s.viewBucket);
  const allMemos = useMemo(
    () => liveMemos(memos).filter((m) => (m.spaceId ?? viewBucket) === viewBucket),
    [memos, viewBucket],
  );
  const folderList = useMemo(() => liveFolders(folders), [folders]);

  // 增量索引：记录变更时只重建变化的文档，不全量重建
  const indexRef = useRef<SearchIndex | null>(null);
  if (!indexRef.current) indexRef.current = new SearchIndex();
  const index = indexRef.current;
  const docs = useMemo(
    () =>
      allMemos.map((m) => ({
        id: m.id,
        text: m.text,
        folder: folderName(folders, m.folderId),
        folderId: m.folderId,
        author: m.ownerName ?? null,
        pinned: m.pinned,
        createdAt: m.createdAt,
      })),
    [allMemos, folders],
  );

  // 输入防抖 150ms，避免逐字触发搜索
  useEffect(() => {
    const t = setTimeout(() => setDebouncedQuery(query), 150);
    return () => clearTimeout(t);
  }, [query]);

  // 分片异步建索引+搜索：几千条时让出主线程，过期结果直接丢弃
  useEffect(() => {
    let cancelled = false;
    setSearching(true);
    void (async () => {
      const synced = await index.syncAsync(docs, { isCancelled: () => cancelled });
      if (cancelled || !synced) return;
      const result = await index.searchAsync(debouncedQuery, {
        folderId: folderFilter,
        isCancelled: () => cancelled,
      });
      if (cancelled || !result) return;
      setHits(result);
      setSearching(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [index, docs, debouncedQuery, folderFilter]);

  const filtered = useMemo(() => {
    if (!hits) return [];
    const byId = new Map(allMemos.map((m) => [m.id, m]));
    return hits.map((h) => byId.get(h.id)).filter((m): m is Memo => !!m);
  }, [hits, allMemos]);
  const hitById = useMemo(() => new Map((hits ?? []).map((h) => [h.id, h])), [hits]);

  useEffect(() => {
    setVisibleCount(INITIAL_VISIBLE);
  }, [debouncedQuery, folderFilter, viewBucket]);

  const shownCount = headVisible(visibleCount, filtered.length);
  const shown = useMemo(() => filtered.slice(0, shownCount), [filtered, shownCount]);

  const handleOpen = useCallback(
    (id: string) => openSheet({ kind: 'editor', memoId: id }),
    [openSheet],
  );
  const handleMenu = useCallback((x: number, y: number, id: string) => openMenu(x, y, id), [openMenu]);
  const handleImage = useCallback((src: string) => openLightbox(src), [openLightbox]);

  const commitSearch = useCallback((q: string) => {
    if (q.trim()) setRecent(addRecentSearch(q));
  }, []);
  const clearQuery = useCallback(() => {
    setQuery('');
    setDebouncedQuery('');
    inputRef.current?.focus();
  }, []);

  const activeMemo = menu ? memos[menu.memoId] : null;
  const actions = activeMemo && !activeMemo.deleted ? memoActions(activeMemo) : [];

  const counts = useMemo(() => {
    const map: Record<string, number> = {};
    for (const m of allMemos) {
      const key = m.folderId ?? '__none__';
      map[key] = (map[key] ?? 0) + 1;
    }
    return map;
  }, [allMemos]);

  const hasQuery = debouncedQuery.trim().length > 0;
  const showRecent = focused && !query && recent.length > 0;

  return (
    <>
      <Topbar
        title="空间"
        sub={
          <>
            <span>{searching ? '搜索中…' : `${filtered.length} 条`}</span>
            <span style={{ opacity: 0.4 }}>·</span>
            <span>{folderList.length} 个文件夹</span>
            <span style={{ opacity: 0.4 }}>·</span>
            <SyncBadge />
          </>
        }
        actions={
          <>
            <button className="text-btn" onClick={() => setTab('folders')}>
              <IconFolder />
              文件夹
            </button>
          </>
        }
      />

      <div className="scroll">
        <div className="column">
          <div className="space-tools">
            <label className="search">
              <IconSearch />
              <input
                ref={inputRef}
                value={query}
                placeholder="搜索记录…（空格多关键词，支持拼音首字母）"
                aria-label="搜索记录"
                onChange={(e) => setQuery(e.target.value)}
                onFocus={() => setFocused(true)}
                onBlur={() => setTimeout(() => setFocused(false), 150)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') commitSearch(query);
                  if (e.key === 'Escape' && query) {
                    e.stopPropagation();
                    clearQuery();
                  }
                }}
              />
              {query && (
                <button
                  type="button"
                  className="search__clear"
                  aria-label="清除搜索"
                  onClick={clearQuery}
                >
                  <IconClose />
                </button>
              )}
            </label>
            <button
              className="chip"
              data-active={!folderFilter}
              onClick={() => setFolderFilter(null)}
            >
              全部
              <span className="chip__n">{allMemos.length}</span>
            </button>
            {folderList.map((f) => (
              <button
                key={f.id}
                className="chip"
                data-active={folderFilter === f.id}
                onClick={() => setFolderFilter(folderFilter === f.id ? null : f.id)}
              >
                <span
                  className="option__dot"
                  style={{ width: 9, height: 9, background: `var(--tone-${f.tone})` }}
                />
                {f.name}
                <span className="chip__n">{counts[f.id] ?? 0}</span>
              </button>
            ))}
          </div>

          {showRecent && (
            <div className="recent-searches" aria-label="最近搜索">
              <span className="recent-searches__label">最近</span>
              {recent.map((q) => (
                <button
                  key={q}
                  className="chip"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setQuery(q);
                    setDebouncedQuery(q);
                    commitSearch(q);
                  }}
                >
                  {q}
                </button>
              ))}
              <button
                className="text-btn recent-searches__clear"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setRecent(clearRecentSearches())}
              >
                清除
              </button>
            </div>
          )}

          {filtered.length === 0 && !searching ? (
            <div className="empty">
              <div className="empty__title">
                {hasQuery ? `没有匹配「${debouncedQuery.trim()}」的记录` : '这里还是空的'}
              </div>
              <div className="empty__desc">
                {hasQuery
                  ? '试试减少关键词、换个说法，或用拼音首字母搜。'
                  : '去「记录」里说一句，它会自动出现在这里。'}
              </div>
              <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
                {hasQuery && (
                  <button
                    className="btn btn--ghost"
                    style={{ width: 'auto', padding: '0 18px' }}
                    onClick={clearQuery}
                  >
                    清除搜索
                  </button>
                )}
                {folderFilter && (
                  <button
                    className="btn btn--ghost"
                    style={{ width: 'auto', padding: '0 18px' }}
                    onClick={() => setFolderFilter(null)}
                  >
                    清除文件夹筛选
                  </button>
                )}
                <button
                  className="btn btn--ghost"
                  style={{ width: 'auto', padding: '0 18px' }}
                  onClick={() => {
                    setTab('record');
                    requestAnimationFrame(() => window.dispatchEvent(new Event('ssj:focus-composer')));
                  }}
                >
                  去记录
                </button>
              </div>
            </div>
          ) : (
            <>
              <div className="cards">
                {shown.map((memo) => (
                  <Card
                    key={memo.id}
                    memo={memo}
                    folderLabel={folderName(folders, memo.folderId)}
                    highlights={hitById.get(memo.id)?.highlights}
                    onOpen={handleOpen}
                    onMenu={handleMenu}
                    onImage={handleImage}
                  />
                ))}
              </div>
              {shownCount < filtered.length && (
                <button
                  className="loadMore"
                  onClick={() => setVisibleCount((v) => growVisible(v, filtered.length))}
                >
                  显示更多（还有 {filtered.length - shownCount} 条）
                </button>
              )}
            </>
          )}
        </div>
      </div>

      <MenuHost menu={menu} closeMenu={closeMenu} actions={actions} />
    </>
  );
}

function Highlighted({ text, ranges }: { text: string; ranges?: Range[] }) {
  if (!ranges?.length) return <>{text}</>;
  return (
    <>
      {highlightSegments(text, ranges).map((seg, i) =>
        seg.hit ? (
          <mark key={i} className="search-hit">
            {seg.text}
          </mark>
        ) : (
          <span key={i}>{seg.text}</span>
        ),
      )}
    </>
  );
}

const Card = memo(function Card({
  memo,
  folderLabel,
  highlights,
  onOpen,
  onMenu,
  onImage,
}: {
  memo: Memo;
  folderLabel: string | null;
  highlights?: SearchHit['highlights'];
  onOpen: (id: string) => void;
  onMenu: (x: number, y: number, id: string) => void;
  onImage: (src: string) => void;
}) {
  const handleImage = useCallback(
    (src: string, e: React.MouseEvent) => {
      e.stopPropagation();
      onImage(src);
    },
    [onImage],
  );
  const snippet = useMemo(
    () => makeSnippet(memo.text, highlights?.body ?? []),
    [memo.text, highlights],
  );
  return (
    <div
      className="card"
      onClick={() => onOpen(memo.id)}
      onContextMenu={(e) => {
        e.preventDefault();
        onMenu(e.clientX, e.clientY, memo.id);
      }}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Enter') onOpen(memo.id);
      }}
    >
      <div className="card__top">
        <span className="card__time">{formatDateTime(memo.createdAt)}</span>
        {memo.pinned && <IconPin className="card__pin" />}
        <button
          className="icon-btn"
          style={{ width: 26, height: 26, marginLeft: 'auto' }}
          aria-label="更多"
          onClick={(e) => {
            e.stopPropagation();
            const r = e.currentTarget.getBoundingClientRect();
            onMenu(r.left, r.bottom, memo.id);
          }}
        >
          <IconMore />
        </button>
      </div>

      {folderLabel && (
        <span className="card__folder">
          <IconFolder />
          <span>
            <Highlighted text={folderLabel} ranges={highlights?.folder} />
          </span>
        </span>
      )}

      <div className="card__text">
        {memo.text ? (
          <Highlighted text={snippet.text} ranges={snippet.ranges} />
        ) : memo.images.length ? (
          '（图片）'
        ) : (
          ''
        )}
      </div>

      {memo.images.length > 0 && (
        <div className="card__imgs">
          {memo.images.slice(0, 3).map((image, i) => (
            <MemoImage
              key={i}
              image={image}
              onClick={handleImage}
            />
          ))}
        </div>
      )}
    </div>
  );
});
