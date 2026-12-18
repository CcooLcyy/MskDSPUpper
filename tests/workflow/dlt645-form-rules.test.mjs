import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
  describeDlt645Bool, dlt645BoolFormValues, findDlt645PointConflict, resolveDlt645BoolFields,
} from '../../src/pages/DLT645/dlt645-form-rules.ts';
import { buildPcdPreview, parsePcdTemplate } from '../../src/pages/DLT645/pcd-template.ts';
import {
  createDlt645EngineeringFields,
  normalizeDlt645Block,
  normalizeDlt645PointEngineeringFields,
  resolveDlt645EngineeringDecimalText,
} from '../../src/pages/DLT645/dlt645-decimal.ts';

const dlt645Source = readFileSync(new URL('../../src/pages/DLT645/index.tsx', import.meta.url), 'utf8');

// 验证普通 DLT645 点位不能复用其他点位的 DI。
test('DLT645 普通点位检测 DI 冲突', () => {
  const conflict = findDlt645PointConflict(
    { tag: 'power_copy', di: '02010100', data_len: 4, data_type: 6, byte_index: null, bit_index: null },
    [{ tag: 'power', di: '02010100', data_len: 4, data_type: 6, byte_index: null, bit_index: null }],
  );
  assert.equal(conflict, 'di');
});

// 验证 Tag 冲突优先于 DI 冲突，编辑当前点位时允许保留原 Tag 和 DI。
test('DLT645 点位检测 Tag 冲突并跳过当前编辑项', () => {
  const existing = { tag: 'power', di: '02010100', data_len: 4, data_type: 6, byte_index: null, bit_index: null };
  assert.equal(
    findDlt645PointConflict({ ...existing, di: '02010200' }, [existing]),
    'tag',
  );
  assert.equal(findDlt645PointConflict(existing, [existing], 0), null);
});

// 验证 DLT645 BOOL bit 点允许不同 bit，共用同一 DI 时仍检查长度和 bit 重复。
test('DLT645 BOOL bit 点检测 byte、bit 和长度冲突', () => {
  const existing = { tag: 'status_0', di: '02010100', data_len: 2, data_type: 1, byte_index: 0, bit_index: 0 };
  assert.equal(
    findDlt645PointConflict(
      { ...existing, tag: 'status_1', bit_index: 1 },
      [existing],
    ),
    null,
  );
  assert.equal(
    findDlt645PointConflict(
      { ...existing, tag: 'status_dup' },
      [existing],
    ),
    'di_bit',
  );
  assert.equal(
    findDlt645PointConflict(
      { ...existing, tag: 'status_len', bit_index: 1, data_len: 4 },
      [existing],
    ),
    'di_length',
  );
});

