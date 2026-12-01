let target = { revision: 0, pending: 0 };
const listeners = new Set<() => void>();

function update(pending: number) {
  target = { revision: target.revision + 1, pending };
  listeners.forEach(listener => listener());
}

export function getModuleOpsConnectionChange() {
  return target;
}

export function subscribeModuleOpsConnectionChange(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function notifyModuleOpsConnectionChange() {
  update(target.pending);
}

// 切页可能早于设备切换完成，配置页等待后端确认连接再读取目标。
export async function changeModuleOpsConnection<T>(change: () => Promise<T>): Promise<T> {
  update(target.pending + 1);
  try {
    return await change();
  } finally {
    update(target.pending - 1);
  }
}
