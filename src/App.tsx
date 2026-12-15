import { AnimatePresence, motion } from 'motion/react';
import { Suspense, lazy, useEffect, useRef, useState } from 'react';
import { Rail } from './components/Rail';
import { RecordView } from './components/RecordView';
import { ReminderHost } from './components/ReminderHost';
import { SidePanel } from './components/SidePanel';
import { TabBar } from './components/TabBar';
import { Toast } from './components/Toast';
import { initBackButton } from './lib/backbutton';
import { navigate, useRoute } from './lib/router';
import { persistNow, useApp } from './lib/store';
import { sync } from './lib/sync';
import type { Tab } from './lib/types';

const ORDER: Record<Tab, number> = { record: 0, timeline: 1, space: 2, folders: 3 };

// 代码分割：首屏只带记录流；整理/对话/账号/登录与非首屏 tab、
// 抽屉宿主（内含 AI/分享/导出等重组件）按需加载
const ChatPage = lazy(() => import('./pages/ChatPage').then((m) => ({ default: m.ChatPage })));
const OrganizePage = lazy(() =>
  import('./pages/OrganizePage').then((m) => ({ default: m.OrganizePage })),
);
const AccountPage = lazy(() =>
  import('./pages/AccountPage').then((m) => ({ default: m.AccountPage })),
);
const LoginPage = lazy(() => import('./pages/LoginPage').then((m) => ({ default: m.LoginPage })));
const FoldersView = lazy(() =>
  import('./components/FoldersView').then((m) => ({ default: m.FoldersView })),
);
const SpaceView = lazy(() =>
  import('./components/SpaceView').then((m) => ({ default: m.SpaceView })),
);
const TimelineView = lazy(() =>
  import('./components/TimelineView').then((m) => ({ default: m.TimelineView })),
);
const SheetHost = lazy(() =>
  import('./components/SheetHost').then((m) => ({ default: m.SheetHost })),
);

function ViewLoading() {
  return <div className="view-loading">加载中…</div>;
}

export default function App() {
  const route = useRoute();
  const tab = useApp((s) => s.tab);
  const hydrate = useApp((s) => s.hydrate);
  const [dir, setDir] = useState(1);
  const prevTab = useRef<Tab>(tab);

  useEffect(() => {
    initBackButton();
    // 必须等 hydrate 把登录态读进来再连同步，否则首帧 auth 为 null 会直接进游客分支、永不重连
    let alive = true;
    void (async () => {
      await hydrate();
      if (alive) sync.start();
    })();
    return () => {
      alive = false;
    };
  }, [hydrate]);

  useEffect(() => {
    if (prevTab.current === tab) return;
    setDir(ORDER[tab] >= ORDER[prevTab.current] ? 1 : -1);
    prevTab.current = tab;
  }, [tab]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const meta = e.metaKey || e.ctrlKey;
      if (!meta) {
        // '/' 聚焦搜索；正在输入时不拦截
        const t = e.target as HTMLElement | null;
        const typing =
          t instanceof HTMLInputElement ||
          t instanceof HTMLTextAreaElement ||
          t?.isContentEditable;
        if (e.key === '/' && !typing) {
          e.preventDefault();
          navigate('/');
          useApp.getState().setTab('space');
          requestAnimationFrame(() => {
            document.querySelector<HTMLInputElement>('.search input')?.focus();
          });
        }
        return;
      }
      const key = e.key.toLowerCase();
      if (key === '1') {
        e.preventDefault();
        navigate('/');
      }
      if (key === '2') {
        e.preventDefault();
        navigate('/organize');
      }
      if (key === '3') {
        e.preventDefault();
        navigate('/chat');
      }
      if (key === '4') {
        e.preventDefault();
        navigate('/account');
      }
      if (key === 'n') {
        e.preventDefault();
        navigate('/');
        useApp.getState().setTab('record');
        requestAnimationFrame(() => window.dispatchEvent(new Event('ssj:focus-composer')));
      }
      if (key === 'k') {
        e.preventDefault();
        navigate('/');
        useApp.getState().setTab('space');
        requestAnimationFrame(() => {
          const input = document.querySelector<HTMLInputElement>('.search input');
          input?.focus();
        });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    const flush = () => {
      void persistNow();
    };
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) flush();
    });
    return () => {
      window.removeEventListener('pagehide', flush);
    };
  }, []);

  // /login 是独立页；/account 是一级页面，和其他页面共用外壳（Rail / TabBar / Toast 都要在）
  if (route === '/login')
    return (
      <Suspense fallback={<ViewLoading />}>
        <LoginPage />
      </Suspense>
    );

  const isOrganize = route === '/organize';
  const isChat = route === '/chat';
  const isAccount = route === '/account';

  return (
    <div className="app">
      <Rail />
      <SidePanel />
      <main className="stage">
        {isAccount ? (
          <Suspense fallback={<ViewLoading />}>
            <AccountPage />
          </Suspense>
        ) : isOrganize ? (
          <Suspense fallback={<ViewLoading />}>
            <OrganizePage />
          </Suspense>
        ) : isChat ? (
          <Suspense fallback={<ViewLoading />}>
            <ChatPage />
          </Suspense>
        ) : (
          <AnimatePresence mode="wait" initial={false} custom={dir}>
            <motion.div
              key={tab}
              className="view"
              custom={dir}
              initial={{ opacity: 0, x: dir * 22 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: dir * -14 }}
              transition={{ duration: 0.26, ease: [0.16, 1, 0.3, 1] }}
            >
              {tab === 'record' && <RecordView />}
              {tab !== 'record' && (
                <Suspense fallback={<ViewLoading />}>
                  {tab === 'timeline' && <TimelineView />}
                  {tab === 'space' && <SpaceView />}
                  {tab === 'folders' && <FoldersView />}
                </Suspense>
              )}
            </motion.div>
          </AnimatePresence>
        )}
        <TabBar />
      </main>
      <Suspense fallback={null}>
        <SheetHost />
      </Suspense>
      <ReminderHost />
      <Toast />
    </div>
  );
}
