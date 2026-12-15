import type { Memo } from '../lib/types';
import { useApp } from '../lib/store';
import { useUI } from '../lib/ui';
import type { MenuAction } from './ContextMenu';
import { completionPatch, formatReminderAt, parseReminder } from '../lib/reminder';
import {
  IconBell,
  IconCheck,
  IconCopy,
  IconEdit,
  IconFolder,
  IconPin,
  IconSelect,
  IconShare,
  IconTrash,
} from './Icons';

/**
 * 一条记录的右键动作。
 *
 * 「分享」只有一条入口：点开后再选目标群。之前是每个群占一行（最多四个），
 * 群一多菜单就被「共享到…」灌满，看起来像重复项，其实是同一件事的不同选项。
 */
export function memoActions(memo: Memo, handlers?: { onMultiSelect?: () => void }): MenuAction[] {
  const open = useUI.getState().open;
  const state = useApp.getState();
  const groups = Object.values(state.groups);
  const inPersonal = (memo.spaceId ?? state.viewBucket) === state.viewBucket;
  const canShare = inPersonal && groups.length > 0;

  return [
    {
      key: 'copy',
      label: '复制',
      icon: <IconCopy />,
      onClick: async () => {
        try {
          await navigator.clipboard.writeText(memo.text);
          useApp.getState().notify('已复制到剪贴板');
        } catch {
          useApp.getState().notify('复制失败，请手动选择', 'error');
        }
      },
    },
    {
      key: 'edit',
      label: '编辑',
      icon: <IconEdit />,
      onClick: () => open({ kind: 'editor', memoId: memo.id }),
    },
    {
      key: 'remind',
      label: parseReminder(memo.reminder)
        ? `提醒 · ${formatReminderAt(memo.reminder!.at, Date.now())}`
        : '提醒我',
      icon: <IconBell />,
      onClick: () => open({ kind: 'reminder', memoId: memo.id }),
    },
    {
      key: 'done',
      label: memo.doneAt ? '取消完成' : '标为完成',
      icon: <IconCheck />,
      onClick: () => {
        useApp.getState().updateMemo(memo.id, completionPatch(!memo.doneAt, Date.now()));
        useApp.getState().notify(memo.doneAt ? '已取消完成' : '已完成，提醒已清除');
      },
    },
    {
      key: 'pin',
      label: memo.pinned ? '取消置顶' : '置顶',
      icon: <IconPin />,
      onClick: () => {
        useApp.getState().togglePin(memo.id);
        useApp.getState().notify(memo.pinned ? '已取消置顶' : '已置顶');
      },
    },
    {
      key: 'folder',
      label: '归档',
      icon: <IconFolder />,
      onClick: () => open({ kind: 'editor', memoId: memo.id }),
    },
    {
      key: 'select',
      label: '多选',
      icon: <IconSelect />,
      onClick: () => handlers?.onMultiSelect?.(),
    },
    ...(canShare
      ? [
          {
            key: 'share',
            label: '分享到…',
            icon: <IconShare />,
            onClick: () => open({ kind: 'share', memoIds: [memo.id] }),
          } satisfies MenuAction,
        ]
      : []),
    {
      key: 'delete',
      label: '删除',
      icon: <IconTrash />,
      danger: true,
      onClick: () => {
        useApp.getState().deleteMemo(memo.id);
        useApp.getState().notify('已删除');
      },
    },
  ];
}
