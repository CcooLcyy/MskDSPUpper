import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveRouteOrigins } from '../../src/features/modbus-templates/route-origin-core.ts';
import { matchAgcEchoes } from '../../src/pages/IEC104/agc-echo-match.ts';
import { loadAgcEchoDirectory } from '../../src/pages/IEC104/agc-echo-directory.ts';
import { createDataCenterQueries } from '../../src/services/data-center-queries.ts';

const owner = (module_name, conn_id, conn_name) => ({ module_name, conn_id, conn_name });
const group = owner('AGC', 40, '光伏组');
const rtu = owner('ModbusRTU', 12, '甲');
const tcp = owner('ModbusTCP', 13, '乙');
const point = (connection, tag) => ({ ...connection, tag });
const echo = tag => 'AGC单机命令回显/' + tag;
const command = '内部设定/一';
const write = '有功调节设定';
const member = (member_name, tag, mode = 1) => ({
  member_name, controllable: true,
  p_set: {
    signal: { tag, unit: 'kW', scale_decimal: '1', offset_decimal: '0' },
    mode, delta_base: 2, base_tag: '',
  },
});
const info = (connection, ...members) => ({
  conn_id: connection.conn_id, config: { group_name: connection.conn_name, members },
});
const route = (source, tag, device, target = write) => ({
  src: point(source, tag), dst: point(device, target),
});
const tags = (source, tag) => [point(source, tag), point(source, echo(tag))];
function device(connection, extra = {}) {
  const register = {
    tag: write, address: 5001, function: 4, data_type: 2, reg_count: 1, word_order: 1, byte_order: 1,
    scale_decimal: '1', offset_decimal: '0', deadband_decimal: '0', ...extra,
  };
  return resolveRouteOrigins([{
    connection, addressBase: 1, linkSignature: '串口 1', table: { conn_name: connection.conn_name, points: [register] },
  }])[0];
}
function station() {
  return {
    devices: [device(rtu)],
    groups: [info(group, member('成员 B', command))],
    routes: [route(group, command, rtu)],
    registered: tags(group, command),
  };
}
const resolve = ({ devices, groups, routes, registered }) => matchAgcEchoes(devices, groups, routes, registered);
function skipped(snapshot, pattern, id = rtu.conn_id) {
  const result = resolve(snapshot).get(id);
  assert.equal(result.source, undefined);
  assert.match(result.reason, pattern);
}

test('按真实控制路由反查 RTU 和 TCP，忽略成员顺序、同名反馈和已有回显转发', () => {
  const data = station();
  const second = ' 内部设定/二 ';
  data.devices.unshift(device(tcp));
  data.groups[0].config.members.push(member('甲', second, 2));
  data.registered.push(...tags(group, second));
  data.routes.unshift(route(tcp, '实测', group, '甲'), route(group, second, tcp),
    route(group, echo(command), owner('IEC104', 77, '上送'), '返回值'));
  const result = resolve(data);
  assert.deepEqual(result.get(12).source, point(group, echo(command)));
  assert.equal(result.get(12).memberName, '成员 B');
  assert.equal(result.get(12).writeTag, write);
  assert.equal(result.get(12).delta, false);
  assert.deepEqual(result.get(13).source, point(group, echo(second)));
  assert.equal(result.get(13).memberName, '甲');
  assert.equal(result.get(13).delta, true);
  assert.deepEqual(resolve(data), result);
});

test('未绑定和旧下位机未注册独立回显分别提示，绝不使用设定点或整组调节返回值', () => {
  const data = station();
  data.devices.push(device(tcp));
  data.registered = [point(group, command), point(group, '调节返回值')];
  skipped(data, /未登记.*回显/);
  skipped(data, /未绑定/, 13);
  data.registered = [point(group, echo(command))];
  skipped(data, /设定点/);
  data.routes = [route(group, '调节返回值', rtu), route(group, echo(command), rtu)];
  skipped(data, /未绑定/);
});

test('保留原始设定标签，对空白字符不做裁剪或替代', () => {
  const data = station();
  for (const tag of ['  ', ' 设点', '设点 ']) {
    data.groups = [info(group, member('成员', tag))];
    data.routes = [route(group, tag, rtu)];
    data.registered = tags(group, tag);
    assert.deepEqual(resolve(data).get(12).source, point(group, echo(tag)));
  }
});

