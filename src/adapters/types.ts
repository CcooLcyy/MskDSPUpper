export interface ModuleVersion {
  major: string;
  minor: string;
  patch: string;
  version: string;
}

export interface ModuleDependency {
  module_name: string;
  version_range: string;
}

export interface ModuleInfo {
  module_name: string;
  version: ModuleVersion | null;
  lib_name: string;
  dependencies: ModuleDependency[];
  manifest_error: string;
}

export interface ModuleRunningInfo {
  module_name: string;
  version: ModuleVersion | null;
  lib_name: string;
  inner_grpc_server: string;
  outer_grpc_server: string;
}

export interface AppUpdateInfo {
  currentVersion: string;
  version: string;
  date?: string;
  body?: string;
  rawJson: Record<string, unknown>;
}

export type AppUpdateDownloadEvent =
  | { event: 'Started'; data: { contentLength?: number } }
  | { event: 'Progress'; data: { chunkLength: number } }
  | { event: 'Finished' };

export type AppUpdateStatusKind =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'ready-to-install'
  | 'installing'
  | 'ready-to-restart'
  | 'error';

export interface AppUpdateStatus {
  kind: AppUpdateStatusKind;
  message: string;
}

export type AppSettingsMap = Record<string, unknown>;

export interface RuntimePaths {
  executable_dir: string;
  data_dir: string;
  cache_dir: string;
  log_dir: string;
  /** 离线工作区目录：`data_dir/workspaces`（由 Rust 侧计算，前端不再自行拼接）。 */
  workspaces_dir: string;
  using_fallback: boolean;
}

export type RuntimeDirectoryKind = 'data' | 'cache' | 'logs' | 'workspaces';

export interface CacheClearResult {
  removed_files: number;
  reclaimed_bytes: number;
}

export type LowerUpdateActiveChannel = 'stable' | 'ci';
/** 历史包清单仍允许标记 Beta；不能用于新的检查、下载或安装。 */
export type LowerUpdateChannel = LowerUpdateActiveChannel | 'beta';
export type LowerUpdatePlatform = 'linux-arm64' | 'linux-x64';

export interface LowerUpdateSource {
  repository: string;
  ref: string;
  sha: string;
}

export interface LowerUpdateAsset {
  name: string;
  url: string;
  sha256: string;
  size: number;
}

export interface LowerUpdateChecksum {
  name: string;
  url: string;
}

export interface LowerUpdateManifest {
  /** 平台不可变包 ID；本地导入和旧缓存可缺省。 */
  platform_package_id?: string | null;
  /** 本地导入来源；通道字段仅用于缓存槽位。 */
  local_import?: boolean;
  schema_version: number;
  product: string;
  channel: LowerUpdateChannel;
  platform: string;
  version: string;
  package_version: string;
  image_id?: string | null;
  published_at: string;
  source: LowerUpdateSource;
  asset: LowerUpdateAsset;
  checksum: LowerUpdateChecksum;
}

export type LowerUpdateDownloadStage = 'started' | 'downloading' | 'verifying' | 'finished';

export interface LowerUpdateDownloadProgress {
  task_id: string;
  channel: LowerUpdateChannel;
  package_name: string;
  downloaded_bytes: number;
  total_bytes: number;
  percent: number;
  stage: LowerUpdateDownloadStage;
}

export interface LowerUpdateDownloadResult {
  package_name: string;
  package_path: string;
  downloaded_bytes: number;
  sha256: string;
}

export interface LowerUpdateCachedPackage {
  downloaded_at: number;
  manifest: LowerUpdateManifest;
  package_path: string;
  package_size: number;
  sha256: string;
}

export type LowerUpdateUploadStage = 'started' | 'uploading' | 'finished';

export type LowerUpdateSshAuth =
  | { method: 'password'; password: string }
  | { method: 'certificate' };

export interface LowerUpdateRemoteTarget {
  endpoint: string;
  device_id: string;
}

/** 更新后仅恢复当前目标的业务连接，无需携带 SSH 凭据。 */
export interface LowerUpdateReconnectRequest {
  upload_account: string;
  remote_target?: LowerUpdateRemoteTarget;
}

export interface LowerUpdateUploadRequest {
  remote_target?: LowerUpdateRemoteTarget;
  platform: LowerUpdatePlatform;
  package_name: string;
  package_path: string;
  package_size: number;
  package_sha256: string;
  upload_account: string;
  install_dir: string;
  auth: LowerUpdateSshAuth;
  sudo_password: string;
}

export interface LowerUpdateUploadResult {
  package_name: string;
  remote_path: string;
  /** 本轮实际上传的字节数，增量传输包含重建指令。 */
  uploaded_bytes: number;
  transfer_mode?: 'delta' | 'full';
  transfer_reason?: string;
}

export interface LowerUpdateUploadProgress extends LowerUpdateUploadResult {
  /** 当前上传流的总长度，回退全量时重新计数。 */
  total_bytes: number;
  percent: number;
  stage: LowerUpdateUploadStage;
}

export interface LowerUpdateInstallRequest {
  remote_target?: LowerUpdateRemoteTarget;
  package_name: string;
  expected_image_id: string;
  upload_account: string;
  install_dir: string;
  auth: LowerUpdateSshAuth;
  sudo_password: string;
}

export interface LowerUpdateInstallResult {
  package_name: string;
  remote_path: string;
  command: string;
  already_current: boolean;
  success: boolean;
  exit_code: number | null;
  stdout: string;
  stderr: string;
}

export interface LowerUpdatePackageCleanupResult {
  remote_path: string;
  removed_files: number;
  reclaimed_bytes: number;
}

export interface LowerUpdateRecoveryOptions {
  recovery_direct_account?: string;
}

export interface LowerUpdateRuntimeInfoRequest extends LowerUpdateRecoveryOptions {
  remote_target?: LowerUpdateRemoteTarget;
  upload_account: string;
  auth: LowerUpdateSshAuth;
  sudo_password: string;
}

export interface LowerUpdateArchitecture {
  os: string;
  architecture: string;
  platform: LowerUpdatePlatform;
}

