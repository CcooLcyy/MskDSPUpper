import { isPlatformWorkspaceResetting } from '../../auth/platform-workspace-lifecycle.ts';
import { getAppMode } from '../../offline/mode.ts';
import { getModuleOpsConnectionChange } from '../../utils/module-ops-connection.ts';
import { formatErrorText } from '../../utils/runtime-restart.ts';

type Group = { config: { group_name: string } | null };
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
      const selectedGroupName = knownName(preferredName) ?? knownName(snapshot.selectedGroupName)
        ?? groups.find(group => group.config?.group_name)?.config?.group_name ?? null;
      publish({ groups, selectedGroupName, loading: false, error: null });
      return groups;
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
      if (canOperate() && snapshot.groups.some(group => group.config?.group_name === name)) {
        publish({ selectedGroupName: name });
      }
    },
    setGroups(update: (groups: T[]) => T[]) {
      if (!active()) return;
      // 远方/就地切换等操作已经回读了新配置，较早发出的列表请求不再有效。
      version++;
      publish({ groups: update(snapshot.groups), loading: false });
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
  let current: { read: () => Promise<void> } | null = null;
  let reading = false;
  const refresh = async () => {
    if (reading || !current) return;
    const session = current;
    reading = true;
    try {
      await session.read();
    } finally {
      reading = false;
      // 旧组未读完时切了多次，只补读最后选中的组。
      if (current && current !== session) void refresh();
    }
  };
  return {
    refresh,
    start(read: () => Promise<void>) {
      const session = { read };
      current = session;
      void refresh();
      const timer = setInterval(() => void refresh(), 2000);
      return () => {
        clearInterval(timer);
        if (current === session) current = null;
      };
    },
  };
}
