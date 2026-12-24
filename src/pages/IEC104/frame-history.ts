import { classifyFrame, frameEventKind } from './frame-monitor.ts';
import type { FrameClass, FrameRecord } from './frame-monitor.ts';

const FOLLOW_LIMIT = 1000;

interface HistoryInfo {
  epoch: number;
  status: 'waiting' | 'connecting' | 'ready' | 'reconnecting' | 'legacy' | 'unsupported' | 'error';
  message: string;
  oldest_id: number;
  latest_id: number;
  total: number;
  dropped: number;
  stream_dropped: number;
  stream_gap: string;
  stream_gap_ms: number;
  interrupted: boolean;
}

export interface FramePage extends HistoryInfo {
  records: FrameRecord[];
}

export interface FrameRow extends Omit<FrameRecord, 'apdu'> {
  apdu: Uint8Array;
  direction?: 'RX' | 'TX';
  frameClass?: FrameClass;
}

export interface FrameHistory extends HistoryInfo {
  rows: FrameRow[];
}

export function frameScrollTarget(
  rows: FrameRow[], paused: boolean, anchor: { key: number; offset: number } | null,
) {
  if (!rows.length) return null;
  if (!paused) return { key: rows[rows.length - 1].id };
  if (!anchor) return null;
  return rows.some(row => row.id === anchor.key) ? anchor : { top: 0 };
}

function makeRow(record: FrameRecord): FrameRow {
  const direction = record.kind === frameEventKind.rx ? 'RX' : record.kind === frameEventKind.tx ? 'TX' : undefined;
  return {
    ...record,
    direction,
    frameClass: direction ? classifyFrame(record.apdu) : undefined,
    // 暂停时可能积累较多记录。原始字节紧凑保存，仅对虚拟列表可见行生成 HEX。
    apdu: Uint8Array.from(record.apdu),
  };
}

export function frameHistoryCursor(history: FrameHistory | undefined, older: boolean) {
  if (!history) return {};
  const { epoch, rows } = history;
  if (!rows.length) return history.latest_id === 0 ? { epoch, after: 0 } : {};
  // 加载历史页时后台可能已经接收新帧。只按列表中实际合并的编号前进。
  return older ? { epoch, before: rows[0].id } : { epoch, after: rows[rows.length - 1].id };
}

export function mergeFrameHistory(
  previous: FrameHistory | undefined, page: FramePage, older: boolean, follow: boolean,
): FrameHistory {
  const { records, ...info } = page;
  let rows = previous && previous.epoch === page.epoch ? previous.rows : [];
  if (!page.total && rows.length) rows = [];
  if (rows.length && rows[0].id < page.oldest_id) {
    // 连接内的本机编号连续。只淘汰已被本机缓存轮换的部分。
    rows = rows.slice(page.oldest_id - rows[0].id);
  }
  if (records.length) {
    if (!rows.length) {
      rows = records.map(makeRow);
    } else if (older) {
      rows = [...records.filter(record => record.id < rows[0].id).map(makeRow), ...rows];
    } else {
      const last = rows[rows.length - 1].id;
      rows = [...rows, ...records.filter(record => record.id > last).map(makeRow)];
    }
  }
  if (follow && rows.length > FOLLOW_LIMIT) rows = rows.slice(-FOLLOW_LIMIT);
  if (previous && previous.rows === rows
    && (Object.keys(info) as (keyof HistoryInfo)[]).every(key => previous[key] === info[key])) return previous;
  return { ...info, rows };
}