export interface LowerUpdateTaskSubmitRequest extends LowerUpdateInstallRequest {
  operation_id: string;
  package_sha256: string;
}

export interface LowerUpdateTaskQueryRequest extends LowerUpdateRuntimeInfoRequest {
  operation_id: string;
}

export interface LowerUpdateTaskCloseRequest extends LowerUpdateTaskQueryRequest {
  package_sha256: string;
  expected_image_id: string;
}

export interface LowerUpdateTaskStatus {
  operation_id: string;
  phase: 'accepted' | 'preparing' | 'installing' | 'verifying' | 'succeeded' | 'rolling_back' | 'rolled_back' | 'rollback_failed' | 'failed';
  message: string;
  expected_image_id: string;
  actual_image_id?: string | null;
  exit_code?: number | null;
  log_tail: string;
}

export interface LowerUpdateRuntimeInfo {
  container_name: string;
  exists: boolean;
  running: boolean;
  image_id: string | null;
}

export type VerticalSecurityAccessMode = 'direct' | 'remote';

export interface VerticalSecurityAccessCapabilities {
  remote_ip_available: boolean;
  remote_ip_reason: string | null;
}

export interface VerticalSecurityAccessRequest {
  mode: VerticalSecurityAccessMode;
  device_id?: string;
}

export interface VerticalSecurityAccessStep {
  id: string;
  name: string;
  state: 'success' | 'failed' | 'unsupported';
  message: string;
}

export interface VerticalSecurityAccessResult {
  mode: VerticalSecurityAccessMode;
  target_ip: string;
  device_id: string | null;
  state: 'ready' | 'failed' | 'unsupported';
  session_id: string | null;
  checked_at_ms: number;
  steps: VerticalSecurityAccessStep[];
}

export type VerticalSecurityRole = 1 | 2 | 3;
export type VerticalSecurityBuiltinCertificateMode = 'auto' | 'old' | 'new';

export interface VerticalSecurityLoginCapabilities {
  direct_available: boolean;
  remote_available: boolean;
  password_change_available: boolean;
  reason: string | null;
}

export interface VerticalSecurityCertificateProfile {
  configured: boolean;
  source?: 'builtin' | 'custom';
  label?: string;
  builtin_mode?: VerticalSecurityBuiltinCertificateMode | null;
  client_certificate_path: string | null;
  trust_certificate_path: string | null;
  server_name: string | null;
}

export interface VerticalSecurityCertificateRequest {
  client_certificate_path: string;
  trust_certificate_path: string;
  certificate_password: string;
  server_name: string;
}

export interface VerticalSecurityAccessPathRequest {
  device_id?: string;
  platform_endpoint?: string;
  upload_account: string;
  auth: LowerUpdateSshAuth;
  sudo_password: string;
}

export interface VerticalSecurityAccessPathStep {
  id: string;
  name: string;
  state: 'success' | 'failed' | 'pending' | 'unknown' | 'unsupported';
  message: string;
}

export interface VerticalSecurityAccessPathResult {
  target_ip: string;
  applied: boolean;
  exit_code: number | null;
  message: string;
  steps: VerticalSecurityAccessPathStep[];
}

type VerticalSecurityLoginTarget =
  | { mode: 'direct'; device_id?: never; connection_revision: number }
  | { mode: 'remote'; device_id: string; connection_revision: number };

export type VerticalSecurityLoginRequest = VerticalSecurityLoginTarget & {
  request_id: string;
  username: string;
  password: string;
  role: VerticalSecurityRole;
};

export type VerticalSecurityOneClickLoginRequest = VerticalSecurityLoginTarget & {
  request_id: string;
  role: 1 | 2;
  restart_after_login?: boolean;
};

export type VerticalSecurityCredentialRequest = VerticalSecurityLoginTarget & {
  role: 1 | 2;
};

export type VerticalSecurityManualLoginRequest = VerticalSecurityCredentialRequest & {
  request_id: string;
  password: string;
};

export type VerticalSecurityCredentialResetRequest = VerticalSecurityCredentialRequest & {
  binding: string;
  revision: string;
  expected_device_id: string;
};

export interface VerticalSecurityCredentialStatus {
  state: 'unknown' | 'missing' | 'saved' | 'pending' | 'rejected' | 'conflict' | 'unavailable' | 'unbound' | 'secure_channel_required';
  local_verified?: boolean;
  sync_pending?: boolean;
  direct_delivery?: 'waiting' | 'sending' | 'stored' | 'applied' | 'pending' | 'paused' | 'stale' | 'unavailable' | 'unsupported' | null;
  message: string;
  binding: string | null;
  revision: string | null;
  device_id: string | null;
}

export interface VerticalSecurityLoginLock {
  mode: VerticalSecurityAccessMode;
  device_id: string | null;
  username: string;
  lock_seconds: number;
}

export interface VerticalSecurityLoginStep {
  id: string;
  name: string;
  state: 'pending' | 'success' | 'failed' | 'unsupported';
  message: string;
}

export interface VerticalSecurityLoginResult {
  credential_notice?: string;
  request_id: string;
  state: 'authenticated' | 'password_change_required' | 'activation_required' | 'failed' | 'unsupported' | 'unverified_response';
  code: string;
  message: string;
  target_ip: string;
  mode: VerticalSecurityAccessMode;
  device_id: string | null;
  session_id: string | null;
  challenge_id: string | null;
  activation_serial?: string | null;
  username: string | null;
  role: VerticalSecurityRole | null;
  lock_seconds: number | null;
  last_login_at: string | null;
  device_version: string | null;
  certificate_group?: 'old' | 'new' | null;
  legacy_compatibility?: boolean;
  steps: VerticalSecurityLoginStep[];
}

export type VerticalSecurityActivationFileKind = 'identity' | 'address' | 'remote_note' | 'license';

export interface VerticalSecurityActivationExportRequest {
  output_path: string;
  name: string;
  phone: string;
  organization: string;
  province: string;
  city: string;
  district: string;
  address: string;
  end_user: string;
  identity_path: string;
  address_photo_path: string;
  remote_note_path: string | null;
}

