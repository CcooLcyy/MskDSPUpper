import WindowedChunks from '../WindowedChunks';
import React from 'react';
import { Button, Card, List, Popconfirm, Space, Tooltip, Typography } from 'antd';
import { CopyOutlined, DeleteOutlined, PlusOutlined, ReloadOutlined } from '@ant-design/icons';

const { Text } = Typography;

export interface ProtocolConnectionListItemBase {
  config: {
    conn_name: string;
  } | null;
  conn_id: number;
  state: number;
  /** 可选的现场通信健康状态，具体协议通过 getConnectionStateColor 提供映射。 */
  communication_state?: number;
}

interface ProtocolConnectionListProps<T extends ProtocolConnectionListItemBase> {
  title: React.ReactNode;
  addButtonText: React.ReactNode;
  emptyText?: React.ReactNode;
  width?: number | string;
  loading: boolean;
  links: T[];
  selectedConn: string | null;
  onSelect: (connName: string) => void;
  onCreate: () => void;
  onCopy?: (connName: string) => void;
  onDelete: (connName: string) => void | Promise<void>;
  onRefresh: () => void;
  getStateColor: (item: T) => string;
  /** 可选的真实通信状态颜色；未提供时沿用功能运行状态颜色。 */
  getConnectionStateColor?: (item: T) => string;
  /** 可选的真实通信状态文案。 */
  getConnectionStateLabel?: (item: T) => string;
  getStateLabel?: (item: T) => string;
  getDescription?: (item: T) => React.ReactNode;
  actionsDisabled?: boolean;
  getItemActionsDisabled?: (item: T) => boolean;
  getConnName?: (item: T) => string;
  getDeleteTitle?: (connName: string) => React.ReactNode;
}

const defaultGetConnName = <T extends ProtocolConnectionListItemBase>(item: T): string =>
  item.config?.conn_name ?? `conn_${item.conn_id}`;

function ProtocolConnectionList<T extends ProtocolConnectionListItemBase>({
  title,
  addButtonText,
  emptyText = '\u6682\u65e0\u8fde\u63a5',
  width = 240,
  loading,
  links,
  selectedConn,
  onSelect,
  onCreate,
  onCopy,
  onDelete,
  onRefresh,
  getStateColor,
  getConnectionStateColor,
  getConnectionStateLabel,
  getStateLabel,
  getDescription,
  actionsDisabled = false,
  getItemActionsDisabled = () => false,
  getConnName = defaultGetConnName,
  getDeleteTitle = () => '\u786e\u8ba4\u5220\u9664\u8be5\u8fde\u63a5\uff1f',
}: ProtocolConnectionListProps<T>) {
  return (
    <Card
      className="protocol-connection-list-card"
      title={title}
      size="small"
      bordered
      style={{ width, minWidth: 0, minHeight: 0, flex: '1 1 auto', display: 'flex', flexDirection: 'column' }}
      styles={{ body: { flex: '1 1 auto', minHeight: 0, minWidth: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden', padding: '8px 0' } }}
      extra={(
        <Button
          type="text"
          size="small"
          icon={<ReloadOutlined />}
          aria-label="刷新连接列表"
          title="刷新连接列表"
          loading={loading}
          disabled={actionsDisabled}
          onClick={onRefresh}
        />
      )}
    >
      <div className="protocol-connection-list-scroll" style={{ flex: '1 1 auto', minHeight: 0, minWidth: 0, overflowY: 'auto', padding: '0 8px' }}>
        <WindowedChunks items={links} rowHeight={82}>{slice => <List
          dataSource={slice}
          locale={{ emptyText }}
          renderItem={(item) => {
            const connName = getConnName(item);
            const isSelected = selectedConn === connName;
            const stateColor = getConnectionStateColor?.(item) ?? getStateColor(item);
            const stateLabel = getConnectionStateLabel?.(item) ?? getStateLabel?.(item);
            const itemActionsDisabled = actionsDisabled || getItemActionsDisabled(item);

            return (
              <List.Item key={connName} style={{ borderBlockEnd: 'none' }}>
                <div
                  className={`protocol-connection-item${isSelected ? ' is-selected' : ''}`}
                >
                  <div
                    className="protocol-connection-item-main"
                    role="button"
                    aria-current={isSelected || undefined}
                    tabIndex={actionsDisabled ? -1 : 0}
                    aria-disabled={actionsDisabled}
                    onClick={() => {
                      if (!actionsDisabled) {
                        onSelect(connName);
                      }
                    }}
                    onKeyDown={(event) => {
                      if (!actionsDisabled && (event.key === 'Enter' || event.key === ' ')) {
                        event.preventDefault();
                        onSelect(connName);
                      }
                    }}
                  >
                    <Space size={8} align="start">
                      <Tooltip title={stateLabel}>
                        <span
                          aria-label={stateLabel}
                          style={{
                            display: 'inline-block',
                            width: 8,
                            height: 8,
                            borderRadius: '50%',
                            background: stateColor,
                            flexShrink: 0,
                          }}
                        />
                      </Tooltip>
                      <div style={{ minWidth: 0 }}>
                        <Text strong style={{ display: 'block' }} ellipsis>
                          {connName}
                        </Text>
                        {getDescription || getStateLabel ? (
                          <Text type="secondary" className="protocol-connection-description" ellipsis>
                            {getDescription?.(item) ?? getStateLabel?.(item)}
                          </Text>
                        ) : null}
                      </div>
                    </Space>
                  </div>
                  <Space size={4} className="protocol-connection-item-actions">
                    {onCopy ? (
                      <Tooltip title="复制连接">
                        <Button
                          type="text"
                          size="small"
                          icon={<CopyOutlined />}
                          aria-label={`复制连接 ${connName}`}
                          disabled={itemActionsDisabled}
                          onClick={() => onCopy(connName)}
                        />
                      </Tooltip>
                    ) : null}
                    <Popconfirm
                      key={JSON.stringify([item.conn_id, connName])}
                      title={getDeleteTitle(connName)}
                      okText="确认"
                      cancelText="取消"
                      disabled={itemActionsDisabled}
                      okButtonProps={{ disabled: itemActionsDisabled }}
                      onConfirm={() => onDelete(connName)}
                    >
                      <Tooltip title="删除连接">
                        <Button
                          type="text"
                          size="small"
                          danger
                          icon={<DeleteOutlined />}
                          aria-label={`删除连接 ${connName}`}
                          disabled={itemActionsDisabled}
                        />
                      </Tooltip>
                    </Popconfirm>
                  </Space>
                </div>
              </List.Item>
            );
          }}
        />}</WindowedChunks>
      </div>
      <div style={{ padding: '8px' }}>
        <Button type="primary" block icon={<PlusOutlined />} onClick={onCreate} disabled={actionsDisabled}>
          {addButtonText}
        </Button>
      </div>
    </Card>
  );
}

export default ProtocolConnectionList;
