import { useRef, useState } from 'react';
import { Alert, Button, Checkbox, Col, Form, Input, Modal, Row, Select, Space, Typography } from 'antd';
import { FileOutlined, UploadOutlined } from '@ant-design/icons';
import { api } from '../../adapters';
import type { VerticalSecurityActivationExportRequest, VerticalSecurityActivationFileKind } from '../../adapters';
import activationRegions from './activation-regions.json';
import type { ActivationChallenge } from './login-state';

type Application = Omit<VerticalSecurityActivationExportRequest, 'output_path' | 'district' | 'remote_note_path'>
  & { district?: string; remote_note_path?: string };
type Attachment = 'identity_path' | 'address_photo_path' | 'remote_note_path';
type Operation = 'attachment' | 'export' | 'import';

const ATTACHMENTS: { field: Attachment; kind: VerticalSecurityActivationFileKind; label: string; required: boolean }[] = [
  { field: 'identity_path', kind: 'identity', label: '身份证明照片', required: true },
  { field: 'address_photo_path', kind: 'address', label: '地址名称照片', required: true },
  { field: 'remote_note_path', kind: 'remote_note', label: '异地激活说明', required: false },
];

const REQUIRED_TEXT = [{ required: true, whitespace: true, message: '请填写此项' }];
const REQUIRED_FILE = [{ required: true, message: '请选择文件' }];
const REQUIRED_REGION = [{ required: true, message: '请选择此项' }];
const REGIONS: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = activationRegions;
const regionOptions = (names: readonly string[]) => names.map(name => ({ label: name, value: name }));
const PROVINCE_OPTIONS = regionOptions(Object.keys(REGIONS));

