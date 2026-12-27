import { useMemo, useSyncExternalStore } from 'react';
import { createVisiblePointRows } from '../protocol/visible-point-rows';
import { api, type AgcGroupInfo, type AvcGroupInfo } from '../../adapters';
import { getModuleOpsConnectionChange } from '../../utils/module-ops-connection';
import { createControlWindowRead } from './control-window-read';
import type { ControlViewKey } from './control-view';

const empty: never[] = [];

/** 每一行可以包含多个输入、输出点。按成员行预取，避免把点数当成屏幕行数。 */
export function useMemberWindow<T>(members: T[] | undefined, active: boolean) {
  const rows = useMemo(() => {
    const result = createVisiblePointRows();
    result.setOrder(active && members ? members.map((_, index) => String(index)) : []);
    return result;
  }, [active, members]);
  const snapshot = useSyncExternalStore(rows.subscribe, rows.getSnapshot, rows.getSnapshot);
  const windowMembers = useMemo(() => {
    if (!active || !members) return empty;
    if (members.length <= 8) return members;
    return snapshot.tags.map(index => members[Number(index)]).filter(Boolean);
  }, [active, members, snapshot.tags]);
  return { windowMembers, observeMember: members && members.length > 8 ? rows.observeTag : undefined };
}

/** 同一控制组内仅切换成员窗口时复用游标；换设备、控制组或视图时重新取快照。 */
export function useControlWindowRead(
  device: ReturnType<typeof getModuleOpsConnectionChange>,
  group: AgcGroupInfo | AvcGroupInfo | null,
  view: ControlViewKey,
) {
  return useMemo(() => createControlWindowRead(api.dcReadVisiblePoints, id =>
    !device.pending && device === getModuleOpsConnectionChange() && group?.conn_id === id
    && !group.summary_only && view !== 'logs'), [device, group, view]);
}