// 验证 DLT645 页面接入 Tag 和 DI 的前端冲突校验，避免仅依赖下位机返回错误。
test('DLT645 页面接入点位重复校验', () => {
  assert.match(dlt645Source, /findDlt645PointConflict\(/);
  assert.match(dlt645Source, /tag: point\.tag/);
  assert.match(dlt645Source, /useEffect\(\(\) => \{[\s\S]*pointForm\.setFields\(\[\{ name: 'tag', errors: \['标签已存在'\] \}\]\)/);
  assert.match(dlt645Source, /标签已存在/);
  assert.match(dlt645Source, /DI.*已存在|DI.*冲突/);
});

// 验证 DLT645 单点工程量构造保留 20 位小数原文，并同步派生旧 number 字段。
test('DLT645 单点工程量保留精确十进制原文', () => {
  const fields = createDlt645EngineeringFields({
    scale: '0.12345678901234567890',
    offset: '-2.00000000000000000001',
    deadband: '1e-20',
  });

  assert.equal(fields.scale_decimal, '0.12345678901234567890');
  assert.equal(fields.offset_decimal, '-2.00000000000000000001');
  assert.equal(fields.deadband_decimal, '1e-20');
  assert.equal(fields.scale, Number('0.12345678901234567890'));
});

// 验证旧 DLT645 点位回退 number，新点位优先读取精确文本。
test('DLT645 单点兼容旧点表并优先读取十进制文本', () => {
  const point = {
    tag: 'voltage',
    di: '02010100',
    data_len: 2,
    data_type: 4,
    access: 1,
    scale: 0.1,
    offset: 0,
    deadband: 0.01,
    scale_decimal: '',
    offset_decimal: '',
    deadband_decimal: '',
    byte_index: null,
    bit_index: null,
  };

  assert.equal(resolveDlt645EngineeringDecimalText(point, 'scale'), '0.1');
  const normalized = normalizeDlt645PointEngineeringFields({
    ...point,
    scale_decimal: '0.10000000000000000001',
  });
  assert.equal(normalized.scale_decimal, '0.10000000000000000001');
  assert.equal(normalized.offset_decimal, '0');
  assert.equal(normalized.deadband_decimal, '0.01');
});

// 验证数据块归一化覆盖全部子项，供连接复制和配置导入导出保持十进制原文。
test('DLT645 数据块复制保留所有子项的十进制文本', () => {
  const block = normalizeDlt645Block({
    block_di: '00010000',
    block_data_len: 4,
    items: [{
      tag: 'active_power',
      data_len: 4,
      data_type: 4,
      access: 1,
      scale: Number('0.00000000000000000001'),
      offset: 0,
      deadband: 0,
      scale_decimal: '0.00000000000000000001',
      offset_decimal: '0.00000000000000000000',
      deadband_decimal: '0',
      trim_right_space: null,
      byte_index: null,
      bit_index: null,
    }],
  });

  assert.equal(block.items[0].scale_decimal, '0.00000000000000000001');
  assert.equal(block.items[0].offset_decimal, '0.00000000000000000000');
});

test('PCD 模板识别已有单点和原有数据块，拒绝子项冲突或块列表改序', () => {
  const source = {
    schema_version: 1, protocol: 'DLT645', protocol_variant: 'PCD',
    points: [{ tag: '有功功率', di: '02030000', data_len: 4, data_type: 'BCD', access: 'read', scale_decimal: '0.001' }],
    blocks: [{
      name: '三相电压', block_di: '0201FF00', block_data_len: 9,
      items: ['A相', 'B相', 'C相'].map((phase) => ({
        tag: `${phase}电压`, data_len: 3, data_type: 'BCD', access: 'read', scale_decimal: '0.01',
      })),
    }],
  };
  const template = parsePcdTemplate(JSON.stringify(source));
  assert.equal(template.pointCount, 4);
  const point = { ...template.points[0].point, scale_decimal: '0.00100' };
  const block = template.blocks[0].block;
  assert.deepEqual(
    buildPcdPreview(template, { conn_name: 'PCD', points: [point], blocks: [block] }).map((row) => row.status),
    ['existing', 'existing'],
  );
  const swapped = { ...block, block_di: block.block_di.toLowerCase(), items: [...block.items].reverse() };
  assert.deepEqual(
    buildPcdPreview(template, { conn_name: 'PCD', points: [point], blocks: [swapped] }).map((row) => row.status),
    ['existing', 'conflict'],
  );
  assert.deepEqual(
    buildPcdPreview(template, {
      conn_name: 'PCD', points: [{ ...point, tag: 'A相电压', di: '02010100' }], blocks: [],
    }).map((row) => row.status),
    ['add', 'conflict'],
  );
  assert.throws(() => parsePcdTemplate(JSON.stringify({
    ...source, blocks: [{ ...source.blocks[0], block_data_len: 8 }],
  })), /子项长度之和/);
});

const running = {
  tag: '正常发电', di: '02F10005', data_len: 2, data_type: 'BOOL', access: 'read', enum_mask: 15, enum_value: 0,
};
const parseStatus = (points, blocks = []) => parsePcdTemplate(JSON.stringify({
  schema_version: 1, protocol: 'DLT645', protocol_variant: 'PCD', points, blocks,
}));

test('PCD 状态字允许不同枚举和取位共存，预览识别旧整字及重复定义', () => {
  const online = { tag: '通信在线', di: running.di, data_len: 2, data_type: 'BOOL', access: 'read', bit_index: 4 };
  const template = parseStatus([running, { ...running, tag: '关机', enum_value: 15 }, online]);
  assert.equal(template.pointCount, 3);
  const [normal, , bit] = template.points.map(({ point }) => point);
  const preview = (...points) => buildPcdPreview(template, { conn_name: 'PCD', points, blocks: [] });
  assert.deepEqual(preview(bit, normal).map((row) => row.status), ['existing', 'add', 'existing']);
  assert.equal(preview({ ...normal, enum_value: 1 })[0].status, 'conflict');
  assert.equal(preview({ ...normal, enum_mask: 7 })[0].status, 'conflict');
  assert.equal(preview({ ...normal, tag: '不同掩码', enum_mask: 7 })[0].status, 'add');
  assert.equal(preview({ ...normal, tag: '重复定义' })[0].status, 'conflict');
  assert.equal(preview({ ...bit, data_len: 4 })[0].status, 'conflict');
  const old = { ...normal, tag: '运行状态字', data_type: 2, enum_mask: null, enum_value: null };
  assert.ok(preview(old).every((row) => row.status === 'conflict' && row.reason.includes('运行状态字')));
  assert.throws(() => parseStatus([running, { ...running, tag: '重复' }]), /冲突/);
});

test('DLT645 掩码匹配只允许 2 字节只读 BOOL 单点，且值不能超出掩码', () => {
  for (const patch of [
    { enum_mask: null }, { enum_value: undefined }, { enum_mask: 0 }, { enum_mask: 65536 },
    { enum_mask: 3.5 }, { enum_value: -1 }, { enum_value: 65536 }, { enum_value: 1.5 },
    { enum_mask: 5, enum_value: 2 }, { byte_index: 0 }, { bit_index: 0 },
    { data_len: 1 }, { data_len: 4 }, { data_type: 'UINT16' }, { access: 'readwrite' },
  ]) {
    assert.throws(() => parseStatus([{ ...running, ...patch }]), /掩码|枚举/, JSON.stringify(patch));
  }
  assert.throws(() => parseStatus([], [{
    name: '块', block_di: '02F1FF00', block_data_len: 2, items: [running],
  }]), /掩码|枚举/);
  assert.equal(parseStatus([{ ...running, enum_mask: 65535, enum_value: 65535 }]).points[0].point.enum_value, 65535);
});

test('DLT645 枚举点编辑和复制保留零值，切换解析方式清除互斥字段', () => {
  const point = parseStatus([running]).points[0].point;
  const form = { data_type: 1, ...dlt645BoolFormValues(point) };
  assert.equal(form.bool_mode, 'enum');
  assert.deepEqual(resolveDlt645BoolFields({ ...form, bit_index: 2 }), {
    enum_mask: 15, enum_value: 0, byte_index: null, bit_index: null,
  });
  assert.match(describeDlt645Bool(point), /掩码 15.*值 0/);
  const bit = resolveDlt645BoolFields({ ...form, bool_mode: 'bit', byte_index: 1, bit_index: 4 });
  assert.deepEqual(bit, { byte_index: 1, bit_index: 4, enum_mask: null, enum_value: null });
  assert.equal(describeDlt645Bool(bit), 'B1.b4');
  assert.equal(describeDlt645Bool(resolveDlt645BoolFields({ ...form, data_type: 2 })), null);
});
