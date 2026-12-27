import { invoke } from '@tauri-apps/api/core';
import { api, resolveApiImplementation } from '../adapters';
import { api as desktopApi } from '../adapters/tauri';
import { getModuleOpsConnectionChange } from '../utils/module-ops-connection';
import { createDataCenterQueries, type DevicePage } from './data-center-queries';

export { collectDataCenterPages, createLegacyMonitor } from './data-center-queries';
export type { ConnectionQuery, RouteQuery, MonitorQuery, MonitorRow } from './data-center-queries';

function queries() {
  const target = getModuleOpsConnectionChange();
  const implementation = resolveApiImplementation();
  const current = () => !target.pending && target === getModuleOpsConnectionChange() && implementation === resolveApiImplementation();
  return createDataCenterQueries(api, async query => {
    if (!current()) throw new Error('设备连接已切换，请重新读取');
    if (implementation !== desktopApi) return null;
    const page = await invoke<DevicePage | null>('dc_query_page', { query });
    if (!current()) throw new Error('设备连接已切换，请重新读取');
    return page;
  }, current);
}

type Queries = ReturnType<typeof queries>;
export const queryModulePage: Queries['queryModulePage'] = query => queries().queryModulePage(query);
export const queryConnectionPage: Queries['queryConnectionPage'] = query => queries().queryConnectionPage(query);
export const queryTagPage: Queries['queryTagPage'] = query => queries().queryTagPage(query);
export const queryPointPage: Queries['queryPointPage'] = query => queries().queryPointPage(query);
export const queryRoutePage: Queries['queryRoutePage'] = query => queries().queryRoutePage(query);
export const queryMonitorPage: Queries['queryMonitorPage'] = query => queries().queryMonitorPage(query);
export const getRouteCount = () => queries().getRouteCount();