export interface VerticalSecurityPasswordChangeRequest {
  challenge_id: string;
  new_password: string;
}

export interface VerticalSecurityPasswordChangeResult {
  changed: boolean;
  message: string;
}

export type VerticalSecurityAdminAction = 'status' | 'generate_sm2' | 'export_csr' | 'list_certificates' | 'read_certificate' | 'import_certificate' | 'delete_certificate' | 'list_tunnels' | 'reset_tunnel' | 'reboot_device';

export interface VerticalSecurityTunnelStatus {
  id: number;
  state: number;
  hot_state: number;
  local_ip: string;
  peer_ip: string;
  encrypt_count: string;
  decrypt_count: string;
  encrypt_errors: string;
  decrypt_errors: string;
  error_info: string | null;
  algorithm: string | null;
}

export interface VerticalSecurityAdminCertificate {
  name: string;
  certificate_type: number;
}

export interface VerticalSecurityAdminRequest {
  session_id: string;
  action: VerticalSecurityAdminAction;
  certificate_type?: number;
  name?: string;
  data?: number[];
  tunnel_id?: number;
}

export interface VerticalSecurityWindow {
  references?: boolean;
  offset: number;
  limit: number;
  revision?: string;
}

export interface VerticalSecurityPage {
  reference_count?: number;
  offset: number;
  total: number;
  revision: string;
}

export interface VerticalSecurityAdminResult {
  window?: VerticalSecurityPage;
  message: string;
  status: string | null;
  certificates: VerticalSecurityAdminCertificate[];
  tunnels: VerticalSecurityTunnelStatus[];
  data: number[] | null;
}

export type VerticalSecurityOperatorKind = 'network' | 'routes' | 'tunnels' | 'policies';
export type VerticalSecurityOperatorRow = Record<string, string>;
export interface VerticalSecurityOperatorRequest {
  session_id: string;
  action: 'read' | 'save';
  kind: VerticalSecurityOperatorKind;
  revision?: string;
  rows?: VerticalSecurityOperatorRow[];
}
export interface VerticalSecurityOperatorResult {
  window?: VerticalSecurityPage;
  kind: VerticalSecurityOperatorKind;
  revision: string;
  rows: VerticalSecurityOperatorRow[];
  interfaces: string[];
  certificates: string[];
  tunnel_ids: string[];
  bidirectional_allowed: boolean;
  message: string;
  verified: boolean;
}

export interface VerticalSecurityCertificateFile {
  name: string;
  data: number[];
}

export interface VerticalSecurityDeployRequest {
  remote_target?: LowerUpdateRemoteTarget;
  manager_addr?: string;
  script_content: string;
  upload_account: string;
  install_dir: string;
  auth: LowerUpdateSshAuth;
  sudo_password: string;
}

export interface VerticalSecurityDeployResult {
  remote_path: string;
  service_name: string;
  exit_code: number | null;
  success: boolean;
  stdout: string;
  stderr: string;
}

export type VerticalSecurityStepState = 'running' | 'waiting' | 'success' | 'failed';

export interface VerticalSecurityStepResult {
  step_id: string;
  name: string;
  state: VerticalSecurityStepState;
  message: string;
  updated_at: number;
}

export interface VerticalSecurityStatusRequest {
  remote_target?: LowerUpdateRemoteTarget;
  upload_account: string;
  auth: LowerUpdateSshAuth;
  sudo_password: string;
}

export interface VerticalSecurityNetworkAddresses {
  device: string;
  localRtuAddress: string;
  localSecurityAddress: string;
  localGatewayAddress: string;
  remoteRtuAddress: string;
  remoteSecurityAddress: string;
  remoteGatewayAddress: string;
}

export interface VerticalSecurityNetworkRequest {
  upload_account: string;
  auth: LowerUpdateSshAuth;
}

export interface VerticalSecurityNetworkSnapshot {
  upload_account: string;
  fingerprint: string;
  addresses: VerticalSecurityNetworkAddresses;
}

export interface VerticalSecurityStatusResult {
  service_name: string;
  active_state: string;
  sub_state: string;
  result: string;
  exit_code: number | null;
  restart_count: number;
  steps: VerticalSecurityStepResult[];
}

export interface Iec104Endpoint {
  ip: string;
  port: number;
}

export interface Iec104ApciParameters {
  k: number;
  w: number;
  t0: number;
  t1: number;
  t2: number;
  t3: number;
}

export interface Iec104LinkConfig {
  conn_name: string;
  role: number;
  local: Iec104Endpoint | null;
  remote: Iec104Endpoint | null;
  ca: number;
  oa: number;
  apci: Iec104ApciParameters | null;
  point_batch_window_ms: number;
  point_max_asdu_bytes: number;
  point_use_standard_limit: boolean;
  point_dedupe: boolean | null;
  time_sync_tag: string;
  station_role: number;
  point_with_time: boolean;
  require_peer_online?: boolean;
  /** 从站重连补传开关，缺省关闭。 */
  soe_replay_enabled?: boolean;
  /** 0 标准，1 兼容。旧设备和旧配置可能缺少此字段。 */
  communication_mode?: number | null;
}

/** 下位机已处理的连接记录数。读取持久化配置期间总数暂为 0。 */
export interface LinkRestoreProgress {
  processed: number;
  total: number;
}

export interface LinkChanges<T> {
  cursor: string;
  full: boolean;
  links: T[];
  removed_conn_ids: number[];
  /** 仅 Modbus RTU 恢复中携带，旧设备及离线列表省略。 */
  restore_progress?: LinkRestoreProgress | null;
}

/** 仅由下位机返回，运行状态和诊断记录不进入链路配置。 */
export interface Iec104ModeStatus {
  active_mode?: number | null;
  automatic: boolean;
  last_auto_switch_unix_ms: number;
  last_auto_switch_reason: string;
  counts: { reason: string; count: number }[];
}

