import { Button, Tag, Tooltip, Typography } from 'antd';
import type { DcRoute, DcSourcePointUpdate, Iec104Point } from '../../adapters';
import RealtimeCell from '../../components/protocol/RealtimeCell';
import {
  formatProtocolRealtimeTimestamp, formatProtocolRealtimeValue, renderProtocolRealtimeQuality, type RealtimeCells,
} from '../../components/protocol/protocol-realtime';
import { isRoutablePoint } from './point-routes';
import type { SourceChoice } from './route-workspace';
import { resolveIec104RuntimeDisplay, resolveIec104SlaveReportPreview } from './simulation-realtime';

const { Text } = Typography;

export function PointRouteState({ point, routes, pending, failed }: {
  point: Iec104Point; routes?: DcRoute[]; pending?: SourceChoice; failed: boolean;
}) {
  if (point.fixed_value_enabled) return <Tag color="magenta">固定上报</Tag>;
  if (!isRoutablePoint(point)) return <Text type="secondary">不适用</Text>;
  if (!routes) return <Text type="secondary">{failed ? '待核对' : '读取中…'}</Text>;
  if (routes.length > 1) return <Tag color="warning">{routes.length} 个来源</Tag>;
  if (pending && !('tag' in pending)) return <Tag color="processing">待选标签</Tag>;
  if (pending) return <Tag color="processing">{routes.length ? '待更换' : '待创建'}</Tag>;
  return routes.length ? <Text>已配置</Text> : <Text type="warning">未配置</Text>;
}

export function PointRouteSource({ point, routes, disabled, onView }: {
  point: Iec104Point; routes?: DcRoute[]; disabled: boolean; onView: (point: Iec104Point) => void;
}) {
  if (!routes?.length) return <Text type="secondary">—</Text>;
  const first = routes[0].src;
  const name = [first.module_name, first.conn_name, first.tag].join(' / ');
  return <Tooltip title={name} trigger={['hover', 'focus']}>
    <Button type="link" size="small" className="iec104-route-link" disabled={disabled}
      aria-label={'查看「' + point.tag + '」的路由来源，' + name} onClick={() => onView(point)}>
      <span>{routes.length > 1 ? '查看全部 ' + routes.length + ' 个来源' : first.conn_name + ' / ' + first.tag}</span>
    </Button>
  </Tooltip>;
}

export interface PreviewContext {
  cells: RealtimeCells;
  simulation: Map<string, DcSourcePointUpdate>;
  available: boolean;
  offline: boolean;
  loading: boolean;
  failed: boolean;
  /** null 表示尚未读取，undefined 表示已确认完整快照。 */
  checkedSimulationTags: ReadonlySet<string> | null | undefined;
  simulationFailed: boolean;
}

function ReadingQuality({ update }: { update?: DcSourcePointUpdate | null }) {
  return <>
    {renderProtocolRealtimeQuality(update?.quality)}
    {!!update?.quality_flags && <Text type="warning">品质标志 0x{update.quality_flags.toString(16).toUpperCase()}</Text>}
  </>;
}

function ReadingTime({ time }: { time?: number }) {
  if (!time || time <= 0) return <Text type="secondary">时间未知</Text>;
  const date = new Date(time);
  const today = date.toDateString() === new Date().toDateString();
  return <Text type="secondary" title={date.toLocaleString('zh-CN')}>
    {!today && date.toLocaleDateString('zh-CN') + ' '}{formatProtocolRealtimeTimestamp(time)}
  </Text>;
}

/** 值、源值时间和品质分别订阅。与运行视图共用固定值、模拟值及报文换算规则。 */
export function PointReportPreview({ point, context }: { point: Iec104Point; context: PreviewContext }) {
  const { cells, simulation, available, offline, loading, failed, checkedSimulationTags, simulationFailed } = context;
  const fixed = !!point.fixed_value_enabled;
  if (!fixed && !isRoutablePoint(point)) return <Text type="secondary">—</Text>;
  if (!fixed && !available) return <Text type="secondary">{offline ? '— 离线' : '连接待确认'}</Text>;
  if (!fixed && simulationFailed) return <Text type="warning">模拟状态待核对</Text>;
  const tag = point.tag;
  if (!fixed && checkedSimulationTags !== undefined && !checkedSimulationTags?.has(tag)) {
    return <Text type="secondary">正在核对模拟值…</Text>;
  }
  return <RealtimeCell cells={cells} tag={tag} field="value">{update => {
    const display = resolveIec104RuntimeDisplay(tag, simulation, update, fixed);
    if (!fixed && !display.update) {
      return <Text type="secondary">{failed ? '— 读取失败' : loading ? '读取中…' : '— 暂无值'}</Text>;
    }
    const preview = resolveIec104SlaveReportPreview(point, display);
    return <div className="iec104-route-value">
      <div>{fixed && <Tag color="magenta">固定</Tag>}{display.simulated && <Tag color="warning">模拟</Tag>}
        {failed && !fixed && !display.simulated && <Text type="warning">上次读取 </Text>}
        {preview ? <strong>{formatProtocolRealtimeValue(preview)}</strong>
          : !fixed && display.update?.value == null ? <Text type="secondary">— 暂无值</Text> : <Text type="warning">无法换算</Text>}
      </div>
      {(!fixed || update) && <div className="iec104-route-meta">
        {display.simulated
          ? <><ReadingQuality update={display.update} /><ReadingTime time={display.update?.ts_ms} /></>
          : <>
              <RealtimeCell cells={cells} tag={tag} field="quality">{item => <ReadingQuality update={item} />}</RealtimeCell>
              <RealtimeCell cells={cells} tag={tag} field="timestamp">{item => <ReadingTime time={item?.ts_ms} />}</RealtimeCell>
            </>}
      </div>}
    </div>;
  }}</RealtimeCell>;
}
