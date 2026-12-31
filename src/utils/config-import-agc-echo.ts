import type {
  AgcGroupInfo,
  DcConnTags,
  FullConfigExportSnapshot,
  StableDataBusConnTags,
} from '../adapters/types.ts';
import { agcMemberCommandEchoTags } from '../offline/workspace/derive-tags.ts';

type EchoPlan = {
  expected: Set<string>;
  registered: Set<string>;
  routed: Set<string>;
  checkTable: boolean;
};

/** 只核对本次恢复的 AGC 组，必须在任何导入标签写入设备之前读取实际登记项。 */
export async function prepareAgcEchoImport(
  config: Pick<FullConfigExportSnapshot['config'], 'agc' | 'data_bus'>,
  savedGroups: ReadonlyMap<string, AgcGroupInfo>,
  replace: boolean,
  readTags?: (connId: number) => Promise<DcConnTags>,
): Promise<StableDataBusConnTags[]> {
  const tables = config.data_bus.conn_tags ?? [];
  const plans = new Map<string, EchoPlan>();
  for (const { upsert } of config.agc.groups) {
    // 不能仅凭前缀判断，已配置为业务点的同名标签必须按原样导入。
    const expected = new Set(agcMemberCommandEchoTags(upsert.config).filter(Boolean));
    if (expected.size) {
      plans.set(upsert.config.group_name, { expected, registered: new Set(), routed: new Set(), checkTable: false });
    }
  }
  if (!plans.size) return tables;

  for (const row of tables) {
    const plan = row.module_name === 'AGC' && plans.get(row.conn_name);
    if (plan && (replace || row.tags.some(tag => plan.expected.has(tag)))) plan.checkTable = true;
  }
  for (const route of config.data_bus.routes.items) {
    for (const endpoint of [route.src, route.dst]) {
      const plan = endpoint.module_name === 'AGC' && plans.get(endpoint.conn_name);
      if (plan && plan.expected.has(endpoint.tag)) plan.routed.add(endpoint.tag);
    }
  }

  for (const [name, plan] of plans) {
    if (!plan.checkTable && !plan.routed.size) continue;
    const saved = savedGroups.get(name);
    if (readTags && saved && !saved.summary_only && saved.conn_id > 0 && saved.config?.group_name === name) {
      const current = new Set(agcMemberCommandEchoTags(saved.config));
      const result = await readTags(saved.conn_id);
      if (result.conn_id !== saved.conn_id) {
        throw new Error(`AGC 控制组「${name}」返回的标签连接与控制组不一致，已停止导入数据总线`);
      }
      for (const tag of result.tags) {
        if (plan.expected.has(tag) && current.has(tag)) plan.registered.add(tag);
      }
    }
    for (const tag of plan.routed) {
      if (!plan.registered.has(tag)) {
        throw new Error(`AGC 控制组「${name}」的路由引用了「${tag}」，设备未登记对应的单机命令回显。已停止导入数据总线，控制组可能已写入，请核对下位机版本与组配置。`);
      }
    }
  }

  return tables.map(row => {
    const plan = row.module_name === 'AGC' && plans.get(row.conn_name);
    if (!plan || !plan.checkTable) return row;
    const tags = row.tags.filter(tag => !plan.expected.has(tag) || plan.registered.has(tag));
    // 旧文件可能没有回显。覆盖整表时，保留设备刚登记的回显，其他标签仍按原导入规则处理。
    if (replace) {
      const included = new Set(tags);
      for (const tag of plan.registered) if (!included.has(tag)) tags.push(tag);
    }
    return { ...row, tags };
  });
}