export interface Iec104LinkInfo {
  config: Iec104LinkConfig | null;
  conn_id: number;
  state: number;
  /** IEC104 TCP 会话状态：1=断开，2=连接中，3=已连接。 */
  connection_state: number;
  last_error: string;
  /** 缺少状态表示无法确认在线切换能力。存在状态但缺少 active_mode 表示无会话。 */
  mode_status?: Iec104ModeStatus | null;
  /** 上位机读取连接时的设备会话标识，写入时原样回传。 */
  runtime_generation?: string;
}

export interface Iec104Point {
  tag: string;
  ioa: number;
  point_type: number;
  business_type: number;
  remote_control_type: number;
  command_execution_mode: number;
  scale: number;
  offset: number;
  deadband: number;
  scale_decimal: string;
  offset_decimal: string;
  deadband_decimal: string;
  /** 固定上报值开关；旧配置缺省为关闭。 */
  fixed_value_enabled?: boolean;
  /** 直接发送的报文值，不经过倍率和偏移；关闭时保留。 */
  fixed_value?: number;
  /** 从站单点遥信 SOE 开关；旧点表缺省为开启。 */
  soe_enabled?: boolean;
}

export interface PointPageQuery {
  tags?: string[];
  offset: number;
  limit: number;
  search?: string;
  sort?: 'ascend' | 'descend';
  point_type?: number;
  ioa_category?: string;
  function?: number;
  data_type?: number;
  di?: string;
  access?: number;
  blocks?: boolean;
}

export interface PointPageInfo {
  offset: number;
  total: number;
  unfiltered_total: number;
  revision: string;
  point_count: number;
  block_count: number;
}

export interface PointWriteGuard {
  expectedRevision?: string;
  committed?: (revision: string | null) => void;
}

export interface Iec104PointTable {
  page?: PointPageInfo;
  conn_name: string;
  points: Iec104Point[];
}

/** IEC104 SOE 历史事件查询记录。时间戳为 Unix 毫秒，界面按北京时间显示。 */
export interface Iec104SoeRecord {
  /** 新设备按查询时的点表返回，空字符串表示 IOA 未配置。 */
  point_tag?: string;
  event_sequence: number;
  conn_name: string;
  ioa: number;
  /** 遥信状态：true 表示合，false 表示分。 */
  state: boolean;
  ts_ms: number;
  quality: number;
  acknowledged: boolean;
}

export interface Iec104SoeQuery {
  conn_name: string;
  start_ts_ms?: number | null;
  end_ts_ms?: number | null;
  ioa?: number | null;
  acknowledged_filter?: number;
  page_size?: number;
  before_event_sequence?: number | null;
}

export interface Iec104SoePage {
  events: Iec104SoeRecord[];
  has_more: boolean;
  /** 下一页游标；没有更多记录时为空。 */
  next_event_sequence: number | null;
  total_count: number;
  unacknowledged_count: number;
}

export interface Iec61850ModelSummary {
  model_name: string;
  source_name: string;
  document_kind: number;
  source_checksum: string;
  ied_count: number;
  logical_node_count: number;
  data_attribute_count: number;
  data_set_count: number;
  report_control_count: number;
  gse_control_count: number;
  sampled_value_control_count: number;
  external_reference_count: number;
  ieds: Iec61850SclIedSummary[];
  connected_access_points: Iec61850SclConnectedApSummary[];
}

export interface Iec61850SclAccessPointSummary {
  name: string;
  has_server: boolean;
}

export interface Iec61850SclConnectedApSummary {
  ied_name: string;
  ap_name: string;
  subnetwork_name: string;
  network_type: string;
}

export interface Iec61850SclIedSummary {
  name: string;
  access_points: Iec61850SclAccessPointSummary[];
}

export interface Iec61850ValidationIssue {
  severity: number;
  code: string;
  path: string;
  message: string;
}

export interface Iec61850ImportResult {
  summary: Iec61850ModelSummary | null;
  issues: Iec61850ValidationIssue[];
}

export interface Iec61850NetworkChannelConfig {
  channel: number;
  enabled: boolean;
  interface_name: string;
  subnetwork_name: string;
  local_ip: string;
  remote_ip: string;
  remote_port: number;
}

export interface Iec61850ProtectionRule {
  rule_id: string;
  conditions: Array<Record<string, unknown>>;
  interlock_signal_ids: number[];
  output_subscription_id: number;
  assert_values: Array<Record<string, unknown>>;
  release_values: Array<Record<string, unknown>>;
  assert_delay_ms: number;
  release_delay_ms: number;
  output_control_ref: string;
  interlock_signals: Array<Record<string, unknown>>;
}

export interface Iec61850IedConfig {
  conn_name: string;
  model_name: string;
  ied_name: string;
  access_point: string;
  channels: Iec61850NetworkChannelConfig[];
  enable_mms: boolean;
  enable_goose: boolean;
  enable_sv: boolean;
  auto_start: boolean;
  mms_event_queue_capacity: number;
  publish_batch_size: number;
  publish_batch_window_ms: number;
  protection_rules: Iec61850ProtectionRule[];
  nominal_frequency_hz: number;
  realtime_cpu_indices: number[];
  realtime_scheduling: number;
  realtime_priority: number;
  realtime_failure_mode: number;
}

export interface Iec61850ChannelInfo {
  config: Iec61850NetworkChannelConfig | null;
  state: number;
  last_error: string;
}

export interface Iec61850IedInfo {
  config: Iec61850IedConfig | null;
  conn_id: number;
  state: number;
  active_channel: number;
  channels: Iec61850ChannelInfo[];
  last_error: string;
  data_center_available: boolean;
}

export interface Iec61850PointMapping {
  tag: string;
  data_ref: string;
  fc: number;
  source: number;
  value_type: number;
  scale: number;
  offset: number;
  deadband: number;
  scale_decimal: string;
  offset_decimal: string;
  deadband_decimal: string;
}

export interface Iec61850PointMappings {
  conn_name: string;
  points: Iec61850PointMapping[];
}

