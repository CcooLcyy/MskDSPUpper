import { Button, Checkbox, Radio, Space, Typography } from 'antd';
import {
  availableScope, businessItems, canFilterRoutes, defaultScope, relatedRoutesBit, restoreSections,
  routesBit, scopeLimits, scopeMask, setAllBusiness, setBusinessItem, startupBit,
  type CaptureStatus, type RestoreScope, type SectionKey,
} from '../../utils/config-restore-scope';

interface Props {
  source: CaptureStatus;
  target: CaptureStatus;
  scope: RestoreScope;
  disabled: boolean;
  onChange: (scope: RestoreScope) => void;
}

function BusinessChoices({ scope, disabled, onChange }: Pick<Props, 'scope' | 'disabled' | 'onChange'>) {
  const mask = scope.business_mask;
  const count = businessItems.filter(item => mask & item.bit).length;
  const allSelected = count === businessItems.length;
  const filterable = canFilterRoutes(mask);
  const related = Boolean(mask & relatedRoutesBit);
  const startup = Boolean(mask & startupBit);
  return <div className="restore-choice restore-business">
    <div className="restore-business-heading">
      <Checkbox checked={allSelected} indeterminate={count > 0 && !allSelected}
        aria-describedby="restore-business" disabled={disabled}
        onChange={event => onChange(setAllBusiness(scope, event.target.checked))}>
        <strong>DSP 业务配置</strong>
      </Checkbox>
      <Typography.Text type="secondary" aria-live="polite">已选 {count} / {businessItems.length} 项</Typography.Text>
    </div>
    <Typography.Text type="secondary" id="restore-business">
      可分别恢复 IEC104、Modbus 点表和连接、控制组及数据路由等。勾选「DSP 业务配置」可全选九项。
    </Typography.Text>
    <div role="group" aria-label="DSP 业务子项" className="restore-business-items">
      {businessItems.map(({ bit, label }) => <Checkbox key={bit} disabled={disabled}
        checked={Boolean(mask & bit)} onChange={event => onChange(setBusinessItem(scope, bit, event.target.checked))}>
        {label}
      </Checkbox>)}
    </div>
    {Boolean(mask & routesBit) && <div className="restore-business-routes">
      <div id="restore-route-scope"><strong>路由范围</strong></div>
      <Radio.Group aria-labelledby="restore-route-scope" aria-describedby="restore-route-impact"
        value={related ? 'related' : 'all'} disabled={disabled || !filterable}
        onChange={event => onChange(setBusinessItem(scope, relatedRoutesBit, event.target.value === 'related'))}>
        <Radio value="related">仅相关路由</Radio>
        <Radio value="all">全部路由</Radio>
      </Radio.Group>
      <Typography.Text id="restore-route-impact" type={related ? 'secondary' : 'warning'}>
        {related ? '只替换源端或目的端属于所选业务的路由，保留其他路由。'
          : filterable ? '将替换备份范围内的全部路由，包括与所选业务无关的路由。'
            : '只选数据路由会替换备份范围内的全部路由。再选其他业务可限定为相关路由。'}
      </Typography.Text>
    </div>}
    <details>
      <summary>高级选项{startup && ' · 同步所选模块自启配置'}</summary>
      <div className="restore-business-advanced">
        <Checkbox checked={startup} disabled={disabled || !count} aria-describedby="restore-startup-impact"
          onChange={event => onChange(setBusinessItem(scope, startupBit, event.target.checked))}>
          恢复模块自启动配置
        </Checkbox>
        <Typography.Text type="secondary" id="restore-startup-impact">
          {!count && '请先选择业务。'}仅同步所选业务对应模块的自启记录，数据路由对应 DataCenter。默认保留目标记录。
        </Typography.Text>
      </div>
    </details>
  </div>;
}

export default function RestoreChoices({ source, target, scope, disabled, onChange }: Props) {
  const limits = scopeLimits(source, target);
  const available = availableScope(source, target);
  const count = restoreSections.filter(({ field }) => scope[field]).length;
  const descriptions: Record<Exclude<SectionKey, 'business'>, string> = {
    dispatch: limits.dispatch || (source.address_state === 'missing'
      ? '来源未配置六个地址。恢复专网拨号和自启，保留目标地址。'
      : '恢复专网拨号、自启和 DSP 上的六个纵密业务地址。'),
    vertical: limits.vertical || '覆盖网络、路由、隧道、策略四张表，核对并补充对端加密网关证书。保留管理口和装置自身的 SM2 密钥。',
  };
  return <section className="restore-choices" aria-label="恢复范围">
    <div className="restore-choices-heading">
      <Typography.Text strong>恢复范围 · 已选 {count} 类</Typography.Text>
      <Space wrap>
        <Button disabled={disabled || scopeMask(scope) === scopeMask(available)}
          onClick={() => onChange(available)}>全选可用项</Button>
        <Button disabled={disabled || !count} onClick={() => onChange(defaultScope)}>取消全选</Button>
      </Space>
    </div>
    <div className="restore-choices-items">
      {restoreSections.map(({ key, field, label }) => key === 'business'
        ? <BusinessChoices key={key} scope={scope} disabled={disabled} onChange={onChange} />
        : <div className="restore-choice" key={key}>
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
