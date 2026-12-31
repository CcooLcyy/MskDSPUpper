import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { prepareAgcEchoImport } from '../../src/utils/config-import-agc-echo.ts';

const settingsSource = readFileSync(new URL('../../src/pages/Settings/index.tsx', import.meta.url), 'utf8');
const exportSource = readFileSync(new URL('../../src/utils/config-export.ts', import.meta.url), 'utf8');

// 验证成功导入只恢复配置并保持运行项停止，失败时仍尝试恢复原运行状态。
test('config import keeps runtime items stopped after successful restore', () => {
  const normalizedExportSource = exportSource.replace(/\r\n/g, '\n');
  const runtimeSource = normalizedExportSource.match(/async function withStoppedRuntimeItems\([\s\S]*?\n}\n/)?.[0] ?? '';
  const agcSource = normalizedExportSource.match(/async function syncAgc\([\s\S]*?(?=async function syncCalc)/)?.[0] ?? '';
  const avcSource = normalizedExportSource.match(/async function syncAvc\([\s\S]*?(?=async function waitForConnectionMap)/)?.[0] ?? '';
  const calcSource = normalizedExportSource.match(/async function syncCalc\([\s\S]*?(?=async function syncAvc)/)?.[0] ?? '';

  assert.match(exportSource, /配置已保存，运行项保持停止状态，等待手动启动/);
  assert.match(runtimeSource, /restoreRuntimeItems\(moduleLabel, stoppedItems, start, warnings, true\)/);
  assert.match(runtimeSource, /throw error;/);
  assert.doesNotMatch(runtimeSource, /restoreRuntimeItems\(moduleLabel, stoppedItems, start, warnings\);/);
  assert.match(exportSource, /syncIec104\([\s\S]*?await withStoppedRuntimeItems\(/);
  assert.match(exportSource, /syncModbusRtu\([\s\S]*?await withStoppedRuntimeItems\(/);
  assert.match(exportSource, /syncModbusTcp\([\s\S]*?await withStoppedRuntimeItems\(/);
  assert.match(exportSource, /syncDlt645\([\s\S]*?await withStoppedRuntimeItems\(/);
  assert.match(exportSource, /syncAgc\([\s\S]*?await withStoppedRuntimeItems\(/);
  assert.match(exportSource, /syncAvc\([\s\S]*?await withStoppedRuntimeItems\(/);
  assert.match(exportSource, /syncCalc\([\s\S]*?await withStoppedRuntimeItems\(/);
  assert.match(
    agcSource,
    /upsertImportedControlGroups\([\s\S]*?MODULE_AGC[\s\S]*?api\.agcUpsertGroup[\s\S]*?api\.agcStopGroup/,
  );
  assert.match(agcSource, /agcRefreshWarning\(config\.setpoint_refresh_interval_seconds, saved\)[\s\S]*?warnings\.push/);
  assert.match(
    agcSource,
    /upsertImportedControlGroups\([\s\S]*?api\.agcStopGroup,[\s\S]*?\);[\s\S]*?for \(const profile of snapshot\.agc_control_profiles \?\? \[\]\)[\s\S]*?api\.agcConfirmControlProfile/,
  );
  assert.match(
    avcSource,
    /upsertImportedControlGroups\([\s\S]*?MODULE_AVC[\s\S]*?api\.avcUpsertGroup[\s\S]*?api\.avcStopGroup/,
  );
  assert.match(
    calcSource,
    /upsertImportedControlGroups\([\s\S]*?MODULE_CALC[\s\S]*?api\.calcUpsertGroup[\s\S]*?api\.calcStopGroup/,
  );
  assert.doesNotMatch(runtimeSource, /api\.[a-zA-Z]+Start(?:Link|Group)\(/);
  assert.match(settingsSource, /messageApi\.warning\(`\$\{successMessage\}（存在运行告警）`\)/);
  assert.match(settingsSource, /modal\[hasWarnings \? 'warning' : 'info'\]/);
});

const group = { module_name: 'AGC', conn_name: '光伏组' };
const command = ' 单机设定/一 ';
const echo = 'AGC单机命令回显/' + command;
const custom = 'AGC单机命令回显/自定义';
const member = { controllable: true, p_set: { signal: { tag: command } } };
const config = { group_name: group.conn_name, members: [member] };
const saved = new Map([[group.conn_name, { config, conn_id: 81 }]]);

function agcImport(tags, source, requested = config) {
  return {
    agc: { groups: [{ upsert: { config: requested } }] },
    data_bus: {
      conn_tags: tags ? [{ ...group, tags }] : [],
      routes: { items: source ? [{
        src: { ...group, tag: source },
        dst: { module_name: 'IEC104', conn_name: '主站', tag: '调节返回' },
      }] : [] },
    },
  };
}

test('覆盖旧文件只保留已保存控制组实际登记的单机回显，不带入旧标签', async () => {
  const file = agcImport([command, custom], command);
  const tables = await prepareAgcEchoImport(file, saved, true, async conn_id => {
    assert.equal(conn_id, 81);
    return { conn_id, tags: [command, echo, '旧业务点', 'AGC单机命令回显/已删除的成员'] };
  });
  assert.deepEqual(tables, [{ ...group, tags: [command, custom, echo] }]);
  assert.deepEqual(file.data_bus.conn_tags[0].tags, [command, custom]);
  assert.equal(file.data_bus.routes.items[0].src.tag, command);
});

test('覆盖和合并导入均不为旧设备补写回显，引用缺失回显时阻止路由导入', async () => {
  const oldDevice = async conn_id => ({ conn_id, tags: [command] });
  for (const replace of [true, false]) {
    const tables = await prepareAgcEchoImport(agcImport([command, echo]), saved, replace, oldDevice);
    assert.deepEqual(tables, [{ ...group, tags: [command] }]);
    const file = agcImport(undefined, echo);
    await assert.rejects(prepareAgcEchoImport(file, saved, replace, oldDevice), /光伏组.*单机命令回显.*未登记/);
    assert.equal(file.data_bus.routes.items[0].src.tag, echo);
    const supported = async conn_id => ({ conn_id, tags: [command, echo] });
    assert.deepEqual(await prepareAgcEchoImport(file, saved, replace, supported), []);
  }
});

test('回显路由要求设备登记与本次保存的组配置同时匹配', async () => {
  const file = agcImport([command, echo], echo);
  const registered = async conn_id => ({ conn_id, tags: [echo] });
  const changed = new Map([[group.conn_name, { conn_id: 81, config: { ...config, members: [] } }]]);
  await assert.rejects(prepareAgcEchoImport(file, changed, true, registered), /未登记/);
  await assert.rejects(prepareAgcEchoImport(file, new Map(), true, registered), /未登记/);
  await assert.rejects(prepareAgcEchoImport(file, saved, true, undefined), /未登记/);
  await assert.rejects(prepareAgcEchoImport(file, saved, true, async () => ({ conn_id: 82, tags: [echo] })), /连接/);
});

test('同名业务点、其他模块和只导入数据总线的场景不按回显处理', async () => {
  const collision = agcImport([command, echo], echo, { ...config, members: [{ ...member, p_meas: { tag: echo } }] });
  const dataOnly = agcImport([command, echo], echo);
  dataOnly.agc.groups = [];
  const unrelated = agcImport([echo], echo);
  unrelated.data_bus.conn_tags[0].module_name = 'AVC';
  unrelated.data_bus.routes.items[0].src.module_name = 'AVC';
  for (const file of [collision, dataOnly, unrelated]) {
    const tables = await prepareAgcEchoImport(file, saved, true, () => assert.fail('不应查询回显'));
    assert.deepEqual(tables, file.data_bus.conn_tags);
  }
});

test('控制组同步完成后先核对登记，数据总线只写入核对后的标签表', () => {
  assert.match(exportSource, /await api\.agcUpsertGroup\(config, createOnly\);\s*savedAgcGroups\.set\(config\.group_name, saved\)/);
  assert.match(exportSource, /await Promise\.all\(syncTasks\);[\s\S]*?await prepareAgcEchoImport\([\s\S]*?api\.dcGetConnTags[\s\S]*?await syncDataBus\(snapshot, mode, tables\)/);
  assert.match(exportSource, /for \(const connTags of tables\)[\s\S]*?api\.dcUpsertConnTags\(resolved\.conn_id, connTags\.tags, replace\)/);
});
