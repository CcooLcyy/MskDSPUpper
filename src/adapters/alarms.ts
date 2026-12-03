export interface DeviceAlarm {
  id: string;
  module: string;
  connection: string;
  kind: number;
  opened_at_ms: number;
  last_at_ms: number;
  occurrences: string;
  detail: string;
  closed_at_ms: number;
  end_reason: number;
  acknowledged_at_ms: number;
  acknowledged_by: string;
}

export interface DeviceAlarmQuery {
  active_only: boolean;
  module: string;
  from_ms: number;
  to_ms: number;
  before_id: string | null;
  limit: number;
}

export interface DeviceAlarmPage {
  alarms: DeviceAlarm[];
  next_before_id: string | null;
  target_revision: string;
  target_label: string;
}