test('不同控制组可复用成员名和设定标签，独立回显必须登记在当前控制组', () => {
  const data = station();
  const other = owner('AGC', 41, '控制组 2');
  data.devices.push(device(tcp));
  data.groups.push(info(other, member('成员 B', command)));
  data.routes.push(route(other, command, tcp));
  data.registered.push(point(other, command));
  skipped(data, /未登记.*回显/, 13);
  assert.deepEqual(resolve(data).get(12).source, point(group, echo(command)));
  data.registered.push(point(other, echo(command)));
  assert.deepEqual(resolve(data).get(13).source, point(other, echo(command)));
});

test('同一成员有额外目的时跳过，跨组或组内重复绑定同一台设备也不猜测', () => {
  const data = station();
  data.routes.push(route(group, command, owner('IEC104', 77, '上送'), '旧路由'));
  skipped(data, /多个目的/);
  data.routes[1].src.conn_name = '旧组名';
  skipped(data, /多个目的/);
  data.routes.pop();
  const other = owner('AGC', 41, '控制组 2');
  data.groups.push(info(other, member('成员 B', command)));
  data.registered.push(...tags(other, command));
  data.routes.push(route(other, command, rtu));
  skipped(data, /重复绑定/);
  data.routes.pop();
  data.groups[0].config.members.push(member('成员 C', '指令二'));
  data.registered.push(...tags(group, '指令二'));
  data.routes.push(route(group, '指令二', rtu));
  skipped(data, /重复绑定/);
});

test('拒绝不完整的组、重名成员、只测成员、设定点冲突和与业务点碰撞的回显', () => {
  for (const change of [
    g => { g.summary_only = true; },
    g => { g.state = 3; },
    g => { g.member_count = 3; },
    g => { g.config.members.push(member('成员 B', '另一个设定点')); },
    g => { g.config.members.push(member('成员 C', command)); },
    g => { g.config.members[0].controllable = false; },
    g => { g.config.members[0].p_meas = { tag: echo(command) }; },
    g => { g.config.members[0].p_set.mode = 7; },
  ]) {
    const data = station();
    change(data.groups[0]);
    skipped(data, /无法核实|重复绑定/);
  }
});

test('只接受可核对的 Modbus 设备，控制组重名或编号重复时跳过相关绑定', () => {
  const data = station();
  data.groups.push(info({ ...group, conn_id: 57 }, member('成员 C', '另一个设定点')));
  skipped(data, /无法核实/);
  data.groups[1] = info({ ...group, conn_name: '另一个组' }, member('成员 C', '另一个设定点'));
  skipped(data, /无法核实/);
  data.groups.pop();
  data.devices[0].connection = { ...rtu, module_name: 'IEC104' };
  data.routes[0].dst.module_name = 'IEC104';
  skipped(data, /无法核实/);
});

test('路由与登记点必须核对模块、连接名、编号和原样标签，不能用相似名字匹配', () => {
  for (const change of [
    data => { data.groups[0].conn_id++; },
    data => { data.groups[0].config.group_name += ' '; },
    data => { data.routes[0].src.conn_id = undefined; },
    data => { data.routes[0].src.conn_name += ' '; },
    data => { data.routes[0].src.module_name = 'AVC'; },
    data => { data.routes[0].src.tag += ' '; },
    data => { data.routes[0].dst.conn_id = 99; },
    data => { data.routes[0].dst.conn_name = '乙'; },
    data => { data.routes[0].dst.module_name = 'ModbusTCP'; },
    data => { data.routes[0].dst.tag += ' '; },
    data => { data.registered[1].module_name = 'AVC'; },
    data => { data.registered[1].conn_name += ' '; },
    data => { data.registered[1].conn_id++; },
    data => { data.registered[1].tag += ' '; },
    data => { data.registered.push(point(group, echo(command))); },
  ]) {
    const data = station();
    change(data);
    skipped(data, /无法核实|未绑定|未登记|写寄存器/);
  }
});

