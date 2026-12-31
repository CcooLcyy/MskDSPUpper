import assert from 'node:assert/strict';
import test from 'node:test';

import { selfCheckSnapshot } from '../../src/offline/workspace/self-check.ts';
import { AGC_DEFAULT_POINT_TAGS, AVC_DEFAULT_POINT_TAGS, AVC_DIRECTION_BLOCK_TAGS } from '../../src/offline/workspace/derive-tags.ts';

const NOW = '2026-05-20T10:00:00.000Z';

function iec104Link(connName, points, timeSyncTag) {
  return {
    link: { config: { conn_name: connName, ...(timeSyncTag ? { time_sync_tag: timeSyncTag } : {}) } },
    point_table: { conn_name: connName, points, replace: true },
  };
}

function makeSnapshot({
  iec104Links = [],
  modbusRtuLinks = [],
  mqtt = null,
  connections = [],
  connTags = [],
  routes = [],
  agcGroups = [],
  avcGroups = [],
} = {}) {
  return {
    schema_version: 1,
    exported_at: NOW,
    source: { manager_addr: '' },
    module_startup: { source: 'get_running_module_info', modules: [] },
    config: {
      iec104: { links: iec104Links },
      modbus_rtu: { mqtt, links: modbusRtuLinks },
      modbus_tcp: { links: [] },
      dlt645: { mqtt: null, links: [] },
      agc: { groups: agcGroups },
      avc: { groups: avcGroups },
      calc: { groups: [] },
      data_bus: { connections, conn_tags: connTags, routes: { replace: true, items: routes } },
    },
    agc_control_profiles: [],
    metadata: { scope: 'partial', included_sections: ['iec104', 'data_bus'] },
  };
}

const MAIN_CONNECTION = { module_name: 'IEC104', conn_name: 'main' };

// 正例：标签完整、路由自洽的快照不得产生任何自检问题。
test('a consistent snapshot produces no issues', () => {
  const snapshot = makeSnapshot({
    iec104Links: [iec104Link('main', [{ tag: 'A', ioa: 1 }])],
    connections: [MAIN_CONNECTION],
    connTags: [{ module_name: 'IEC104', conn_name: 'main', tags: ['A', '__time_sync__'] }],
    routes: [{
      src: { module_name: 'IEC104', conn_name: 'main', tag: 'A' },
      dst: { module_name: 'IEC104', conn_name: 'main', tag: '__time_sync__' },
    }],
  });

  assert.deepEqual(selfCheckSnapshot(snapshot), []);
});

// IEC104 连接缺少对时标签时必须报错：现场导入会覆盖注册表并影响主站对时。
test('missing time sync tag is reported as an error', () => {
  const snapshot = makeSnapshot({
    iec104Links: [iec104Link('main', [{ tag: 'A', ioa: 1 }])],
    connections: [MAIN_CONNECTION],
    connTags: [{ module_name: 'IEC104', conn_name: 'main', tags: ['A'] }],
  });

  const issues = selfCheckSnapshot(snapshot);

  assert.ok(issues.some((issue) => issue.level === 'error' && issue.code === 'tags-missing'));
});

// 配置覆盖了对时标签名时，必须按配置的标签名校验。
test('configured time sync tag name is honoured', () => {
  const snapshot = makeSnapshot({
    iec104Links: [iec104Link('main', [{ tag: 'A', ioa: 1 }], 'sync/pulse')],
    connections: [MAIN_CONNECTION],
    connTags: [{ module_name: 'IEC104', conn_name: 'main', tags: ['A'] }],
  });

  const issues = selfCheckSnapshot(snapshot);

  assert.ok(issues.some((issue) => issue.code === 'tags-missing' && issue.message.includes('sync/pulse')));
});

// 同一连接内重复标签必须报错。
test('duplicate declared tags are reported as an error', () => {
  const snapshot = makeSnapshot({
    connections: [MAIN_CONNECTION],
    connTags: [{ module_name: 'IEC104', conn_name: 'main', tags: ['A', 'A'] }],
  });

  const issues = selfCheckSnapshot(snapshot);

  assert.ok(issues.some((issue) => issue.level === 'error' && issue.code === 'duplicate-conn-tag'));
});

