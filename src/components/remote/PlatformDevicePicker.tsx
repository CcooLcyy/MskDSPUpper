import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Badge, Button, Select, Typography } from 'antd';
import { invoke } from '@tauri-apps/api/core';
import { deviceNumberLabel, platformDeviceLabel, remoteAccessSource, type PlatformDevice } from '../../utils/platform-device-identity';
import { useWindowPages, type WindowPage } from '../use-window-pages';
import RemoteReadState from '../RemoteReadState';

const ROW = 34;
const SCREEN = 8;

function deviceLabel(d: PlatformDevice) {
  return <span style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, width: '100%' }}>
    <Badge status={d.online ? 'success' : 'error'} aria-label={d.online ? '在线' : '离线'} style={{ flexShrink: 0 }} />
    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{d.display_name.trim() || d.device_id}</span>
    <span style={{ flexShrink: 0 }}>{deviceNumberLabel(d)}</span>
    <span style={{ flexShrink: 0, fontSize: 12 }}>{remoteAccessSource(d)}</span>
  </span>;
}

/** 只渲染有数据的行。占位高度由匹配总数给出，不为整份目录构造选项。 */
export default function PlatformDevicePicker({ device, disabled, loading, onPick, onRefresh }: {
  device?: PlatformDevice;
  disabled: boolean;
  loading: boolean;
  onPick: (id: string) => void;
  onRefresh: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [search, setSearch] = useState('');
  const [cursor, setCursor] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const settled = search === text.trim();
  useEffect(() => {
    if (settled || !open) return;
    const timer = window.setTimeout(() => setSearch(text.trim()), 180);
    return () => window.clearTimeout(timer);
  }, [open, settled, text]);
  const read = useCallback((offset: number, limit: number) =>
    invoke<WindowPage<PlatformDevice>>('remote_list_devices', { window: { offset, limit, search } }), [search]);
  const page = useWindowPages({ enabled: open && !disabled && settled, read, initialSize: SCREEN, refreshMs: 10000 });
  const { show } = page;
  useLayoutEffect(() => {
    if (open && settled && !disabled) show(0, SCREEN - 1);
  }, [open, settled, disabled, show]);

  const toggle = (value: boolean) => {
    setOpen(value);
    if (!value) { setText(''); setSearch(''); setCursor(0); }
  };
  const pick = (row: PlatformDevice | undefined) => {
    if (!open || !row || disabled || page.error || !settled) return;
    onPick(row.device_id);
    toggle(false);
  };
  const move = (position: number) => {
    const index = Math.max(0, Math.min(page.total - 1, position));
    setCursor(index);
    const view = list.current;
    if (!view) return;
    if (index * ROW < view.scrollTop) view.scrollTop = index * ROW;
    else if ((index + 1) * ROW > view.scrollTop + view.clientHeight) view.scrollTop = (index + 1) * ROW - view.clientHeight;
  };
  return <>
    <Select<string> className="module-ops-device-select" aria-label="平台远程设备" placeholder="搜索名称、铭牌编号或设备 ID"
      open={open && !disabled} onOpenChange={toggle} value={device?.device_id} disabled={disabled}
      options={device ? [{ value: device.device_id, label: deviceLabel(device) }] : []}
      loading={loading || page.loading} popupMatchSelectWidth={408}
      showSearch={{ filterOption: false, searchValue: text, onSearch: value => { setText(value); setCursor(0); } }}
      onInputKeyDown={event => {
        if (!open || event.nativeEvent.isComposing) return;
        if (event.key === 'Enter') {
          const view = list.current;
          if (view && (cursor + 1) * ROW > view.scrollTop && cursor * ROW < view.scrollTop + view.clientHeight) {
            pick(page.items.get(cursor));
          }
        }
        else if (event.key === 'ArrowDown') move(cursor + 1);
        else if (event.key === 'ArrowUp') move(cursor - 1);
        else if (event.key === 'PageDown') move(cursor + SCREEN);
        else if (event.key === 'PageUp') move(cursor - SCREEN);
        else return;
        event.preventDefault();
        event.stopPropagation();
      }}
      popupRender={() => <div onMouseDown={event => event.preventDefault()}>
        <RemoteReadState compact label="平台设备列表" loading={!settled || page.loading} error={page.error}
          onRetry={page.retry} stale={page.ready && !!page.error} />
        {settled && !page.loading && !page.error && !page.total &&
          <Typography.Text type="secondary">{search ? '未找到匹配设备' : '当前账号暂无授权设备'}</Typography.Text>}
        {settled && page.total > 0 && <div key={search} ref={list} role="listbox" aria-label="授权设备"
              style={{ height: Math.min(SCREEN, page.total) * ROW, overflowY: 'auto', overflowAnchor: 'none' }}
              onScroll={event => {
                const { scrollTop, clientHeight } = event.currentTarget;
                const first = Math.floor(scrollTop / ROW);
                const last = Math.ceil((scrollTop + clientHeight) / ROW) - 1;
                show(first, last);
                setCursor(index => index < first || index > last ? first : index);
              }}>
              <div style={{ height: page.total * ROW, position: 'relative' }}>
                {[...page.items].sort(([a], [b]) => a - b).map(([index, row]) => <div key={row.device_id}
                  className="ant-select-item ant-select-item-option" role="option"
                  aria-disabled={!!page.error} aria-selected={row.device_id === device?.device_id} aria-posinset={index + 1} aria-setsize={page.total}
                  style={{ position: 'absolute', insetInline: 0, top: index * ROW, height: ROW, padding: '4px 8px',
                    cursor: 'pointer', background: cursor === index ? 'var(--ant-control-item-bg-active, #e6f4ff)' : undefined }}
                  title={`${platformDeviceLabel(row)} · ID：${row.device_id} · ${remoteAccessSource(row)}`}
                  onMouseMove={() => setCursor(index)} onClick={() => pick(row)}>{deviceLabel(row)}</div>)}
              </div>
            </div>}
      </div>} />
    <Button disabled={disabled} loading={loading || page.loading} onClick={() => {
      onRefresh();
      if (open) page.refresh();
      else if (!device) toggle(true);
    }}>刷新设备</Button>
  </>;
}
