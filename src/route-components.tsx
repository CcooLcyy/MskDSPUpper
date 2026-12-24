import { Suspense, lazy, type ReactNode } from 'react';

export const OverviewPage = lazy(() => import('./pages/Overview'));
export const ModuleOpsPage = lazy(() => import('./pages/ModuleOps'));
export const AlertsLogsPage = lazy(() => import('./pages/AlertsLogs'));
export const RemoteOpsPage = lazy(() => import('./pages/RemoteOps'));
export const SimManagementPage = lazy(() => import('./pages/SimManagement'));
export const IEC104Page = lazy(() => import('./pages/IEC104'));
export const IEC61850Page = lazy(() => import('./pages/IEC61850'));
export const ModbusRTUPage = lazy(() => import('./pages/ModbusRTU'));
export const ModbusTCPPage = lazy(() => import('./pages/ModbusTCP'));
export const DLT645Page = lazy(() => import('./pages/DLT645'));
export const DataBusPage = lazy(() => import('./pages/DataBus'));
export const ControlPage = lazy(() => import('./pages/Control'));
export const CalcPage = lazy(() => import('./pages/Calc'));
export const ControlOrchestratorPage = lazy(() => import('./pages/ControlOrchestrator'));
export const AGCPage = lazy(() => import('./pages/AGC'));
export const AVCPage = lazy(() => import('./pages/AVC'));
export const SettingsPage = lazy(() => import('./pages/Settings'));
export const SoftwareUpdatePage = lazy(() => import('./pages/SoftwareUpdate'));
export const SecurityAccessPage = lazy(() => import('./pages/SecurityAccess'));
export const SecurityLoginPage = lazy(() => import('./pages/SecurityLogin'));
export const SecurityConfigPage = lazy(() => import('./pages/SecurityConfig'));

function RouteLoading() {
  return (
    <div
      style={{
        minHeight: '100%',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        color: 'var(--dsp-muted)',
        fontSize: 14,
      }}
    >
      {'\u9875\u9762\u52a0\u8f7d\u4e2d...'}
    </div>
  );
}

type RouteSuspenseProps = {
  children: ReactNode;
};

export function RouteSuspense({ children }: RouteSuspenseProps) {
  return <Suspense fallback={<RouteLoading />}>{children}</Suspense>;
}
