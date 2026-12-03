import { Button, Popconfirm } from 'antd';
import CapabilityGate from '../../offline/ui/CapabilityGate';

interface Props {
  groupName: string;
  remoteEnabled: boolean | null;
  loading: boolean;
  disabled: boolean;
  localDescription?: string;
  onChange: (remoteEnabled: boolean) => void;
}

export default function ControlRemoteOperationButton({ groupName, remoteEnabled, loading, disabled, localDescription, onChange }: Props) {
  if (remoteEnabled === null) return null;
  const targetLabel = remoteEnabled ? '就地' : '远方';
  return <CapabilityGate need="runtime.control">
    <Popconfirm
      key={`${groupName}:${targetLabel}`}
      title={`确认将控制组「${groupName}」切换至${targetLabel}？`}
      description={remoteEnabled ? localDescription : undefined}
      okText="确认切换"
      cancelText="取消"
      disabled={disabled}
      onConfirm={() => onChange(!remoteEnabled)}
    >
      <Button size="small" disabled={disabled} loading={loading}>切换至{targetLabel}</Button>
    </Popconfirm>
  </CapabilityGate>;
}
