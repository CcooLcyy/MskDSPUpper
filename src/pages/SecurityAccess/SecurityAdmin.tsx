import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { Alert, Button, Card, Empty, Modal, Pagination, Popconfirm, Segmented, Select, Space, Table, Tabs, Tag } from 'antd';
import type { VerticalSecurityTunnelStatus } from '../../adapters';
import { api } from '../../adapters';
import type { VerticalSecurityPage, VerticalSecurityWindow } from '../../adapters/types';
import './SecurityAdmin.css';

const CERTIFICATE_TYPES = ['一级 CA 证书', '二级 CA 证书', '主操作员证书', '备操作员证书', '装置管理系统证书', '加密网关证书'].map((label, value) => ({ label, value }));
type Certificate = { name: string; certificate_type: number };
type AdminRequest = Parameters<typeof api.runVerticalSecurityAdmin>[0];

const PAGE_SIZE = 10;
type Pager = { current: number; total: number; revision?: string };
const FIRST_PAGE: Pager = { current: 1, total: 0 };
const range = (current: number, revision?: string): VerticalSecurityWindow =>
  ({ offset: (current - 1) * PAGE_SIZE, limit: PAGE_SIZE, ...(revision ? { revision } : {}) });
function pager(count: number, requested: number, part?: VerticalSecurityPage, revision?: string): Pager {
  if (part) {
    if (!part.revision || (revision && part.revision !== revision) || !Number.isSafeInteger(part.total) || part.total < 0
      || !Number.isSafeInteger(part.offset) || part.offset < 0 || part.offset % PAGE_SIZE !== 0
      || count !== Math.min(PAGE_SIZE, part.total - part.offset)) throw new Error('列表快照已失效，请刷新后重试。');
    return { current: part.offset / PAGE_SIZE + 1, total: part.total, revision: part.revision };
  }
  if (revision) throw new Error('列表快照已失效，请刷新后重试。');
  return { current: Math.max(1, Math.min(requested, Math.ceil(count / PAGE_SIZE))), total: count };
}
function visible<T>(rows: T[], state: Pager) {
  return state.revision ? rows : rows.slice((state.current - 1) * PAGE_SIZE, state.current * PAGE_SIZE);
}

function operationErrorMessage(reason: unknown) {
  if (reason instanceof Error) return reason.message;
  if (typeof reason === 'string' && reason.trim()) return reason;
  return '纵密管理员操作失败，请核实装置状态后重试。';
}

