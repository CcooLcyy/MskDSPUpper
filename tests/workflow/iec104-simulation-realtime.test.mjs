import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
  buildIec104SimulationUpdates,
  resolveIec104RuntimeDisplay,
  resolveIec104SlaveReportPreview,
} from '../../src/pages/IEC104/simulation-realtime.ts';

const pageSource = readFileSync(new URL('../../src/pages/IEC104/index.tsx', import.meta.url), 'utf8');

const realtimeUpdate = {
  conn_id: 7,
  tag: '全站有功',
  value: { type: 'Double', value: 88.5 },
  ts_ms: 1_700_000_000_000,
  quality: 1,
  sequence: 9,
};

const telemetry = {
  point_type: 1,
  business_type: 2,
  scale: 0.1,
  offset: 0,
  scale_decimal: '0.1',
  offset_decimal: '0',
};

// 验证固定点的源值显示不被旧模拟快照覆盖，也不能被标为模拟数据。
test('IEC104 固定上报点的源值显示忽略临时模拟快照', () => {
  const updates = buildIec104SimulationUpdates({ conn_name: '从站', points: [{
    tag: '全站有功', point_type: 1, bool_value: null, double_value: 123,
    quality: 0, ts_ms: 1_800_000_000_000,
  }] });
  assert.deepEqual(resolveIec104RuntimeDisplay('全站有功', updates, realtimeUpdate, true), {
    update: realtimeUpdate, simulated: false,
  });
  assert.deepEqual(resolveIec104RuntimeDisplay('全站有功', updates, undefined, true), {
    update: undefined, simulated: false,
  });
  assert.deepEqual(
    resolveIec104SlaveReportPreview(
      { ...telemetry, fixed_value_enabled: true, fixed_value: 0 },
      resolveIec104RuntimeDisplay('全站有功', updates, undefined, true),
    ),
    { type: 'Double', value: 0 },
  );
});

// 验证同一 Tag 同时存在实时值和模拟值时，运行视图选择模拟值与模拟时间。
test('IEC104 simulation values override DataCenter realtime values by tag', () => {
  const simulationUpdates = buildIec104SimulationUpdates({
    conn_name: '主站',
    points: [
      {
        tag: '全站有功',
        point_type: 1,
        bool_value: null,
        double_value: 1.25,
        quality: 0,
        ts_ms: 1_800_000_000_000,
      },
      {
        tag: '断路器状态',
        point_type: 2,
        bool_value: false,
        double_value: null,
        quality: 0,
        ts_ms: 1_800_000_000_001,
      },
    ],
  });

  assert.deepEqual(
    resolveIec104RuntimeDisplay('全站有功', simulationUpdates, realtimeUpdate),
    {
      update: {
        conn_id: 0,
        tag: '全站有功',
        value: { type: 'Double', value: 1.25 },
        ts_ms: 1_800_000_000_000,
        quality: 0,
        sequence: 0,
      },
      simulated: true,
    },
  );
  assert.deepEqual(
    resolveIec104RuntimeDisplay('断路器状态', simulationUpdates, undefined),
    {
      update: {
        conn_id: 0,
        tag: '断路器状态',
        value: { type: 'Bool', value: false },
        ts_ms: 1_800_000_000_001,
        quality: 0,
        sequence: 0,
      },
      simulated: true,
    },
  );
  assert.deepEqual(
    resolveIec104SlaveReportPreview(
      telemetry, resolveIec104RuntimeDisplay('全站有功', simulationUpdates, realtimeUpdate),
    ),
    { type: 'Double', value: 1.25 },
  );
});

// 验证实时工程量先按 Decimal20 反算，再转换为报文的短浮点数。
test('IEC104 从站上送值预览保留十进制精度并兼容旧系数配置', () => {
  const display = {
    update: { ...realtimeUpdate, value: { type: 'Decimal', value: '10000000000000001.4' } },
    simulated: false,
  };
  assert.deepEqual(
    resolveIec104SlaveReportPreview(
      { ...telemetry, offset_decimal: '10000000000000000.4' }, display,
    ),
    { type: 'Double', value: 10 },
  );
  assert.deepEqual(
    resolveIec104SlaveReportPreview(
      { ...telemetry, scale_decimal: '', scale: 0, offset_decimal: '', offset: 0.3 },
      { update: realtimeUpdate, simulated: false },
    ),
    { type: 'Double', value: Math.fround(88.2) },
  );
});

