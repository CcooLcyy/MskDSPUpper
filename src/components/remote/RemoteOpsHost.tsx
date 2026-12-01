import { useRef, useState } from 'react';
import { ConfigProvider } from 'antd';
import { RemoteOpsPage, RouteSuspense } from '../../route-components';

export default function RemoteOpsHost({ visible }: { visible: boolean }) {
  const [visited, setVisited] = useState(visible);
  const container = useRef<HTMLDivElement>(null);
  if (visible && !visited) setVisited(true);
  if (!visited) return null;

  return (
    <div ref={container} style={{
      display: visible ? 'flex' : 'none',
      flex: '1 1 0',
      flexDirection: 'column',
      minWidth: 0,
      minHeight: 0,
      position: 'relative',
    }}>
      <ConfigProvider getPopupContainer={() => container.current ?? document.body}>
        <RouteSuspense>
          <RemoteOpsPage visible={visible} />
        </RouteSuspense>
      </ConfigProvider>
    </div>
  );
}
