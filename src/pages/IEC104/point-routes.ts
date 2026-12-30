import { api } from '../../adapters';
import { getAppMode } from '../../offline/mode';
import { getWorkspaceDraftIdentity } from '../../offline/workspace/store';
import { queryConnectionPage, queryPointPage, queryRoutePage } from '../../services/data-center-pages';
import { getModuleOpsConnectionChange } from '../../utils/module-ops-connection';
import { createPointRouteService, type RouteChange, type RouteEdit, type RouteTarget } from './point-route-service';

export { canChangeSource, isRoutablePoint, sameRoutePoint, type RouteChange, type RouteEdit, type RouteTarget } from './point-route-service';
export { verifyMatchSources } from './station-route-directory';

const service = createPointRouteService(api, { queryConnectionPage, queryPointPage, queryRoutePage });

function forCurrentSession(isCurrent: () => boolean) {
  const device = getModuleOpsConnectionChange();
  const mode = getAppMode();
  const workspace = getWorkspaceDraftIdentity();
  return () => !device.pending && device === getModuleOpsConnectionChange() && mode === getAppMode()
    && (mode !== 'offline' || workspace === getWorkspaceDraftIdentity()) && isCurrent();
}

export function readPointRoutes(target: RouteTarget, isCurrent: () => boolean, tags?: string[]) {
  return service.readPointRoutes(target, forCurrentSession(isCurrent), tags);
}

/** 只返回发生变更的目标点的回读结果。移除全部来源后，该点不在返回的索引里。 */
export function saveRouteEdits(target: RouteTarget, edits: RouteEdit[], isCurrent: () => boolean) {
  return service.saveRouteEdits(target, edits, forCurrentSession(isCurrent));
}

/** 写后仅回读本批目标点，返回值不能代替当前连接的完整路由索引。 */
export function savePointRoutes(target: RouteTarget, changes: RouteChange[], isCurrent: () => boolean) {
  return service.savePointRoutes(target, changes, forCurrentSession(isCurrent));
}
