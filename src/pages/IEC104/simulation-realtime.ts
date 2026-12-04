import type {
  DcPointValue,
  DcSourcePointUpdate,
  Iec104Point,
  Iec104SimulationPoint,
  Iec104SimulationSnapshot,
} from '../../adapters';
import { parseDecimal20Units, roundDecimalUnitsHalfAway } from '../../utils/decimal-input.ts';
import { POINT_TYPE_FLOAT, POINT_TYPE_SINGLE } from './batch-edit.ts';
import { resolveIec104PointDecimalText } from './decimal-input.ts';
import { getIec104FixedValueError } from './fixed-value.ts';

const DECIMAL20_ONE = 10n ** 20n;
const DECIMAL20_LIMIT = 10n ** 120n;
const IEC104_SHORT_FLOAT_MAX = 3.4028234663852886e38;

export type Iec104RuntimeDisplay = {
  update: DcSourcePointUpdate | null | undefined;
  simulated: boolean;
};

function toSimulationUpdate(point: Iec104SimulationPoint): DcSourcePointUpdate {
  let value: DcPointValue | null;
  if (point.point_type === 2) {
    value = point.bool_value == null
      ? null
      : { type: 'Bool', value: point.bool_value };
  } else {
    value = point.double_value == null
      ? null
      : { type: 'Double', value: point.double_value };
  }

  return {
    conn_id: 0,
    tag: point.tag,
    value,
    ts_ms: point.ts_ms,
    quality: point.quality,
    sequence: 0,
  };
}

export function buildIec104SimulationUpdates(
  snapshot: Iec104SimulationSnapshot | null | undefined,
): Map<string, DcSourcePointUpdate> {
  return new Map<string, DcSourcePointUpdate>(
    (snapshot?.points ?? []).map((point): [string, DcSourcePointUpdate] => [point.tag, toSimulationUpdate(point)]),
  );
}

export function resolveIec104RuntimeDisplay(
  tag: string,
  simulationUpdates: ReadonlyMap<string, DcSourcePointUpdate>,
  realtimeUpdate: DcSourcePointUpdate | null | undefined,
  fixedValueEnabled = false,
): Iec104RuntimeDisplay {
  // 固定上报点忽略临时模拟，时间和品质仍读取源数据。
  if (fixedValueEnabled) return { update: realtimeUpdate, simulated: false };
  const simulationUpdate = simulationUpdates.get(tag);
  return simulationUpdate
    ? { update: simulationUpdate, simulated: true }
    : { update: realtimeUpdate, simulated: false };
}

function toShortFloatValue(value: number): DcPointValue | null {
  if (!Number.isFinite(value) || Math.abs(value) > IEC104_SHORT_FLOAT_MAX) return null;
  return { type: 'Double', value: Math.fround(value) };
}

export function resolveIec104SlaveReportPreview(
  point: Iec104Point,
  display: Iec104RuntimeDisplay,
): DcPointValue | null {
  if (point.fixed_value_enabled) {
    const value = point.fixed_value;
    if (value == null || getIec104FixedValueError(point)) return null;
    return point.point_type === POINT_TYPE_SINGLE
      ? { type: 'Bool', value: value !== 0 }
      : toShortFloatValue(value);
  }

  const value = display.update?.value;
  if (!value || value.type === 'String' || value.type === 'Bytes') return null;

  try {
    if (point.point_type === POINT_TYPE_SINGLE) {
      const state = value.type === 'Decimal'
        ? parseDecimal20Units(value.value, '源值') !== 0n
        : Boolean(value.value);
      return { type: 'Bool', value: state };
    }
    if (point.point_type !== POINT_TYPE_FLOAT) return null;
    if (display.simulated) return value.type === 'Double' ? toShortFloatValue(value.value) : null;

    // 与下位机一致，反算先按 Decimal20 处理，再转为报文短浮点数。
    const source = parseDecimal20Units(String(value.type === 'Bool' ? Number(value.value) : value.value), '源值');
    const offset = parseDecimal20Units(resolveIec104PointDecimalText(point, 'offset'), '偏移量');
    const scale = parseDecimal20Units(resolveIec104PointDecimalText(point, 'scale'), '缩放系数') || DECIMAL20_ONE;
    const shifted = source - offset;
    const magnitude = shifted < 0n ? -shifted : shifted;
    if (magnitude >= DECIMAL20_LIMIT) return null;
    const divisor = scale < 0n ? -scale : scale;
    const quotient = roundDecimalUnitsHalfAway(magnitude * DECIMAL20_ONE, divisor);
    const reportUnits = (shifted < 0n) !== (scale < 0n) ? -quotient : quotient;
    return toShortFloatValue(Number(reportUnits) / Number(DECIMAL20_ONE));
  } catch {
    return null;
  }
}