export default function SecurityAdmin({ sessionId, disabled = false, remote = false, onBusyChange, onRebootDevice }: {
  sessionId: string;
  disabled?: boolean;
  remote?: boolean;
  onBusyChange?: (busy: boolean) => void;
  onRebootDevice?: () => Promise<void>;
}) {
  const [busy, setBusy] = useState<'foreground' | 'background' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [certificates, setCertificates] = useState<Certificate[]>([]);
  const [listed, setListed] = useState(false);
  const [certificatePage, setCertificatePage] = useState(FIRST_PAGE);
  const [tunnelPage, setTunnelPage] = useState(FIRST_PAGE);
  const [certificateType, setCertificateType] = useState(5);
  const [importOpen, setImportOpen] = useState(false);
  const [page, setPage] = useState('certificates');
  const [view, setView] = useState<string>('list');
  const [tunnels, setTunnels] = useState<VerticalSecurityTunnelStatus[]>([]);
  const [tunnelRead, setTunnelRead] = useState<'pending' | 'ready' | 'failed'>('pending');
  const [tunnelError, setTunnelError] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const [selectedTunnel, setSelectedTunnel] = useState<number | null>(null);
  const [confirmation, setConfirmation] = useState<'reset' | 'reboot' | null>(null);
  const active = useRef(false);
  const generation = useRef(0);
  const mounted = useRef(false);
  const initialListStarted = useRef(false);
  const blocked = busy !== null || disabled;
  const visibleTunnels = visible(tunnels, tunnelPage);
  const notifyBusy = useEffectEvent((value: boolean) => onBusyChange?.(value));

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; generation.current += 1; };
  }, []);
  useEffect(() => {
    generation.current += 1;
    active.current = false;
    initialListStarted.current = false;
    setBusy(null); setError(null); setNotice(null); setWarning(null); setConfirmation(null);
    setCertificatePage(FIRST_PAGE); setTunnelPage(FIRST_PAGE);
    setCertificates([]); setListed(false); setImportOpen(false); setCertificateType(5);
    setTunnels([]); setTunnelRead('pending'); setTunnelError(null); setUpdatedAt(null); setSelectedTunnel(null); setPage('certificates'); setView('list');
    notifyBusy(false);
    return () => { generation.current += 1; notifyBusy(false); };
  }, [sessionId]);

  const run = async (work: (current: () => boolean) => Promise<void>, background = false) => {
    if (!mounted.current || disabled || active.current || !sessionId) return;
    const token = generation.current;
    const current = () => mounted.current && token === generation.current;
    active.current = true; setBusy(background ? 'background' : 'foreground'); onBusyChange?.(true);
    if (!background) { setError(null); setNotice(null); setWarning(null); }
    try { await work(current); }
    catch (reason) {
      if (current()) {
        setError(operationErrorMessage(reason));
        console.warn('[纵密管理员] 操作失败，请核实装置应答');
      }
    } finally {
      if (current()) { active.current = false; setBusy(null); onBusyChange?.(false); }
    }
  };
  const request = async (value: Omit<AdminRequest, 'session_id'>, window?: VerticalSecurityWindow) => {
    console.info('[纵密管理员] 请求装置操作', { action: value.action });
    return api.runVerticalSecurityAdmin({ session_id: sessionId, ...value }, window);
  };
  const refresh = async (current: () => boolean, desired = certificatePage.current, revision?: string) => {
    try {
      const value = await request({ action: 'list_certificates' }, range(desired, revision));
      if (!current()) return;
      setCertificatePage(pager(value.certificates.length, desired, value.window, revision));
      setCertificates(value.certificates); setListed(true);
    } catch (reason) {
      if (current()) { setListed(false); setCertificates([]); setCertificatePage(FIRST_PAGE); }
      throw reason;
    }
  };
  const changeCertificates = (desired: number) => {
    if (blocked || active.current || desired === certificatePage.current) return;
    if (!certificatePage.revision) setCertificatePage({ ...certificatePage, current: desired });
    else void run(current => refresh(current, desired, certificatePage.revision));
  };
  const loadInitialCertificates = useEffectEvent(() => {
    if (!mounted.current || disabled || active.current || initialListStarted.current || !sessionId) return;
    initialListStarted.current = true;
    console.info('[纵密管理员] 进入会话，自动读取证书列表');
    void run(refresh);
  });
  useEffect(() => {
    if (disabled || !sessionId) return;
    let cancelled = false;
    // 延后到微任务，StrictMode 首轮清理可取消尚未发送的读取。
    queueMicrotask(() => { if (!cancelled) loadInitialCertificates(); });
    return () => { cancelled = true; };
  }, [sessionId, disabled]);
  const exportCsr = () => run(async current => {
    const value = await request({ action: 'export_csr' });
    if (!current()) return;
    if (!value.data?.length) throw new Error('装置未返回 CSR 文件，未保存。');
    let ip: string | null = null;
    if (!remote) {
      try { ip = await api.getVerticalSecuritySimIp(); } catch { /* SIM IP 获取失败不阻止保存已获得的 CSR。 */ }
    }
    if (!current()) return;
    const octets = ip?.split('.').map(Number);
    const validIp = ip && /^(?:\d{1,3}\.){3}\d{1,3}$/.test(ip) && octets?.every(part => part <= 255)
      && octets[0] > 0 && octets[0] < 224 && octets[0] !== 127 && !(octets[0] === 169 && octets[1] === 254) ? ip : null;
    if (!validIp && !remote) setWarning('无法获取当前 DSP 的 SIM IP，CSR 将使用 SM2.csr 文件名。');
    const path = await api.saveVerticalSecurityFile({ name: validIp ? `${validIp}_SM2.csr` : 'SM2.csr', data: value.data });
    if (current()) setNotice(path ? 'CSR 已保存。' : '已取消保存 CSR。');
  });
  const importCertificate = (type: number) => run(async current => {
    const file = await api.chooseVerticalSecurityCertificateFile();
    if (!current() || !file) return;
    const value = await request({ action: 'import_certificate', certificate_type: type, name: file.name, data: file.data });
    if (!current()) return;
    setNotice(value.message);
    setImportOpen(false);
    await refresh(current);
  });
  const exportCertificate = (certificate: Certificate) => run(async current => {
    const value = await request({ action: 'read_certificate', ...certificate });
    if (!current()) return;
    if (!value.data?.length) throw new Error('装置未返回证书内容。');
    const name = certificate.name.split(/[\\/]/).pop() || 'certificate.cer';
    const path = await api.saveVerticalSecurityFile({ name, data: value.data });
    if (current()) setNotice(path ? '证书已导出。' : '已取消导出证书。');
  });
  const deleteCertificate = (certificate: Certificate) => run(async current => {
    const value = await request({ action: 'delete_certificate', ...certificate });
    if (!current()) return;
    setNotice(value.message);
    await refresh(current);
  });

  const refreshTunnels = (automatic = false, desired = tunnelPage.current, revision?: string) => run(async current => {
    if (!automatic) setSelectedTunnel(null);
    try {
      const value = await request({ action: 'list_tunnels' }, range(desired, revision));
      if (!current()) return;
      const next = pager(value.tunnels.length, desired, value.window, revision);
      setTunnelPage(next);
      setTunnels(value.tunnels);
      setTunnelRead('ready');
      setTunnelError(null);
      if (!revision) setUpdatedAt(new Date().toLocaleString());
      setSelectedTunnel(id => visible(value.tunnels, next).some(item => item.id === id) ? id : null);
    } catch (reason) {
      if (current()) {
        setTunnelRead('failed');
        setTunnelError(operationErrorMessage(reason));
      }
    }
  }, automatic);
  const pollTunnels = useEffectEvent(() => {
    if (page === 'tunnels' && confirmation === null && (typeof document === 'undefined' || !document.hidden)) void refreshTunnels(true);
  });
  useEffect(() => {
    if (page !== 'tunnels' || disabled || !sessionId) return;
    let cancelled = false;
    queueMicrotask(() => { if (!cancelled) pollTunnels(); });
    const timer = setInterval(() => pollTunnels(), 1000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [page, disabled, sessionId]);
  const tunnelPagination = {
    current: tunnelPage.current, total: tunnelPage.total, pageSize: PAGE_SIZE, showSizeChanger: false, hideOnSinglePage: true,
    disabled: blocked || confirmation !== null || tunnelRead !== 'ready',
    onChange: (desired: number) => {
      if (blocked || active.current || confirmation !== null || tunnelRead !== 'ready' || desired === tunnelPage.current) return;
      setSelectedTunnel(null);
      if (!tunnelPage.revision) setTunnelPage({ ...tunnelPage, current: desired });
      else void refreshTunnels(false, desired, tunnelPage.revision);
    },
  };
  const setConfirmationOpen = (action: 'reset' | 'reboot', open: boolean) => {
    setConfirmation(current => {
      if (open) return action;
      return current === action ? null : current;
    });
  };
  const resetTunnel = () => run(async current => {
    if (selectedTunnel === null || tunnelRead !== 'ready' || !visibleTunnels.some(item => item.id === selectedTunnel)) return;
    await request({ action: 'reset_tunnel', tunnel_id: selectedTunnel });
    if (current()) { setNotice('重置命令已受理，隧道状态将自动刷新。'); setSelectedTunnel(null); }
  });
  const rebootDevice = () => run(async current => {
    if (onRebootDevice) { await onRebootDevice(); return; }
    const value = await request({ action: 'reboot_device' });
    if (current()) setNotice(value.message);
  });
  const tunnelEmpty = tunnelRead === 'failed' ? '隧道读取失败，请重新刷新' : tunnelRead === 'ready' ? '装置当前没有隧道' : '请刷新隧道状态';
  const tunnelState = (state: number) => ({ 0: '未连接', 1: '连接中', 2: '连接中', 3: '已连接' })[state] ?? `未知状态（${state}）`;
  const hotState = (state: number) => state === 1 ? '主用' : state === 0 ? '备用' : `未知（${state}）`;
  const stateTag = (state: number) => <Tag color={state === 3 ? 'success' : state === 1 || state === 2 ? 'processing' : 'default'}>{tunnelState(state)}</Tag>;

  return <section className="security-admin" aria-label="纵密系统管理员工作台" aria-busy={busy !== null}>
    <div className="security-admin-toolbar">
      <div><h3>设备维护</h3><p>重启当前登录的纵密装置。</p></div>
      <Popconfirm title="重启纵密设备？" description="纵密业务和当前登录连接将中断，请等待装置恢复后重新登录。"
        okText="重启设备" cancelText="取消" disabled={blocked} open={confirmation === 'reboot'}
        onOpenChange={open => setConfirmationOpen('reboot', open)} onConfirm={rebootDevice}>
        <Button danger disabled={blocked}>重启设备</Button>
      </Popconfirm>
    </div>
    <Tabs activeKey={page} onChange={next => { setPage(next); setImportOpen(false); setSelectedTunnel(null); setConfirmation(null); }} items={[{ key: 'certificates', label: '初始化与证书' }, { key: 'tunnels', label: '隧道管理' }]} />
    {page === 'certificates' && <Card className="security-admin-panel">
      <div className="security-admin-initialize"><div><h3>初始化网关</h3><p>导出证书申请文件时准备 SM2 密钥；已有密钥继续使用。</p></div><Button type="primary" disabled={blocked} onClick={exportCsr}>导出 SM2 CSR</Button></div>
      <div className="security-admin-toolbar"><h3>证书管理</h3><Space wrap><Button disabled={blocked} onClick={() => run(refresh)}>刷新证书列表</Button><Button type="primary" disabled={blocked} onClick={() => setImportOpen(true)}>导入证书</Button></Space></div>
      <Table<Certificate> size="small" rowKey={item => `${item.certificate_type}:${item.name}`} dataSource={visible(certificates, certificatePage)} pagination={{ current: certificatePage.current, total: certificatePage.total, pageSize: PAGE_SIZE, hideOnSinglePage: true, showSizeChanger: false, disabled: blocked, onChange: changeCertificates }} scroll={{ x: 460 }} locale={{ emptyText: listed ? '装置未返回证书记录' : '请刷新证书列表' }} columns={[
        { title: '证书名称', dataIndex: 'name', width: 172 },
        { title: '类别', dataIndex: 'certificate_type', render: type => CERTIFICATE_TYPES[type]?.label ?? `未知类别 ${type}` },
        { title: '操作', width: 140, fixed: 'right', render: (_, certificate) => <Space size="small"><Button size="small" disabled={blocked} onClick={() => exportCertificate(certificate)}>导出</Button><Popconfirm title={`删除证书 ${certificate.name}？`} description="删除会影响装置使用该证书的业务。" okText="删除" cancelText="取消" disabled={blocked} onConfirm={() => deleteCertificate(certificate)}><Button size="small" danger disabled={blocked}>删除</Button></Popconfirm></Space> },
      ]} />
    </Card>}
    {importOpen && <Modal title="导入证书" open onCancel={() => { if (!blocked) setImportOpen(false); }} closable={!blocked} mask={{ closable: !blocked }} okText="选择文件并导入" cancelText="取消" confirmLoading={busy === 'foreground'} okButtonProps={{ disabled: blocked }} cancelButtonProps={{ disabled: blocked }} onOk={() => importCertificate(certificateType)}>
      <label className="security-admin-import">证书用途<Select aria-label="证书用途" value={certificateType} options={CERTIFICATE_TYPES.map(item => item.value === 5 ? { ...item, label: '加密网关证书（隧道对端）' } : item)} onChange={setCertificateType} disabled={blocked} /></label>
      <p>主站隧道对端通常使用加密网关证书，请按证书用途选择类别。</p>
    </Modal>}
    {page === 'tunnels' && <Card className="security-admin-panel">
      <div className="security-admin-toolbar">
        <div><h3>隧道管理</h3><span className="security-admin-update">{updatedAt ? `最后刷新：${updatedAt}` : '尚未读取装置隧道状态'}</span></div>
        <Space wrap>
          <Segmented aria-label="隧道展示方式" value={view} options={[{ label: '列表', value: 'list' }, { label: '图示', value: 'diagram' }]} onChange={setView} />
          <Button disabled={blocked || confirmation !== null} onClick={() => refreshTunnels()}>刷新隧道</Button>
          <Popconfirm title={`重置隧道 ${selectedTunnel ?? ''}？`} description="可能短暂中断该隧道业务；命令受理后会自动刷新状态。"
            okText="重置" cancelText="取消" disabled={blocked || selectedTunnel === null || tunnelRead !== 'ready'} open={confirmation === 'reset'}
            onOpenChange={open => setConfirmationOpen('reset', open)} onConfirm={resetTunnel}>
            <Button danger disabled={blocked || selectedTunnel === null || tunnelRead !== 'ready'}>重置选中隧道</Button>
          </Popconfirm>
        </Space>
      </div>
      {tunnelRead === 'failed' && tunnels.length > 0 && <Alert type="warning" showIcon title="刷新失败，以下为上次读取的快照，当前状态未确认。" />}
      {view === 'list' ? <Table<VerticalSecurityTunnelStatus> size="small" rowKey="id" dataSource={visibleTunnels} pagination={tunnelPagination} scroll={{ x: 1320 }} locale={{ emptyText: tunnelEmpty }} rowSelection={{ type: 'radio', fixed: true, selectedRowKeys: selectedTunnel === null ? [] : [selectedTunnel], onChange: keys => setSelectedTunnel(keys.length ? Number(keys[0]) : null), getCheckboxProps: () => ({ disabled: blocked || tunnelRead !== 'ready' }) }} columns={[
        { title: 'ID', dataIndex: 'id', width: 65, fixed: 'left' },
        { title: '状态', dataIndex: 'state', width: 115, render: stateTag },
        { title: '热备', dataIndex: 'hot_state', width: 90, render: hotState },
        { title: '本端地址', dataIndex: 'local_ip', width: 145 },
        { title: '对端地址', dataIndex: 'peer_ip', width: 145 },
        { title: '加密次数', dataIndex: 'encrypt_count', align: 'right', width: 130 },
        { title: '解密次数', dataIndex: 'decrypt_count', align: 'right', width: 130 },
        { title: '加密错误次数', dataIndex: 'encrypt_errors', align: 'right', width: 115 },
        { title: '解密错误次数', dataIndex: 'decrypt_errors', align: 'right', width: 115 },
        { title: '算法', dataIndex: 'algorithm', width: 100, render: value => value || '未提供' },
        { title: '错误信息', dataIndex: 'error_info', width: 180, render: value => value || '未提供' },
      ]} /> : tunnels.length === 0 ? <Empty description={tunnelEmpty} /> : <div className="security-tunnel-diagram">{visibleTunnels.map(tunnel => <button key={tunnel.id} type="button" className={`security-tunnel-link${selectedTunnel === tunnel.id ? ' is-selected' : ''}`} aria-label={`隧道 ${tunnel.id} 图示`} aria-pressed={selectedTunnel === tunnel.id} disabled={blocked || tunnelRead !== 'ready'} onClick={() => setSelectedTunnel(tunnel.id)}><span className="security-tunnel-endpoint"><strong>本端</strong><span>{tunnel.local_ip}</span></span><span className="security-tunnel-connection"><strong>隧道 {tunnel.id}</strong>{stateTag(tunnel.state)}<span>{hotState(tunnel.hot_state)} →</span></span><span className="security-tunnel-endpoint"><strong>对端</strong><span>{tunnel.peer_ip}</span></span></button>)}</div>}
      {view === 'diagram' && tunnelPage.total > PAGE_SIZE && <Pagination {...tunnelPagination} />}
      {tunnelError && <Alert type="error" showIcon title={tunnelError} />}
    </Card>}
    {busy === 'foreground' && <p role="status">正在处理管理员操作，请等待装置应答…</p>}
    {error && <Alert type="error" showIcon title={error} />}
    {warning && <Alert type="warning" showIcon title={warning} />}
    {notice && <Alert type="info" showIcon title={notice} />}
  </section>;
}
