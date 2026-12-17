import React, { useState } from 'react';
import { Alert, Button, Col, Form, Input, InputNumber, Modal, Row, Switch, message } from 'antd';
import { SettingOutlined } from '@ant-design/icons';
import { api } from '../../../adapters';
import { PARAMETER_HELP } from '../../../components/help/parameter-help';
import type { ModbusMqttConfig } from '../../../adapters';
import { createDefaultMqttConfig, loadStoredMqttConfig, saveStoredMqttConfig } from '../../../utils/mqtt';
import RemoteReadState from '../../../components/RemoteReadState';
import { useMqttConfig, type MqttReadOptions } from '../../../components/protocol/use-mqtt-config';
import { initializeMqttConfig } from '../../../utils/mqtt-initialization';

interface Props {
  block?: boolean;
  readOnly?: boolean;
}

const STORAGE_KEY = 'protocol.modbus_rtu.mqtt';
const DEFAULT_MQTT_CONFIG: ModbusMqttConfig = createDefaultMqttConfig({
  port: 1883,
  keepalive_sec: 60,
  connect_timeout_ms: 5000,
  client_id: 'mskdsp-modbus-rtu',
});

const loadConfig = (options: MqttReadOptions) => initializeMqttConfig({
  ...options,
  getConfig: api.modbusRtuGetConfig,
  updateConfig: api.modbusRtuUpdateConfig,
  refreshRuntime: api.getRunningModuleInfo,
  storedConfig: options.platformRemote ? null : loadStoredMqttConfig<ModbusMqttConfig>(STORAGE_KEY),
  defaultConfig: DEFAULT_MQTT_CONFIG,
  onRetry: (attempt, error) => console.warn('ModbusRTU MQTT 配置读取失败，将重试', attempt, error),
});

const MqttConfigPanel: React.FC<Props> = ({ block = false, readOnly = false }) => {
  const { config: mqttConfig, error, missing, retry, beginSave, saved, platformRemote } = useMqttConfig(STORAGE_KEY, loadConfig, readOnly);
  const [modalOpen, setModalOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [messageApi, contextHolder] = message.useMessage();
  const [form] = Form.useForm<ModbusMqttConfig>();

  const openModal = (): void => {
    if (!mqttConfig || readOnly) return;
    form.setFieldsValue(mqttConfig);
    setModalOpen(true);
  };

  const handleSubmit = async (): Promise<void> => {
    if (!mqttConfig || readOnly || submitting) return;
    let values: ModbusMqttConfig;
    try {
      values = await form.validateFields();
    } catch {
      return;
    }

    setSubmitting(true);
    try {
      const payload: ModbusMqttConfig = {
        host: values.host,
        port: values.port,
        client_id: values.client_id,
        username: values.username ?? '',
        password: values.password ?? '',
        keepalive_sec: values.keepalive_sec ?? 60,
        clean_session: values.clean_session ?? true,
        connect_timeout_ms: values.connect_timeout_ms ?? 5000,
      };
      if (!beginSave()) return;
      const response = await api.modbusRtuUpdateConfig(payload);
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
      <Button block={block} disabled={readOnly} loading={!mqttConfig} icon={<SettingOutlined />} onClick={openModal} style={{ whiteSpace: 'nowrap' }}>
        MQTT 全局配置
      </Button>

      <Modal
        title="MQTT 连接配置"
        open={modalOpen}
        onCancel={() => setModalOpen(false)}
        onOk={() => void handleSubmit()}
        okText="保存配置"
        cancelText="取消"
        okButtonProps={{ disabled: readOnly || !mqttConfig }}
        confirmLoading={submitting}
        maskClosable={!submitting}
        closable={!submitting}
        className="modbus-config-modal"
        destroyOnClose
      >
        {missing && <Alert type="info" showIcon title="模块未配置 MQTT，以下为待确认的初始值，保存后才会下发。" />}
        {readOnly && <Alert type="warning" showIcon title="连接列表尚未确认，暂不能保存。" />}
        <Form form={form} layout="vertical">
          <Row gutter={16}>
            <Col xs={24} sm={16}>
              <Form.Item label="主机地址" tooltip={PARAMETER_HELP.mqtt.host} name="host" rules={[{ required: true, message: '请输入主机地址' }]}>
                <Input placeholder="127.0.0.1" />
              </Form.Item>
            </Col>
            <Col xs={24} sm={8}>
              <Form.Item label="端口" tooltip={PARAMETER_HELP.mqtt.port} name="port" rules={[{ required: true, message: '请输入端口' }]}>
                <InputNumber min={1} max={65535} precision={0} style={{ width: '100%' }} />
              </Form.Item>
            </Col>
          </Row>
          <Row gutter={16}>
            <Col xs={24} sm={12}>
              <Form.Item label="客户端标识" tooltip={PARAMETER_HELP.mqtt.clientId} name="client_id" rules={[{ required: true, message: '请输入客户端标识' }]}>
                <Input />
              </Form.Item>
            </Col>
            <Col xs={24} sm={12}>
              <Form.Item label="保活时间（秒）" tooltip={PARAMETER_HELP.mqtt.keepalive} name="keepalive_sec">
                <InputNumber min={0} precision={0} style={{ width: '100%' }} />
              </Form.Item>
            </Col>
          </Row>
          <Row gutter={16}>
            <Col xs={24} sm={12}>
              <Form.Item label="用户名" name="username">
                <Input />
              </Form.Item>
            </Col>
            <Col xs={24} sm={12}>
              <Form.Item label="密码" name="password">
                <Input.Password />
              </Form.Item>
            </Col>
          </Row>
          <Row gutter={16}>
            <Col xs={24} sm={12}>
              <Form.Item label="连接超时（毫秒）" tooltip={PARAMETER_HELP.common.connectTimeout} name="connect_timeout_ms">
                <InputNumber min={0} precision={0} style={{ width: '100%' }} />
              </Form.Item>
            </Col>
            <Col xs={24} sm={12}>
              <Form.Item label="清理会话" tooltip={PARAMETER_HELP.mqtt.cleanSession} name="clean_session" valuePropName="checked">
                <Switch />
              </Form.Item>
            </Col>
          </Row>
        </Form>
      </Modal>
    </>
  );
};

export default MqttConfigPanel;
