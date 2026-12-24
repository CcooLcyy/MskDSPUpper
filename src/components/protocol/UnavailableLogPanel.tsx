import { Card, Empty } from 'antd';

type UnavailableLogPanelProps = {
  title: '报文日志' | '控制日志';
  source: string;
};

export default function UnavailableLogPanel({ title, source }: UnavailableLogPanelProps) {
  return (
    <Card title={title} size="small" className="protocol-log-card">
      <div className="protocol-log-scroll">
        <Empty
          className="protocol-log-empty"
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description={<><strong>{source}</strong>此页暂不提供实时{title}。</>}
        />
      </div>
    </Card>
  );
}
