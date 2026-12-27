import type { DcConnectionInfo } from '../../adapters/types';
import type { ConnectionQuery, DataCenterPage } from '../../services/data-center-queries';

/** 旧端的整份目录还要用于外部选点。探测阶段按本组筛选会漏掉所有其他连接。 */
export async function readControlMappingDirectory(
  read: (query: ConnectionQuery) => Promise<DataCenterPage<DcConnectionInfo>>,
  current: () => boolean,
  moduleName: string, groupName: string, connId?: number,
): Promise<{ legacySnapshot?: DcConnectionInfo[]; connId?: number }> {
  if (!current()) throw new Error('控制组读取目标已切换');
  const probe = await read({ offset: 0, limit: 1 });
  if (!current()) throw new Error('控制组读取目标已切换');
  if (probe.legacySnapshot) return { legacySnapshot: probe.legacySnapshot };
  if (!connId && !groupName) return {};
  const matches = (row: DcConnectionInfo) => (!connId || row.conn_id === connId)
    && row.module_name === moduleName && row.conn_name === groupName;
  let owner = probe.items.find(matches);
  if (!owner) {
    const page = await read({
      offset: 0, limit: 1, moduleName, connNames: [groupName], connIds: connId ? [connId] : undefined,
    });
    if (!current()) throw new Error('控制组读取目标已切换');
    if (!page.legacySnapshot && page.total === 1) owner = page.items.find(matches);
  }
  if (!owner) throw new Error('控制组连接已发生变化，请刷新');
  return { connId: owner.conn_id };
}
