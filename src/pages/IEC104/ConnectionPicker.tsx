import { useRef, useState } from 'react';
import {
  ArrowLeftOutlined,
  CheckOutlined,
  CopyOutlined,
  DeleteOutlined,
  PlusOutlined,
  ReloadOutlined,
  SearchOutlined,
} from '@ant-design/icons';
import { Alert, Button, Empty, Input, Modal, Spin, Tooltip, theme } from 'antd';
import type { InputRef } from 'antd';
import type { Iec104LinkInfo } from '../../adapters/types';
import './connection-picker.css';

interface Iec104ConnectionPickerProps {
  open: boolean;
  selectedConn: string | null;
  links: Iec104LinkInfo[];
  loading: boolean;
  refreshError?: string | null;
  actionsDisabled?: boolean;
  restoreFocus?: boolean;
  onClose: () => void;
  onSelect: (connName: string) => void;
  onCreate: () => void;
  onRefresh: () => void;
  onCopy: (connName: string) => void;
  onDelete: (connName: string) => void | Promise<void>;
  getEndpointLabel: (link: Iec104LinkInfo) => string;
  getRoleLabel: (link: Iec104LinkInfo) => string;
  getConnectionStateColor: (link: Iec104LinkInfo) => string;
  getConnectionStateLabel: (link: Iec104LinkInfo) => string;
}

export function Iec104ConnectionStatusDot({ color, label }: { color: string; label: string }) {
  return (
    <Tooltip title={label}>
      <span
        className="iec104-connection-status-dot"
        style={{ backgroundColor: color }}
        role="img"
        aria-label={label}
      />
    </Tooltip>
  );
}

