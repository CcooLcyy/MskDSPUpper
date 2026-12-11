export const frameEventKind = {
  ready: 1,
  rx: 2,
  tx: 3,
  writeError: 4,
  disconnected: 5,
  dropped: 6,
} as const;

export interface FrameRecord {
  conn_name: string;
  timestamp_ms: number;
  kind: number;
  apdu: number[];
  detail: string;
  dropped_count: number;
}

export type FrameUpdate = { type: 'batch'; records: FrameRecord[] }
  | { type: 'ended' }
  | { type: 'target_changed' }
  | { type: 'unsupported' }
  | { type: 'error'; message: string };

export type FrameClass = 'I' | 'S' | 'U' | 'unknown';

interface InformationObject {
  ioa: number;
  value: string;
  descriptor: string;
}

const objectLayouts: Record<number, { name: string; size: number; sequence?: boolean }> = {
  1: { name: 'M_SP_NA_1', size: 1, sequence: true },
  13: { name: 'M_ME_NC_1', size: 5, sequence: true },
  30: { name: 'M_SP_TB_1', size: 8, sequence: true },
  36: { name: 'M_ME_TF_1', size: 12, sequence: true },
  45: { name: 'C_SC_NA_1', size: 1 },
  46: { name: 'C_DC_NA_1', size: 1 },
  50: { name: 'C_SE_NC_1', size: 5 },
  100: { name: 'C_IC_NA_1', size: 1 },
  103: { name: 'C_CS_NA_1', size: 7 },
};

const uCommands: Record<number, string> = {
  0x07: 'STARTDT act',
  0x0b: 'STARTDT con',
  0x13: 'STOPDT act',
  0x23: 'STOPDT con',
  0x43: 'TESTFR act',
  0x83: 'TESTFR con',
};

const causes: Record<number, string> = {
  1: '周期/循环',
  3: '自发',
  5: '请求',
  6: '激活',
  7: '激活确认',
  8: '停止激活',
  9: '停止激活确认',
  10: '激活结束',
  20: '总召唤响应',
};

export function formatFrameHex(bytes: readonly number[]) {
  return bytes.map((byte) => byte.toString(16).toUpperCase().padStart(2, '0')).join(' ');
}

export function classifyFrame(bytes: readonly number[]): FrameClass {
  if (bytes[0] !== 0x68 || bytes.length < 6 || bytes.length > 255 || bytes[1] !== bytes.length - 2) {
    return 'unknown';
  }
  if ((bytes[2] & 1) === 0) return 'I';
  if (bytes.length !== 6) return 'unknown';
  return (bytes[2] & 3) === 1 ? 'S' : 'U';
}

function readU24(bytes: readonly number[], offset: number) {
  return bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16);
}

function readObject(typeId: number, ioa: number, data: number[], view: DataView, offset: number): InformationObject {
  const first = data[offset];
  const hex = (start: number, size: number) => formatFrameHex(data.slice(start, start + size));
  switch (typeId) {
    case 1:
    case 30: {
      const quality = `SIQ 0x${hex(offset, 1)}`;
      const descriptor = typeId === 30 ? `${quality} · CP56Time2a ${hex(offset + 1, 7)}` : quality;
      return { ioa, value: String(first & 1), descriptor };
    }
    case 13:
    case 36: {
      const quality = `QDS 0x${hex(offset + 4, 1)}`;
      const descriptor = typeId === 36 ? `${quality} · CP56Time2a ${hex(offset + 5, 7)}` : quality;
      return { ioa, value: String(view.getFloat32(offset, true)), descriptor };
    }
    case 45:
    case 46: {
      const mode = (first & 0x80) !== 0 ? '选择' : '执行';
      const qualifier = `QU ${(first >> 2) & 0x1f}`;
      return { ioa, value: String(first & (typeId === 45 ? 1 : 3)), descriptor: `${mode} · ${qualifier}` };
    }
    case 50: {
      const qos = data[offset + 4];
      const mode = (qos & 0x80) !== 0 ? '选择' : '执行';
      return { ioa, value: String(view.getFloat32(offset, true)), descriptor: `${mode} · QL ${qos & 0x7f}` };
    }
    case 100:
      return { ioa, value: String(first), descriptor: first === 20 ? 'QOI · 全站总召' : 'QOI' };
    case 103:
      return { ioa, value: hex(offset, 7), descriptor: 'CP56Time2a' };
    default:
      throw new Error(`未定义 IEC104 类型 ${typeId} 的信息对象解析`);
  }
}

