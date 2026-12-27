import { isPlatformWorkspaceResetting } from '../../auth/platform-workspace-lifecycle.ts';
import { getAppMode } from '../../offline/mode.ts';
import { getModuleOpsConnectionChange } from '../../utils/module-ops-connection.ts';
import { formatErrorText } from '../../utils/runtime-restart.ts';

type Group = { config: { group_name: string } | null; summary_only?: boolean; conn_id?: number };
interface GroupSnapshot<T> {
  groups: T[];
  selectedGroupName: string | null;
  loading: boolean;
  error: string | null;
}

/** 在线按设备连接代次核对，离线按草稿身份核对，编辑同一工作区不会改变其身份。 */
export function controlTargetCheck(
  mode: ReturnType<typeof getAppMode>,
  connection: ReturnType<typeof getModuleOpsConnectionChange>,
  workspace: number,
  currentWorkspace: () => number,
) {
  return () => !isPlatformWorkspaceResetting() && mode === getAppMode()
    && (mode === 'offline'
      ? workspace !== 0 && workspace === currentWorkspace()
      : !connection.pending && connection === getModuleOpsConnectionChange());
}

export function controlGroupView<T>({ groups, loading, error }: GroupSnapshot<T>) {
  const ready = !loading && !error;
  return {
    ready,
    visible: ready || groups.length > 0,
    empty: ready && groups.length === 0,
    stale: !ready && groups.length > 0,
  };
}

/** 每个页面和设备各持有一次读取会话，旧设备、旧请求和已卸载页面均不能发布结果。 */
export function createControlGroupReader<T extends Group>(
  read: () => Promise<T[]>,
  currentDevice: () => boolean,
  onError: (error: string) => void,
  readDetail?: (name: string) => Promise<T>,
) {
  let snapshot: GroupSnapshot<T> = { groups: [], selectedGroupName: null, loading: true, error: null };
  const listeners = new Set<() => void>();
  let version = 0;
  let confirmation: ReturnType<typeof setTimeout> | undefined;
  const active = () => listeners.size > 0 && currentDevice();
  const canOperate = () => active() && controlGroupView(snapshot).ready;
  const publish = (next: Partial<GroupSnapshot<T>>) => {
    snapshot = { ...snapshot, ...next };
    listeners.forEach(listener => listener());
  };

  let requestedName: string | undefined;
  let summaries: T[] = [];
  const withDetail = async (list: T[], name: string | null) => {
    const item = list.find(group => group.config?.group_name === name);
    if (!name || !item?.summary_only) return list;
    if (!readDetail) throw new Error('控制组详情读取不可用');
    const detail = await readDetail(name);
    if (detail.summary_only || detail.config?.group_name !== name || detail.conn_id !== item.conn_id) {
      throw new Error('控制组归属发生变化，请重新读取');
    }
    return list.map(group => group === item ? detail : group);
  };
  const refreshGroups = async (preferredName?: string) => {
    if (!active()) return;
    const request = ++version;
    // 重读成功前保留错误，不能因点击了“重新读取”就恢复控制或启动旧组轮询。
    publish({ loading: true });
    try {
      const groups = await read();
      if (!active() || version !== request) return;
      const knownName = (name?: string | null) => name && groups.some(group => group.config?.group_name === name)
        ? name : null;
      const selectedGroupName = knownName(preferredName ?? requestedName) ?? knownName(snapshot.selectedGroupName)
        ?? groups.find(group => group.config?.group_name)?.config?.group_name ?? null;
      requestedName = selectedGroupName ?? undefined;
      const resolved = groups.some(group => group.config?.group_name === selectedGroupName && group.summary_only)
        ? await withDetail(groups, selectedGroupName) : groups;
      if (!active() || version !== request) return;
      summaries = groups;
      requestedName = undefined;
      publish({ groups: resolved, selectedGroupName, loading: false, error: null });
      return resolved;
    } catch (cause) {
      if (!active() || version !== request) return;
      const error = formatErrorText(cause) || '控制组读取失败';
      publish({ loading: false, error });
      onError(error);
    }
  };

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) {
        const initial = version;
        queueMicrotask(() => { if (initial === version) void refreshGroups(); });
      }
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          version++;
          clearTimeout(confirmation);
        }
      };
    },
    canOperate,
    // 保存开始后可以切页。每次继续写入前只核对原目标，不能依赖页面订阅或列表加载状态。
    assertTarget() {
      if (!currentDevice()) throw new Error('设备、工作模式或工作区已切换，后续操作已停止。请返回原目标核对配置和运行状态。');
    },
    refreshGroups,
    async confirmGroupState() {
      // 启停指令只下发一次，保留原来的延时状态回读。
      clearTimeout(confirmation);
      const groups = await refreshGroups();
      if (groups && active()) {
        confirmation = setTimeout(() => { if (canOperate()) void refreshGroups(); }, 1000);
      }
    },
    selectGroup(name: string) {
      if (!canOperate() || snapshot.selectedGroupName === name) return;
      const item = snapshot.groups.find(group => group.config?.group_name === name);
      if (!item) return;
      if (!item.summary_only) {
        publish({ selectedGroupName: name });
        return;
      }
      const request = ++version;
      requestedName = name;
      publish({ loading: true });
      // 当前组在详情到齐前保持可见，操作门禁关闭。仅缓存当前组的完整成员。
      void withDetail(summaries, name).then(groups => {
        if (!active() || version !== request) return;
        requestedName = undefined;
        publish({ groups, selectedGroupName: name, loading: false, error: null });
      }).catch(reason => {
        if (!active() || version !== request) return;
        const error = formatErrorText(reason) || '控制组详情读取失败';
        publish({ loading: false, error });
        onError(error);
      });
    },
    setGroups(update: (groups: T[]) => T[]) {
      if (!active()) return;
      // 远方/就地切换等操作已经回读了新配置，较早发出的列表请求不再有效。
      version++;
      requestedName = undefined;
      const groups = update(snapshot.groups);
      const summaryByName = new Map(summaries.map(item => [item.config?.group_name, item]));
      summaries = groups.map(group => {
        const summary = summaryByName.get(group.config?.group_name);
        return summary?.summary_only && !group.summary_only
          ? { ...group, config: summary.config, summary_only: true } : group;
      });
      publish({ groups, loading: false });
    },
  };
}

/** 一路失败后也等另一路结束，避免下轮轮询和未完成的请求叠加。 */
export async function readControlPair<A, B>(first: Promise<A>, second: Promise<B>): Promise<[Awaited<A>, Awaited<B>]> {
  const [left, right] = await Promise.allSettled([first, second]);
  if (left.status === 'rejected') throw left.reason;
  if (right.status === 'rejected') throw right.reason;
  return [left.value, right.value];
}

export function createControlRuntimePoller() {
  let current: { read: (foreground: boolean) => Promise<void> } | null = null;
  let reading = false;
  const refresh = async (foreground = true) => {
    if (reading || !current || (typeof document !== 'undefined' && document.visibilityState === 'hidden')) return;
    const session = current;
    reading = true;
    try {
      await session.read(foreground);
    } finally {
      reading = false;
      // 旧组未读完时切了多次，只补读最后选中的组。
      if (current && current !== session) void refresh();
    }
  };
  return {
    refresh: () => refresh(),
    start(read: (foreground: boolean) => Promise<void>) {
      const session = { read };
      current = session;
      void refresh();
      const timer = setInterval(() => void refresh(false), 2000);
      return () => {
        clearInterval(timer);
        if (current === session) current = null;
      };
    },
  };
}