export interface Iec61850RuntimeStatistics {
  conn_name: string;
  mms_reports_received: number;
  mms_events_dropped: number;
  mms_queue_high_watermark: number;
  data_center_batches_published: number;
  data_center_publish_failures: number;
  goose_frames_received: number;
  goose_frames_sent: number;
  goose_frames_invalid: number;
  goose_timeouts: number;
  sv_frames_received: number;
  sv_frames_invalid: number;
  sv_samples_dropped: number;
  reconnect_count: number;
  last_event_ts_ms: number;
  mms_values_unmapped: number;
  mms_values_type_mismatch: number;
  mms_values_invalid: number;
  mms_values_deadband_filtered: number;
  mms_values_oversized: number;
  mms_reports_oversized: number;
  mms_queue_bytes_high_watermark: number;
}

/** 临时模拟直接指定报文值；品质和时间由下位机生成，不写入点表。 */
export interface Iec104ManualSimulationPoint {
  tag: string;
  point_type: number;
  bool_value?: boolean | null;
  double_value?: number | null;
}

export interface Iec104SimulationPoint extends Iec104ManualSimulationPoint {
  quality: number;
  ts_ms: number;
}

export interface Iec104SimulationSnapshot {
  total?: number;
  conn_name: string;
  points: Iec104SimulationPoint[];
}

/** 下位机保存的临时周期上报状态，不落盘。 */
export interface Iec104SimulationPeriodicStatus {
  conn_name: string;
  enabled: boolean;
  interval_seconds: number;
  running: boolean;
  last_sent_ms: number;
}

export type Iec104SimulationMode = 'random' | 'increment';

export type Iec104SimulationBoolMode = 'random' | 'all_false' | 'all_true' | 'invert_current';

export interface Iec104SimulationGenerateOptions {
  mode: Iec104SimulationMode;
  boolMode: Iec104SimulationBoolMode;
}

export interface ModbusSerialConfig {
  device: string;
  baud_rate: number;
  data_bits: number;
  parity: number;
  stop_bits: number;
  read_timeout_ms: number;
}

export interface ModbusMqttConfig {
  host: string;
  port: number;
  client_id: string;
  username: string;
  password: string;
  keepalive_sec: number;
  clean_session: boolean;
  connect_timeout_ms: number;
}

export interface ModbusMqttConfigStatus {
  configured: boolean;
  mqtt: ModbusMqttConfig | null;
  message: string;
}

export interface ModbusReadBlock {
  function: number;
  start: number;
  quantity: number;
}

export interface ModbusReadPlan {
  mode: number;
  blocks: ModbusReadBlock[];
}

export interface ModbusLinkConfig {
  conn_name: string;
  serial: ModbusSerialConfig | null;
  device_id: number;
  poll_interval_ms: number;
  address_base: number;
  read_plan: ModbusReadPlan | null;
  transport_type: number;
  serial_port: string;
  request_timeout_ms: number;
  serial_byte_timeout_ms: number;
  serial_frame_timeout_ms: number;
  serial_est_size: number;
}

export interface ModbusLinkInfo {
  config: ModbusLinkConfig | null;
  conn_id: number;
  state: number;
  last_error: string;
  /** 现场通信健康状态：0=未知，1=正常，2=异常。 */
  communication_state: number;
}

export interface ModbusPoint {
  tag: string;
  function: number;
  address: number;
  data_type: number;
  scale: number;
  offset: number;
  deadband: number;
  scale_decimal: string;
  offset_decimal: string;
  deadband_decimal: string;
  reg_count: number;
  word_order: number;
  byte_order: number;
  bit_index: number | null;
  /** 寄存器 BOOL 的整字相等值；与 bit_index 互斥，省略时兼容旧位解析配置。 */
  enum_value?: number | null;
}

export interface ModbusPointTable {
  page?: PointPageInfo;
  conn_name: string;
  points: ModbusPoint[];
  /** uint64字符串；旧下位机缺省0，不允许模板来源操作。 */
  revision?: string;
  template_bindings_json?: string | null;
}

/** 用户确认时的设备、链路和写点快照。下发前由桌面端与现场配置核对。 */
export interface ModbusRtuWriteInput {
  runtime_generation: string;
  conn_id: number;
  expected_config: ModbusLinkConfig;
  expected_revision: string;
  point: ModbusPoint;
  /** 数值用十进制工程量原文，BOOL 用 "true" 或 "false"。 */
  engineering_value: string;
}

/** accepted 仅表示写命令已获确认。unknown 需要先核实现场结果。 */
export interface ModbusRtuWriteResult {
  status: 'accepted' | 'rejected' | 'unknown' | 'not_sent';
  reason: string;
  request_id: string;
}

export interface ModbusPointTableSaveOptions {
  expected_revision: string;
  template_bindings_json: string;
}
export interface ModbusTemplateContext<TLink> {
  table: ModbusPointTable;
  link: TLink;
  runtime_generation: string;
}
export interface ModbusTemplateApplyResult {
  restart_error: string | null;
  read_plan_extended: boolean;
}

export interface ModbusUpdateConfigResponse {
  ok: boolean;
  message: string;
}

export interface ModbusTcpConfig {
  host: string;
  port: number;
  unit_id: number;
  connect_timeout_ms: number;
  request_timeout_ms: number;
}

export interface ModbusTcpLinkConfig {
  conn_name: string;
  tcp: ModbusTcpConfig | null;
  poll_interval_ms: number;
  address_base: number;
  read_plan: ModbusReadPlan | null;
}

export interface ModbusTcpLinkInfo {
  config: ModbusTcpLinkConfig | null;
  conn_id: number;
  state: number;
  last_error: string;
}

export interface Dlt645MqttConfig {
  host: string;
  port: number;
  client_id: string;
  username: string;
  password: string;
  keepalive_sec: number;
  clean_session: boolean;
  connect_timeout_ms: number;
}

export interface Dlt645MqttConfigStatus {
  configured: boolean;
  mqtt: Dlt645MqttConfig | null;
  message: string;
}

