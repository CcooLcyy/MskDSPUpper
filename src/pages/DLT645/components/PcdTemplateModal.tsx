import { usePointBodyHeight } from '../../../components/protocol/point-window';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Button, Empty, Input, Modal, Segmented, Space, Spin, Table, Tag, Typography } from 'antd';
import { invoke } from '@tauri-apps/api/core';
import type { Dlt645BlockItem, Dlt645Point } from '../../../adapters';
import type { PlatformTemplateRecord, PlatformTemplateSummary } from '../../../features/modbus-templates/catalog-core';
import { useProtocolLayout } from '../../../components/protocol/use-protocol-layout';
import '../../../features/modbus-templates/templates.css';
import { describeDlt645Bool } from '../dlt645-form-rules';
import {
  buildPcdPreview, parsePcdTemplate,
  type PcdPreviewRow, type PcdTemplate, type PcdTemplateContext, type PcdTemplateSelection,
} from '../pcd-template';

const { Text } = Typography;
const accessLabels = ['', '只读', '只写', '读写'];
const statusLabels = { add: '可添加', existing: '已存在', conflict: '冲突' };
const statusColors = { add: 'blue', existing: 'default', conflict: 'orange' };

function describePoint(point: Dlt645Point | Dlt645BlockItem, dataType: string, unit: string) {
  return [
    dataType, `${point.data_len} 字节`, accessLabels[point.access],
    `×${point.scale_decimal}${unit ? ` ${unit}` : ''}`,
    describeDlt645Bool(point),
    point.offset ? `偏移 ${point.offset_decimal}` : null,
    point.deadband ? `死区 ${point.deadband_decimal}` : null,
  ].filter(Boolean).join(' · ');
}

interface Props {
  connectionName: string;
  readOnly: boolean;
  applying: boolean;
  setApplying: (value: boolean) => void;
  onClose: () => void;
  onSaved: (result: { restart_error: string | null; target_changed: boolean }) => void;
}

