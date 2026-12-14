import type { LinkChanges } from './types';

// 离线工作区和浏览器演示数据都在本机，直接复用原有列表读取，不申请设备游标。
export function fullLinkSnapshot<T>(links: T[]): LinkChanges<T> {
  return { full: true, cursor: '', links, removed_conn_ids: [] };
}
