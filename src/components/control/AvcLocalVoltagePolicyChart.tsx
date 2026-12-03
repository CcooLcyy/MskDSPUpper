import { useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from 'react';
import { Button, Input, Select, Space, Typography, theme } from 'antd';
import type { InputRef } from 'antd';
import type { AvcLocalVoltageBand, AvcLocalVoltagePolicy, AvcLocalVoltagePolicyInfo } from '../../adapters/types';
import {
  mergeAvcLocalVoltageBand,
  moveAvcLocalVoltageBoundary,
  splitAvcLocalVoltageBand,
} from '../../utils/avc-local-voltage-policy';

const MINUTES_PER_DAY = 1440;
const PLOT = { left: 92, right: 860, top: 15, bottom: 180 };
const TIME_TICKS = [0, 180, 360, 540, 720, 900, 1080, 1260, 1440];

const formatPolicyMinute = (minute: number) =>
  `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;

export function AvcLocalVoltageBandRange({ band }: { band: AvcLocalVoltageBand }) {
  return <>{formatPolicyMinute(band.start_minute)}–{formatPolicyMinute(band.end_minute)}</>;
}

const timeToMinute = (value: string) => {
  if (!/^\d{2}:\d{2}$/.test(value)) return NaN;
  const [hours, minutes] = value.split(':').map(Number);
  return hours * 60 + minutes;
};

const chartNumber = (value?: string) => {
  if (!value?.trim()) return undefined;
  const voltage = Number(value);
  return Math.abs(voltage) <= 1e100 ? voltage : undefined;
};

const xAt = (minute: number) => PLOT.left + minute / MINUTES_PER_DAY * (PLOT.right - PLOT.left);
const minuteAt = (position: number) => Math.round((position - PLOT.left) / (PLOT.right - PLOT.left) * MINUTES_PER_DAY);

type VoltageScale = { min: number; max: number };
type Bound = 'lower_voltage' | 'upper_voltage';
type Drag = {
  pointerId: number;
  index: number;
  field: Bound | 'boundary';
  scale: VoltageScale;
};
type PolicyChange = (update: (policy: AvcLocalVoltagePolicy) => AvcLocalVoltagePolicy) => void;

type Props = {
  policy: AvcLocalVoltagePolicy;
  runtime?: AvcLocalVoltagePolicyInfo;
  unit: string;
  onChange?: PolicyChange;
  selectedIndex: number;
  onSelect: (index: number) => void;
};

export default function AvcLocalVoltagePolicyChart({ policy, runtime, unit, onChange, selectedIndex, onSelect }: Props) {
  const { token } = theme.useToken();
  const svgRef = useRef<SVGSVGElement>(null);
  const lowerRef = useRef<InputRef>(null);
  const upperRef = useRef<InputRef>(null);
  const dragRef = useRef<Drag | null>(null);
  const [dragScale, setDragScale] = useState<VoltageScale | null>(null);
  const [splitTime, setSplitTime] = useState('');
  const bands = policy.bands;
  const band = bands[selectedIndex];
  const activeIndex = runtime?.active_band_index;
  const activeBand = activeIndex === undefined ? undefined : bands[activeIndex];
  const measured = chartNumber(runtime?.measured_voltage);
  const lowStop = chartNumber(runtime?.low_stop_voltage);
  const highStop = chartNumber(runtime?.high_stop_voltage);
  const entries = bands.flatMap((entry) => [chartNumber(entry.lower_voltage), chartNumber(entry.upper_voltage)]);
  const voltages = [...entries, measured, lowStop, highStop].filter((value) => value !== undefined);
  const smallest = voltages.length ? Math.min(...voltages) : 0;
  const largest = voltages.length ? Math.max(...voltages) : 1;
  const padding = (largest - smallest) * 0.12 || Math.abs(largest) * 0.05 || 0.1;
  const scale = dragScale ?? { min: smallest - padding, max: largest + padding };
  const span = scale.max - scale.min;
  const yAt = (value: number) => PLOT.bottom - (value - scale.min) / span * (PLOT.bottom - PLOT.top);

  const svgPoint = (event: ReactMouseEvent<SVGElement>) => {
    const transform = svgRef.current?.getScreenCTM();
    return transform && new DOMPoint(event.clientX, event.clientY).matrixTransform(transform.inverse());
  };

  const changeBound = (index: number, field: Bound, value: string) => {
    onChange?.((current) => {
      const entry = current.bands[index];
      return !entry || entry[field] === value ? current : {
        ...current,
        bands: current.bands.toSpliced(index, 1, { ...entry, [field]: value }),
      };
    });
  };

  const splitAt = (minute: number) => {
    const index = bands.findIndex((entry) => minute > entry.start_minute && minute < entry.end_minute);
    if (!onChange || index < 0 || !Number.isInteger(minute)) return;
    onChange((current) => splitAvcLocalVoltageBand(current, minute));
    onSelect(index + 1);
    setSplitTime('');
  };

  const beginDrag = (event: ReactPointerEvent<SVGElement>, index: number, field: Drag['field']) => {
    if (!onChange || event.button !== 0 || dragRef.current || !svgRef.current) return;
    event.preventDefault();
    event.stopPropagation();
    svgRef.current.setPointerCapture(event.pointerId);
    dragRef.current = { pointerId: event.pointerId, index, field, scale };
    setDragScale(scale);
    onSelect(index);
  };

  const moveDrag = (event: ReactPointerEvent<SVGSVGElement>) => {
    const drag = dragRef.current;
    if (!onChange || !drag || drag.pointerId !== event.pointerId) return;
    const point = svgPoint(event);
    if (!point) return;
    if (drag.field === 'boundary') {
      onChange((current) => {
        const left = current.bands[drag.index - 1];
        const right = current.bands[drag.index];
        if (!left || !right) return current;
        const earliest = left.start_minute + 1;
        const latest = right.end_minute - 1;
        return moveAvcLocalVoltageBoundary(current, drag.index, Math.max(earliest, Math.min(latest, minuteAt(point.x))));
      });
      return;
    }

    const ratio = Math.max(0, Math.min(1, (PLOT.bottom - point.y) / (PLOT.bottom - PLOT.top)));
    const range = drag.scale.max - drag.scale.min;
    const step = Math.max(1e-20, 10 ** (Math.floor(Math.log10(range)) - 2));
    const value = Math.max(0, Math.round((drag.scale.min + ratio * range) / step) * step);
    const entry = bands[drag.index];
    if (!entry) return;
    const other = chartNumber(drag.field === 'lower_voltage' ? entry.upper_voltage : entry.lower_voltage);
    if (other !== undefined && (drag.field === 'lower_voltage' ? value >= other : value <= other)) return;
    changeBound(drag.index, drag.field, String(Number(value.toPrecision(15))));
  };

  const endDrag = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (dragRef.current?.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setDragScale(null);
  };

  const splitMinute = timeToMinute(splitTime);
  const boundaryIndex = selectedIndex > 0 ? selectedIndex : 1;
  const boundary = bands[boundaryIndex]?.start_minute;
  const boundaryValue = boundary === undefined ? '' : formatPolicyMinute(boundary);

  return <Space orientation="vertical" size={10} style={{ width: '100%' }}>
    {onChange && <Typography.Text type="secondary">点击色带选中时段，点击下方时间轴拆分；拖动电压边缘和分界线可调整，点击边缘数值可精确输入。</Typography.Text>}
    <div style={{ overflowX: 'auto' }}>
      <svg
        ref={svgRef}
        aria-label={runtime ? '已应用的 24 小时电压区间' : '草稿 24 小时电压区间'}
        viewBox="0 0 900 225"
        style={{ display: 'block', width: '100%', minWidth: 560, userSelect: 'none' }}
        onPointerMove={moveDrag}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onLostPointerCapture={endDrag}
      >
        <rect x={PLOT.left} y={PLOT.top} width={PLOT.right - PLOT.left} height={PLOT.bottom - PLOT.top} fill={token.colorFillQuaternary} />
        {[0, 1, 2, 3, 4].map((tick) => {
          const voltage = scale.min + tick * span / 4;
          const position = yAt(voltage);
          return <g key={tick} fill={token.colorTextSecondary} fontSize={12}>
            <line x1={PLOT.left} x2={PLOT.right} y1={position} y2={position} stroke={token.colorBorderSecondary} />
            <text x={PLOT.left - 8} y={position} textAnchor="end" dominantBaseline="middle">
              {`${Number(voltage.toPrecision(6))}${unit ? ` ${unit}` : ''}`}
            </text>
          </g>;
        })}
        {activeBand && <rect
          x={xAt(activeBand.start_minute)} y={PLOT.top}
          width={xAt(activeBand.end_minute) - xAt(activeBand.start_minute)} height={PLOT.bottom - PLOT.top}
          fill={token.colorSuccessBg}
        />}
        {bands.map((entry, index) => {
          const left = xAt(entry.start_minute);
          const right = xAt(entry.end_minute);
          const lower = chartNumber(entry.lower_voltage);
          const upper = chartNumber(entry.upper_voltage);
          const bottom = yAt(lower ?? scale.min + span * 0.25);
          const top = yAt(upper ?? scale.min + span * 0.75);
          const selected = selectedIndex === index;
          const active = activeIndex === index;
          const color = active ? token.colorSuccess : selected ? token.colorPrimary : token.colorPrimaryBorder;
          return <g key={index} onClick={() => onSelect(index)} style={{ cursor: 'pointer' }}>
            <title>{`${formatPolicyMinute(entry.start_minute)}–${formatPolicyMinute(entry.end_minute)}：${entry.lower_voltage || '未填'}～${entry.upper_voltage || '未填'} ${unit}`}</title>
            <rect x={left} y={PLOT.top} width={right - left} height={PLOT.bottom - PLOT.top} fill="transparent" />
            <rect x={left} y={Math.min(top, bottom)} width={right - left} height={Math.max(1, Math.abs(bottom - top))}
              fill={active ? token.colorSuccessBgHover : token.colorPrimaryBg}
              stroke={color} strokeWidth={selected || active ? 2 : 1}
              strokeDasharray={lower === undefined || upper === undefined || lower >= upper ? '4 3' : undefined}
            />
            {onChange && selected && (['lower_voltage', 'upper_voltage'] as const).map((field) => {
              const isLower = field === 'lower_voltage';
              const position = isLower ? bottom : top;
              const voltage = isLower ? lower : upper;
              return <g key={field}>
                <title>{isLower ? '拖动电压下限' : '拖动电压上限'}</title>
                <line x1={left + Math.min(8, (right - left) / 4)} x2={right - Math.min(8, (right - left) / 4)}
                  y1={position} y2={position} stroke="transparent" strokeWidth={12}
                  style={{ cursor: 'ns-resize', touchAction: 'none' }} onPointerDown={(event) => beginDrag(event, index, field)}
                />
                <circle cx={(left + right) / 2} cy={position} r={4} fill={color} pointerEvents="none" />
                <text x={(left + right) / 2} y={position + (isLower ? 15 : -9)} textAnchor="middle"
                  fill={token.colorPrimaryText} fontSize={12} style={{ cursor: 'text' }}
                  onClick={() => (isLower ? lowerRef : upperRef).current?.focus({ cursor: 'all' })}
                >{voltage === undefined ? (isLower ? '设下限' : '设上限') : Number(voltage.toPrecision(6))}</text>
              </g>;
            })}
          </g>;
        })}
        {onChange && bands.slice(1).map((entry, index) => <g key={index}>
          <title>{`拖动 ${formatPolicyMinute(entry.start_minute)} 分界线`}</title>
          <line x1={xAt(entry.start_minute)} x2={xAt(entry.start_minute)}
            y1={PLOT.top} y2={PLOT.bottom} stroke={token.colorTextTertiary} strokeDasharray="3 3" pointerEvents="none"
          />
          <line x1={xAt(entry.start_minute)} x2={xAt(entry.start_minute)}
            y1={PLOT.top} y2={PLOT.bottom} stroke="transparent" strokeWidth={10}
            style={{ cursor: 'ew-resize', touchAction: 'none' }} onPointerDown={(event) => beginDrag(event, index + 1, 'boundary')}
          />
        </g>)}
        {[
          { label: '实测电压', value: measured, color: token.colorWarningText, band: undefined },
          { label: '低压停止阈值', value: lowStop, color: token.colorSuccessText, band: activeBand },
          { label: '高压停止阈值', value: highStop, color: token.colorSuccessText, band: activeBand },
        ].map((line) => line.value === undefined || (line.label !== '实测电压' && !line.band) ? null : (
          <line key={line.label}
            x1={line.band ? xAt(line.band.start_minute) : PLOT.left} x2={line.band ? xAt(line.band.end_minute) : PLOT.right}
            y1={yAt(line.value)} y2={yAt(line.value)} stroke={line.color} strokeWidth={2} strokeDasharray="5 4">
            <title>{`${line.label} ${line.value} ${unit}`}</title>
          </line>
        ))}
        {TIME_TICKS.map((minute) => <g key={minute} fill={token.colorTextSecondary} fontSize={12}>
          <line x1={xAt(minute)} x2={xAt(minute)} y1={PLOT.bottom} y2={PLOT.bottom + 5} stroke={token.colorBorder} />
          <text x={xAt(minute)} y={PLOT.bottom + 23} textAnchor="middle">{formatPolicyMinute(minute)}</text>
        </g>)}
        {onChange && <rect x={PLOT.left} y={PLOT.bottom + 5} width={PLOT.right - PLOT.left} height={30}
          fill="transparent" style={{ cursor: 'crosshair' }} onClick={(event) => {
            const point = svgPoint(event);
            if (point && event.button === 0) splitAt(minuteAt(point.x));
          }}>
          <title>点击时间轴拆分时段</title>
        </rect>}
      </svg>
    </div>
    {runtime && <Space wrap size={12}>
      <Typography.Text style={{ color: token.colorWarningText }}>┄ 实测电压</Typography.Text>
      <Typography.Text style={{ color: token.colorSuccessText }}>┄ 生效时段纠偏停止阈值</Typography.Text>
    </Space>}
    {band && <Space wrap>
      <Select
        aria-label="时段"
        value={selectedIndex}
        onChange={onSelect}
        options={bands.map((entry, index) => ({
          value: index,
          label: `${formatPolicyMinute(entry.start_minute)}–${formatPolicyMinute(entry.end_minute)}${activeIndex === index ? '（生效时段）' : ''}`,
        }))}
        style={{ minWidth: 170 }}
      />
      {onChange ? <>
        <Input ref={lowerRef} aria-label="电压下限" prefix="下限" suffix={unit} value={band.lower_voltage}
          onChange={(event) => changeBound(selectedIndex, 'lower_voltage', event.target.value)} style={{ width: 165 }} />
        <Input ref={upperRef} aria-label="电压上限" prefix="上限" suffix={unit} value={band.upper_voltage}
          onChange={(event) => changeBound(selectedIndex, 'upper_voltage', event.target.value)} style={{ width: 165 }} />
      </> : <Typography.Text>{band.lower_voltage || '—'}～{band.upper_voltage || '—'} {unit}</Typography.Text>}
    </Space>}
    {onChange && <Space wrap>
      <Input type="time" aria-label="拆分时间" value={splitTime} onChange={(event) => setSplitTime(event.target.value)}
        style={{ width: 125 }} />
      <Button disabled={!bands.some((entry) => splitMinute > entry.start_minute && splitMinute < entry.end_minute)}
        onClick={() => splitAt(splitMinute)}>按时间拆分</Button>
      {boundary !== undefined && <>
        <Input
          key={`${boundaryIndex}:${boundaryValue}`}
          type="time"
          aria-label="相邻时段分界时间"
          defaultValue={boundaryValue}
          style={{ width: 125 }}
          onPressEnter={(event) => event.currentTarget.blur()}
          onBlur={(event) => {
            const minute = timeToMinute(event.target.value);
            if (!(minute > bands[boundaryIndex - 1].start_minute && minute < bands[boundaryIndex].end_minute)) {
              event.target.value = boundaryValue;
              return;
            }
            onChange((current) => moveAvcLocalVoltageBoundary(current, boundaryIndex, minute));
          }}
        />
        <Button onClick={() => {
          onChange((current) => mergeAvcLocalVoltageBand(current, boundaryIndex));
          onSelect(boundaryIndex - 1);
        }}>合并相邻时段（保留前段限值）</Button>
      </>}
    </Space>}
  </Space>;
}
