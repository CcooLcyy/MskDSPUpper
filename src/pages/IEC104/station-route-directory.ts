import { api } from '../../adapters';
import { captureModbusTarget, loadRouteOriginDevices, type RouteOriginDevice } from '../../features/modbus-templates/route-origin';
import { collectDataCenterPages, queryConnectionPage, queryPointPage, queryRoutePage } from '../../services/data-center-pages';
import { loadAgcEchoDirectory } from './agc-echo-directory';
import type { RouteEdit, RouteTarget } from './point-route-service';
import { canChooseRouteSource } from './route-source-readings';
import { checkMatchedSources, type StationMatch } from './station-route-match';

export async function readStationDirectory(target: RouteTarget, current: () => boolean) {
  const items = await collectDataCenterPages((offset, limit) =>
    queryConnectionPage({ offset, limit, hideInternal: true }), current);
  const devices = items.filter(item => (item.module_name === 'ModbusRTU' || item.module_name === 'ModbusTCP')
    && canChooseRouteSource(item, target));
  if (new Set(devices.map(d => d.conn_id)).size !== devices.length ||
    new Set(devices.map(d => JSON.stringify([d.module_name, d.conn_name]))).size !== devices.length) {
    throw Error('设备目录中存在重复的连接标识，请刷新后重试');
  }
  return devices;
}

export function readAgcEchoDirectory(devices: readonly RouteOriginDevice[], current: () => boolean) {
  const target = captureModbusTarget();
  return loadAgcEchoDirectory(devices, () => target() && current(), api, { queryConnectionPage, queryPointPage, queryRoutePage });
}

export async function verifyMatchSources(match: StationMatch, changes: RouteEdit[], current: () => boolean) {
  // 以保存前的实际读取点表核对生成草稿时的分组和来源。
  const latest = await loadRouteOriginDevices(match.devices.map(device => device.connection), current);
  if (!current()) throw Error('当前设备已切换，请重新核对来源');
  const echoes = changes.some(edit => edit.after[0]?.module_name === 'AGC')
    ? await readAgcEchoDirectory(latest, current) : undefined;
  if (!current()) throw Error('当前设备已切换，请重新核对来源');
  checkMatchedSources(match, changes, latest, echoes);
}
