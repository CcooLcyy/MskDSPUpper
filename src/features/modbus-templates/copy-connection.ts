import { api } from '../../adapters';
import type { ModbusLinkConfig, ModbusLinkInfo, ModbusTcpLinkConfig, ModbusTcpLinkInfo } from '../../adapters/types';
import { checkPointTable } from '../../components/protocol/point-page';
import { copyWorkspaceModbusLink } from '../../offline/adapter/workspace-api';
import { getAppMode } from '../../offline/mode';
import { normalizeModbusPointEngineeringFields } from '../../pages/ModbusRTU/modbus-decimal';
import { modbusLinkSignature, parseTemplateBindings, positiveRevision } from './bindings';
import { buildCopyBindings } from './route-origin-core';

type CopyInput =
  | { module: 'ModbusRTU'; source: ModbusLinkInfo; config: ModbusLinkConfig }
  | { module: 'ModbusTCP'; source: ModbusTcpLinkInfo; config: ModbusTcpLinkConfig };

/** 先核对来源再创建副本，目标点表与来源记录使用同一版本条件写入。 */
export async function copyModbusConnection(input: CopyInput, current: () => boolean): Promise<string | void> {
  const check = () => {
    if (!current()) throw Error('复制期间已切换设备或工作区，请核对原连接');
  };
  check();
  const { module, source, config } = input;
  if (!source.config) throw Error('未找到来源配置');
  const name = config.conn_name;
  const connection = { module_name: module, conn_name: source.config.conn_name, conn_id: source.conn_id };
  if (getAppMode() === 'offline') return copyWorkspaceModbusLink(connection, name);

  const context = module === 'ModbusRTU' ? api.getModbusRtuTemplateContext : api.getModbusTcpTemplateContext;
  const original = await context(connection.conn_name);
  check();
  if (original.link.state === 3 || original.link.conn_id !== source.conn_id
    || modbusLinkSignature(original.link.config) !== modbusLinkSignature(source.config)) {
    throw Error('来源连接已变化，请刷新后重新复制');
  }
  const table = original.table;
  const bindings = buildCopyBindings({ connection, table, addressBase: source.config.address_base });
  const points = table.points.map(normalizeModbusPointEngineeringFields);
  const created = module === 'ModbusRTU'
    ? await api.modbusRtuUpsertLink(config, true)
    : await api.modbusTcpUpsertLink(config, true);
  check();
  if (!points.length && !bindings) return;
  try {
    const destination = await context(name);
    check();
    checkPointTable(destination.table, name, true);
    const target = destination.link.config;
    if (!original.runtime_generation || original.runtime_generation !== destination.runtime_generation
      || !target || target.conn_name !== name || destination.link.conn_id !== created.conn_id
      || ('serial' in target) !== (module === 'ModbusRTU') || target.address_base !== source.config.address_base
      || destination.link.state !== 1 || modbusLinkSignature(target) !== modbusLinkSignature(created.config)
      || destination.table.points.length || destination.table.template_bindings_json) {
      throw Error('复制目标已变化，已停止写入');
    }
    const revision = destination.table.revision;
    if (!revision || revision === '0') {
      if (table.template_bindings_json) throw Error('目标不支持保存来源记录');
      // 旧下位机延续普通点表复制功能，缺少来源凭据时只允许手动分组。
      if (module === 'ModbusRTU') await api.modbusRtuUpsertPointTable(name, points, true);
      else {
        await api.modbusTcpUpsertPointTable(name, points, true);
        check();
        await api.modbusTcpStopLink(name);
      }
      return '已复制连接和点表，当前下位机不支持保存复制来源，请在配置路由时手动分组';
    }
    if (!positiveRevision(revision)) throw Error('复制目标点表版本无效');
    const options = { expected_revision: revision, template_bindings_json: bindings };
    // 应用平台模板会补齐未覆盖的批量区间。手工连接可能有意只轮询部分点，复制时保留原方案。
    if (module === 'ModbusRTU' && target.read_plan?.mode === 2 && !parseTemplateBindings(bindings).applications.length) {
      await api.modbusRtuUpsertPointTable(name, points, true, options);
      return;
    }
    const result = 'serial' in target
      ? await api.applyModbusRtuTemplate(name, points, options, target, destination.runtime_generation)
      : await api.applyModbusTcpTemplate(name, points, options, target, destination.runtime_generation);
    if (result.restart_error) return '已复制点表，请核对连接状态，' + result.restart_error;
  } catch (error) {
    throw Error('已创建 ' + name + '，未能确认点表复制完成，请核对副本。' + String(error));
  }
}