// 同一连接内 IOA 重复必须报错。
test('duplicate point addresses are reported as an error', () => {
  const snapshot = makeSnapshot({
    iec104Links: [iec104Link('main', [{ tag: 'A', ioa: 5 }, { tag: 'B', ioa: 5 }])],
    connections: [MAIN_CONNECTION],
    connTags: [{ module_name: 'IEC104', conn_name: 'main', tags: ['A', 'B', '__time_sync__'] }],
  });

  const issues = selfCheckSnapshot(snapshot);

  assert.ok(issues.some((issue) => issue.level === 'error' && issue.code === 'duplicate-point-address'));
});

// 路由端点连接未在连接注册表中声明时必须报错。
test('route endpoints referencing unknown connections are errors', () => {
  const snapshot = makeSnapshot({
    routes: [{
      src: { module_name: 'ModbusRTU', conn_name: '1-1#', tag: 'A' },
      dst: { module_name: 'IEC104', conn_name: 'main', tag: 'A' },
    }],
  });

  const issues = selfCheckSnapshot(snapshot);

  assert.ok(issues.some((issue) => issue.level === 'error' && issue.code === 'route-connection-missing'));
});

// 路由端点标签未在 ConnTags 中声明时必须报错。
test('route endpoints referencing unknown tags are errors', () => {
  const snapshot = makeSnapshot({
    connections: [MAIN_CONNECTION],
    connTags: [{ module_name: 'IEC104', conn_name: 'main', tags: ['A'] }],
    routes: [{
      src: { module_name: 'IEC104', conn_name: 'main', tag: 'ghost' },
      dst: { module_name: 'IEC104', conn_name: 'main', tag: 'A' },
    }],
  });

  const issues = selfCheckSnapshot(snapshot);

  assert.ok(issues.some((issue) => issue.level === 'error' && issue.code === 'route-tag-missing'));
});

// 没有声明 ConnTags 的连接可以配路由（下位机校验放行），但必须提示风险。
test('connections without declared tags produce a warning', () => {
  const snapshot = makeSnapshot({ connections: [MAIN_CONNECTION] });

  const issues = selfCheckSnapshot(snapshot);

  assert.ok(issues.some((issue) => issue.level === 'warning' && issue.code === 'connection-without-tags'));
});

// 无点表的连接必须提示，避免导出后现场发现采集点为空。
test('links without points produce a warning', () => {
  const snapshot = makeSnapshot({
    iec104Links: [iec104Link('main', [])],
    connections: [MAIN_CONNECTION],
    connTags: [{ module_name: 'IEC104', conn_name: 'main', tags: ['__time_sync__'] }],
  });

  const issues = selfCheckSnapshot(snapshot);

  assert.ok(issues.some((issue) => issue.level === 'warning' && issue.code === 'link-without-points'));
});

// 自环路由下位机允许，但离线导出必须提示。
test('self loop routes produce a warning', () => {
  const snapshot = makeSnapshot({
    connections: [MAIN_CONNECTION],
    connTags: [{ module_name: 'IEC104', conn_name: 'main', tags: ['A'] }],
    routes: [{
      src: { module_name: 'IEC104', conn_name: 'main', tag: 'A' },
      dst: { module_name: 'IEC104', conn_name: 'main', tag: 'A' },
    }],
  });

  const issues = selfCheckSnapshot(snapshot);

  assert.ok(issues.some((issue) => issue.level === 'warning' && issue.code === 'route-self-loop'));
});

// 标签数量比打底快照减少时必须提示：现场覆盖后会静默剪除相关路由。
test('shrunk tag sets are reported against the baseline', () => {
  const snapshot = makeSnapshot({
    connections: [MAIN_CONNECTION],
    connTags: [{ module_name: 'IEC104', conn_name: 'main', tags: ['A'] }],
  });

  const issues = selfCheckSnapshot(snapshot, {
    baselineConnTags: [{ module_name: 'IEC104', conn_name: 'main', tags: ['A', 'B'] }],
  });

  assert.ok(issues.some((issue) => issue.level === 'warning' && issue.code === 'tags-shrunk'));
});

