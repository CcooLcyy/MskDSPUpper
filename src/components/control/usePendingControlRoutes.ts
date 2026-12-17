import { useCallback, useContext, useEffect, useSyncExternalStore } from 'react';
import type { ControlGroupRoutesError } from '../../utils/control-auto-routing';
import { isPlatformWorkspaceResetting } from '../../auth/platform-workspace-lifecycle.ts';
import { ConfigDraftContext } from '../../drafts/config-drafts.ts';

// 与配置草稿共用工作台和设备范围。切页保留部分成功计划，切换设备或账号后不能用错计划。
const preview: object = {};
const pendingPlans = new WeakMap<object, Map<string, ControlGroupRoutesError>>();
const listeners = new Set<() => void>();

/** 以可订阅快照同步页面切换前后的异步重试结果。 */
export const pendingControlRouteStore = {
  getSnapshot: (moduleName: 'AGC' | 'AVC', scope = 'preview', store = preview): ControlGroupRoutesError | null =>
    pendingPlans.get(store)?.get(JSON.stringify([scope, moduleName])) ?? null,
  subscribe: (listener: () => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  update: (moduleName: 'AGC' | 'AVC', next: ControlGroupRoutesError | null, scope = 'preview', store = preview) => {
    const key = JSON.stringify([scope, moduleName]);
    const plans = pendingPlans.get(store) ?? new Map<string, ControlGroupRoutesError>();
    if ((plans.get(key) ?? null) === next) return;
    if (next) {
      plans.set(key, next);
      pendingPlans.set(store, plans);
    } else plans.delete(key);
    console.info('控制组待重试映射状态已同步', { 模块: moduleName, 状态: next ? '等待重试' : '已完成' });
    listeners.forEach((listener) => listener());
  },
};

export default function usePendingControlRoutes(moduleName: 'AGC' | 'AVC') {
  const { store, scope } = useContext(ConfigDraftContext);
  const getSnapshot = useCallback(() => pendingControlRouteStore.getSnapshot(moduleName, scope, store), [moduleName, scope, store]);
  const error = useSyncExternalStore(pendingControlRouteStore.subscribe, getSnapshot, getSnapshot);
  const update = useCallback((next: ControlGroupRoutesError | null) => {
    pendingControlRouteStore.update(moduleName, next, scope, store);
  }, [moduleName, scope, store]);
  useEffect(() => {
    if (!error) return;
    const warn = (event: BeforeUnloadEvent) => {
      if (isPlatformWorkspaceResetting()) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [error]);
  return [error, update] as const;
}
