import React, { useState } from 'react';
import { Alert, Button, Form, Input, InputNumber, Modal, Switch, message } from 'antd';
import { EditOutlined } from '@ant-design/icons';
import { api } from '../../../adapters';
import { PARAMETER_HELP } from '../../../components/help/parameter-help';
import type { Dlt645MqttConfig } from '../../../adapters';
import { createDefaultMqttConfig, loadStoredMqttConfig, saveStoredMqttConfig } from '../../../utils/mqtt';
import RemoteReadState from '../../../components/RemoteReadState';
import { useMqttConfig, type MqttReadOptions } from '../../../components/protocol/use-mqtt-config';
import { initializeMqttConfig } from '../../../utils/mqtt-initialization';

interface Props {
  block?: boolean;
  readOnly?: boolean;
}

const STORAGE_KEY = 'protocol.dlt645.mqtt';
const DEFAULT_MQTT_CONFIG: Dlt645MqttConfig = createDefaultMqttConfig({
  port: 1883,
  keepalive_sec: 30,
  connect_timeout_ms: 3000,
  client_id: 'mskdsp-dlt645',
});

const loadConfig = (options: MqttReadOptions) => initializeMqttConfig({
  ...options,
  getConfig: api.dlt645GetConfig,
  updateConfig: api.dlt645UpdateConfig,
  refreshRuntime: api.getRunningModuleInfo,
  storedConfig: options.platformRemote ? null : loadStoredMqttConfig<Dlt645MqttConfig>(STORAGE_KEY),
  defaultConfig: DEFAULT_MQTT_CONFIG,
  onRetry: (attempt, error) => console.warn('DLT645 MQTT 配置读取失败，将重试', attempt, error),
});

const MqttConfigPanel: React.FC<Props> = ({ block = false, readOnly = false }) => {
  const { config: mqttConfig, error, missing, retry, beginSave, saved, platformRemote } = useMqttConfig(STORAGE_KEY, loadConfig, readOnly);
  const [modalOpen, setModalOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [messageApi, contextHolder] = message.useMessage();
  const [form] = Form.useForm<Dlt645MqttConfig>();

  const openModal = (): void => {
    if (!mqttConfig || readOnly) return;
    form.setFieldsValue(mqttConfig);
    setModalOpen(true);
  };

  const handleSubmit = async (): Promise<void> => {
    if (!mqttConfig || readOnly || submitting) return;
    setSubmitting(true);
    try {
      const values = await form.validateFields();
      const payload: Dlt645MqttConfig = {
        host: values.host,
        port: values.port,
        client_id: values.client_id,
        username: values.username ?? '',
        password: values.password ?? '',
        keepalive_sec: values.keepalive_sec ?? 30,
        clean_session: values.clean_session ?? true,
        connect_timeout_ms: values.connect_timeout_ms ?? 3000,
      };
      if (!beginSave()) return;
      const response = await api.dlt645UpdateConfig(payload);
      if (!response.ok) throw new Error(response.message || '模块未确认 MQTT 配置已保存');
      saved(payload);
      try {
        if (!platformRemote) await saveStoredMqttConfig(STORAGE_KEY, payload);
        messageApi.success(response.message || 'MQTT 配置已保存');
      } catch {
        messageApi.warning('MQTT 配置已保存到模块，本地缓存更新失败。');
      }
      setModalOpen(false);
    } catch (error) {
      messageApi.error(`保存 MQTT 配置失败: ${error}`);
    } finally {
      setSubmitting(false);
    }
  };

  if (error) return <RemoteReadState label="MQTT 配置" compact loading={false} error={error} onRetry={retry} />;

  return (
    <>
      {contextHolder}
      <Button block={block} disabled={readOnly} loading={!mqttConfig} icon={<EditOutlined />} onClick={openModal} style={{ whiteSpace: 'nowrap' }}>
        编辑 MQTT 全局配置
      </Button>

      <Modal
        title="MQTT 连接配置"
        className="dlt645-config-modal"
        open={modalOpen}
        onCancel={() => setModalOpen(false)}
        onOk={() => void handleSubmit()}
        okButtonProps={{ disabled: readOnly || !mqttConfig }}
        confirmLoading={submitting}
        maskClosable={!submitting}
        closable={!submitting}
        destroyOnClose
      >
        {missing && <Alert type="info" showIcon title="模块未配置 MQTT，以下为待确认的初始值，保存后才会下发。" />}
        {readOnly && <Alert type="warning" showIcon title="连接列表尚未确认，暂不能保存。" />}
        <Form form={form} layout="vertical" size="small">
          <Form.Item label="主机地址" tooltip={PARAMETER_HELP.mqtt.host} name="host" rules={[{ required: true, message: '请输入主机地址' }]}>
            <Input placeholder="127.0.0.1" />
          </Form.Item>
          <Form.Item label="端口" tooltip={PARAMETER_HELP.mqtt.port} name="port" rules={[{ required: true, message: '请输入端口' }]}>
            <InputNumber min={1} max={65535} style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item label="客户端标识" tooltip={PARAMETER_HELP.mqtt.clientId} name="client_id" rules={[{ required: true, message: '请输入客户端标识' }]}>
            <Input />
          </Form.Item>
          <Form.Item label="用户名" name="username">
            <Input />
          </Form.Item>
          <Form.Item label="密码" name="password">
            <Input.Password />
          </Form.Item>
          <Form.Item label="保活时间（秒）" tooltip={PARAMETER_HELP.mqtt.keepalive} name="keepalive_sec">
            <InputNumber min={0} style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item label="清理会话" tooltip={PARAMETER_HELP.mqtt.cleanSession} name="clean_session" valuePropName="checked">
            <Switch />
          </Form.Item>
          <Form.Item label="连接超时（毫秒）" tooltip={PARAMETER_HELP.common.connectTimeout} name="connect_timeout_ms">
            <InputNumber min={0} style={{ width: '100%' }} />
          </Form.Item>
        </Form>
      </Modal>
    </>
  );
};

export default MqttConfigPanel;