export default function PcdTemplateModal({ connectionName, readOnly, applying, setApplying, onClose, onSaved }: Props) {
  const [summaries, setSummaries] = useState<PlatformTemplateSummary[]>([]);
  const [context, setContext] = useState<PcdTemplateContext | null>(null);
  const [selection, setSelection] = useState<PlatformTemplateSummary | null>(null);
  const [entry, setEntry] = useState<PcdTemplate | null>(null);
  const [checked, setChecked] = useState<string[]>([]);
  const [tab, setTab] = useState<'point' | 'block'>('point');
  const [search, setSearch] = useState('');
  const { measure, leading } = useProtocolLayout();
  const body = usePointBodyHeight();
  const [error, setError] = useState('');
  const [loadRevision, setLoadRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingTemplate, setLoadingTemplate] = useState(false);
  const submitting = useRef(false);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (submitting.current) setApplying(false);
    };
  }, [setApplying]);

  useEffect(() => {
    let active = true;
    Promise.all([
      invoke<PlatformTemplateSummary[]>('list_platform_pcd_templates'),
      invoke<PcdTemplateContext>('dlt645_pcd_template_context', { connName: connectionName }),
    ]).then(([items, snapshot]) => {
      if (!active) return;
      setSummaries(items);
      setContext(snapshot);
    }).catch((cause: unknown) => {
      if (active) setError(String(cause) || '平台模板读取失败');
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [connectionName, loadRevision]);

  useEffect(() => {
    if (!selection) return;
    let active = true;
    invoke<PlatformTemplateRecord>('get_platform_pcd_template', {
      id: selection.id, revision: selection.revision,
    }).then((record) => {
      if (active) setEntry(parsePcdTemplate(record.template_json));
    }).catch((cause: unknown) => {
      if (active) setError(String(cause) || '平台模板读取失败');
    }).finally(() => {
      if (active) setLoadingTemplate(false);
    });
    return () => { active = false; };
  }, [selection]);

  const preview = useMemo(() => entry && context ? buildPcdPreview(entry, context.table) : [], [context, entry]);
  const addable = preview.filter((row) => row.status === 'add');
  const checkedSet = new Set(checked);
  const chosen = addable.filter((row) => checkedSet.has(row.key));
  const batch: PcdTemplateSelection = { points: [], blocks: [] };
  for (const row of chosen) {
    if (row.kind === 'point') batch.points.push(row.value.point);
    else batch.blocks.push(row.value.block);
  }
  const itemCount = batch.blocks.reduce((count, block) => count + block.items.length, 0);
  const selectReadOnly = addable.filter((row) => row.kind === 'block' || row.value.point.access === 1)
    .map((row) => row.key);
  const isBusy = loading || loadingTemplate || applying;

  function refresh() {
    setSelection(null);
    setEntry(null);
    setContext(null);
    setChecked([]);
    setError('');
    setLoading(true);
    setLoadRevision((value) => value + 1);
  }

  function selectTemplate(summary: PlatformTemplateSummary) {
    setError('');
    setChecked([]);
    setEntry(null);
    setLoadingTemplate(true);
    setSelection({ ...summary });
  }

  async function applySelection() {
    if (readOnly || submitting.current || !context || !chosen.length) return;
    submitting.current = true;
    setApplying(true);
    setError('');
    try {
      const result = await invoke<Parameters<Props['onSaved']>[0]>('dlt645_apply_pcd_template', {
        expected: context, selection: batch,
      });
      if (mounted.current) onSaved(result);
    } catch (cause) {
      if (!mounted.current) return;
      setChecked([]);
      setError(String(cause));
      setContext(null);
      try {
        const current = await invoke<PcdTemplateContext>('dlt645_pcd_template_context', { connName: connectionName });
        if (mounted.current && current.runtime_generation === context.runtime_generation
          && current.auth_generation === context.auth_generation
          && current.link.conn_id === context.link.conn_id
          && JSON.stringify(current.link.config) === JSON.stringify(context.link.config)) setContext(current);
      } catch {
        // 保留写入错误；无目标快照时需要重新读取后才能应用。
      }
    } finally {
      submitting.current = false;
      if (mounted.current) setApplying(false);
    }
  }

  const countText = `添加 ${batch.points.length} 个单点、${batch.blocks.length} 个数据块`;
  const filtered = summaries.filter((item) =>
    [item.name, item.manufacturer, ...item.models, item.protocol_version].join(' ').toLowerCase().includes(search.trim().toLowerCase()));
  const visible = preview.filter((row) => row.kind === tab);
  const visibleKeys = new Set(visible.map((row) => row.key));

  return (
    <Modal title="应用平台 PCD 模板" open width={1120} onCancel={onClose}
      className="dlt645-config-modal"
      closable={!applying} mask={{ closable: false }} keyboard={!applying}
      confirmLoading={applying} cancelButtonProps={{ disabled: applying }}
      okButtonProps={{ disabled: readOnly || !context || !chosen.length || isBusy }}
      okText={countText} onOk={() => void applySelection()}>
      <div className="mt-intro">
        <Text>目标连接 <Text strong>{connectionName}</Text>{context?.link.config && ` · 设备序号 ${context.link.config.device_no}`}</Text>
        <Button size="small" onClick={refresh} disabled={isBusy}>刷新目录和点表</Button>
      </div>
      {readOnly && <Alert type="warning" showIcon title="当前连接或点表尚未确认，暂不能应用模板" />}
      {batch.points.some(point => point.enum_mask != null) && (
        <Alert type="info" showIcon style={{ marginBottom: 12 }}
          title="所选运行状态需要下位机支持 DLT645 掩码匹配。旧版下位机会拒绝本次整批追加。" />
      )}
      {error && <Alert type="error" showIcon title={error} style={{ marginBottom: 12 }}
        description={!context && summaries.length > 0 ? '目录显示的是上次读取结果，请重新刷新目录和点表。' : undefined} />}
      <div className="mt-layout" style={{ height: 'min(52vh, 530px)' }}>
        <aside className="mt-picker">
          <Input aria-label="搜索模板" placeholder="搜索名称、厂家或型号" value={search} allowClear
            onChange={(event) => setSearch(event.target.value)} disabled={applying} />
          <div className="mt-template-list">
            {loading && <Spin />}
            {!loading && !error && !filtered.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="未找到平台 PCD 模板" />}
            {filtered.map((item) => (
              <button key={item.id} className={`mt-template-item${item.id === selection?.id ? ' selected' : ''}`}
                onClick={() => selectTemplate(item)} disabled={isBusy || !context}>
                <strong>{item.name}</strong>
                <small>版本 {item.revision} · {item.id === selection?.id && entry && entry.pointCount !== item.point_count
                  ? `平台 ${item.point_count} 点 · 展开后 ${entry.pointCount} 点`
                  : `${item.point_count} 个点位`}</small>
              </button>
            ))}
          </div>
        </aside>
        <section ref={measure} className="mt-detail">
          {loadingTemplate ? <Spin /> : entry && context ? (
            <>
              <Space wrap>
                <Segmented<'point' | 'block'> size="small" value={tab} onChange={setTab}
                  options={[{ value: 'point', label: `单点 (${entry.points.length})` }, { value: 'block', label: `数据块 (${entry.blocks.length})` }]} />
                <Button size="small" disabled={isBusy || !addable.length}
                  onClick={() => setChecked(addable.map((row) => row.key))}>全选可添加项</Button>
                <Button size="small" disabled={isBusy || !selectReadOnly.length}
                  onClick={() => setChecked([...new Set([...checked, ...selectReadOnly])])}>全选可添加的只读项</Button>
                <Button size="small" disabled={isBusy || !checked.length} onClick={() => setChecked([])}>清空已选</Button>
                {entry.notes.length > 0 && <Button size="small" onClick={() => Modal.info({
                  title: '模板说明', content: <ul>{entry.notes.map((note, index) => <li key={index}>{note}</li>)}</ul>,
                })}>模板说明</Button>}
              </Space>
              <div ref={body.measure} className="mt-table-area" style={{ marginTop: 12 }}>
                <Table<PcdPreviewRow> virtual rowKey="key" dataSource={visible} size="small" pagination={false}
                  scroll={{ x: 740, y: body.height }}
                  columns={[
                    { title: 'Tag / 数据块', key: 'name', width: 132, fixed: leading, render: (_, row) => row.kind === 'point' ? row.value.point.tag : row.value.name },
                    { title: 'DI', key: 'di', render: (_, row) => row.kind === 'point' ? row.value.point.di : row.value.block.block_di },
                    {
                      title: '配置', key: 'fields', render: (_, row) => row.kind === 'block'
                        ? `${row.value.block.block_data_len} 字节 · ${row.value.block.items.length} 个子项`
                        : describePoint(row.value.point, row.value.dataType, row.value.unit),
                    },
                    { title: '状态', key: 'status', render: (_, row) => <Tag color={statusColors[row.status]}>{statusLabels[row.status]}</Tag> },
                    { title: '说明', key: 'note', render: (_, row) => row.reason || (row.kind === 'point' && row.value.note) || '—' },
                  ]}
                  rowSelection={{
                    fixed: !!leading,
                    selectedRowKeys: checked.filter((key) => visibleKeys.has(key)),
                    getCheckboxProps: (row) => ({ disabled: isBusy || row.status !== 'add' }),
                    onChange: (keys) => setChecked([...checked.filter((key) => !visibleKeys.has(key)), ...keys.map(String)]),
                  }}
                  expandable={tab === 'block' ? {
                    rowExpandable: (row) => row.kind === 'block',
                    expandedRowRender: (row) => row.kind === 'block' && (
                      <ol>
                        {row.value.block.items.map((item, index) => <li key={item.tag}>
                          {item.tag} · {describePoint(item, row.value.details[index].dataType, row.value.details[index].unit)}
                          {row.value.details[index].note && ` · ${row.value.details[index].note}`}
                        </li>)}
                      </ol>
                    ),
                  } : undefined}
                />
              </div>
            </>
          ) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="选择平台模板后预览单点和数据块" />}
        </section>
      </div>
      {batch.blocks.length > 0 && <div className="mt-summary">将通过数据块发布 {itemCount} 个子点</div>}
      {context?.link.state === 2 && <Alert type="info" showIcon title="确认添加时将短暂停止抄读，随后恢复原连接。" />}
      {batch.points.some((point) => point.access !== 1) && <Alert type="warning" showIcon title="已选可写点。应用模板仅保存点表，写入需要另行操作。" />}
    </Modal>
  );
}
