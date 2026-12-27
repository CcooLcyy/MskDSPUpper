import { useCallback, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import type { DcSourcePointUpdate } from '../../adapters';
import {
  renderProtocolRealtimeQualityCell,
  renderProtocolRealtimeTimestampCell,
  renderProtocolRealtimeValueCell,
  type ProtocolRealtimeCellRevision,
  type RealtimeCells,
} from './protocol-realtime';

interface Props {
  cells: RealtimeCells;
  tag: string;
  field: keyof ProtocolRealtimeCellRevision;
  children?: (update: DcSourcePointUpdate | undefined, revision: number | undefined) => ReactNode;
}

const renderers = {
  value: renderProtocolRealtimeValueCell,
  timestamp: renderProtocolRealtimeTimestampCell,
  quality: renderProtocolRealtimeQualityCell,
};

export default function RealtimeCell({ cells, tag, field, children }: Props) {
  const subscribe = useCallback((notify: () => void) => cells.subscribe(tag, field, notify), [cells, tag, field]);
  const snapshot = useCallback(() => cells.revision(tag, field), [cells, tag, field]);
  const revision = useSyncExternalStore(subscribe, snapshot, snapshot);
  const update = cells.read(tag);
  return children ? children(update, revision) : renderers[field](update, revision);
}
