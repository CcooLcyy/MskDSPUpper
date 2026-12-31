type RequestResult<T> = { current: true; value: T } | { current: false };

export interface ModuleConnectionStatus {
  remote: boolean;
  runtime_generation: string;
  manager_addr: string;
  device_id: string | null;
  endpoint: string | null;
  active: boolean;
}

export type ModuleTarget =
  | { remote: false; address: string }
  | { remote: true; endpoint: string; deviceId: string };

export function moduleTargetMatches(target: ModuleTarget, status: ModuleConnectionStatus) {
  return target.remote
    ? status.remote && status.active && status.endpoint === target.endpoint && status.device_id === target.deviceId
    : !status.remote && status.manager_addr === target.address;
}

// 桌面端必须取得后端的会话代次。同址重连也不能拼接两次会话的列表。
export function verifyModuleSession(target: ModuleTarget, status: ModuleConnectionStatus, generation?: string) {
  if (!moduleTargetMatches(target, status) || typeof status.runtime_generation !== 'string' || !status.runtime_generation
    || (generation !== undefined && status.runtime_generation !== generation)) {
    throw new Error('设备连接已变化或失效，请核对目标后重新连接。');
  }
  return status.runtime_generation;
}

export function moduleTargetKey(target: ModuleTarget) {
  return JSON.stringify(target.remote ? ['remote', target.endpoint, target.deviceId] : ['direct', target.address]);
}

export function moduleActionKey(target: ModuleTarget, moduleName: string) {
  return JSON.stringify([moduleTargetKey(target), moduleName]);
}

type ModuleActionListener = (keys: ReadonlySet<string>, completedTarget?: ModuleTarget) => void | Promise<void>;

// 锁归属于设备和模块。切页不会取消已发出的命令，返回页面时仍需等回读结束。
export function createModuleActionScope() {
  let pending = new Set<string>();
  const listeners = new Set<ModuleActionListener>();
  function update() {
    listeners.forEach(listener => { void listener(pending); });
  }
  return {
    snapshot: () => pending,
    subscribe(listener: ModuleActionListener) {
      listeners.add(listener);
      void listener(pending);
      return () => { listeners.delete(listener); };
    },
    async run(target: ModuleTarget, moduleName: string, action: () => Promise<void>) {
      const key = moduleActionKey(target, moduleName);
      if (pending.has(key)) return;
      pending = new Set(pending).add(key);
      update();
      try {
        await action();
      } finally {
        try {
          await Promise.all([...listeners].map(listener => listener(pending, target)));
        } finally {
          pending = new Set(pending);
          pending.delete(key);
          update();
        }
      }
    },
  };
}

// 每个页面只接受最近一次读取；取消仅结束界面等待，底层 IPC 由后端超时收尾。
export function createModuleOpsRequestScope() {
  let active: AbortController | undefined;
  const cancel = () => {
    active?.abort();
    active = undefined;
  };
  return {
    cancel,
    async run<T>(work: (signal: AbortSignal) => Promise<T>, timeoutMs?: number): Promise<RequestResult<T>> {
      cancel();
      const controller = new AbortController();
      active = controller;
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort = () => {};
      const interrupted = new Promise<never>((_, reject) => {
        onAbort = () => reject(controller.signal.reason);
        controller.signal.addEventListener('abort', onAbort, { once: true });
      });
      if (timeoutMs !== undefined) timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
      try {
        const value = await Promise.race([work(controller.signal), interrupted]);
        if (active !== controller || controller.signal.aborted) return { current: false };
        return { current: true, value };
      } catch (error) {
        if (active !== controller) return { current: false };
        if (timedOut) throw new Error('无法连接：现场连接或读取超时，请检查地址和网络后重试');
        if (controller.signal.aborted) return { current: false };
        throw error;
      } finally {
        clearTimeout(timer);
        controller.signal.removeEventListener('abort', onAbort);
        if (active === controller) active = undefined;
      }
    },
  };
}