interface AsduHeader {
  typeId: number;
  typeName?: string;
  sequence: boolean;
  count: number;
  cause: number;
  causeName?: string;
  negative: boolean;
  test: boolean;
  originator: number;
  commonAddress: number;
}

export interface FrameDetails {
  control: string;
  header?: AsduHeader;
  objects?: InformationObject[];
  issue?: string;
}

export function describeFrame(bytes: number[]): FrameDetails {
  const frameClass = classifyFrame(bytes);
  const receive = (bytes[4] | (bytes[5] << 8)) >> 1;
  if (frameClass === 'unknown') return { control: '未知帧', issue: 'APDU 起始字节或长度不符合 IEC104 帧格式' };
  if (frameClass === 'S') {
    const valid = bytes[2] === 1 && bytes[3] === 0 && (bytes[4] & 1) === 0;
    return valid ? { control: `N(R) ${receive}` } : { control: 'S 帧', issue: 'S 帧控制域无效' };
  }
  if (frameClass === 'U') {
    const command = uCommands[bytes[2]];
    const valid = command && bytes[3] === 0 && bytes[4] === 0 && bytes[5] === 0;
    return valid ? { control: command } : { control: 'U 帧', issue: '未识别的 U 帧控制域' };
  }
  const send = (bytes[2] | (bytes[3] << 8)) >> 1;
  const control = `N(S) ${send} · N(R) ${receive}`;
  if ((bytes[4] & 1) !== 0) return { control: 'I 帧', issue: 'I 帧控制域无效' };
  if (bytes.length < 12) return { control, issue: 'ASDU 头部不完整' };

  const typeId = bytes[6];
  const layout = objectLayouts[typeId];
  const count = bytes[7] & 0x7f;
  const sequence = (bytes[7] & 0x80) !== 0;
  const cause = bytes[8] & 0x3f;
  const header: AsduHeader = {
    typeId, typeName: layout?.name, count, sequence, cause, causeName: causes[cause],
    negative: (bytes[8] & 0x40) !== 0,
    test: (bytes[8] & 0x80) !== 0,
    originator: bytes[9],
    commonAddress: bytes[10] | (bytes[11] << 8),
  };
  if (!layout) return { control, header, issue: '此类型暂不解析信息对象，可查看原始 APDU' };
  if (sequence && !layout.sequence) return { control, header, issue: '此类型的 SQ=1 编码暂不解析' };

  const expectedLength = 12 + (sequence ? 3 : 3 * count) + layout.size * count;
  if (count === 0 || bytes.length !== expectedLength) {
    return { control, header, issue: '信息对象数与报文长度不匹配' };
  }
  const base = sequence ? readU24(bytes, 12) : 0;
  if (sequence && base + count - 1 > 0xffffff) {
    return { control, header, issue: '连续信息对象地址超过 IOA 范围' };
  }

  const objects: InformationObject[] = [];
  const view = new DataView(Uint8Array.from(bytes).buffer);
  let offset = sequence ? 15 : 12;
  for (let index = 0; index < count; index += 1) {
    const ioa = sequence ? base + index : readU24(bytes, offset);
    if (!sequence) offset += 3;
    objects.push(readObject(typeId, ioa, bytes, view, offset));
    offset += layout.size;
  }
  return { control, header, objects };
}