export interface Dlt645LinkConfig {
  conn_name: string;
  protocol_variant: number;
  meter_addr: string;
  device_no: string;
  transport_type: number;
  comm_mode: number;
  poll_interval_ms: number;
  poll_item_interval_ms: number;
  request_timeout_ms: number;
  serial_port: string;
  serial_baud_rate: number;
  serial_data_bits: number;
  serial_parity: number;
  serial_stop_bits: number;
  serial_byte_timeout_ms: number;
  serial_frame_timeout_ms: number;
  serial_est_size: number;
}

export interface Dlt645LinkInfo {
  config: Dlt645LinkConfig | null;
  conn_id: number;
  state: number;
  last_error: string;
  /** 现场通信健康状态：0=未知，1=正常，2=异常。 */
  communication_state: number;
}

export interface Dlt645Point {
  tag: string;
  di: string;
  data_len: number;
  data_type: number;
  access: number;
  scale: number;
  offset: number;
  deadband: number;
  scale_decimal: string;
  offset_decimal: string;
  deadband_decimal: string;
  byte_index: number | null;
  bit_index: number | null;
  /** 只读 BOOL 按 (原始值 & enum_mask) === enum_value 匹配，和字节、位索引互斥。 */
  enum_mask?: number | null;
  enum_value?: number | null;
}

export interface Dlt645BlockItem {
  tag: string;
  data_len: number;
  data_type: number;
  access: number;
  scale: number;
  offset: number;
  deadband: number;
  scale_decimal: string;
  offset_decimal: string;
  deadband_decimal: string;
  trim_right_space: boolean | null;
  byte_index: number | null;
  bit_index: number | null;
}

export interface Dlt645Block {
  block_di: string;
  block_data_len: number;
  items: Dlt645BlockItem[];
}

export interface Dlt645PointTable {
  page?: PointPageInfo;
  conn_name: string;
  points: Dlt645Point[];
  blocks: Dlt645Block[];
}

export interface Dlt645UpdateConfigResponse {
  ok: boolean;
  message: string;
}

export interface DcConnectionInfo {
  conn_id: number;
  module_name: string;
  conn_name: string;
  /** 仅连接列表提供，旧下位机缺少该字段时数量未知。 */
  tag_count?: number;
}

export interface DcConnTags {
  conn_id: number;
  tags: string[];
}

export interface DcEndpoint {
  module_name: string;
  conn_name: string;
  tag: string;
  conn_id?: number;
}

export interface DcRoute {
  src: DcEndpoint;
  dst: DcEndpoint;
}

export interface ControlOrchestratorCommandStep {
  step_name: string;
  source: DcEndpoint;
  value: DcPointValue | null;
  use_trigger_value: boolean;
  timeout_ms: number;
  delay_after_ms: number;
  verification?: ControlOrchestratorStepVerification | null;
}

export type ControlOrchestratorFailureAction = 'STOP' | 'RETRY_COMMAND';

export interface ControlOrchestratorStepVerification {
  status_source: DcEndpoint;
  expected_value: DcPointValue;
  wait_timeout_ms: number;
  poll_interval_ms: number;
  failure_action: ControlOrchestratorFailureAction;
  max_retries: number;
  retry_interval_ms: number;
}

export interface ControlOrchestratorWorkflowConfig {
  sequence_name: string;
  steps: ControlOrchestratorCommandStep[];
  trigger?: DcEndpoint | null;
}

export interface ControlOrchestratorExecuteRequest {
  sequence_name: string;
  trigger?: DcEndpoint | null;
  trigger_value?: DcPointValue | null;
  request_id?: string;
  timeout_ms?: number;
}

export interface ControlOrchestratorExecuteResponse {
  accepted: boolean;
  executed_steps: number;
  failed_step_index: number;
  failed_step_name: string;
  reason: string;
  failed_command_status: number;
}

export type DcPointValue =
  | { type: 'Bool'; value: boolean }
  | { type: 'Int'; value: number }
  | { type: 'Double'; value: number }
  | { type: 'Decimal'; value: string }
  | { type: 'String'; value: string }
  | { type: 'Bytes'; value: number[] };

export interface DcPointUpdate {
  quality_flags?: number | null;
  src_conn_id: number;
  src_tag: string;
  dst_conn_id: number;
  dst_tag: string;
  value: DcPointValue | null;
  ts_ms: number;
  quality: number;
}

export interface DcSourcePointUpdate {
  quality_flags?: number | null;
  conn_id: number;
  tag: string;
  value: DcPointValue | null;
  ts_ms: number;
  quality: number;
  sequence: number;
}

export interface VisiblePointsResult {
  cursor: string;
  full: boolean;
  updates: DcSourcePointUpdate[];
  removed: string[];
  times: { tag: string; ts_ms: number }[];
}

export type DataBusThroughputSource = 'backend' | 'browser-demo' | 'unavailable';

export interface DataBusThroughputSample {
  timestamp_ms: number;
  routed_points_per_second: number;
}

export interface DataBusThroughputSnapshot {
  source: DataBusThroughputSource;
  process_start_time_ms: number | null;
  samples: DataBusThroughputSample[];
  current_points_per_second: number;
  peak_points_per_second: number;
  updated_at_ms: number | null;
}

export interface CalcTypedConstant {
  bool_value?: boolean;
  int_value?: number;
  double_value?: number;
  decimal_value?: string;
}

export interface CalcOperandSpec {
  source_kind: number;
  constant?: CalcTypedConstant | null;
}

export interface CalcItemConfig {
  item_name: string;
  operator_kind: number;
  left_operand: CalcOperandSpec | null;
  right_operand: CalcOperandSpec | null;
  operands: CalcOperandSpec[];
  decimal_places?: number;
  /** 混合逻辑表达式，变量按输入顺序命名为 A、B、…、AA。 */
  expression?: string;
}

export interface CalcOperandStatus {
  index: number;
  input_tag: string;
  ready: boolean;
  reason: string;
  quality: number;
  ts_ms: number;
}

export interface CalcItemInfo {
  config: CalcItemConfig | null;
  left_input_tag: string;
  right_input_tag: string;
  result_tag: string;
  input_tags: string[];
  operand_status: CalcOperandStatus[];
  last_error: string;
}