export default function SecurityActivation({ challenge, target, disabled, isCurrent, onCancel, onActivated }: {
  challenge: ActivationChallenge;
  target: string;
  disabled: boolean;
  isCurrent: () => boolean;
  onCancel: () => void;
  onActivated: () => void;
}) {
  const [form] = Form.useForm<Application>();
  const [applicationOpen, setApplicationOpen] = useState(false);
  const [manualRegion, setManualRegion] = useState(false);
  const [operation, setOperation] = useState<Operation | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [expired, setExpired] = useState(false);
  const running = useRef(false);
  const blocked = disabled || expired || operation !== null;
  const { challengeId, serial } = challenge;
  const province = Form.useWatch('province', form);
  const city = Form.useWatch('city', form);
  const cities: Readonly<Record<string, readonly string[]>> = province && Object.hasOwn(REGIONS, province)
    ? REGIONS[province] : {};
  const cityOptions = regionOptions(Object.keys(cities));
  const districtOptions = regionOptions(city && Object.hasOwn(cities, city) ? cities[city] : []);

  const changeRegionMode = (manual: boolean) => {
    if (!manual) form.resetFields(['province', 'city', 'district']);
    setManualRegion(manual);
  };

  const run = async (kind: Operation, action: () => Promise<void>, failure: string) => {
    if (blocked || running.current || !isCurrent()) return;
    running.current = true;
    setOperation(kind);
    setError(null);
    try {
      await action();
    } catch (reason) {
      if (!isCurrent()) return;
      setError(reason instanceof Error ? reason.message : typeof reason === 'string' ? reason : failure);
      if (kind !== 'attachment') {
        const active = await api.isVerticalSecurityLoginActive(challengeId).catch(() => false);
        if (isCurrent() && !active) setExpired(true);
      }
    } finally {
      running.current = false;
      if (isCurrent()) setOperation(null);
    }
  };

  const selectAttachment = ({ field, kind }: typeof ATTACHMENTS[number]) =>
    run('attachment', async () => {
      const path = await api.selectVerticalSecurityActivationFile(kind);
      if (path && isCurrent()) form.setFieldValue(field, path);
    }, '无法选择申请附件，请重试。');

  const exportApplication = (values: Application) =>
    run('export', async () => {
      const path = await api.selectVerticalSecurityActivationOutput();
      if (!path || !isCurrent()) return;
      await api.exportVerticalSecurityActivation(challengeId, {
        ...values,
        output_path: path,
        district: values.district ?? '',
        remote_note_path: values.remote_note_path || null,
      });
      if (isCurrent()) setSaved(true);
    }, '导出激活申请失败，请检查申请资料与保存位置。');

  const importLicense = () =>
    run('import', async () => {
      const path = await api.selectVerticalSecurityActivationFile('license');
      if (!path || !isCurrent()) return;
      await api.importVerticalSecurityActivation(challengeId, path);
      if (isCurrent()) onActivated();
    }, '无法确认 License 导入结果，请核实装置状态。');

  const close = () => { if (!running.current) onCancel(); };

  return <Modal title="首次激活纵密装置" open width={680} onCancel={close}
    closable={!operation} keyboard={!operation} mask={{ closable: false }}
    styles={{ body: { maxHeight: 'calc(100vh - 220px)', overflowY: 'auto' } }}
    footer={<>
      <Space orientation="vertical" size={8} style={{ display: 'flex', textAlign: 'start', marginBottom: error || expired || saved ? 12 : 0 }}>
        {error && <Alert type="error" showIcon title={error} />}
        {expired && <Alert type="warning" showIcon title="激活连接已失效或状态无法确认，请关闭窗口后重新登录。" />}
        {saved && <Alert type="success" showIcon title="激活申请已保存"
          description="请通过厂商渠道提交申请。收到 License 后，可重新登录该装置并选择导入。" />}
      </Space>
      <Space wrap>
        <Button disabled={operation !== null} onClick={close}>关闭</Button>
        <Button type="primary" icon={<UploadOutlined />} disabled={blocked} loading={operation === 'import'} onClick={() => void importLicense()}>选择并导入 License</Button>
      </Space>
    </>}
  >
    <Typography.Paragraph>当前目标 {target}<br />装置序列号 <Typography.Text code>{serial}</Typography.Text></Typography.Paragraph>
    {applicationOpen ? <Form<Application> className="security-access-notice" form={form} layout="vertical" autoComplete="off"
      disabled={blocked} onFinish={values => void exportApplication(values)}>
      <Row gutter={12}>
        <Col xs={24} sm={12}><Form.Item name="name" label="实施人员姓名" rules={REQUIRED_TEXT}><Input maxLength={48} /></Form.Item></Col>
        <Col xs={24} sm={12}><Form.Item name="phone" label="实施人员联系方式" rules={REQUIRED_TEXT}><Input type="tel" /></Form.Item></Col>
      </Row>
      <Form.Item name="organization" label="实施人员单位名称" rules={REQUIRED_TEXT}><Input maxLength={48} /></Form.Item>
      <Row gutter={12}>
        <Col xs={24} sm={8}>
          <Form.Item name="province" label="省" rules={manualRegion ? REQUIRED_TEXT : REQUIRED_REGION}>
            {manualRegion ? <Input /> : <Select aria-label="省" options={PROVINCE_OPTIONS}
              showSearch={{ optionFilterProp: 'label' }} placeholder="请选择省"
              onChange={() => form.resetFields(['city', 'district'])} />}
          </Form.Item>
        </Col>
        <Col xs={24} sm={8}>
          <Form.Item name="city" label="市" rules={manualRegion ? REQUIRED_TEXT : REQUIRED_REGION}>
            {manualRegion ? <Input /> : <Select aria-label="市" options={cityOptions}
              showSearch={{ optionFilterProp: 'label' }} disabled={blocked || !cityOptions.length}
              placeholder={province ? '请选择市' : '请先选择省'}
              onChange={() => form.resetFields(['district'])} />}
          </Form.Item>
        </Col>
        <Col xs={24} sm={8}>
          <Form.Item name="district" label="区县">
            {manualRegion ? <Input /> : <Select aria-label="区县" options={districtOptions}
              showSearch={{ optionFilterProp: 'label' }} allowClear disabled={blocked || !districtOptions.length}
              placeholder={city && !districtOptions.length ? '无可选区县' : '请选择区县（选填）'} />}
          </Form.Item>
        </Col>
      </Row>
      <Form.Item>
        <Checkbox checked={manualRegion} onChange={event => changeRegionMode(event.target.checked)}>手动填写地区</Checkbox>
      </Form.Item>
      <Form.Item name="address" label="详细地址" rules={REQUIRED_TEXT}><Input maxLength={48} /></Form.Item>
      <Form.Item name="end_user" label="最终用户名称" rules={REQUIRED_TEXT}><Input maxLength={48} /></Form.Item>
      {ATTACHMENTS.map(attachment => <Form.Item key={attachment.field} label={attachment.label} htmlFor={`activation-${attachment.field}`} required={attachment.required}>
        <Space.Compact block>
          <Form.Item name={attachment.field} noStyle rules={attachment.required ? REQUIRED_FILE : undefined}>
            <Input readOnly id={`activation-${attachment.field}`} />
          </Form.Item>
          <Button icon={<FileOutlined />} aria-label={`选择${attachment.label}`} onClick={() => void selectAttachment(attachment)}>选择文件</Button>
          {!attachment.required && <Button onClick={() => form.setFieldValue(attachment.field, '')}>清除</Button>}
        </Space.Compact>
      </Form.Item>)}
      <Button htmlType="submit" loading={operation === 'export'}>保存激活申请</Button>
    </Form> : <Button className="security-access-notice" disabled={blocked} onClick={() => setApplicationOpen(true)}>填写激活申请</Button>}
  </Modal>;
}
