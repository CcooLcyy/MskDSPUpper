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
  listIec104Links: () => Promise<Iec104Link[]>;
  listModbusLinks: () => Promise<ModbusLink[]>;
  listModbusTcpLinks: () => Promise<ModbusTcpLink[]>;
  listDlt645Links: () => Promise<Dlt645Link[]>;
  listAgcGroups: () => Promise<AgcGroup[]>;
  listRoutes: () => Promise<Route[]>;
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
  iec104Links: SettledResult<Iec104Link[]>;
  modbusLinks: SettledResult<ModbusLink[]>;
  modbusTcpLinks: SettledResult<ModbusTcpLink[]>;
  dlt645Links: SettledResult<Dlt645Link[]>;
  agcGroups: SettledResult<AgcGroup[]>;
  routes: SettledResult<Route[]>;
};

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
): Promise<DashboardLoadResults<ModuleInfo, RunningModuleInfo, Iec104Link, ModbusLink, ModbusTcpLink, Dlt645Link, AgcGroup, Route>> {
  const [runningModules] = await Promise.allSettled([
    operations.getRunningModuleInfo(),
  ]);

  if (runningModules.status === 'rejected') {
    const [modules] = await Promise.allSettled([operations.getModuleInfo()]);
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

  const [modules, iec104Links, modbusLinks, modbusTcpLinks, dlt645Links, agcGroups, routes] = await Promise.allSettled([
    operations.getModuleInfo(),
    operations.listIec104Links(),
    operations.listModbusLinks(),
    operations.listModbusTcpLinks(),
    operations.listDlt645Links(),
    operations.listAgcGroups(),
    operations.listRoutes(),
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
export function dashboardCounts(result?: Awaited<ReturnType<typeof loadDashboardAfterRunningModules>>) {
  const count = (item?: SettledResult<unknown[]>) => item?.status === 'fulfilled' ? item.value.length : null;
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
