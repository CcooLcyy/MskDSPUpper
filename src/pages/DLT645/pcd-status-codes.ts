const states = [
  [0, '正常发电'], [1, '出力受控'], [2, '待机'], [3, '停运'], [15, '关机'],
] as const;

// 旧平台只能保存单个位。仅识别并网箱 F.6 模板明确列出的完整编码组，保留自定义点及原生枚举。
export function expandPcdStatusCodes(protocolVersion: unknown, points: unknown[]): unknown[] {
  if (protocolVersion !== '户用三相光伏并网箱技术规范书 附录 F.6') return points;
  const indices = new Map<number, number>();
  for (const [index, entry] of points.entries()) {
    if (!entry || typeof entry !== 'object') continue;
    const point = entry as Record<string, unknown>;
    const bit = point.bit_index;
    if (point.di !== '02F10005' || point.data_type !== 'BOOL' || point.access !== 'read'
      || point.data_len !== 2 || point.byte_index !== 0 || point.enum_mask != null || point.enum_value != null
      || typeof bit !== 'number' || !Number.isInteger(bit) || bit < 0 || bit > 3
      || point.tag !== `逆变器开关机状态编码位${bit}`) continue;
    if (indices.has(bit)) return points;
    indices.set(bit, index);
  }
  if (indices.size !== 4) return points;
  const positions = new Set(indices.values());
  const first = Math.min(...positions);
  const expanded = points.filter((_, index) => !positions.has(index));
  expanded.splice(first, 0, ...states.map(([value, name]) => ({
    tag: `逆变器${name}`, di: '02F10005', data_type: 'BOOL', data_len: 2, access: 'read',
    enum_mask: 15, enum_value: value,
    note: value === 15 ? '开关机状态反馈。低四位为 1111 时表示关机，停运和待机另列。'
      : `低四位为 ${value.toString(2).padStart(4, '0')} 时表示${name}。`,
  })));
  return expanded;
}
