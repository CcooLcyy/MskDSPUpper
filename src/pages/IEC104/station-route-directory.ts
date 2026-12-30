import { loadRouteOriginDevices } from '../../features/modbus-templates/route-origin';
import { collectDataCenterPages, queryConnectionPage } from '../../services/data-center-pages';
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

export async function verifyMatchSources(match: StationMatch, changes: RouteEdit[], current: () => boolean) {
  // 首台的复制关系可能只记录在副本中，需要一并核对本次选中的同组设备。
  const latest = await loadRouteOriginDevices(match.devices.map(device => device.connection), current);
  if (!current()) throw Error('当前设备已切换，请重新核对来源');
  checkMatchedSources(match, changes, latest);
}
