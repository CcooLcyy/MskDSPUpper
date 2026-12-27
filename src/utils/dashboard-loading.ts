export type SettledResult<T> = PromiseSettledResult<T>;

export type DashboardLoadOperations<
  ModuleInfo,
  RunningModuleInfo,
  Iec104Link,
  ModbusLink,
  ModbusTcpLink,
  Dlt645Link,
  AgcGroup,
  Route,
> = {
  getModuleInfo: () => Promise<ModuleInfo[]>;
  getRunningModuleInfo: () => Promise<RunningModuleInfo[]>;
  listIec104Links: () => Promise<Iec104Link[] | number>;
  listModbusLinks: () => Promise<ModbusLink[] | number>;
  listModbusTcpLinks: () => Promise<ModbusTcpLink[] | number>;
  listDlt645Links: () => Promise<Dlt645Link[] | number>;
  listAgcGroups: () => Promise<AgcGroup[] | number>;
  listRoutes: () => Promise<Route[] | number>;
};

export type DashboardLoadResults<
  ModuleInfo,
  RunningModuleInfo,
  Iec104Link,
  ModbusLink,
  ModbusTcpLink,
  Dlt645Link,
  AgcGroup,
  Route,
> = {
  modules: SettledResult<ModuleInfo[]>;
  runningModules: SettledResult<RunningModuleInfo[]>;
  iec104Links: SettledResult<Iec104Link[] | number>;
  modbusLinks: SettledResult<ModbusLink[] | number>;
  modbusTcpLinks: SettledResult<ModbusTcpLink[] | number>;
  dlt645Links: SettledResult<Dlt645Link[] | number>;
  agcGroups: SettledResult<AgcGroup[] | number>;
  routes: SettledResult<Route[] | number>;
};

type DashboardSnapshot = Partial<DashboardLoadResults<unknown, unknown, unknown, unknown, unknown, unknown, unknown, unknown>>;

const skippedResult = (reason: unknown): PromiseRejectedResult => ({
  status: 'rejected',
  reason,
});

export async function loadDashboardAfterRunningModules<
  ModuleInfo,
  RunningModuleInfo,
  Iec104Link,
  ModbusLink,
  ModbusTcpLink,
  Dlt645Link,
  AgcGroup,
  Route,
>(
  operations: DashboardLoadOperations<
    ModuleInfo,
    RunningModuleInfo,
    Iec104Link,
    ModbusLink,
    ModbusTcpLink,
    Dlt645Link,
    AgcGroup,
    Route
  >,
  { isCurrent = () => true, onProgress }: {
    isCurrent?: () => boolean;
    onProgress?: (snapshot: DashboardSnapshot, key: keyof DashboardSnapshot) => void;
  } = {},
): Promise<DashboardLoadResults<ModuleInfo, RunningModuleInfo, Iec104Link, ModbusLink, ModbusTcpLink, Dlt645Link, AgcGroup, Route>> {
  let snapshot: DashboardSnapshot = {};
  const read = async <T>(key: keyof DashboardSnapshot, operation: () => Promise<T>): Promise<SettledResult<T>> => {
    if (!isCurrent()) throw new Error('总览读取目标已变化');
    let result: SettledResult<T>;
    try {
      result = { status: 'fulfilled', value: await operation() };
    } catch (reason) {
      result = skippedResult(reason);
    }
    if (!isCurrent()) throw new Error('总览读取目标已变化');
    snapshot = { ...snapshot, [key]: result };
    onProgress?.(snapshot, key);
    return result;
  };
  const runningModules = await read('runningModules', operations.getRunningModuleInfo);

  if (runningModules.status === 'rejected') {
    const modules = await read('modules', operations.getModuleInfo);
    return {
      modules,
      runningModules,
      iec104Links: skippedResult(runningModules.reason),
      modbusLinks: skippedResult(runningModules.reason),
      modbusTcpLinks: skippedResult(runningModules.reason),
      dlt645Links: skippedResult(runningModules.reason),
      agcGroups: skippedResult(runningModules.reason),
      routes: skippedResult(runningModules.reason),
    };
  }

  const [modules, iec104Links, modbusLinks, modbusTcpLinks, dlt645Links, agcGroups, routes] = await Promise.all([
    read('modules', operations.getModuleInfo),
    read('iec104Links', operations.listIec104Links),
    read('modbusLinks', operations.listModbusLinks),
    read('modbusTcpLinks', operations.listModbusTcpLinks),
    read('dlt645Links', operations.listDlt645Links),
    read('agcGroups', operations.listAgcGroups),
    read('routes', operations.listRoutes),
  ]);

  return {
    modules,
    runningModules,
    iec104Links,
    modbusLinks,
    modbusTcpLinks,
    dlt645Links,
    agcGroups,
    routes,
  };
}

// 只有整组接口都读成功才有总数，避免把某个协议的失败当作零条连接。
export function dashboardCounts(result?: DashboardSnapshot) {
  const count = (item?: SettledResult<unknown[] | number>) => {
    if (item?.status !== 'fulfilled') return null;
    return typeof item.value === 'number' ? item.value : item.value.length;
  };
  const protocols = [result?.iec104Links, result?.modbusLinks, result?.modbusTcpLinks, result?.dlt645Links].map(count);
  return {
    moduleCount: count(result?.modules),
    runningModuleCount: count(result?.runningModules),
    protocolLinkCount: protocols.every((value): value is number => value !== null)
      ? protocols.reduce((total, value) => total + value, 0)
      : null,
    agcGroupCount: count(result?.agcGroups),
    routeCount: count(result?.routes),
  };
}
