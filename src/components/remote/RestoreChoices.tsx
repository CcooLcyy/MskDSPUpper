import { Card, Checkbox, Space, Typography } from 'antd';
import { scopeLimits, type CaptureStatus, type RestoreScope } from '../../utils/config-restore-scope';

interface Props {
  source: CaptureStatus;
  target: CaptureStatus;
  scope: RestoreScope;
  disabled: boolean;
  onChange: (scope: RestoreScope) => void;
}

export default function RestoreChoices({ source, target, scope, disabled, onChange }: Props) {
  const limits = scopeLimits(source, target);
  const onlyDialer = source.address_state === 'missing';
  return <section aria-label="恢复范围">
    <Typography.Text strong>恢复范围</Typography.Text>
    <Typography.Paragraph style={{ marginBottom: 10 }}>
      DSP 业务配置始终恢复。保留目标机的铭牌编号、平台身份和凭据、普通外网及 SSH 设置。
    </Typography.Paragraph>
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 280px), 1fr))', gap: 12 }}>
      <Card size="small">
        <Space orientation="vertical" size={4}>
          <Checkbox checked={scope.include_dispatch} disabled={disabled || !!limits.dispatch}
            onChange={event => onChange({ ...scope, include_dispatch: event.target.checked })}>
            <strong>恢复调度专网</strong>
          </Checkbox>
          <Typography.Text type={limits.dispatch ? 'warning' : 'secondary'}>
            {limits.dispatch || (onlyDialer
              ? '来源未配置六个地址。仅恢复专网拨号，目标地址保持不变。'
              : '写入 PPP 拨号参数和 DSP 的六个纵密业务地址。重拨时调度通信可能中断。')}
          </Typography.Text>
        </Space>
      </Card>
      <Card size="small">
        <Space orientation="vertical" size={4}>
          <Checkbox checked={scope.include_vertical} disabled={disabled || !!limits.vertical}
            onChange={event => onChange({ ...scope, include_vertical: event.target.checked })}>
            <strong>覆盖纵密装置配置</strong>
          </Checkbox>
          <Typography.Text type={limits.vertical ? 'warning' : 'secondary'}>
            {limits.vertical || '核对并写回网络、路由、隧道、策略及对端加密网关证书。保留管理口和装置自身的 SM2 密钥。'}
          </Typography.Text>
        </Space>
      </Card>
    </div>
    {scope.include_vertical && <Typography.Paragraph style={{ marginTop: 8, marginBottom: 0 }}>
      请先检查纵密维护通路，确认系统管理员可登录，再退出纵密工作台。表配置变更后需在维护窗口人工重启纵密装置。
    </Typography.Paragraph>}
  </section>;
}
