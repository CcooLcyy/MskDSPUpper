import { useMemo, useState } from 'react';
import { Alert, Button, Checkbox, InputNumber, Pagination, Popconfirm, Select, Table, Typography, type TableColumnsType } from 'antd';
import type { Iec104Point } from '../../adapters';
import { MAX_IOA } from './ioa-category';
import type { PointRouteIndex } from './route-workspace';
import {
  AGC_ECHO_FIELD, emptySection, pointKind, referenceFields, sectionOffsets, sectionTitle, stationCatalog, stationRanges,
  type MatchSection, type SectionKind, type StationEchoScope, type StationMatch,
} from './station-route-match';
import StationAgcEchoPicker from './StationAgcEchoPicker';

const groupsPerPage = 6;

interface Props {
  kind: SectionKind;
  match: StationMatch;
  points: Iec104Point[];
  targets: Iec104Point[];
  index: PointRouteIndex;
  onChange: (section: MatchSection) => void;
  echoBusy: boolean;
  echoDisabled: boolean;
  onEcho: (scope: StationEchoScope) => void;
}

export default function StationSectionEditor({ kind, match, points, targets, index, onChange, echoBusy, echoDisabled, onEcho }: Props) {
  const section = match.sections[kind];
  const { devices, manual } = match;
  const catalog = useMemo(() => stationCatalog({ devices, manual }), [devices, manual]);
  const { starts, defaults, widths, error } = stationRanges(match, kind);
  const [sample, setSample] = useState<number>();
  const [hint, setHint] = useState('');
  const [groupPage, setGroupPage] = useState(1);
  const visibleGroups = catalog.groups.slice((groupPage - 1) * groupsPerPage, groupPage * groupsPerPage);
  const name = sectionTitle(kind);
  const byIoa = useMemo(() => new Map(points.map(p => [p.ioa, p])), [points]);
  const selected = useMemo(() => new Set(targets.map(p => p.tag)), [targets]);
  const choices = useMemo(() => points.filter(p => pointKind(p) === kind).sort((a, b) => a.ioa - b.ioa)
    .map(p => ({ value: p.ioa, label: p.ioa + ' · ' + p.tag + (selected.has(p.tag) ? '' : '（未勾选）') })),
  [points, selected, kind]);
  const offsets = useMemo(() => sectionOffsets(match, kind, points), [match, kind, points]);
  const update = (changes: Partial<MatchSection>) => {
    setHint('');
    onChange({ ...section, ...changes });
  };
  const setFields = (groupKey: string, values: Map<number, string>) => {
    const fields = new Map(section.fields);
    if (values.size) fields.set(groupKey, values);
    else fields.delete(groupKey);
    update({ fields });
  };
  const fillFromReference = () => {
    if (sample === undefined) return;
    const group = catalog.slots[sample]?.group;
    if (!group) return;
    setGroupPage(Math.floor(catalog.groups.indexOf(group) / groupsPerPage) + 1);
    const fields = new Map(section.fields.get(group.key));
    const before = fields.size;
    for (const [offset, value] of referenceFields(match, kind, sample, points, index)) {
      if (!fields.has(offset)) fields.set(offset, value);
    }
    if (fields.size > before) setFields(group.key, fields);
    setHint(fields.size === before ? '该设备没有可补入的单来源路由，已有选择保持不变。'
      : group.title + ' 已引用 ' + (fields.size - before) + ' 个来源，请核对下表。');
  };

  if (!choices.some(item => selected.has(byIoa.get(item.value)!.tag))) {
    return <Alert type="info" showIcon title={'本次没有勾选' + name + '点，请在其他分区配置。'} />;
  }
  type Position = { offset: number };
  const columns: TableColumnsType<Position> = [
    { title: '组内位置', key: 'offset', width: 92, fixed: 'left', render: (_, { offset }) => '第 ' + (offset + 1) + ' 点' },
    ...visibleGroups.map((group): TableColumnsType<Position>[number] => {
      const pos = group.positions[0];
      const label = group.title + '（' + group.positions.length + ' 台）';
      return {
        key: devices[pos].connection.conn_id, width: 268,
        title: <div className="iec104-match-cell">
          <span>{label}</span>
          <Typography.Text type="secondary">样例 · 第 {pos + 1} 台 {devices[pos].connection.conn_name}</Typography.Text>
        </div>,
        render: (_, { offset }: Position) => {
          const ioa = starts[pos] + offset;
          const p = byIoa.get(ioa);
          const fields = section.fields.get(group.key);
          const value = fields?.get(offset);
          if (offset >= widths[pos]) {
            if (!value) return <Typography.Text type="secondary">本组不占此地址</Typography.Text>;
            return <div className="iec104-match-cell">
              <Typography.Text type="danger">已超出本组地址范围</Typography.Text>
              <Button size="small" onClick={() => {
                const remaining = new Map(fields);
                remaining.delete(offset);
                setFields(group.key, remaining);
              }}>清除本项</Button>
            </div>;
          }
          const echo = value === AGC_ECHO_FIELD;
          const missing = value ? group.positions.filter(i => echo
            ? !match.agcEcho?.get(devices[i].connection.conn_id)?.source : !catalog.slots[i].sources.has(value)).length : 0;
          const options = echo ? [{
            value: AGC_ECHO_FIELD, label: 'AGC 单机命令回显 · 可用 ' + (group.positions.length - missing) + '/' + group.positions.length + ' 台',
          }, ...group.options] : group.options;
          return <div className="iec104-match-cell">
            <span>IOA {ioa} · {p && pointKind(p) === kind ? p.tag : '样例无对应点'}
              {p?.fixed_value_enabled ? '（固定上报）' : p && !selected.has(p.tag) ? '（未勾选）' : ''}</span>
            <Select<string> size="small" style={{ width: '100%' }} allowClear value={value}
              showSearch={{ optionFilterProp: 'label' }} options={options} placeholder="选择来源点，留空跳过"
              aria-label={label + ' 第 ' + (offset + 1) + ' 点的路由来源'}
              onChange={next => {
                const nextFields = new Map(fields);
                if (next) nextFields.set(offset, next);
                else nextFields.delete(offset);
                setFields(group.key, nextFields);
              }} />
            {!!missing && <Typography.Text type="warning">{missing} 台缺少该来源，预览中将标为跳过</Typography.Text>}
          </div>;
        },
      };
    }),
  ];
  const ready = section.first !== undefined && section.stride !== undefined;
  return <div className="iec104-match-stack">
    <div className="iec104-match-tools">
      <label>{name}起始 IOA
        <InputNumber<number> min={1} max={MAX_IOA} precision={0} size="small" style={{ width: 116 }}
          value={section.first ?? null} placeholder="含预留地址" aria-label={name + '起始 IOA'}
          onChange={value => update({ first: value ?? undefined })} />
      </label>
      <Select<number> showSearch={{ optionFilterProp: 'label' }} size="small" style={{ width: 228 }}
        placeholder="从点表选择起点" options={choices} value={undefined} aria-label={'从点表选择' + name + '起点'}
        onChange={first => update({ first })} />
      <label>默认每台 IOA 数
        <InputNumber<number> min={1} max={MAX_IOA} precision={0} size="small" value={section.stride ?? null}
          aria-label={name + '每台占用 IOA 数'} placeholder="含空位"
          onChange={value => update({ stride: value ?? undefined })} />
      </label>
      <Checkbox checked={section.replace} onChange={e => update({ replace: e.target.checked })}>替换已有单来源</Checkbox>
      <Popconfirm title={'清空本次' + name + '匹配？'} description="将清除本区的地址设置和来源选择，其他分区保持原样。"
        okText="清空本区" cancelText="保留" onConfirm={() => { onChange(emptySection()); setHint(''); setSample(undefined); }}>
        <Button type="text" size="small">清空本区匹配</Button>
      </Popconfirm>
    </div>
    <Typography.Text type="secondary">
      每列配置一组设备，每行对应一台设备中的一个位置。空地址、固定上报和未勾选的点都占原位置。多来源和逐点修改始终保留。
    </Typography.Text>
    {section.first && !byIoa.has(section.first) && <Typography.Text type="warning">
      起始 IOA {section.first} 在点表中为空，保留该位置。
    </Typography.Text>}
    {catalog.groups.length > 0 && <details className="iec104-match-overrides">
      <summary>按分组调整每台 IOA 数（{section.widths.size} 组已调整）</summary>
      <div className="iec104-match-tools">
        {catalog.groups.map(group => <label key={devices[group.positions[0]].connection.conn_id}>{group.title}
          <InputNumber<number> min={1} max={MAX_IOA} precision={0} size="small" style={{ width: 112 }}
            aria-label={group.title + ' 每台' + name + '占用 IOA 数'} value={section.widths.get(group.key) ?? null}
            placeholder={section.stride ? '默认 ' + section.stride : '沿用默认'}
            onChange={value => {
              const next = new Map(section.widths);
              if (value === null) next.delete(group.key);
              else next.set(group.key, value);
              update({ widths: next });
            }} />
        </label>)}
      </div>
      <Typography.Text type="secondary">后续设备的默认起点会按各组占用数重新计算。单独指定的起点保持原值。</Typography.Text>
    </details>}
    {ready && <details className="iec104-match-overrides">
      <summary>查看各台起点或单独调整（{section.starts.size} 台已调整）</summary>
      <Table size="small" dataSource={devices.map((device, i) => ({ ...device, i }))} rowKey={row => row.connection.conn_id}
        pagination={{ defaultPageSize: 10, showQuickJumper: true }} scroll={{ x: 612, y: '26dvh' }}
        columns={[
          { title: '次序', width: 64, render: (_, row) => row.i + 1 },
          { title: '设备', render: (_, row) => row.connection.conn_name },
          { title: '起始 IOA', width: 170, render: (_, row) =>
            <InputNumber<number> min={1} max={MAX_IOA} precision={0} size="small" style={{ width: 140 }}
              aria-label={row.connection.conn_name + ' 的' + name + '起始 IOA'}
              placeholder={String(defaults[row.i])} value={section.starts.get(row.i) ?? null}
              onChange={v => {
                const next = new Map(section.starts);
                if (v === null) next.delete(row.i);
                else next.set(row.i, v);
                update({ starts: next });
              }} /> },
          { title: '点表首项', render: (_, row) => {
            const ioa = section.starts.get(row.i) ?? defaults[row.i];
            return byIoa.get(ioa)?.tag ?? '地址为空';
          } },
        ]} />
      <Button size="small" disabled={!section.starts.size} onClick={() => update({ starts: new Map() })}>恢复本区默认起点</Button>
    </details>}
    {ready && error && <Alert type="error" showIcon title={error} />}
    {!error && <>
      <div className="iec104-match-tools">
        <Select<number> size="small" style={{ width: 264 }} allowClear placeholder="可选，引用已配好的设备"
          aria-label="选择参考设备" showSearch={{ optionFilterProp: 'label' }} value={sample} onChange={value => {
            setSample(value); setHint('');
          }} options={devices.flatMap(({ connection: c }, i) =>
            catalog.slots[i].group ? [{ value: i, label: (i + 1) + ' · ' + c.conn_name + ' / ' + catalog.slots[i].group!.title }] : [])} />
        <Button size="small" disabled={sample === undefined} onClick={fillFromReference}>引用已有来源</Button>
        <Typography.Text type="secondary">仅补入该设备所在组的空白字段</Typography.Text>
      </div>
      {hint && <Typography.Text role="status">{hint}</Typography.Text>}
      {kind === 2 && !!catalog.groups.length && <StationAgcEchoPicker match={match} groups={catalog.groups}
        starts={starts} widths={widths} offsets={offsets} byIoa={byIoa} busy={echoBusy} disabled={echoDisabled}
        onMatch={scope => { setHint(''); onEcho(scope); }} />}
      {catalog.groups.length > groupsPerPage && <Pagination size="small" showSizeChanger={false}
        current={groupPage} pageSize={groupsPerPage} onChange={setGroupPage} total={catalog.groups.length}
        showTotal={(total, [first, last]) => '显示分组 ' + first + '–' + last + ' / ' + total + '，预览包含所有分组'} />}
      <Table<Position> size="small" dataSource={offsets.map(offset => ({ offset }))} rowKey="offset" columns={columns}
        pagination={{ defaultPageSize: 12, hideOnSinglePage: true }} scroll={{ x: 92 + visibleGroups.length * 268, y: '34dvh' }}
        locale={{ emptyText: '当前范围没有对应点，请检查起始点和每台占用的 IOA 数' }} />
    </>}
  </div>;
}
