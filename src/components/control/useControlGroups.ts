import { useMemo, useSyncExternalStore } from 'react';
import type { AgcGroupInfo, AvcGroupInfo } from '../../adapters';
import { useAppMode } from '../../offline/app-mode-context';
import { getWorkspaceDraftIdentity, subscribeWorkspace } from '../../offline/workspace/store';
import { getModuleOpsConnectionChange, subscribeModuleOpsConnectionChange } from '../../utils/module-ops-connection';
import { controlGroupView, controlTargetCheck, createControlGroupReader } from './control-group-read';

export default function useControlGroups<T extends AgcGroupInfo | AvcGroupInfo>(
  moduleName: 'AGC' | 'AVC',
  read: () => Promise<T[]>,
  message: { error: (text: string) => unknown },
  readDetail: (name: string) => Promise<T>,
) {
  const { mode } = useAppMode();
  const connectionTarget = useSyncExternalStore(subscribeModuleOpsConnectionChange, getModuleOpsConnectionChange);
  const workspace = useSyncExternalStore(subscribeWorkspace, getWorkspaceDraftIdentity);
  const reader = useMemo(() => createControlGroupReader(
    read,
    controlTargetCheck(mode, connectionTarget, workspace, getWorkspaceDraftIdentity),
    error => {
      console.error(`${moduleName} 控制组读取失败`, error);
      message.error(`${moduleName === 'AGC' ? '刷新控制组失败' : '刷新 AVC 控制组失败'}: ${error}`);
    },
    readDetail,
  ), [connectionTarget, message, mode, moduleName, read, readDetail, workspace]);
  const snapshot = useSyncExternalStore(reader.subscribe, reader.getSnapshot);
  const view = controlGroupView(snapshot);
  return {
    ...reader, ...snapshot, view, connectionTarget,
    groupRevision: snapshot.groups.length > 0 && view.ready ? connectionTarget.revision : null,
    readStatus: {
      label: `${moduleName} 控制组`, loading: snapshot.loading, error: snapshot.error,
      compact: view.stale, stale: view.stale, onRetry: () => void reader.refreshGroups(),
    },
  };
}
