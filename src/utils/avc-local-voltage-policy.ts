import type { AvcLocalVoltagePolicy } from '../adapters/types';
import { formatDecimal20Units, parseDecimal20Units } from './decimal-input.ts';

const MINUTES_PER_DAY = 1440;

export const makeAvcLocalVoltagePolicy = (): AvcLocalVoltagePolicy => ({
  bands: [{ start_minute: 0, end_minute: MINUTES_PER_DAY, lower_voltage: '', upper_voltage: '' }],
  kp: '',
  measurement_resolution: '',
  manual_margin: '',
});

export function splitAvcLocalVoltageBand(policy: AvcLocalVoltagePolicy, minute: number): AvcLocalVoltagePolicy {
  if (!Number.isInteger(minute)) return policy;
  const index = policy.bands.findIndex((band) => minute > band.start_minute && minute < band.end_minute);
  if (index < 0) return policy;
  const band = policy.bands[index];
  const bands = policy.bands.toSpliced(index, 1, { ...band, end_minute: minute }, { ...band, start_minute: minute });
  return { ...policy, bands };
}

export function moveAvcLocalVoltageBoundary(
  policy: AvcLocalVoltagePolicy, rightBandIndex: number, minute: number,
): AvcLocalVoltagePolicy {
  const left = policy.bands[rightBandIndex - 1];
  const right = policy.bands[rightBandIndex];
  if (!left || !right || !Number.isInteger(minute) || minute <= left.start_minute
    || minute >= right.end_minute || minute === right.start_minute) return policy;
  const bands = policy.bands.toSpliced(
    rightBandIndex - 1, 2, { ...left, end_minute: minute }, { ...right, start_minute: minute },
  );
  return { ...policy, bands };
}

export function mergeAvcLocalVoltageBand(policy: AvcLocalVoltagePolicy, rightBandIndex: number): AvcLocalVoltagePolicy {
  const left = policy.bands[rightBandIndex - 1];
  const right = policy.bands[rightBandIndex];
  if (!left || !right) return policy;
  return {
    ...policy,
    bands: policy.bands.toSpliced(rightBandIndex - 1, 2, { ...left, end_minute: right.end_minute }),
  };
}

interface PolicyThresholds {
  margin: string;
  low_stop_voltage: string;
  high_stop_voltage: string;
}

const decimal = (value: string, label: string): bigint => {
  const units = parseDecimal20Units(value, label);
  formatDecimal20Units(units, label);
  return units;
};

const positiveDecimal = (value: string, label: string): bigint => {
  const units = decimal(value, label);
  if (units <= 0n) throw new Error(`${label}必须大于零`);
  return units;
};

export function validateAvcLocalVoltagePolicy(
  policy: AvcLocalVoltagePolicy,
): { error: string | null; thresholds: PolicyThresholds[] } {
  try {
    positiveDecimal(policy.kp, '比例系数 Kp');
    const manual = policy.manual_margin === '' ? null : positiveDecimal(policy.manual_margin, '回区间裕量');
    const resolution = manual === null ? positiveDecimal(policy.measurement_resolution, '电压量测分辨率') : 0n;
    const divisor = 5n * resolution;
    let minute = 0;
    const thresholds = policy.bands.map((band, index) => {
      if (band.start_minute !== minute || !Number.isInteger(band.end_minute)
        || band.end_minute <= minute || band.end_minute > MINUTES_PER_DAY) {
        throw new Error('时段必须按顺序连续覆盖全天，不能重叠或留空');
      }
      minute = band.end_minute;

      const prefix = `时段 ${index + 1}`;
      const lower = decimal(band.lower_voltage, `${prefix}电压下限`);
      const upper = decimal(band.upper_voltage, `${prefix}电压上限`);
      if (lower < 0n || upper <= lower) throw new Error(`${prefix}电压上下限无效`);
      const width = upper - lower;
      const margin = manual ?? ((width + divisor - 1n) / divisor) * resolution;
      if (margin * 2n >= width) throw new Error(`${prefix}回区间裕量必须小于区间宽度的一半`);
      return {
        margin: formatDecimal20Units(margin, '回区间裕量'),
        low_stop_voltage: formatDecimal20Units(lower + margin, '低压停止阈值'),
        high_stop_voltage: formatDecimal20Units(upper - margin, '高压停止阈值'),
      };
    });
    if (minute !== MINUTES_PER_DAY) throw new Error('时段必须连续覆盖全天');
    return { error: null, thresholds };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error), thresholds: [] };
  }
}
