import { invoke } from '@tauri-apps/api/core';
import { api, resolveApiImplementation } from '../adapters';
import type { CalcGroupInfo, CalcItemConfig, ControlOrchestratorWorkflowConfig, DcRoute } from '../adapters';
import { api as desktopApi } from '../adapters/tauri';
import { calcInputTags } from '../utils/calc-routing';
import { getModuleOpsConnectionChange } from '../utils/module-ops-connection';
import { collectDataCenterPages, queryRoutePage } from './data-center-pages';

interface Summary { group_name: string; item_count: number }
interface CalcPage {
  total: number;
  revision: string;
  summaries: Summary[];
  group: CalcGroupInfo | null;
}
interface SequencePage {
  items: ControlOrchestratorWorkflowConfig[];
  total: number;
  revision?: string;
  legacySnapshot?: ControlOrchestratorWorkflowConfig[];
}

async function pageRequest<T>(method: string, query: Record<string, string | number>) {
  const target = getModuleOpsConnectionChange();
  const implementation = resolveApiImplementation();
  if (target.pending) throw new Error('设备正在切换');
  if (implementation !== desktopApi) return null;
  const result = await invoke<T | null>(method, query);
  if (target !== getModuleOpsConnectionChange() || implementation !== resolveApiImplementation()) {
    throw new Error('设备已切换，请重新读取');
  }
  return result;
}

export async function querySequencePage(offset: number, limit: number): Promise<SequencePage> {
  const page = await pageRequest<SequencePage>('control_orchestrator_query_sequences', { offset, limit });
  if (page) return page;
  const snapshot = await api.controlOrchestratorListSequences();
  return { total: snapshot.length, items: snapshot.slice(offset, offset + limit), legacySnapshot: snapshot };
}

export async function queryCalcSummary(offset: number, limit: number, search = ''): Promise<{
  total: number; items: Summary[]; revision?: string; legacy?: CalcGroupInfo[];
}> {
  const page = await pageRequest<CalcPage>('calc_query_groups', { offset, limit, groupName: '', search });
  if (page) return { total: page.total, items: page.summaries, revision: page.revision };
  const groups = await api.calcListGroups();
  const summaries = groups.flatMap(({ config }) => config && config.group_name.includes(search)
    ? [{ group_name: config.group_name, item_count: config.items.length }] : []);
  return { total: summaries.length, items: summaries.slice(offset, offset + limit), legacy: groups };
}

export async function readCalcRoutes(groupName: string, connId: number, endpointTags?: string[],
  current = () => true) {
  let revision: string | undefined;
  const routes = await collectDataCenterPages(async (offset, limit) => {
    const page = await queryRoutePage({
      offset, limit, connIds: connId ? [connId] : undefined, endpointTags,
      legacyOwners: [{ module_name: 'Calc', conn_name: groupName }],
    });
    revision = page.revision;
    return page;
  }, current);
  return { routes, revision };
}

export interface CalcRow {
  group: CalcGroupInfo;
  item: CalcItemConfig | null;
  routes: DcRoute[];
  groupCount: number;
  itemCount: number;
}

/** 目录与旧端整组快照只在本次浏览期间复用。每个窗口只查对应计算项的全部输入、输出关联。 */
export function createCalcWindow(requested: string | null, current: () => boolean) {
  let summary: ReturnType<typeof queryCalcSummary> | undefined;
  let generation = 0;
  const reset = () => { summary = undefined; ++generation; };
  const read = async (offset: number, limit: number) => {
    const owner = generation;
    const valid = () => generation === owner && current();
    const directory = await (summary ??= queryCalcSummary(0, 1));
    if (!valid()) throw new Error('计算目录已切换');
    const first = directory.items[0]?.group_name;
    if (!first) return { total: 0, items: [] as CalcRow[] };
    let group: CalcGroupInfo;
    let count: number;
    let revision: string | undefined;
    if (directory.legacy) {
      const full = directory.legacy.find(row => row.config?.group_name === requested)
        ?? directory.legacy.find(row => row.config?.group_name === first);
      if (!full?.config) throw new Error('计算分组配置不存在');
      count = full.config.items.length;
      group = {
        ...full,
        config: { ...full.config, items: full.config.items.slice(offset, offset + limit) },
        items: (full.items ?? []).slice(offset, offset + limit),
      };
    } else {
      const groupName = requested || first;
      const page = await pageRequest<CalcPage>('calc_query_groups', { offset, limit, groupName, search: '' });
      if (!valid() || !page?.group || page.group.config?.group_name !== groupName) throw new Error('计算分组已变化，请刷新');
      group = page.group;
      count = page.total;
      revision = page.revision;
    }
    const values = group.config!.items;
    const tags = values.flatMap(item => [...calcInputTags(item), item.item_name.trim() + '/result']);
    const related = await readCalcRoutes(group.config!.group_name, group.conn_id,
      directory.legacy && !tags.length ? undefined : tags, valid);
    if (!valid()) throw new Error('计算分组已切换');
    // 旧端允许空组。空组只携带一条表头记录，渲染时剔除，不作为任何写操作的输入。
    const items: CalcRow[] = (count || offset ? values : [null]).map(item => ({
      item, group, itemCount: count, groupCount: directory.total, routes: related.routes,
    }));
    return {
      total: Math.max(1, count), items,
      revision: revision ? revision + '/' + (related.revision ?? '') : undefined,
    };
  };
  return { read, reset };
}
