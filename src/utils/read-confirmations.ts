import type { App } from 'antd';
import { getModuleOpsConnectionChange } from './module-ops-connection.ts';

type Modal = ReturnType<typeof App.useApp>['modal'];
type Options = Omit<Parameters<Modal['confirm']>[0], 'onOk' | 'onCancel'> & {
  onOk: () => void | Promise<void>;
};

/** App 级确认框可以跨页面存活。页面在读取结果变化或卸载时只关闭自己的待确认操作。 */
export function createReadConfirmations(modal: Modal) {
  let pending: ReturnType<Modal['confirm']> | null = null;
  return {
    invalidate() {
      const previous = pending;
      pending = null;
      previous?.destroy();
    },
    confirm({ onOk, ...options }: Options) {
      const target = getModuleOpsConnectionChange();
      if (pending || target.pending) return;
      const dialog = modal.confirm({
        ...options,
        onCancel: () => {
          if (pending === dialog) pending = null;
        },
        onOk: () => {
          if (pending !== dialog) return;
          pending = null;
          if (target === getModuleOpsConnectionChange()) return onOk();
        },
      });
      pending = dialog;
    },
  };
}
