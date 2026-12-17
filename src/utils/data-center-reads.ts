import type { DcConnectionInfo } from '../adapters';

// 多个连接共用 DataCenter 通道。限制同时在途的读取，慢连接不阻塞其余空闲槽位。
const MAX_CONCURRENT_READS = 8;

export async function readDataCenterConnections<T>(
  connections: readonly DcConnectionInfo[],
  read: (connection: DcConnectionInfo) => Promise<T>,
  isCurrent: () => boolean,
): Promise<PromiseSettledResult<T>[] | null> {
  const results: PromiseSettledResult<T>[] = [];
  let next = 0;
  const worker = async () => {
    while (next < connections.length && isCurrent()) {
      const index = next++;
      try {
        results[index] = { status: 'fulfilled', value: await read(connections[index]) };
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(connections.length, MAX_CONCURRENT_READS) }, worker));
  // 取消读取与成功返回空列表必须区分。
  return isCurrent() ? results : null;
}
