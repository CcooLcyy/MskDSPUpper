import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Alert, Button, Input, Segmented, Space, Table, Tag, Typography } from 'antd';
import {
  backupDevices, backupPageSize, backupVersions, turnBackupPage, viaLabel,
  type BackupPage, type BackupVersion,
} from '../../utils/config-backup-history';
import { backupError } from '../../utils/config-restore-receipt';
import { captureIncomplete, captureSummary } from '../../utils/config-restore-scope';
import { platformDeviceLabel, type PlatformDeviceIdentity } from '../../utils/platform-device-identity';
import { observeInlineSize } from '../layout/observe-size';

interface BackupDevice extends PlatformDeviceIdentity {
  last_backup_at_ms: number;
  backup_count: number;
  retired: boolean;
}

interface HistoryProps {
  page: BackupPage;
  onPage: (page: BackupPage) => void;
  targetId?: string;
  hasBackup?: boolean;
  disabled: boolean;
  waiting: boolean;
  previewing: boolean;
  previewLabel: string;
  onPreview: (row: BackupVersion) => void;
}

interface DeviceList { devices: BackupDevice[]; has_more: boolean }
interface VersionList { records: BackupVersion[]; has_more: boolean }

function backupContents(row: BackupVersion) {
  return <span>
    {row.section_count} 项 · {(row.byte_count / 1024).toFixed(1)} KiB
    <Typography.Text type={captureIncomplete(row) ? 'warning' : 'secondary'}
      style={{ display: 'block', fontSize: 12 }}>{captureSummary(row)}</Typography.Text>
  </span>;
}

function DeviceLabel({ device }: { device: BackupDevice | BackupVersion }) {
  return <div>
    <div>{platformDeviceLabel(device)} {device.retired && <Tag>已注销</Tag>}</div>
    <Typography.Text type="secondary" copyable>{device.device_id}</Typography.Text>
  </div>;
}

export default function BackupHistory({
  page, onPage, targetId, hasBackup, disabled, waiting, previewing, previewLabel, onPreview,
}: HistoryProps) {
  const [result, setResult] = useState<{ page: BackupPage; data?: DeviceList | VersionList; error?: string }>();
  const region = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(false);
  useLayoutEffect(() => {
    if (region.current) return observeInlineSize(region.current, width => setCompact(width < 650));
  }, []);
  useEffect(() => {
    let current = true;
    queueMicrotask(() => {
      if (!current) return;
      const pending = page.kind === 'devices'
        ? invoke<DeviceList>('list_config_backup_devices', { query: page.query })
        : invoke<VersionList>('list_config_backups', { query: page.query });
      void pending.then(data => {
        if (current) setResult({ page, data });
      }).catch((reason: unknown) => {
        if (current) setResult({ page, error: backupError(reason) });
      });
    });
    return () => { current = false; };
  }, [page]);

  // 切换设备或翻页时立即隐藏上一页，不能让旧版本在新设备名下可预演。
  const current = result?.page === page ? result : undefined;
  const data = current?.data;
  const records = data && 'records' in data ? data.records : [];
  const local = page.kind === 'versions' && !page.back;
  const back = page.kind === 'versions' ? page.back : undefined;
  const offset = page.query.offset;

  return <Space ref={region} orientation="vertical" size="middle" style={{ width: '100%' }}>
    {targetId && <Segmented<'local' | 'replacement'> aria-label="备份范围" disabled={disabled}
      options={[{ label: '本机备份', value: 'local' }, { label: '换机恢复', value: 'replacement' }]}
      value={local ? 'local' : 'replacement'}
      onChange={value => onPage(value === 'local' ? backupVersions(targetId) : backupDevices(targetId))} />}
    {page.kind === 'devices' && <Space wrap>
      <Typography.Text strong>选择原设备</Typography.Text>
      <Input.Search allowClear maxLength={128} placeholder="搜索名称、铭牌编号或设备 ID"
        style={{ width: 300, maxWidth: '100%' }} disabled={disabled} defaultValue={page.query.search}
        onSearch={search => onPage(backupDevices(targetId, search))} />
    </Space>}
    {page.kind === 'versions' && back && <Space wrap>
      <Typography.Text strong>原设备</Typography.Text>
      {records.length ? <DeviceLabel device={records[0]} /> : <Typography.Text>{page.query.device_id}</Typography.Text>}
      <Button size="small" disabled={disabled} onClick={() => onPage(back)}>更换原设备</Button>
    </Space>}
    {local && hasBackup === false && <Alert type="info" showIcon
      title="设备连接平台或上位机现场直连后会自动上传首份配置。上传完成前，本机没有可恢复的版本。" />}
    {current?.error ? <Alert showIcon type="error" title={current.error}
      action={<Button size="small" disabled={disabled} onClick={() => onPage({ ...page })}>重试</Button>} />
      : page.kind === 'devices' ? <Table<BackupDevice>
        size="small" pagination={false} loading={!data} rowKey="device_id" tableLayout="fixed"
        dataSource={data && 'devices' in data ? data.devices : []}
        locale={{ emptyText: page.query.search ? '没有匹配的原设备' : '暂无可查看备份的原设备' }}
        columns={[
          { title: '原设备', render: (_, row) => <>
            <DeviceLabel device={row} />
            {compact && <Typography.Text type="secondary">
              最近备份 {new Date(row.last_backup_at_ms).toLocaleString()} · {row.backup_count} 份
            </Typography.Text>}
          </> },
          { title: '最近备份', hidden: compact, width: 205, render: (_, row) => new Date(row.last_backup_at_ms).toLocaleString() },
          { title: '备份数', hidden: compact, width: 90, align: 'right', render: (_, row) => row.backup_count + ' 份' },
          { title: '操作', width: 104, render: (_, row) => <Button size="small" disabled={disabled}
            onClick={() => onPage(backupVersions(row.device_id, page))}>查看备份</Button> },
        ]} /> : <Table<BackupVersion>
        size="small" pagination={false} loading={!data || previewing} rowKey="snapshot_id" tableLayout="fixed"
        dataSource={records} locale={{ emptyText: '暂无备份版本' }}
        columns={[
          { title: '备份时间', render: (_, row, index) => <Space wrap>
            <span title={row.snapshot_id}>{new Date(row.created_at_ms).toLocaleString()}</span>
            {!offset && index === 0 && <Tag color="success">最新</Tag>}
            {compact && <Typography.Text type="secondary">{viaLabel(row.via)} · {backupContents(row)}</Typography.Text>}
          </Space> },
          { title: '上传方式', hidden: compact, width: 130, render: (_, row) => viaLabel(row.via) },
          { title: '备份内容', hidden: compact, width: 176, align: 'right', render: (_, row) => backupContents(row) },
          { title: '恢复', width: 104, render: (_, row) => <Button size="small" disabled={!targetId || disabled || waiting}
            onClick={() => onPreview(row)}>{previewLabel}</Button> },
        ]} />}
    <Space>
      <Button disabled={!offset || disabled} onClick={() => onPage(turnBackupPage(page, -1))}>上一页</Button>
      <span>第 {offset / backupPageSize + 1} 页</span>
      <Button disabled={!data?.has_more || disabled} onClick={() => onPage(turnBackupPage(page, 1))}>下一页</Button>
    </Space>
    <Typography.Text type="secondary">预演只比较配置，不会写入设备。备份不要求铭牌编号，恢复前请在平台补齐来源和目标的编号。</Typography.Text>
  </Space>;
}
