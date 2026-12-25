import { useState } from 'react';
import { App, Alert, Button, Descriptions, Input, Modal, Progress, Select, Space, Tag, Typography } from 'antd';
import {
  CheckCircleOutlined,
  CloudUploadOutlined,
  InfoCircleOutlined,
  LoadingOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  UploadOutlined,
  WarningOutlined,
} from '@ant-design/icons';
import { useLowerUpdateDeployment } from './lower-update-deployment-context';
import { getLowerUpdateTransferSummary } from '../../utils/lower-update-deployment';
import { normalizeLowerUpdateRecoveryOptions } from '../../utils/lower-update-recovery';
import type { LowerUpdateRecoveryOptions } from '../../adapters/types';

const { Text } = Typography;
type DeploymentTask = NonNullable<ReturnType<typeof useLowerUpdateDeployment>['task']>;

const STAGE_LABELS: Record<DeploymentTask['stage'], string> = {
  remote_unknown: '暂时无法确认更新结果',
  task_missing: '原任务不存在，待核验结束记录',
  task_closed: '本地记录已结束',
  waiting_reconnect: '等待连接恢复，安装结果待确认',
  rolling_back: '正在自动回退',
  rolled_back: '更新失败，已自动恢复上一版本',
  rollback_failed: '自动回退失败，需要人工处理',
  checking: '下发前检查中',
  uploading: '上传中',
  installing: '安装中',
  verifying: '镜像确认中',
  cleaning: '历史包清理中',
  reconnecting: '恢复业务连接中',
  preparing_collection: '准备纵密采集资料中',
  succeeded: '更新完成',
  check_failed: '下发前检查失败',
  upload_failed: '上传失败',
  install_failed: '安装失败',
  verify_failed: '镜像确认失败',
  image_mismatch: '构建不一致',
};

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '-';
  const units = ['B', 'KiB', 'MiB', 'GiB'];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value.toFixed(index === 0 ? 0 : 2)} ${units[index]}`;
}

function getResultTitle(task: DeploymentTask): string {
  if (task.stage === 'task_missing') return '原任务不存在，本地记录待核验';
  if (task.stage === 'task_closed') return '本地记录已结束，未执行安装';
  if (task.stage === 'remote_unknown' || task.stage === 'waiting_reconnect') return task.status;
  if (task.stage === 'rolled_back') return '更新失败，已自动恢复上一版本';
  if (task.stage === 'rollback_failed') return '自动回退失败，需要人工处理';
  if (task.stage !== 'succeeded') {
    return task.stage === 'verify_failed' || task.stage === 'image_mismatch'
      ? '下位机更新未确认成功'
      : '下位机更新失败';
  }
  if (task.runtimeRefreshError) return '下位机更新完成，业务连接恢复失败';
  if (task.cleanupError) return '下位机更新完成，历史包清理失败';
  return task.alreadyCurrent ? '下位机已是指定版本' : '下位机更新完成';
}

export function LowerUpdateDeploymentHeader() {
  const { task, isRunning, openDetails } = useLowerUpdateDeployment();
  if (!task) return null;
  const succeeded = task.stage === 'succeeded';
  const icon = isRunning
    ? <LoadingOutlined />
    : task.stage === 'task_closed' ? <InfoCircleOutlined />
    : succeeded && !task.cleanupError && !task.runtimeRefreshError
      ? <CheckCircleOutlined />
      : <WarningOutlined />;
  const label = task.runtimeRefreshError && succeeded ? '更新完成，连接待恢复'
    : task.cleanupError && succeeded ? '更新完成，清理失败'
    : task.alreadyCurrent && succeeded ? '已是指定版本' : task.stage === 'remote_unknown' || task.stage === 'waiting_reconnect' ? task.status : STAGE_LABELS[task.stage];

  return (
    <Button className="lower-update-status" size="small" icon={icon} onClick={openDetails} title={`目标下位机：${task.remoteTarget ? `${task.remoteTarget.device_id} · ${task.remoteTarget.endpoint}` : task.uploadAccount}`}>
      下位机更新 · {label}
    </Button>
  );
}

export function LowerUpdateDeploymentUi() {
  const { task } = useLowerUpdateDeployment();
  return <LowerUpdateDeploymentTaskUi key={task?.operationId ?? task?.id ?? 'no-task'} />;
}

/** 原任务改变时重建恢复表单，避免旧地址或凭据串入新任务。 */
function LowerUpdateDeploymentTaskUi() {
  const { message } = App.useApp();
  const [sshPassword, setSshPassword] = useState('');
  const [sudoPassword, setSudoPassword] = useState('');
  const [recoveryMode, setRecoveryMode] = useState<'platform' | 'direct'>('platform');
  const [recoveryDirectAccount, setRecoveryDirectAccount] = useState('');
  const { task, isRunning, canStopWaiting, detailOpen, resultOpen, retry, resumeRemote, stopObservingRemote, closeMissingRemote, openDetails, closeDetails, dismissResult } =
    useLowerUpdateDeployment();
  if (!task) return null;

  let recoveryOptions: LowerUpdateRecoveryOptions = {};
  let recoveryConnectionError = '';
  try {
    recoveryOptions = normalizeLowerUpdateRecoveryOptions(recoveryMode === 'direct'
      ? { recovery_direct_account: recoveryDirectAccount } : undefined, task.uploadAccount);
  } catch (error) {
    recoveryConnectionError = error instanceof Error ? error.message : String(error);
  }

  const succeeded = task.stage === 'succeeded';
  const closed = task.stage === 'task_closed';
  const missing = task.stage === 'task_missing';
  const uncertain = task.stage === 'remote_unknown' || missing;
  const stageLabel = task.stage === 'remote_unknown' || task.stage === 'waiting_reconnect' ? task.status : STAGE_LABELS[task.stage];
  const failed = !isRunning && !succeeded && !uncertain && !closed;
  const hasWarning = Boolean(task.cleanupError || task.runtimeRefreshError);
  const statusColor = uncertain ? 'warning' : isRunning ? 'processing' : closed ? 'default' : succeeded ? hasWarning ? 'warning' : 'success' : 'error';
  const retryTask = async (mode: 'retry' | 'reupload' | 'reinstall' | 'reverify' | 'reconnect') => {
    try {
      await retry(mode);
    } catch (error) {
      void message.error(error instanceof Error ? error.message : String(error));
    }
  };
  const transfer = getLowerUpdateTransferSummary(task);
  const uploadStatus = task.stage === 'uploading'
    ? '上传中'
    : task.stage === 'upload_failed'
      ? '上传失败'
      : task.uploadResult ? '上传完成' : task.operationId ? '上传完成，恢复记录未保存传输统计' : task.alreadyCurrent ? '已跳过' : '未执行';
  const installStatus = task.stage === 'installing'
    ? '执行中'
    : task.stage === 'install_failed'
      ? '执行失败'
      : task.installResult
        ? task.installResult.success ? '执行成功' : '执行失败'
        : missing || closed ? '未确认执行' : task.remoteTarget && task.operationId ? '由宿主机独立执行' : task.alreadyCurrent ? '已跳过' : '未执行';
  const verificationStatus = task.stage === 'verifying'
    ? '确认中'
    : succeeded || task.stage === 'cleaning' || task.stage === 'reconnecting' || task.stage === 'preparing_collection'
      ? '确认成功'
      : task.stage === 'image_mismatch'
        ? '构建不一致'
        : task.stage === 'verify_failed' ? '确认失败' : '待确认';
  const wrapStyle = { overflowWrap: 'anywhere', minWidth: 0, fontVariantNumeric: 'tabular-nums' } as const;
  const logStyle = { fontFamily: 'var(--dsp-mono)', fontSize: 14, lineHeight: '20px' };

  return (
    <>
      <Modal
        open={detailOpen}
        title="下发并安装"
        width={620}
        centered
        onCancel={closeDetails}
        onOk={closeDetails}
        okText={isRunning ? '后台执行' : '关闭'}
        cancelButtonProps={{ style: { display: 'none' } }}
        mask={{ closable: true }}
        styles={{ body: { maxHeight: 'min(72vh, calc(100dvh - 160px))', overflowY: 'auto' } }}
      >
        <Space orientation="vertical" size={12} style={{ width: '100%' }}>
          {canStopWaiting ? <Space orientation="vertical" style={{ width: '100%' }}>
            <Alert type="info" showIcon title="正在只读查询原任务。停止等待会保留本地记录，不会取消设备安装；之后可重新查询。" />
            <Button onClick={stopObservingRemote}>停止等待</Button>
          </Space> : null}
          {isRunning ? (
            <Alert type="info" showIcon icon={<CloudUploadOutlined />} title={task.remoteTarget ? '宿主机任务已提交后，断线或关闭上位机不影响执行；重新打开可恢复查询。' : '收起窗口或切换页面后，任务会继续执行。请保持上位机运行。'} />
          ) : null}
          <Descriptions size="small" column={1} styles={{ content: wrapStyle }}>
            <Descriptions.Item label="目标下位机">{task.remoteTarget ? `${task.remoteTarget.device_id} · ${task.remoteTarget.endpoint} · ${task.uploadAccount.split('@')[0]}` : task.uploadAccount}</Descriptions.Item>
            {task.remoteTarget ? <Descriptions.Item label="原任务平台">{task.remoteTarget.endpoint}</Descriptions.Item> : null}
            {task.remoteTarget ? <Descriptions.Item label="原任务设备 ID">{task.remoteTarget.device_id}</Descriptions.Item> : null}
            {task.remoteTarget ? <Descriptions.Item label="原任务 SSH 用户">{task.uploadAccount.split('@')[0]}</Descriptions.Item> : null}
            <Descriptions.Item label="目标版本">{task.version}</Descriptions.Item>
            <Descriptions.Item label="SSH 认证方式">{task.authMethod === 'password' ? '密码' : '证书'}</Descriptions.Item>
            <Descriptions.Item label="安装目录">{task.installDir}</Descriptions.Item>
            <Descriptions.Item label="安装包">{task.packageName}</Descriptions.Item>
            <Descriptions.Item label="本地路径">{task.packagePath}</Descriptions.Item>
            <Descriptions.Item label="远端路径">{task.remotePath || '-'}</Descriptions.Item>
            {task.packageBytes !== undefined ? <Descriptions.Item label="整包大小">{formatBytes(task.packageBytes)}</Descriptions.Item> : null}
            {transfer ? <Descriptions.Item label="传输方式">
              {transfer.mode}{task.transferReason ? `（${task.transferReason}）` : ''}
            </Descriptions.Item> : null}
            {transfer ? <Descriptions.Item label="本轮上传">
              <span title={`${task.uploadedBytes} / ${task.totalBytes} 字节`}>
                {formatBytes(task.uploadedBytes)} / {formatBytes(task.totalBytes)}（{transfer.percent.toFixed(1)}%）
              </span>
            </Descriptions.Item> : null}
            {transfer && (task.uploadResult || task.stage === 'uploading') ? (
              <Descriptions.Item label={task.uploadResult ? '本轮节省' : '预计节省'}>
                {formatBytes(transfer.savedBytes)}（{transfer.savedPercent.toFixed(1)}%）
              </Descriptions.Item>
            ) : null}
            {task.operationId ? <Descriptions.Item label="宿主机任务编号">{task.operationId}</Descriptions.Item> : null}
            <Descriptions.Item label="任务阶段"><Tag color={statusColor}>{stageLabel}</Tag></Descriptions.Item>
            <Descriptions.Item label="上传状态">{uploadStatus}</Descriptions.Item>
            <Descriptions.Item label="安装状态">{installStatus}</Descriptions.Item>
            <Descriptions.Item label="确认目标">mskdsp 容器</Descriptions.Item>
            <Descriptions.Item label="期望镜像 ID">{task.expectedImageId || '-'}</Descriptions.Item>
            <Descriptions.Item label="实际镜像 ID">{task.actualImageId || '-'}</Descriptions.Item>
            <Descriptions.Item label="确认状态">{verificationStatus}</Descriptions.Item>
            <Descriptions.Item label="确认说明">{task.verificationMessage || '-'}</Descriptions.Item>
            <Descriptions.Item label="历史包清理">{task.cleanupMessage || '未执行'}</Descriptions.Item>
            <Descriptions.Item label="业务连接">{task.runtimeRefreshMessage || '未执行'}</Descriptions.Item>
            <Descriptions.Item label="退出码">{task.taskExitCode ?? task.installResult?.exit_code ?? '-'}</Descriptions.Item>
            <Descriptions.Item label="执行命令"><Text code style={wrapStyle}>{task.installResult?.command || '-'}</Text></Descriptions.Item>
          </Descriptions>
          <Progress percent={Number(task.progress.toFixed(1))} status={uncertain || closed ? 'normal' : failed ? 'exception' : succeeded ? 'success' : 'active'} />
          {task.error ? <Alert type="error" showIcon title={task.error} style={wrapStyle} /> : null}
          {task.cleanupError ? <Alert type="warning" showIcon title="更新已确认成功，历史包清理失败" description={task.cleanupError} style={wrapStyle} /> : null}
          {task.runtimeRefreshError ? <Alert type="warning" showIcon title="更新已确认成功，业务连接尚未恢复" description={task.runtimeRefreshError} style={wrapStyle} /> : null}
          {task.connectionWarning ? <Alert type="warning" showIcon title={task.connectionWarning} style={wrapStyle} /> : null}
          {succeeded && task.runtimeRefreshError ? <Button size="small" icon={<ReloadOutlined />} disabled={isRunning} onClick={() => void retryTask('reconnect')}>只重试业务连接</Button> : null}
          {task.remoteTarget && (task.stage === 'remote_unknown' || task.stage === 'rollback_failed' || missing) ? (
            <Space orientation="vertical" style={{ width: '100%' }}>
              <Alert type="warning" title={missing ? '原任务不存在。结束前将再次核验原设备无安装任务且业务容器正常运行，并备份本地记录。结束会阻止原任务后续提交；不安装、不删除设备包或恢复材料，也不代表旧版本升级成功。' : task.stage === 'rollback_failed' ? '自动回退失败，原任务和恢复材料已保留。请人工检查设备后查询原任务，不能继续新建更新。' : '每次恢复只查询一次，执行中可稍后再次查询。出现通信错误请先检查具体原因；不要重复安装。首次恢复前请先在「模块运维」选择原平台设备，再打开「远程运维」连接 SSH 并记录设备指纹。'} />
              <Select
                aria-label="原任务恢复连接方式"
                style={{ width: '100%' }}
                value={recoveryMode}
                disabled={isRunning}
                options={[{ value: 'platform', label: '平台远程' }, { value: 'direct', label: '直连' }]}
                onChange={(value) => { setRecoveryMode(value); setSshPassword(''); setSudoPassword(''); }}
              />
              {recoveryMode === 'direct' ? <>
                <Alert type="info" showIcon title="直连必须匹配原平台、原设备已信任的 SSH 主机指纹；无信任记录或指纹变化会拒绝连接。只改变本轮连接路径，不改变原任务身份。" />
                <Input
                  aria-label="原任务直连 SSH 账号"
                  placeholder={`${task.uploadAccount.split('@')[0]}@原设备IP或主机名:端口`}
                  value={recoveryDirectAccount}
                  onChange={event => setRecoveryDirectAccount(event.target.value)}
                />
                {recoveryConnectionError ? <Text type="danger">{recoveryConnectionError}</Text> : null}
              </> : null}
              <Input.Password aria-label="恢复查询 SSH 密码" placeholder="重新输入原设备 SSH 密码" value={sshPassword} onChange={event => setSshPassword(event.target.value)} />
              <Input.Password aria-label="恢复查询 sudo 密码" placeholder="重新输入原设备 sudo 密码" value={sudoPassword} onChange={event => setSudoPassword(event.target.value)} />
              <Button disabled={isRunning || !sshPassword || !sudoPassword || Boolean(recoveryConnectionError)} onClick={() => {
                const auth = { method: 'password' as const, password: sshPassword };
                const sudo = sudoPassword; setSshPassword(''); setSudoPassword('');
                void resumeRemote(auth, sudo, recoveryOptions).catch(error => message.error(String(error)));
              }}>恢复查询原任务</Button>
              {missing ? <Button disabled={isRunning || !sshPassword || !sudoPassword || Boolean(recoveryConnectionError)} onClick={() => {
                const auth = { method: 'password' as const, password: sshPassword };
                const sudo = sudoPassword; setSshPassword(''); setSudoPassword('');
                void closeMissingRemote(auth, sudo, recoveryOptions).catch(error => message.error(String(error)));
              }}>核验并结束本地记录</Button> : null}
            </Space>
          ) : null}
          {!task.remoteTarget ? <div style={{
            display: 'grid', gap: 8, gridTemplateColumns: 'repeat(auto-fit, minmax(min(150px, 100%), 1fr))',
          }}>
            <Button size="small" icon={<ReloadOutlined />} disabled={!failed || isRunning} onClick={() => void retryTask('retry')}>重试流程</Button>
            <Button size="small" icon={<UploadOutlined />} disabled={isRunning} onClick={() => void retryTask('reupload')}>重新上传并安装</Button>
            <Button size="small" icon={<ReloadOutlined />} disabled={!task.uploadResult || isRunning} onClick={() => void retryTask('reinstall')}>重新安装</Button>
            <Button size="small" icon={<SafetyCertificateOutlined />} disabled={!task.installResult?.success || isRunning} onClick={() => void retryTask('reverify')}>重新确认镜像</Button>
          </div> : null}
          <div style={{ width: '100%' }}>
            <Text type="secondary">安装输出</Text>
            <Input.TextArea aria-label="安装标准输出" style={logStyle} value={task.taskLog || task.installResult?.stdout || '-'} readOnly autoSize={{ minRows: 2, maxRows: 6 }} />
          </div>
          <div style={{ width: '100%' }}>
            <Text type="secondary">错误输出</Text>
            <Input.TextArea aria-label="安装错误输出" style={logStyle} value={task.installResult?.stderr || '-'} readOnly autoSize={{ minRows: 2, maxRows: 4 }} />
          </div>
          <Text type="secondary">{closed ? '原任务本地记录已归档，设备已阻止该任务的后续提交。需要升级时请另行发起新任务。' : task.remoteTarget ? '宿主机独立检查运行状态，失败时自动回退；稳定状态保留当前版本与一个先前版本。回退失败保留恢复材料。' : '安装命令成功并确认运行镜像后，会清理设备上的历史安装包，保留本次安装包；安装或镜像确认失败时保留所有包。'}</Text>
        </Space>
      </Modal>
      <Modal
        open={resultOpen}
        title={getResultTitle(task)}
        onCancel={dismissResult}
        footer={[
          succeeded && task.runtimeRefreshError ? <Button key="reconnect" icon={<ReloadOutlined />} disabled={isRunning} onClick={() => void retryTask('reconnect')}>只重试业务连接</Button> : null,
          <Button key="close" onClick={dismissResult}>关闭</Button>,
          <Button key="details" type="primary" onClick={openDetails}>查看详情</Button>,
        ]}
      >
        <Space orientation="vertical" size={12} style={{ width: '100%' }}>
          <Alert
            type={uncertain ? 'warning' : closed ? 'info' : succeeded ? hasWarning ? 'warning' : 'success' : 'error'}
            showIcon
            title={task.alreadyCurrent && succeeded ? '目标下位机已运行指定构建，已跳过重复上传和安装。' : stageLabel}
          />
          <Descriptions size="small" column={1} styles={{ content: wrapStyle }}>
            <Descriptions.Item label="目标下位机">{task.remoteTarget ? `${task.remoteTarget.device_id} · ${task.remoteTarget.endpoint} · ${task.uploadAccount.split('@')[0]}` : task.uploadAccount}</Descriptions.Item>
            <Descriptions.Item label="目标版本">{task.version}</Descriptions.Item>
            <Descriptions.Item label="镜像确认">{task.verificationMessage || verificationStatus}</Descriptions.Item>
            <Descriptions.Item label="历史包清理">{task.cleanupMessage || '未执行'}</Descriptions.Item>
            <Descriptions.Item label="业务连接">{task.runtimeRefreshMessage || '未执行'}</Descriptions.Item>
          </Descriptions>
          {task.error ? <Alert type="error" title={task.error} style={wrapStyle} /> : null}
          {task.cleanupError ? <Alert type="warning" title={task.cleanupError} style={wrapStyle} /> : null}
          {task.runtimeRefreshError ? <Alert type="warning" title="更新已确认成功，业务连接尚未恢复" description={task.runtimeRefreshError} style={wrapStyle} /> : null}
          {task.connectionWarning ? <Alert type="warning" title={task.connectionWarning} style={wrapStyle} /> : null}
          {task.collectionWarning ? <Alert type="warning" title={task.collectionWarning} style={wrapStyle} /> : null}
        </Space>
      </Modal>
    </>
  );
}
