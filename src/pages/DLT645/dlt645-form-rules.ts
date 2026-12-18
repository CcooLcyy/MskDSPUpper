interface BoolFields {
  byte_index?: number | null;
  bit_index?: number | null;
  enum_mask?: number | null;
  enum_value?: number | null;
}

export interface Dlt645PointLike extends BoolFields {
  tag: string;
  di: string;
  data_len?: number | null;
  data_type?: number | null;
}

export type Dlt645PointConflict = 'tag' | 'di' | 'di_bit' | 'di_enum' | 'di_length' | null;

export function isDlt645EnumValid(mask: number | null | undefined, value: number | null | undefined): boolean {
  return mask != null && Number.isInteger(mask) && mask >= 1 && mask <= 65535
    && value != null && Number.isInteger(value) && value >= 0 && value <= 65535 && (value & mask) === value;
}

export function dlt645BoolFormValues(point: BoolFields = {}) {
  return {
    bool_mode: point.enum_mask == null ? 'bit' : 'enum',
    byte_index: point.byte_index ?? null,
    bit_index: point.bit_index ?? null,
    enum_mask: point.enum_mask ?? null,
    enum_value: point.enum_value ?? null,
  };
}

export function resolveDlt645BoolFields(values: BoolFields & { data_type?: number; bool_mode?: string }) {
  const useEnum = values.data_type === 1 && values.bool_mode === 'enum';
  const useBit = values.data_type === 1 && !useEnum;
  return {
    byte_index: useBit ? values.byte_index ?? null : null,
    bit_index: useBit ? values.bit_index ?? null : null,
    enum_mask: useEnum ? values.enum_mask ?? null : null,
    enum_value: useEnum ? values.enum_value ?? null : null,
  };
}

export function describeDlt645Bool(point: BoolFields): string | null {
  if (point.enum_mask != null && point.enum_value != null) {
    return `掩码 ${point.enum_mask} · 匹配值 ${point.enum_value}`;
  }
  return point.bit_index == null ? null : `B${point.byte_index ?? 0}.b${point.bit_index}`;
}

function isBitPoint(point: Dlt645PointLike): boolean {
  return point.data_type === 1 && point.bit_index != null;
}

function isEnumPoint(point: Dlt645PointLike): boolean {
  return point.data_type === 1 && point.enum_mask != null && point.enum_value != null;
}

/** 按 DLT645 点表约束查找当前候选点与已有点位的首个冲突。 */
export function findDlt645PointConflict(
  candidate: Dlt645PointLike,
  existingPoints: readonly Dlt645PointLike[],
  editingIndex = -1,
): Dlt645PointConflict {
  const candidateTag = candidate.tag.trim();
  const candidateDi = candidate.di.trim().toUpperCase();
  for (const [index, existing] of existingPoints.entries()) {
    if (index === editingIndex) {
      continue;
    }

    if (candidateTag && existing.tag.trim() === candidateTag) {
      return 'tag';
    }
    if (!candidateDi || existing.di.trim().toUpperCase() !== candidateDi) {
      continue;
    }

    const candidateIsBit = isBitPoint(candidate);
    const existingIsBit = isBitPoint(existing);
    if ((!candidateIsBit && !isEnumPoint(candidate)) || (!existingIsBit && !isEnumPoint(existing))) {
      return 'di';
    }
    if (candidate.data_len !== existing.data_len) {
      return 'di_length';
    }
    if (candidateIsBit && existingIsBit && (candidate.byte_index ?? 0) === (existing.byte_index ?? 0)
      && candidate.bit_index === existing.bit_index) {
      return 'di_bit';
    }
    if (isEnumPoint(candidate) && isEnumPoint(existing)
      && candidate.enum_mask === existing.enum_mask && candidate.enum_value === existing.enum_value) {
      return 'di_enum';
    }
  }
  return null;
}
