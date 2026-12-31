import { useMemo, useState } from 'react';
import { Button, Popconfirm, Select, Typography } from 'antd';
import type { Iec104Point } from '../../adapters';
import { pointKind, stationEchoScope, type StationEchoScope, type StationMatch, type stationCatalog } from './station-route-match';

interface Props {
  match: StationMatch;
  groups: ReturnType<typeof stationCatalog>['groups'];
  starts: number[];
  widths: number[];
  offsets: number[];
  byIoa: Map<number, Iec104Point>;
  busy: boolean;
  disabled: boolean;
  onMatch: (scope: StationEchoScope) => void;
}

export default function StationAgcEchoPicker({ match, groups, starts, widths, offsets, byIoa, busy, disabled, onMatch }: Props) {
  const [groupIndex, setGroupIndex] = useState(-1);
  const [offset, setOffset] = useState<number>();
  const group = groups[groupIndex];
  const positions = group ? group.positions : groups.flatMap(item => item.positions).sort((a, b) => a - b);
  const options = offsets.flatMap(value => {
    for (const i of positions) {
      if (value >= widths[i]) continue;
      const sample = byIoa.get(starts[i] + value);
      if (sample && pointKind(sample) === 2) {
        return [{ value, label: '第 ' + (value + 1) + ' 点 · ' + sample.tag + '（IOA ' + sample.ioa + '）' }];
      }
    }
    return [];
  });
  const sample = options.find(item => item.value === offset);
  const chosen = sample?.value;
  const scope = useMemo(() => chosen === undefined ? undefined : stationEchoScope(match, chosen, group?.key),
    [match, chosen, group?.key]);
  const count = scope?.devices.length ?? 0;
  const run = () => { if (!busy && !disabled && scope && count) onMatch(scope); };
  const button = <Button size="small" loading={busy} disabled={disabled || !count}
    onClick={scope?.conflicts ? undefined : run}>
    批量匹配{count ? ' ' + count + ' 台' : ''}
  </Button>;
  return <div className="iec104-match-cell">
    <div className="iec104-match-tools">
      <Typography.Text strong>AGC 单机命令回显</Typography.Text>
      <label>范围
        <Select<number> size="small" value={groupIndex} aria-label="回显应用范围" style={{ width: 210 }}
          options={[{ value: -1, label: '全部分组（' + groups.length + ' 组）' },
            ...groups.map((item, value) => ({ value, label: item.title + '（' + item.positions.length + ' 台）' }))]}
          onChange={setGroupIndex} />
      </label>
      <label>组内位置
        <Select<number> size="small" style={{ width: 290 }} allowClear showSearch={{ optionFilterProp: 'label' }}
          aria-label="回显在每台设备中的遥测位置" placeholder="选择每台的返回值位置" options={options}
          value={chosen} onChange={setOffset} />
      </label>
      {scope?.conflicts ? <Popconfirm title={'调整 ' + scope.conflicts + ' 个分组的来源选择？'}
        description={'将回显放到第 ' + (scope.offset + 1) + ' 点，替换该位置的匹配选择，移除同组原回显选择。已保存的路由保持不变。'}
        okText="继续匹配" cancelText="保留" onConfirm={run}>{button}</Popconfirm> : button}
      {scope && count < positions.length && <Typography.Text type="secondary">
        {positions.length - count} 台不占该位置
      </Typography.Text>}
    </div>
    {sample && <Typography.Text>目标样例 · {sample.label}</Typography.Text>}
    <Typography.Text type="secondary">按已有写入路由匹配 AGC 成员，仅处理勾选的遥测点。回显表示已发布命令，设备执行结果请看反馈。</Typography.Text>
  </div>;
}
