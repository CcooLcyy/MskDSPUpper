import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { DcEndpoint } from '../../adapters';
import { queryPointPage } from '../../services/data-center-pages';
import { AGC_COMMUNICATION_STATE_TAG } from '../../utils/agc-member-bindings';
import { pointConnectionKey } from '../../utils/connection-point-options';
import { getModuleOpsConnectionChange, subscribeModuleOpsConnectionChange } from '../../utils/module-ops-connection';

/** 只核对量测连接的通信状态点。切换连接或刷新期间不复用上次判断。 */
export function useMeasurementStatus(enabled: boolean, measurements: DcEndpoint[]) {
  const first = measurements[0];
  const same = first && measurements.every(p => pointConnectionKey(p) === pointConnectionKey(first));
  const moduleName = enabled && same ? first.module_name : '';
  const connName = enabled && same ? first.conn_name : '';
  const device = useSyncExternalStore(subscribeModuleOpsConnectionChange, getModuleOpsConnectionChange);
  const request = useMemo(() => moduleName && connName && !device.pending
    ? { moduleName, connName, device } : undefined, [moduleName, connName, device]);
  const [result, setResult] = useState<{ request: typeof request; point?: DcEndpoint; error?: string }>();
  useEffect(() => {
    if (!request) return;
    let active = true;
    const current = () => active && request.device === getModuleOpsConnectionChange();
    void queryPointPage({
      moduleName: request.moduleName, connNames: [request.connName],
      endpointTags: [AGC_COMMUNICATION_STATE_TAG], offset: 0, limit: 1,
    }).then(({ items }) => {
      if (!current()) return;
      const [point] = items;
      if (point && (point.moduleName !== request.moduleName || point.connName !== request.connName
        || point.tag !== AGC_COMMUNICATION_STATE_TAG)) throw new Error('通信状态点与量测连接不匹配');
      setResult({ request, point: point && {
        module_name: point.moduleName, conn_name: point.connName, tag: point.tag, conn_id: point.connId,
      } });
    }).catch(error => {
      if (!current()) return;
      setResult({ request, error: '通信状态点读取失败，请刷新已有点位。' });
      console.warn('读取量测连接的通信状态点失败', error);
    });
    return () => { active = false; };
  }, [request]);
  const settled = request && result?.request === request ? result : undefined;
  return { loading: !!request && !settled, point: settled?.point, error: settled?.error };
}