export interface CalcGroupConfig {
  group_name: string;
  items: CalcItemConfig[];
  /** 0: 未指定（兼容旧配置），1: 变化触发，2: 周期定时。 */
  trigger_mode: number;
  /** 周期定时执行周期，单位毫秒；变化触发时忽略。 */
  period_ms: number;
}

export interface CalcGroupInfo {
  config: CalcGroupConfig | null;
  conn_id: number;
  state: number;
  last_error: string;
  items: CalcItemInfo[];
}

/** 仅提交已确认的单组远方指令，输入及换算参数保留十进制文本。 */
export interface AgvcSetpointInput {
  module_name: 'AGC' | 'AVC';
  group_name: string;
  conn_id: number;
  tag: string;
  kind: 'active_power' | 'reactive_power' | 'voltage';
  delta: boolean;
  delta_base: number;
  base_tag: string;
  unit: string;
  scale_decimal: string;
  offset_decimal: string;
  control_mode: number;
  engineering_value_decimal: string;
}

/** 电压模式的数值回执仍为总无功，输入电压由本次请求单独展示。 */
export interface AgvcSetpointResult {
  status: 'accepted' | 'rejected' | 'unknown';
  reason: string;
  request_id: string;
  reject_code: number;
  requested_value_decimal: string;
  accepted_value_decimal: string;
  lower_limit_decimal: string;
  upper_limit_decimal: string;
}

export interface AgcSignalSpec {
  tag: string;
  unit: string;
  scale: number;
  offset: number;
  scale_decimal: string;
  offset_decimal: string;
}

export interface AgcValueSpec {
  signal: AgcSignalSpec | null;
  mode: number;
  delta_base: number;
  base_tag: string;
}

export interface AgcStrategyConfig {
  strategy_type: string;
}

export interface AgcMemberConfig {
  communication_state?: AgcSignalSpec | null;
  increase_block_input?: AgcSignalSpec | null;
  decrease_block_input?: AgcSignalSpec | null;
  maintenance_status?: AgcSignalSpec | null;
  communication_timeout_ms?: number;
  measurement_validity_ms?: number;
  member_name: string;
  controllable: boolean;
  capacity_kw: number;
  weight: number;
  min_kw: number;
  max_kw: number;
  capacity_kw_decimal: string;
  weight_decimal: string;
  min_kw_decimal: string;
  max_kw_decimal: string;
  p_meas: AgcSignalSpec | null;
  p_set: AgcValueSpec | null;
}

export interface AgcDerivedOutputs {
  p_total_meas: AgcSignalSpec | null;
  p_total_target: AgcSignalSpec | null;
  p_total_error: AgcSignalSpec | null;
}

export const AgcUpperLimitPolicy = { Reject: 0, Clamp: 1 } as const;
export type AgcUpperLimitPolicy = typeof AgcUpperLimitPolicy[keyof typeof AgcUpperLimitPolicy];

export interface AgcGroupConfig {
  group_name: string;
  p_cmd: AgcValueSpec | null;
  /** 同步绝对总有功指令的上越限处理，缺省为拒绝。 */
  upper_limit_policy?: AgcUpperLimitPolicy;
  /** 0: 未指定（兼容事件触发），1: 事件触发，2: 周期分配。 */
  control_mode: number;
  /** 计算执行周期，单位秒；仅周期分配生效。 */
  calculation_execution_period_seconds: number;
  /** 命令控制最小间隔，单位秒；仅周期分配生效。 */
  command_control_period_seconds: number;
  /** 成员绝对设点的同值刷新间隔，单位秒。缺省或 0 时关闭。 */
  setpoint_refresh_interval_seconds?: number;
  strategy: AgcStrategyConfig | null;
  members: AgcMemberConfig[];
  outputs: AgcDerivedOutputs | null;
}

export interface AgcDefaultPointInfo {
  kind: number;
  tag: string;
  name: string;
  description: string;
}

export interface AgcGroupInfo {
  summary_only?: boolean;
  member_count?: number;
  config: AgcGroupConfig | null;
  conn_id: number;
  state: number;
  last_error: string;
  default_points: AgcDefaultPointInfo[];
  function_enabled: boolean;
  remote_enabled: boolean;
  /** 设备明确声明支持同值刷新间隔，不能仅凭配置回显推断。 */
  supports_setpoint_refresh_interval?: boolean;
}

export interface AgcMemberControlProfile {
  member_name: string;
  up_p_gain: number;
  up_i_gain: number;
  down_p_gain: number;
  down_i_gain: number;
  up_bias_kw: number;
  down_bias_kw: number;
  integral_limit_kw: number;
  max_step_kw: number;
  max_ramp_kw_per_s: number;
  up_p_gain_decimal: string;
  up_i_gain_decimal: string;
  down_p_gain_decimal: string;
  down_i_gain_decimal: string;
  up_bias_kw_decimal: string;
  down_bias_kw_decimal: string;
  integral_limit_kw_decimal: string;
  max_step_kw_decimal: string;
  max_ramp_kw_per_s_decimal: string;
  version: number;
  confirmed_at_ms: number;
}

export interface AgcControlProfile {
  group_name: string;
  members: AgcMemberControlProfile[];
  version: number;
  confirmed_at_ms: number;
}

export interface AgcTuningConfig {
  target_lower_kw: number;
  target_upper_kw: number;
  total_time_minutes: number;
  attempt_max_time_minutes: number;
  target_entry_time_seconds: number;
  stable_hold_time_seconds: number;
  min_up_tests: number;
  min_down_tests: number;
  total_tolerance_kw: number;
  target_lower_kw_decimal: string;
  target_upper_kw_decimal: string;
  total_tolerance_kw_decimal: string;
}

export interface AgcTuningStatus {
  group_name: string;
  state: number;
  direction: number;
  completed_up_tests: number;
  completed_down_tests: number;
  started_at_ms: number;
  elapsed_ms: number;
  current_target_kw: number;
  current_total_meas_kw: number;
  current_target_kw_decimal: string;
  current_total_meas_kw_decimal: string;
  target_entry_elapsed_seconds: number;
  stable_elapsed_seconds: number;
  last_error: string;
  candidate_profile: AgcControlProfile | null;
}