// 导出文件带明文 MQTT 密码时必须提示。
test('mqtt password in the export produces a warning', () => {
  const snapshot = makeSnapshot({
    mqtt: { host: '127.0.0.1', port: 1883, client_id: 'c', username: 'u', password: 'secret', keepalive_sec: 60, clean_session: true, connect_timeout_ms: 5000 },
  });

  const issues = selfCheckSnapshot(snapshot);

  assert.ok(issues.some((issue) => issue.level === 'warning' && issue.code === 'mqtt-password-in-export'));
});

// AGC 控制组标签缺少固定默认点时必须报错。
test('agc connections missing default points are errors', () => {
  const snapshot = makeSnapshot({
    connections: [{ module_name: 'AGC', conn_name: '控制组1' }],
    connTags: [{ module_name: 'AGC', conn_name: '控制组1', tags: ['某点'] }],
    agcGroups: [{ upsert: { config: { group_name: '控制组1', members: [] } } }],
  });

  const issues = selfCheckSnapshot(snapshot);

  assert.ok(issues.some((issue) => issue.level === 'error' && issue.code === 'tags-missing'));
});

test('旧 AGC 快照可缺未使用的单机回显，已引用回显和同名前缀的业务点必须登记', () => {
  const agc = { module_name: 'AGC', conn_name: '控制组1' };
  const echo = 'AGC单机命令回显/A';
  const custom = 'AGC单机命令回显/B';
  const config = { group_name: agc.conn_name, members: [
    { controllable: true, p_set: { signal: { tag: 'A' } }, p_meas: { tag: custom } },
    { controllable: true, p_set: { signal: { tag: 'B' } } },
  ] };
  const tags = [...AGC_DEFAULT_POINT_TAGS, 'A', 'B', custom];
  const snapshot = makeSnapshot({
    iec104Links: [iec104Link('main', [{ tag: 'A', ioa: 1 }])],
    connections: [agc, MAIN_CONNECTION],
    connTags: [{ ...agc, tags }, { ...MAIN_CONNECTION, tags: ['A', '__time_sync__'] }],
    agcGroups: [{ upsert: { config } }],
  });
  assert.deepEqual(selfCheckSnapshot(snapshot), []);
  snapshot.config.data_bus.routes.items.push({ src: { ...agc, tag: echo }, dst: { ...MAIN_CONNECTION, tag: 'A' } });
  assert.ok(selfCheckSnapshot(snapshot).some(issue => issue.level === 'error' && issue.code === 'route-tag-missing'));
  tags.push(echo);
  assert.deepEqual(selfCheckSnapshot(snapshot), []);
  tags.splice(tags.indexOf(custom), 1);
  assert.ok(selfCheckSnapshot(snapshot).some(issue => issue.code === 'tags-missing' && issue.message.includes(custom)));
  snapshot.config.data_bus.conn_tags.shift();
  assert.ok(selfCheckSnapshot(snapshot).some(issue => issue.code === 'route-tag-missing' && issue.message.includes(echo)));
});

// 旧版 AVC 快照继续可导出，但实际新增闭锁转发时必须登记对应标签。
test('legacy AVC snapshots can omit direction block tags until a route refers to one', () => {
  const avc = { module_name: 'AVC', conn_name: '控制组1' };
  const oldAvcTags = AVC_DEFAULT_POINT_TAGS.filter((tag) => !AVC_DIRECTION_BLOCK_TAGS.includes(tag));
  const snapshot = makeSnapshot({
    iec104Links: [iec104Link('main', [{ tag: 'A', ioa: 1 }])],
    connections: [avc, MAIN_CONNECTION],
    connTags: [
      { ...avc, tags: oldAvcTags },
      { ...MAIN_CONNECTION, tags: ['A', '__time_sync__'] },
    ],
    avcGroups: [{ upsert: { config: { group_name: avc.conn_name, members: [] } } }],
  });

  assert.deepEqual(selfCheckSnapshot(snapshot), []);
  snapshot.config.data_bus.routes.items.push({
    src: { ...avc, tag: 'AVC增闭锁' },
    dst: { ...MAIN_CONNECTION, tag: 'A' },
  });
  assert.ok(selfCheckSnapshot(snapshot).some((issue) => issue.level === 'error' && issue.code === 'route-tag-missing'));
  snapshot.config.data_bus.conn_tags[0].tags.push('AVC增闭锁');
  assert.deepEqual(selfCheckSnapshot(snapshot), []);
});
