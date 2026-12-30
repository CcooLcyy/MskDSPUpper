import { Button, Tag, Tooltip, Typography } from 'antd';
import type { DcRoute, DcSourcePointUpdate, Iec104Point } from '../../adapters';
import RealtimeCell from '../../components/protocol/RealtimeCell';
import {
  formatProtocolRealtimeTimestamp, formatProtocolRealtimeValue, renderProtocolRealtimeQuality, type RealtimeCells,
} from '../../components/protocol/protocol-realtime';
import { canChangeSource, isRoutablePoint, type RouteTarget } from './point-routes';
import { sourceLabel, type RouteRowDraft, type SourceChoice } from './route-workspace';
import RouteSourcePicker from './RouteSourcePicker';
import { resolveIec104RuntimeDisplay, resolveIec104SlaveReportPreview } from './simulation-realtime';

const { Text } = Typography;

export function PointRouteState({ point, routes, row, failed, conflict }: {
  point: Iec104Point; routes?: DcRoute[]; row?: RouteRowDraft; failed: boolean; conflict?: string;
}) {
  if (point.fixed_value_enabled) return <Tag color="magenta">固定上报</Tag>;
  if (!isRoutablePoint(point)) return <Text type="secondary">不适用</Text>;
  if (!routes) return <Text type="secondary">{failed ? '待核对' : '读取中…'}</Text>;
  if (conflict) return <Text type="danger">{conflict}</Text>;
  if (row) {
    if (row.after.some(item => !('tag' in item))) return <Tag color={routes.length ? 'warning' : 'default'}>待选标签</Tag>;
    if (!row.after.length) return <Tag color="error">待移除</Tag>;
    return <Tag color="processing">{row.before.length ? '待修改' : '待新增'}</Tag>;
  }
  if (routes.length > 1) return <Tag color="warning">{routes.length} 个来源</Tag>;
  return routes.length ? <Text>已配置</Text> : <Text type="warning">未配置</Text>;
}

export function PointRouteSource({ point, routes, disabled, onView, canEdit }: {
  point: Iec104Point; routes?: DcRoute[]; disabled: boolean; canEdit: boolean;
  onView: (point: Iec104Point, routes: DcRoute[]) => void;
}) {
  if (!routes || (!routes.length && (!canEdit || !isRoutablePoint(point)))) return <Text type="secondary">—</Text>;
  const first = routes[0]?.src;
  const edit = canEdit && isRoutablePoint(point);
  const name = first ? sourceLabel(first) : '选择来源';
  return <Tooltip title={name} trigger={['hover', 'focus']}>
    <Button type="link" size="small" className="iec104-route-link" disabled={disabled}
      aria-label={(edit ? '编辑' : '查看') + '「' + point.tag + '」的路由来源，' + name} onClick={() => onView(point, routes)}>
      <span>{routes.length > 1 ? (edit ? '编辑 ' : '查看 ') + routes.length + ' 个来源'
        : first ? first.conn_name + ' / ' + first.tag : '选择来源'}</span>
    </Button>
  </Tooltip>;
}

export function EditableRouteSource({ point, routes, row, target, disabled, realtime, unassigned, onView, onChange,
  onUndo, excluded, onAllowMatch }: {
  point: Iec104Point; routes: DcRoute[]; row?: RouteRowDraft; target: RouteTarget; disabled: boolean;
  realtime: boolean; unassigned: number; onView: (point: Iec104Point, routes: DcRoute[]) => void;
  onChange: (tag: string, source: SourceChoice | undefined, fillEmpty?: boolean) => void;
  onUndo: (tag: string) => void;
  excluded?: boolean; onAllowMatch: (tag: string) => void;
}) {
  const before = row?.before ?? routes;
  const choices = row?.after ?? routes.map(route => route.src);
  const inline = choices.length <= 1 && before.length <= 1 && (!before.length || canChangeSource(before[0]))
    && (!row || choices.length > 0);
  return <div className="iec104-route-cell">
    {row && before.length > 0 && <Text type="secondary">原来源 {before.map(route => sourceLabel(route.src)).join('、')}</Text>}
    {inline ? <RouteSourcePicker label={point.tag + '，IOA ' + point.ioa + '，'} target={target}
      value={choices[0]} disabled={disabled} realtime={realtime} unassigned={unassigned}
      onChange={(value, fill) => onChange(point.tag, value, fill)} />
      : choices.length ? choices.map((v, i) => 'tag' in v && <Text key={i}>{sourceLabel(v)}</Text>)
      : <Text type="danger">将移除全部来源</Text>}
    <div className="iec104-route-row-actions">
      <Button type="link" size="small" onClick={() => onView(point, routes)} disabled={disabled}>
        {choices.length > 1 ? '编辑 ' + choices.length + ' 个来源' : '管理来源'}
      </Button>
      {row && <Button type="text" size="small" disabled={disabled} onClick={() => onUndo(point.tag)}>撤销此项</Button>}
      {excluded && <Button type="text" size="small" disabled={disabled}
        onClick={() => onAllowMatch(point.tag)}>允许下次匹配</Button>}
    </div>
  </div>;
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
