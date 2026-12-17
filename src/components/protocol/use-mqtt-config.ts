import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Dlt645MqttConfig, ModbusMqttConfig } from '../../adapters';
import { ConfigDraftContext } from '../../drafts/config-drafts';
import { saveStoredMqttConfig } from '../../utils/mqtt';
import type { MqttConfigInitializationResult } from '../../utils/mqtt-initialization';
import { formatErrorText } from '../../utils/runtime-restart';

export interface MqttReadOptions {
  isCancelled: () => boolean;
  platformRemote: boolean;
  readOnly: boolean;
  isWriteBlocked: () => boolean;
  writeGuard: { unconfirmed: boolean };
}

// 和当前工作台共用生命周期，跨切页只保留写入确认状态，不保存设备配置或凭据。
const guards = new WeakMap<object, Map<string, MqttReadOptions['writeGuard']>>();

export function useMqttConfig<T extends ModbusMqttConfig | Dlt645MqttConfig>(
  storageKey: string,
  load: (options: MqttReadOptions) => Promise<MqttConfigInitializationResult<T>>,
  readOnly: boolean,
) {
  const { store, scope, platformRemote = false } = useContext(ConfigDraftContext);
  const key = JSON.stringify([scope, storageKey]);
  const [config, setConfig] = useState<T | null>(null);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const writeBlocked = useRef(readOnly);
  useLayoutEffect(() => {
    writeBlocked.current = readOnly;
    return () => { writeBlocked.current = true; };
  }, [readOnly]);

  useEffect(() => {
    let cancelled = false;
    const byTarget = guards.get(store) ?? new Map<string, MqttReadOptions['writeGuard']>();
    guards.set(store, byTarget);
    const writeGuard = byTarget.get(key) ?? { unconfirmed: false };
    byTarget.set(key, writeGuard);
    const initialize = async () => {
      if (cancelled) return;
      try {
        const result = await load({
          isCancelled: () => cancelled,
          platformRemote,
          readOnly: attempt > 0,
          isWriteBlocked: () => writeBlocked.current,
          writeGuard,
        });
        if (cancelled || result.cancelled) return;
        setConfig(result.config);
        setMissing(!!result.missing);
        if (result.missing) return;
        console.info(storageKey, result.initialized ? 'MQTT 默认配置已初始化' : 'MQTT 配置已从模块端同步');
        if (platformRemote) return;
        try {
          await saveStoredMqttConfig(storageKey, result.config);
        } catch (cause) {
          console.warn(storageKey, 'MQTT 本地配置缓存保存失败', cause);
        }
      } catch (cause) {
        if (cancelled) return;
        console.warn(storageKey, 'MQTT 配置初始化失败', cause);
        setError(writeGuard.unconfirmed
          ? `未确认 MQTT 配置写入结果，请重新读取核对。\n${formatErrorText(cause)}`
          : formatErrorText(cause) || '未知错误');
      }
    };
    queueMicrotask(() => void initialize());
    return () => { cancelled = true; };
  }, [store, key, storageKey, load, attempt, platformRemote]);

  const retry = () => {
    if (!error) return;
    setError(null);
    setAttempt((value) => value + 1);
  };
  const beginSave = () => {
    if (writeBlocked.current) return false;
    const guard = guards.get(store)?.get(key);
    if (guard) guard.unconfirmed = true;
    return true;
  };
  const saved = (next: T) => {
    const guard = guards.get(store)?.get(key);
    if (guard) guard.unconfirmed = false;
    setConfig(next);
    setMissing(false);
  };
  return { config, error, missing, retry, beginSave, saved, platformRemote };
}
