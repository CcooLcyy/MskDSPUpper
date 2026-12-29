import { Button, Checkbox, Space, Typography } from 'antd';
import {
  availableScope, defaultScope, restoreSections, scopeLimits, scopeMask,
  type CaptureStatus, type RestoreScope, type SectionKey,
} from '../../utils/config-restore-scope';

interface Props {
  source: CaptureStatus;
  target: CaptureStatus;
  scope: RestoreScope;
  disabled: boolean;
  onChange: (scope: RestoreScope) => void;
}

export default function RestoreChoices({ source, target, scope, disabled, onChange }: Props) {
  const limits = scopeLimits(source, target);
  const available = availableScope(source, target);
  const count = restoreSections.filter(({ field }) => scope[field]).length;
  const descriptions: Record<SectionKey, string> = {
    business: '恢复 IEC104、Modbus 点表和连接，以及控制组和数据路由等业务配置。',
    dispatch: limits.dispatch || (source.address_state === 'missing'
      ? '来源未配置六个地址。恢复专网拨号和自启，保留目标地址。'
      : '恢复专网拨号、自启和 DSP 上的六个纵密业务地址。'),
    vertical: limits.vertical || '覆盖网络、路由、隧道、策略四张表，核对并补充对端加密网关证书。保留管理口和装置自身的 SM2 密钥。',
  };
  return <section className="restore-choices" aria-label="恢复范围">
    <div className="restore-choices-heading">
      <Typography.Text strong>恢复范围 · 已选 {count} 项</Typography.Text>
      <Space wrap>
        <Button disabled={disabled || scopeMask(scope) === scopeMask(available)}
          onClick={() => onChange(available)}>全选可用项</Button>
        <Button disabled={disabled || !count} onClick={() => onChange(defaultScope)}>取消全选</Button>
      </Space>
    </div>
    <div className="restore-choices-items">
      {restoreSections.map(({ key, field, label }) => <div className="restore-choice" key={key}>
        <Checkbox checked={scope[field]} disabled={disabled || !available[field]} aria-describedby={'restore-' + key}
          onChange={event => onChange({ ...scope, [field]: event.target.checked })}>
          <strong>{label}</strong>
        </Checkbox>
        <Typography.Text id={'restore-' + key} type={available[field] ? 'secondary' : 'warning'}>
          {descriptions[key]}
        </Typography.Text>
      </div>)}
    </div>
    <Typography.Text>{!count && '请至少选择一项。'}未选部分保持不变。保留目标铭牌、平台身份和凭据、普通外网及 SSH 设置。</Typography.Text>
  </section>;
}
