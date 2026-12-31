import type { AgcGroupInfo, AgcMemberConfig, DcEndpoint, DcRoute } from '../../adapters/types.ts';
import type { RouteOriginDevice } from '../../features/modbus-templates/route-origin-core.ts';
import { agcMemberCommandEchoTags, VALUE_MODE_DELTA } from '../../offline/workspace/derive-tags.ts';

export type AgcEchoMatch = {
  source: DcEndpoint;
  memberName: string;
  writeTag: string;
  delta: boolean;
  signature: string;
  reason?: never;
} | { source?: undefined; reason: string };

export type AgcEchoDirectory = Map<number, AgcEchoMatch>;

function counts<T>(keys: T[]) {
  const result = new Map<T, number>();
  for (const key of keys) result.set(key, (result.get(key) ?? 0) + 1);
  return result;
}

const ownerKey = (owner: Pick<DcEndpoint, 'module_name' | 'conn_name'>) =>
  JSON.stringify([owner.module_name, owner.conn_name]);
const endpointKey = (point: DcEndpoint) =>
  JSON.stringify([point.module_name, point.conn_name, point.conn_id, point.tag]);
const namedSignal = (point: DcEndpoint) => JSON.stringify([point.module_name, point.conn_name, point.tag]);
const numberedSignal = (point: DcEndpoint) => JSON.stringify([point.conn_id, point.tag]);

interface Command {
  member: AgcMemberConfig;
  echo: string;
  controlMode: number;
}

/** 同名、重复编号或只读到摘要的组不进入索引，保留其控制路由用于报告冲突。 */
function commandIndex(groups: readonly AgcGroupInfo[]) {
  const ids = counts(groups.map(g => g.conn_id));
  const names = counts(groups.map(g => g.config?.group_name));
  const result = new Map<number, { name: string; commands: Map<string, Command> }>();
  for (const group of groups) {
    const config = group.config;
    if (group.summary_only || group.state === 3 || !config?.group_name?.trim()
      || !Number.isSafeInteger(group.conn_id) || group.conn_id <= 0
      || ids.get(group.conn_id) !== 1 || names.get(config.group_name) !== 1
      || !Array.isArray(config.members)
      || (group.member_count != null && group.member_count !== config.members.length)) continue;
    const memberNames = counts(config.members.map(m => m?.member_name));
    const echoes = agcMemberCommandEchoTags(config);
    const commands = new Map<string, Command>();
    config.members.forEach((member, index) => {
      const tag = member?.p_set?.signal?.tag;
      if (typeof tag !== 'string' || !tag) return;
      const unique = member.member_name?.trim() && memberNames.get(member.member_name) === 1;
      commands.set(tag, { member, echo: unique ? echoes[index] : '', controlMode: config.control_mode });
    });
    result.set(group.conn_id, { name: config.group_name, commands });
  }
  return result;
}

function matchCommand(
  device: RouteOriginDevice, { src, dst }: DcRoute, command: Command,
  registered: ReadonlyMap<string, number>,
): AgcEchoMatch {
  const { member, echo, controlMode } = command;
  const set = member.p_set;
  const signal = set?.signal;
  if (!echo || member.controllable !== true || !set || !signal || signal.tag !== src.tag
    || (set.mode !== undefined && ![0, 1, VALUE_MODE_DELTA].includes(set.mode))) {
    return { reason: '无法核实 AGC 成员、设定模式或回显标签，请检查控制组' };
  }
  const writes = device.points.filter(p => p.tag === dst.tag);
  if (writes.length !== 1 || writes[0].readable || !writes[0].writeSignature) {
    return { reason: '请将 AGC 控制目的绑定到有效的数值写寄存器' };
  }
  if (registered.get(endpointKey(src)) !== 1) return { reason: '无法核实 AGC 成员设定点' };
  const source = { ...src, tag: echo };
  const echoCount = registered.get(endpointKey(source));
  if (!echoCount) return { reason: '未登记独立回显点，请核对下位机版本' };
  if (echoCount !== 1) return { reason: '无法核实 AGC 单机回显点，标签重复' };

  const signature = JSON.stringify([
    endpointKey(src), endpointKey(source), endpointKey(dst), device.linkSignature, writes[0].writeSignature,
    member.member_name, controlMode, set.mode, set.delta_base, set.base_tag,
    signal.unit, signal.scale_decimal, signal.offset_decimal, signal.scale, signal.offset,
  ]);
  return { source, memberName: member.member_name, writeTag: dst.tag, delta: set.mode === VALUE_MODE_DELTA, signature };
}

/** 只反查已配置的成员设定路由。统计全部目的，不能先按本次所选逆变器过滤。 */
export function matchAgcEchoes(
  devices: readonly RouteOriginDevice[], groups: readonly AgcGroupInfo[],
  routes: readonly DcRoute[], points: readonly DcEndpoint[],
): AgcEchoDirectory {
  const controls = commandIndex(groups);
  const registered = counts(points.map(endpointKey));
  // 一条旧路由若只改了组名或编号，仍须阻止把同一设定点的其他目的漏掉。
  const destinationsByName = counts(routes.map(route => namedSignal(route.src)));
  const destinationsById = counts(routes.map(route => numberedSignal(route.src)));
  const byId = new Map(devices.map(d => [d.connection.conn_id, d]));
  const byOwner = new Map(devices.map(d => [ownerKey(d.connection), d]));
  const result: AgcEchoDirectory = new Map();
  for (const route of routes) {
    const { src, dst } = route;
    if (src.module_name !== 'AGC') continue;
    const group = controls.get(src.conn_id ?? 0);
    const command = group && group.name === src.conn_name ? group.commands.get(src.tag) : undefined;
    if (group && group.name === src.conn_name && !command) continue; // 总返回值、独立回显等其他输出
    const device = byId.get(dst.conn_id ?? 0);
    const named = byOwner.get(ownerKey(dst));
    if (!device || device !== named || device.unavailable || !dst.conn_name?.trim()
      || !Number.isSafeInteger(dst.conn_id) || (dst.conn_id ?? 0) <= 0
      || (dst.module_name !== 'ModbusRTU' && dst.module_name !== 'ModbusTCP')) {
      for (const target of [device, named]) {
        if (target) result.set(target.connection.conn_id, { reason: '无法核实 AGC 控制目的设备或点表' });
      }
      continue;
    }
    const id = device.connection.conn_id;
    if (result.has(id)) {
      result.set(id, { reason: '多个 AGC 成员重复绑定该设备，请核对控制路由' });
    } else if (!command) {
      result.set(id, { reason: '无法核实 AGC 控制组或成员，请重新读取' });
    } else if (destinationsByName.get(namedSignal(src)) !== 1 || destinationsById.get(numberedSignal(src)) !== 1) {
      result.set(id, { reason: '同一 AGC 成员有多个目的，请核对控制路由' });
    } else {
      result.set(id, matchCommand(device, route, command, registered));
    }
  }
  for (const { connection, unavailable } of devices) {
    if (!result.has(connection.conn_id)) {
      result.set(connection.conn_id, { reason: unavailable ? '无法核实设备点表' : '未绑定 AGC 单机控制路由' });
    }
  }
  return result;
}