export interface AvcSignalSpec {
  tag: string;
  unit: string;
  scale: number;
  offset: number;
}

export interface AvcValueSpec {
  signal: AvcSignalSpec | null;
  mode: number;
  delta_base: number;
  base_tag: string;
}

export interface AvcVoltageControlConfig {
  kp: number;
  deadband: number;
}

export interface AvcLocalVoltageBand {
  start_minute: number;
  end_minute: number;
  lower_voltage: string;
  upper_voltage: string;
}

export interface AvcLocalVoltagePolicy {
  bands: AvcLocalVoltageBand[];
  kp: string;
  measurement_resolution: string;
  /** 空字符串表示自动裕量。 */
  manual_margin: string;
}

export interface AvcLocalVoltagePolicyInfo {
  policy?: AvcLocalVoltagePolicy;
  /** 0 未指定，1 未启用，2 区间内，3 纠偏中，4 等待反馈，5 受限，6 暂停。 */
  state: number;
  active_band_index?: number;
  margin: string;
  low_stop_voltage: string;
  high_stop_voltage: string;
  measured_voltage: string;
  target_q_kvar: string;
  detail: string;
}

export interface AvcStrategyConfig {
  strategy_type: string;
}

export interface AvcMemberConfig {
  member_name: string;
  controllable: boolean;
  weight: number;
  q_min_kvar: number;
  q_max_kvar: number;
  q_meas: AvcSignalSpec | null;
  q_set: AvcValueSpec | null;
}

export interface AvcGroupConfig {
  group_name: string;
  /** 0: 未指定（兼容事件触发），1: 事件触发，2: 周期分配。 */
  control_mode: number;
  /** 计算执行周期，单位秒；仅周期分配生效。 */
  calculation_execution_period_seconds: number;
  /** 命令控制最小间隔，单位秒；仅周期分配生效。 */
  command_control_period_seconds: number;
  voltage_meas: AvcSignalSpec | null;
  voltage_cmd: AvcSignalSpec | null;
  q_total_cmd: AvcValueSpec | null;
  voltage_control: AvcVoltageControlConfig | null;
  strategy: AvcStrategyConfig | null;
  members: AvcMemberConfig[];
}

export interface AvcDefaultPointInfo {
  kind: number;
  tag: string;
  name: string;
  description: string;
}

export interface AvcGroupInfo {
  summary_only?: boolean;
  member_count?: number;
  config: AvcGroupConfig | null;
  conn_id: number;
  state: number;
  last_error: string;
  default_points: AvcDefaultPointInfo[];
  function_enabled: boolean;
  remote_enabled: boolean;
}

export interface Iec104ExportTask {
  link: {
    config: Iec104LinkConfig;
  };
  point_table: {
    conn_name: string;
    points: Iec104Point[];
    replace: true;
  };
}

export interface ModbusRtuExportTask {
  link: {
    config: ModbusLinkConfig;
  };
  point_table: {
    conn_name: string;
    points: ModbusPoint[];
    template_bindings_json?: string | null;
    replace: true;
  };
}

export interface ModbusTcpExportTask {
  link: {
    config: ModbusTcpLinkConfig;
  };
  point_table: {
    conn_name: string;
    points: ModbusPoint[];
    template_bindings_json?: string | null;
    replace: true;
  };
}

export interface Dlt645ExportTask {
  link: {
    config: Dlt645LinkConfig;
  };
  point_table: {
    conn_name: string;
    points: Dlt645Point[];
    blocks: Dlt645Block[];
    replace: true;
  };
}

export interface AgcExportTask {
  upsert: {
    config: AgcGroupConfig;
  };
}

export interface CalcExportTask {
  upsert: {
    config: CalcGroupConfig;
  };
}

export interface AvcExportTask {
  upsert: {
    config: AvcGroupConfig;
  };
}

export interface StableDataBusEndpoint {
  module_name: string;
  conn_name: string;
  tag: string;
  conn_id?: number;
}

export interface StableDataBusConnection {
  module_name: string;
  conn_name: string;
}

export interface StableDataBusConnTags {
  module_name: string;
  conn_name: string;
  tags: string[];
}

export interface StableDataBusRoute {
  src: StableDataBusEndpoint;
  dst: StableDataBusEndpoint;
}

export type ConfigExportSectionId =
  | 'iec104'
  | 'modbus_rtu'
  | 'modbus_tcp'
  | 'dlt645'
  | 'agc'
  | 'avc'
  | 'calc'
  | 'data_bus';

export interface ConfigExportMetadata {
  scope: 'full' | 'partial';
  included_sections: ConfigExportSectionId[];
}

/** 离线工作区文件摘要（由 Rust 侧文件系统读取）。 */
export interface WorkspaceSummary {
  file_path: string;
  file_name: string;
  size_bytes: number;
  updated_at_ms: number;
}

export interface FullConfigExportSnapshot {
  schema_version: 1;
  exported_at: string;
  source: {
    app_version?: string;
    manager_addr: string;
  };
  module_startup: {
    source: 'get_running_module_info';
    modules: string[];
  };
  config: {
    iec104: {
      links: Iec104ExportTask[];
    };
    modbus_rtu: {
      mqtt: ModbusMqttConfig | null;
      links: ModbusRtuExportTask[];
    };
    modbus_tcp: {
      links: ModbusTcpExportTask[];
    };
    dlt645: {
      mqtt: Dlt645MqttConfig | null;
      links: Dlt645ExportTask[];
    };
    agc: {
      groups: AgcExportTask[];
    };
    avc: {
      groups: AvcExportTask[];
    };
    calc: {
      groups: CalcExportTask[];
    };
    data_bus: {
      connections: StableDataBusConnection[];
      conn_tags: StableDataBusConnTags[];
      routes: {
        replace: true;
        items: StableDataBusRoute[];
      };
    };
  };
  agc_control_profiles: AgcControlProfile[];
  metadata: ConfigExportMetadata;
}
