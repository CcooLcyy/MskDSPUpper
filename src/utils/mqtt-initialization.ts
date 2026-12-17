export interface MqttConfigQueryResult<T> {
  configured: boolean;
  mqtt: T | null;
  message: string;
}

export interface MqttConfigInitializationOptions<T> {
  getConfig: () => Promise<MqttConfigQueryResult<T>>;
  updateConfig: (config: T) => Promise<{ ok: boolean; message: string }>;
  refreshRuntime?: () => Promise<unknown>;
  storedConfig: T | null;
  defaultConfig: T;
  maxAttempts?: number;
  retryDelayMs?: number;
  sleep?: (delayMs: number) => Promise<void>;
  onRetry?: (attempt: number, error: unknown) => void;
  isCancelled?: () => boolean;
  readOnly?: boolean;
  platformRemote?: boolean;
  isWriteBlocked?: () => boolean;
  /** 同一设备和协议上次下发尚未得到确认时，重新进入页面只能查询。 */
  writeGuard?: { unconfirmed: boolean };
}

export interface MqttConfigInitializationResult<T> {
  config: T;
  initialized: boolean;
  cancelled?: boolean;
  missing?: boolean;
}

const defaultSleep = (delayMs: number): Promise<void> =>
  new Promise((resolve) => globalThis.setTimeout(resolve, delayMs));

const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);

export function confirmedMqttConfig<T>(result: MqttConfigQueryResult<T>): T | null {
  if (result.configured === false) return null;
  if (result.configured !== true) throw new Error('模块未返回 MQTT 配置状态');
  if (result.mqtt == null) throw new Error('模块返回 configured=true 但未提供 MQTT 配置');
  return result.mqtt;
}

/** 查询模块端配置，仅在缺失时恢复本地配置或写入默认配置。 */
export async function initializeMqttConfig<T>(
  options: MqttConfigInitializationOptions<T>,
): Promise<MqttConfigInitializationResult<T>> {
  // 平台只读 RPC 已在通信层按故障类型恢复，页面不重复进行整轮重试。
  const maxAttempts = options.platformRemote ? 1 : Math.max(1, options.maxAttempts ?? 6);
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? 1000);
  const sleep = options.sleep ?? defaultSleep;
  let lastError: unknown = new Error('未收到 MQTT 配置响应');
  const config = options.platformRemote ? options.defaultConfig : options.storedConfig ?? options.defaultConfig;
  const cancelled = { config, initialized: false, cancelled: true };

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      if (options.isCancelled?.()) return cancelled;
      if (!options.platformRemote) await options.refreshRuntime?.();
      if (options.isCancelled?.()) return cancelled;
      const result = await options.getConfig();
      if (options.isCancelled?.()) return cancelled;
      const mqtt = confirmedMqttConfig(result);
      if (mqtt !== null) {
        if (options.writeGuard) options.writeGuard.unconfirmed = false;
        return { config: mqtt, initialized: false };
      }
    } catch (error) {
      lastError = error;
      if (options.isCancelled?.()) return cancelled;
      if (attempt >= maxAttempts) break;
      options.onRetry?.(attempt, error);
      await sleep(retryDelayMs);
      continue;
    }

    // 仅重试读取。写入超时可能已经生效，不能把同一请求再次下发。
    if (options.platformRemote || options.readOnly || options.isWriteBlocked?.() || options.writeGuard?.unconfirmed) {
      return { config, initialized: false, missing: true };
    }
    if (options.writeGuard) options.writeGuard.unconfirmed = true;
    const reply = await options.updateConfig(config);
    if (reply?.ok !== true) throw new Error(reply?.message || '模块未确认 MQTT 配置已保存');
    if (options.writeGuard) options.writeGuard.unconfirmed = false;
    return { config, initialized: true };
  }

  throw new Error(`初始化 MQTT 默认配置失败（已尝试 ${maxAttempts} 次）：${errorText(lastError)}`);
}