test('读取点和线圈不能当作数值写寄存器，单台无法核实时保留其他设备匹配', () => {
  const data = station();
  data.groups[0].config.members.push(member('成员 D', '设定四'));
  data.registered.push(...tags(group, '设定四'));
  data.routes.push(route(group, '设定四', tcp));
  data.devices.push(device(tcp));
  for (const extra of [{ function: 3 }, { function: 6, data_type: 1 }]) {
    data.devices[0] = device(rtu, extra);
    skipped(data, /写寄存器/);
    assert.deepEqual(resolve(data).get(13).source, point(group, echo('设定四')));
  }
  data.devices[0] = { ...device(rtu), unavailable: true };
  skipped(data, /无法核实/);
});

test('保存复核签名覆盖成员绑定、命令模式、精确换算、链路和写寄存器，忽略运行状态', () => {
  const signature = data => resolve(data).get(12).signature;
  const baseline = signature(station());
  assert.ok(baseline);
  const unchanged = station();
  unchanged.groups[0].state = 2;
  assert.equal(signature(unchanged), baseline);
  for (const mode of [0, undefined]) {
    const old = station();
    old.groups[0].config.members[0].p_set.mode = mode;
    assert.equal(resolve(old).get(12).delta, false);
  }
  for (const change of [
    data => { data.groups[0].config.members[0].member_name = '成员 C'; },
    data => { data.groups[0].config.members[0].p_set.mode = 2; },
    data => { data.groups[0].config.members[0].p_set.signal.scale_decimal = '1.00000000000000000001'; },
    data => { data.devices[0].linkSignature = '串口 2'; },
    data => { data.devices[0] = device(rtu, { address: 5002 }); },
  ]) {
    const data = station();
    change(data);
    assert.ok(signature(data));
    assert.notEqual(signature(data), baseline);
  }
});

test('整站读取补齐控制组摘要和分页登记，用同一总线版本核对路由及回显', async () => {
  const data = station();
  const calls = [];
  const server = {
    agcListGroups: async () => [{ ...data.groups[0], summary_only: true, member_count: 1 }],
    agcGetGroup: async name => { assert.equal(name, group.conn_name); return data.groups[0]; },
  };
  const filler = Array.from({ length: 512 }, (_, i) => point(group, '其他标签' + i));
  let revision = '1';
  const queries = createDataCenterQueries({}, async query => {
    calls.push([query.kind, query.offset]);
    if (query.kind === 'connections') return { connections: [group], total: 1, available: 1, revision: '1' };
    assert.deepEqual(query.connIds, [group.conn_id]);
    if (query.kind === 'routes') return { routes: data.routes, total: 1, available: 1, revision: '1' };
    const all = [...filler, ...data.registered];
    return { points: all.slice(query.offset, query.offset + query.limit), total: all.length, available: all.length, revision };
  });
  const read = () => loadAgcEchoDirectory(data.devices, () => true, server, queries);
  assert.deepEqual(await read(), resolve(data));
  assert.equal(calls.filter(([kind]) => kind === 'routes').length, 1);
  assert.deepEqual(calls.filter(([kind]) => kind === 'tags'), [['tags', 0], ['tags', 512]]);
  revision = '2';
  await assert.rejects(read(), /总线.*版本/);
  server.agcGetGroup = async () => { throw Error('摘要详情读取中断'); };
  await assert.rejects(read(), /读取中断/);
});

test('离线使用已有连接编号和原始标签，切换工作区后丢弃迟到结果', async () => {
  const data = station();
  const server = { agcListGroups: async () => data.groups };
  let active = true;
  let switchWorkspace = false;
  const queries = createDataCenterQueries({
    dcListConnections: async () => [group, rtu],
    dcGetConnTags: async conn_id => ({ conn_id, tags: data.registered.map(p => p.tag) }),
    dcListRoutes: async () => { if (switchWorkspace) active = false; return data.routes; },
  }, async () => null);
  const read = () => loadAgcEchoDirectory(data.devices, () => active, server, queries);
  assert.deepEqual(await read(), resolve(data));
  switchWorkspace = true;
  await assert.rejects(read(), /切换/);
});
