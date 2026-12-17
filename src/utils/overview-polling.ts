import { startReadPolling, type ReadPollingOptions } from './read-polling.ts';

export function startOverviewPolling<T>(options: ReadPollingOptions<T>) {
  return startReadPolling(options).stop;
}
