import test from 'node:test';
import assert from 'node:assert/strict';
import { initialSshTabs, sshTabLimit, sshTabsReducer } from '../../src/utils/remote-ssh-tabs.ts';

function connect(state, key, sessionId, revision = 0) {
  return sshTabsReducer(state, { type: 'status', key, revision, status: { kind: 'connected', sessionId } });
}

test('SSH tabs keep the file session while switching terminals or connecting a different terminal', () => {
  let state = sshTabsReducer(initialSshTabs, { type: 'add' });
  state = connect(state, '2', 'session-b');
  state = connect(state, '1', 'session-a');
  state = sshTabsReducer(state, { type: 'select', key: '1' });
  assert.equal(state.activeKey, '1');
  assert.equal(state.fileSessionId, 'session-b');

  state = sshTabsReducer(state, { type: 'close', key: '2' });
  assert.equal(state.activeKey, '1');
  assert.equal(state.fileSessionId, 'session-a');

  state = sshTabsReducer(state, { type: 'close', key: '1' });
  assert.deepEqual(state.tabs, []);
  assert.equal(state.activeKey, '');
  assert.equal(state.fileSessionId, null);
});

test('SSH tabs enforce the limit and open a new identity when a slot is freed', () => {
  let state = initialSshTabs;
  for (let number = 2; number <= sshTabLimit; number += 1) {
    state = sshTabsReducer(state, { type: 'add' });
  }
  assert.equal(state.tabs.length, sshTabLimit);
  assert.strictEqual(sshTabsReducer(state, { type: 'add' }), state);

  const removedKey = state.activeKey;
  state = sshTabsReducer(state, { type: 'close', key: removedKey });
  assert.equal(state.activeKey, String(sshTabLimit - 1));
  state = sshTabsReducer(state, { type: 'add' });
  assert.equal(state.activeKey, String(sshTabLimit + 1));
  assert.strictEqual(connect(state, removedKey, 'late-session'), state);
});

test('Retrying one SSH tab ignores stale events and keeps another connected session', () => {
  let state = connect(initialSshTabs, '1', 'session-a');
  state = sshTabsReducer(state, { type: 'add' });
  state = connect(state, '2', 'session-b');
  state = sshTabsReducer(state, { type: 'status', key: '1', revision: 0,
    status: { kind: 'closed', message: 'SSH 会话已结束' } });
  assert.equal(state.fileSessionId, 'session-b');

  state = sshTabsReducer(state, { type: 'retry', key: '1' });
  assert.strictEqual(connect(state, '1', 'stale-session'), state);
  state = connect(state, '1', 'session-c', 1);
  assert.deepEqual(state.tabs.map(tab => tab.status.sessionId), ['session-c', 'session-b']);
  assert.equal(state.fileSessionId, 'session-b');
});
