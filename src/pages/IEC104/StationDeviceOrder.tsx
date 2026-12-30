import { useMemo, useState, type Key } from 'react';
import { AutoComplete, Button, Input, Select, Table, Typography } from 'antd';
import {
  stationCatalog, stationRanges, type SectionKind, type StationMatch,
} from './station-route-match';

interface Props {
  match: StationMatch;
  onChange: (match: StationMatch) => void;
  onPick: () => void;
}

export default function StationDeviceOrder({ match, onChange, onPick }: Props) {
  const { devices, manual } = match;
  const catalog = useMemo(() => stationCatalog({ devices, manual }), [devices, manual]);
  const [checked, setChecked] = useState<Key[]>([]);
  const [groupName, setGroupName] = useState('');
  const [search, setSearch] = useState('');
  const [onlyMissing, setOnlyMissing] = useState(false);
  const ranges = { 1: stationRanges(match, 1), 2: stationRanges(match, 2) };
  const options = devices.map(({ connection: c }, i) => ({
    label: (i + 1) + ' · ' + c.module_name + ' / ' + c.conn_name, value: i,
  }));
  const move = (a: number, b: number) => {
    if (a === b) return;
    const next = [...devices];
    [next[a], next[b]] = [next[b], next[a]];
    onChange({ ...match, devices: next });
  };
  const assign = (name?: string) => {
    const next = new Map(manual);
    for (const id of checked) {
      if (name) next.set(Number(id), name);
      else next.delete(Number(id));
    }
    setChecked([]);
    setGroupName('');
    onChange({ ...match, manual: next });
  };
  const rows = devices.map((device, i) => ({ ...device, i, group: catalog.slots[i].group }))
    .filter(row => (!onlyMissing || !row.group) &&
      [row.connection.conn_name, row.connection.module_name, row.group?.title].some(
        value => value?.toLowerCase().includes(search.trim().toLowerCase())));
  const hidden = checked.length - rows.filter(r => checked.includes(r.connection.conn_id)).length;
  const range = (pos: number, kind: SectionKind) => {
    const start = ranges[kind].starts[pos];
    return start ? start + ' – ' + (start + ranges[kind].widths[pos] - 1) : '—';
  };
  const missing = catalog.slots.filter(d => !d.group).length;
  return <div className="iec104-match-stack">
    <div className="iec104-match-tools">
      <Typography.Text strong>设备顺序 · {devices.length} 台 · {catalog.groups.length} 组</Typography.Text>
      <Button size="small" onClick={onPick}>重选或重新读取设备</Button>
      <Input allowClear size="small" aria-label="筛选分组和设备" style={{ width: 210 }}
        placeholder="搜索连接或分组" value={search} onChange={e => setSearch(e.target.value)} />
      <Button size="small" type={onlyMissing ? 'dashed' : 'default'} aria-pressed={onlyMissing}
        onClick={() => setOnlyMissing(!onlyMissing)}>{onlyMissing ? '显示全部' : '仅看未分组（' + missing + '）'}</Button>
      <Typography.Text type="secondary">当前 {rows.length} 台</Typography.Text>
    </div>
    <div className="iec104-match-tools">
      <Typography.Text>已勾选 {checked.length} 台{hidden > 0 && '（筛选外 ' + hidden + ' 台）'}</Typography.Text>
      <Button size="small" disabled={!rows.length || rows.length === checked.length - hidden}
        onClick={() => setChecked([...new Set([...checked, ...rows.map(r => r.connection.conn_id)])])}>
        勾选全部筛选结果（{rows.length} 台）
      </Button>
      <AutoComplete size="small" style={{ width: 210 }} value={groupName} onChange={setGroupName}
        aria-label="手动分组名" placeholder="输入或选择手动分组名"
        options={[...new Set(manual.values())].map(value => ({ value }))} />
      <Button size="small" disabled={!checked.length || !groupName.trim()} onClick={() => assign(groupName.trim())}>手动分组</Button>
      <Button size="small" disabled={!checked.some(id => manual.has(Number(id)))} onClick={() => assign()}>恢复自动分组</Button>
      <Button size="small" disabled={!checked.length} type="link" onClick={() => setChecked([])}>取消勾选</Button>
    </div>
    <Table size="small" rowKey={row => row.connection.conn_id} dataSource={rows}
      pagination={{ defaultPageSize: 20, showSizeChanger: true, showQuickJumper: true }}
      scroll={{ x: 890, y: '34dvh' }} locale={{ emptyText: '没有符合条件的设备' }}
      rowSelection={{ selectedRowKeys: checked, preserveSelectedRowKeys: true, onChange: setChecked,
        getTitleCheckboxProps: () => ({ 'aria-label': '勾选当前页设备', title: '仅勾选当前页' }) }}
      columns={[
        { title: '次序', width: 64, render: (_, row) => row.i + 1 },
        { title: '采集设备 · 选择后互换位置', width: 280, render: (_, { connection: c, i }) =>
          <div className="iec104-match-cell">
            <Select<number> size="small" style={{ width: '100%' }} value={i} options={options}
              aria-label={'第 ' + (i + 1) + ' 台采集设备'} showSearch={{ optionFilterProp: 'label' }}
              onChange={other => move(i, other)} />
            <Typography.Text type="secondary">{c.module_name} / {c.conn_name} · ID {c.conn_id}</Typography.Text>
          </div> },
        { title: '按实际读取点分组', render: (_, row) => <div className="iec104-match-cell">
          <Typography.Text type={!row.group ? 'warning' : undefined}>
            {row.group ? row.group.title + '（' + row.group.positions.length + ' 台）' : '未分组'}
          </Typography.Text>
          {row.warning && (!manual.has(row.connection.conn_id) || !row.points.length)
            && <Typography.Text type="secondary">{row.warning}</Typography.Text>}
        </div> },
        { title: '遥信 IOA', width: 144, render: (_, row) => range(row.i, 1) },
        { title: '遥测 IOA', width: 144, render: (_, row) => range(row.i, 2) },
      ]} />
    <Typography.Text type="secondary">
      自动分组核对全部读取点的标签、地址、类型和倍率等配置。遥信和遥测共用设备顺序，未分组的设备仍占原位置。手动组缺少指定标签时跳过。
    </Typography.Text>
  </div>;
}