export default function Iec104ConnectionPicker({
  open,
  selectedConn,
  links,
  loading,
  refreshError,
  actionsDisabled = false,
  restoreFocus = true,
  onClose,
  onSelect,
  onCreate,
  onRefresh,
  onCopy,
  onDelete,
  getEndpointLabel,
  getRoleLabel,
  getConnectionStateColor,
  getConnectionStateLabel,
}: Iec104ConnectionPickerProps) {
  const [query, setQuery] = useState('');
  const searchRef = useRef<InputRef>(null);
  const [modal, confirmationHolder] = Modal.useModal();
  const { token } = theme.useToken();
  const search = query.trim().toLowerCase();
  const rows = links.map((link) => ({
    link,
    name: link.config?.conn_name ?? `conn_${link.conn_id}`,
    endpoint: getEndpointLabel(link),
    role: getRoleLabel(link),
  })).filter(({ link, name, endpoint }) => [
    name, endpoint, link.config?.local?.ip, link.config?.remote?.ip,
  ].some((value) => value?.toLowerCase().includes(search)));

  const confirmDelete = (name: string) => {
    modal.confirm({
      title: `确认删除 ${name}？`,
      okText: '确认',
      cancelText: '取消',
      okButtonProps: { danger: true },
      focusable: { autoFocusButton: 'cancel' },
      onOk: () => onDelete(name),
    });
  };

  return (
    <Modal
      open={open}
      title="选择 IEC104 连接"
      onCancel={onClose}
      afterOpenChange={(isOpen) => {
        if (isOpen) searchRef.current?.focus({ preventScroll: true });
        else setQuery('');
      }}
      width="100%"
      style={{ top: 0, maxWidth: '100%', height: '100%', margin: 0, padding: 0 }}
      closable={false}
      destroyOnHidden
      footer={null}
      mask={{ closable: false }}
      focusable={{ focusTriggerAfterClose: restoreFocus }}
      className="iec104-connection-picker"
      classNames={{
        header: 'iec104-connection-picker-header',
        container: 'iec104-connection-picker-container',
        body: 'iec104-connection-picker-body',
      }}
      styles={{
        wrapper: { overflow: 'hidden' },
        container: { backgroundColor: token.colorBgLayout },
        header: { backgroundColor: token.colorBgLayout },
      }}
    >
      <Button className="iec104-connection-picker-back" icon={<ArrowLeftOutlined />} onClick={onClose}>
        返回点表
      </Button>
      <div className="iec104-connection-picker-toolbar">
        <div className="iec104-connection-picker-filter">
          <Input
            ref={searchRef}
            className="iec104-connection-picker-search"
            allowClear
            prefix={<SearchOutlined />}
            aria-label="搜索连接名或 IP"
            placeholder="搜索连接名或 IP"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          {(links.length > 0 || (!loading && !refreshError)) && (
            <span className="iec104-connection-picker-count" aria-live="polite">{rows.length} 条连接</span>
          )}
        </div>
        <div className="iec104-connection-picker-toolbar-actions">
          <Button icon={<ReloadOutlined />} disabled={actionsDisabled} loading={loading} onClick={onRefresh}>
            刷新
          </Button>
          <Button type="primary" icon={<PlusOutlined />} disabled={actionsDisabled} onClick={onCreate}>
            新增连接
          </Button>
        </div>
      </div>
      {refreshError && <Alert type="error" showIcon title="连接列表刷新失败" description={refreshError} />}
      <div className="iec104-connection-picker-scroll" aria-busy={loading}>
        {rows.length === 0 ? (
          (!refreshError || loading) && (
            <div className="iec104-connection-picker-empty">
              {loading ? <Spin /> : (
                <Empty
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  description={links.length === 0 ? '暂无连接' : '未找到匹配的连接'}
                />
              )}
            </div>
          )
        ) : (
          <table className="iec104-connection-picker-list" aria-label="IEC104 连接列表">
            <thead>
              <tr>
                <th className="iec104-connection-picker-tcp" scope="col">TCP</th>
                <th scope="col">连接名称</th>
                <th className="iec104-connection-picker-role" scope="col">站点角色</th>
                <th className="iec104-connection-picker-endpoint" scope="col">端点</th>
                <th className="iec104-connection-picker-ca" scope="col">CA</th>
                <th className="iec104-connection-picker-actions" scope="col">操作</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ link, name, endpoint, role }) => {
                const isCurrent = selectedConn === name;
                const itemActionsDisabled = actionsDisabled || link.state === 3 || !link.config?.conn_name;
                const selectLabel = isCurrent ? '查看点表' : '选择连接';
                return (
                  <tr key={name} className="iec104-connection-picker-row" aria-current={isCurrent || undefined}>
                    <td className="iec104-connection-picker-tcp">
                      <Iec104ConnectionStatusDot color={getConnectionStateColor(link)} label={getConnectionStateLabel(link)} />
                    </td>
                    <td>
                      <span className="iec104-connection-picker-name">{name}</span>
                      {isCurrent && (
                        <span className="iec104-connection-picker-current"><CheckOutlined /> 当前连接</span>
                      )}
                      <span className="iec104-connection-picker-compact">{role} · {endpoint}</span>
                    </td>
                    <td className="iec104-connection-picker-role">{role}</td>
                    <td className="iec104-connection-picker-endpoint">{endpoint}</td>
                    <td className="iec104-connection-picker-ca">{link.config?.ca ?? '—'}</td>
                    <td className="iec104-connection-picker-actions">
                      <div className="iec104-connection-picker-row-actions">
                        <Button
                          size="small"
                          aria-label={`${selectLabel} ${name}`}
                          disabled={itemActionsDisabled}
                          onClick={() => onSelect(name)}
                        >
                          {selectLabel}
                        </Button>
                        <Tooltip title="复制连接">
                          <Button
                            type="text"
                            size="small"
                            icon={<CopyOutlined />}
                            aria-label={`复制连接 ${name}`}
                            disabled={itemActionsDisabled}
                            onClick={() => onCopy(name)}
                          />
                        </Tooltip>
                        <Tooltip title="删除连接">
                          <Button
                            type="text"
                            size="small"
                            danger
                            icon={<DeleteOutlined />}
                            aria-label={`删除连接 ${name}`}
                            disabled={itemActionsDisabled}
                            onClick={() => confirmDelete(name)}
                          />
                        </Tooltip>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
      {confirmationHolder}
    </Modal>
  );
}
