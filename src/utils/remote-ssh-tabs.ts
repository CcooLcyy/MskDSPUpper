export type SshTerminalStatus =
  | { kind: 'initializing' | 'idle' | 'connecting' }
  | { kind: 'connected'; sessionId: string; message?: string }
  | { kind: 'init-error' | 'closed' | 'error'; message: string };

interface SshTab {
  key: string;
  number: number;
  revision: number;
  status: SshTerminalStatus;
}

interface SshTabsState {
  tabs: SshTab[];
  activeKey: string;
  nextNumber: number;
  fileSessionId: string | null;
}

type SshTabsAction =
  | { type: 'add' }
  | { type: 'select'; key: string }
  | { type: 'close'; key: string }
  | { type: 'retry'; key: string }
  | { type: 'status'; key: string; revision: number; status: SshTerminalStatus };

export const sshTabLimit = 4;

function newTab(number: number): SshTab {
  return { key: String(number), number, revision: 0, status: { kind: 'initializing' } };
}

export const initialSshTabs: SshTabsState = {
  tabs: [newTab(1)], activeKey: '1', nextNumber: 2, fileSessionId: null,
};

function withTabs(state: SshTabsState, tabs: SshTab[]): SshTabsState {
  const connectedIds = tabs.flatMap(({ status }) => status.kind === 'connected' ? [status.sessionId] : []);
  // 文件传输绑定到原会话，只有该会话退出后才使用其他已连接会话。
  const fileSessionId = state.fileSessionId && connectedIds.includes(state.fileSessionId)
    ? state.fileSessionId : connectedIds[0] ?? null;
  return { ...state, tabs, fileSessionId };
}

export function sshTabsReducer(state: SshTabsState, action: SshTabsAction): SshTabsState {
  if (action.type === 'add') {
    if (state.tabs.length >= sshTabLimit) return state;
    const tab = newTab(state.nextNumber);
    return { ...state, tabs: [...state.tabs, tab], activeKey: tab.key, nextNumber: state.nextNumber + 1 };
  }
  const index = state.tabs.findIndex(tab => tab.key === action.key);
  const tab = state.tabs[index];
  if (!tab) return state;

  switch (action.type) {
    case 'select':
      return { ...state, activeKey: tab.key };
    case 'close': {
      const tabs = state.tabs.filter(item => item.key !== tab.key);
      const activeKey = state.activeKey === tab.key ? (tabs[index] ?? tabs[index - 1])?.key ?? '' : state.activeKey;
      return { ...withTabs(state, tabs), activeKey };
    }
    case 'retry':
    case 'status': {
      if (action.type === 'status' && action.revision !== tab.revision) return state;
      const tabs = state.tabs.slice();
      tabs[index] = action.type === 'retry'
        ? { ...tab, revision: tab.revision + 1, status: { kind: 'initializing' } }
        : { ...tab, status: action.status };
      return withTabs(state, tabs);
    }
  }
}