// 验证超出短浮点数范围的遥测显示空值，遥信只按布尔状态显示。
test('IEC104 从站上送值预览区分浮点范围和遥信布尔值', () => {
  const display = {
    update: { ...realtimeUpdate, value: { type: 'Double', value: 3.4028235e38 } },
    simulated: false,
  };
  assert.equal(resolveIec104SlaveReportPreview({ ...telemetry, scale_decimal: '1' }, display), null);
  assert.deepEqual(
    resolveIec104SlaveReportPreview({ ...telemetry, point_type: 2, business_type: 1 }, display),
    { type: 'Bool', value: true },
  );
  assert.equal(resolveIec104SlaveReportPreview(telemetry, { update: undefined, simulated: false }), null);
});

// 验证模拟快照不包含当前 Tag 时，运行视图保持 DataCenter 实时数据。
test('IEC104 runtime falls back to DataCenter when a tag has no simulation value', () => {
  const simulationUpdates = buildIec104SimulationUpdates({
    conn_name: '主站',
    points: [
      {
        tag: '断路器状态',
        point_type: 2,
        bool_value: true,
        double_value: null,
        quality: 0,
        ts_ms: 1_800_000_000_001,
      },
    ],
  });

  assert.deepEqual(
    resolveIec104RuntimeDisplay('全站有功', simulationUpdates, realtimeUpdate),
    {
      update: realtimeUpdate,
      simulated: false,
    },
  );
});

// 验证 IEC104 运行视图接入模拟值选择逻辑，并在质量列标识模拟数据。
test('IEC104 runtime columns use the simulation display resolver', () => {
  assert.match(pageSource, /buildIec104SimulationUpdates\(activeSimulationSnapshot\)/);
  assert.match(pageSource, /simulationSnapshot\?\.conn_name === selectedConn/);
  assert.equal((pageSource.match(/resolveIec104RuntimeDisplay\(/g) ?? []).length, 3);
  assert.match(pageSource, /title: selectedSlaveStation \? '上送值预览' : '实时值'/);
  assert.match(pageSource, /resolveIec104SlaveReportPreview\(record, display\)/);
  assert.match(
    pageSource,
    /if \(pointTableView === 'runtime'\) \{\s*return \[\s*tagColumn,\s*ioaColumn,\s*realtimeValueColumn,\s*realtimeTimestampColumn,\s*realtimeQualityColumn,[^\]]*\bremoteControlColumn\b/,
  );
  assert.match(
    pageSource,
    /display\.simulated[\s\S]*<Tag color="warning">模拟<\/Tag>[\s\S]*renderProtocolRealtimeQualityCell\(display\.update/,
  );
  assert.match(pageSource, /const connectionActionsDisabled = simulationLoading/);
  assert.match(pageSource, /const actionsDisabled = connectionActionsDisabled \|\| pointsLoading/);
  assert.match(pageSource, /setSimulationSnapshot\(\{ conn_name: selectedConn, points: \[\] \}\)/);
});

// 验证模拟面板提供四种遥信模式，并将所选模式传给生成接口。
test('IEC104 simulation panel exposes deterministic boolean modes', () => {
  assert.match(pageSource, /boolMode: simulationBoolMode/);
  assert.match(pageSource, /value: 'random', label: '遥信随机值'/);
  assert.match(pageSource, /value: 'all_true', label: '遥信全部 true'/);
  assert.match(pageSource, /value: 'all_false', label: '遥信全部 false'/);
  assert.match(pageSource, /value: 'invert_current', label: '遥信按当前值取反'/);
  assert.match(pageSource, /当前模拟值[\s\S]*DataCenter 最新值[\s\S]*缺少当前值/);
});
