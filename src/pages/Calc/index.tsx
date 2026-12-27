import React, { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { UNSAFE_DataRouterContext } from 'react-router-dom';
import { App, Alert, Button, Card, Dropdown, Form, Input, InputNumber, Modal, Select, Space, Table, Tag, Typography, message } from 'antd';
import { DeleteOutlined, EditOutlined, MoreOutlined, PauseCircleOutlined, PlayCircleOutlined, PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import type { ColumnsType } from 'antd/es/table';
import { api } from '../../adapters';
import type { CalcGroupConfig, CalcItemConfig, CalcItemInfo, DcEndpoint, DcRoute } from '../../adapters';
import { buildCalcRoutePlan, calcInputTags, CalcSaveError, retryCalcRoutes, saveCalcWithRoutes } from '../../utils/calc-routing';
import { formatErrorText, runWithRuntimeRestart, RuntimeRestartError } from '../../utils/runtime-restart';
import RemoteReadState from '../../components/RemoteReadState';
import type { CalcRouteApi } from '../../utils/calc-routing';
import { getModuleOpsConnectionChange, subscribeModuleOpsConnectionChange } from '../../utils/module-ops-connection';
import { queryPointPage } from '../../services/data-center-pages';
import { createCalcWindow, queryCalcSummary, readCalcRoutes } from '../../services/config-pages';
import WindowSelect from '../../components/WindowSelect';
import DraftRows from '../../components/DraftRows';
import { useWindowPages } from '../../components/use-window-pages';
import { useWindowRows, useWindowScroll } from '../../components/window-table';
import '../../components/window-table.css';
import { createReadConfirmations } from '../../utils/read-confirmations';
import { changeOperandSource, defaultItem, defaultOperand, draftExpressionError, draftExpressionText, draftFromItem, endpointKey, endpointLabel, formula, isLogic, isMultiInput, itemToConfig, operators, removeDraftInput, replaceDraftInputs, validateDraft } from './editor-model';
import type { ItemDraft, OperandDraft } from './editor-model';
import { inputAlias } from './logic-expression';
import { namedInputs } from './named-expression';
import CalcNavigationGuard from './CalcNavigationGuard';
import { useConfigDraft } from '../../drafts/config-drafts';
import './index.css';

const { Text } = Typography;
const expressionTokens = ['与', '或', '异或', '非', '(', ')'];
const groupStates: Record<number, { label: string; color: string }> = {
  0: { label: '状态未知', color: 'default' }, 1: { label: '已停止', color: 'default' },
  2: { label: '运行中', color: 'success' }, 3: { label: '待删除', color: 'warning' },
};
type Editor = {
  index: number | null; draft: ItemDraft; initial: string; config: CalcGroupConfig; routes: DcRoute[]; status?: CalcItemInfo;
};
type GroupDraft = { originalName: string | null; name: string; trigger: number; period: number };
type CalcDraft = { editor: Editor } | { group: GroupDraft; initial: string; baseline: CalcGroupConfig | null };
const draftKey = 'calculation';

const groupLabel = (row: { group_name: string }) => row.group_name;
const readPoints = async (offset: number, limit: number, search: string) => {
  const page = await queryPointPage({ offset, limit, search });
  return { total: page.total, revision: page.revision, items: page.items.map(row => ({
    module_name: row.moduleName, conn_name: row.connName, tag: row.tag,
  })) };
};

function PointSelect({ label, points, groupName, multiple, disabled, onChange }: {
  label: string; points: DcEndpoint[]; groupName: string; multiple: boolean; disabled: boolean;
  onChange: (next: DcEndpoint[]) => void;
}) {
  const chosen = new Map(points.map(point => [endpointKey(point), point]));
  const common = {
    'aria-label': label, disabled, allowClear: true, className: 'calc-point-select',
    placeholder: '搜索连接名或点位名称', selectedLabel: points.map(endpointLabel).join('，'),
    getLabel: endpointLabel, getValue: endpointKey, read: readPoints,
    getDisabled: (row: DcEndpoint) => row.module_name === 'Calc' && row.conn_name === groupName && !chosen.has(endpointKey(row)),
  };
  if (!multiple) return <WindowSelect<DcEndpoint, string> {...common} value={points[0] && endpointKey(points[0])}
    onChange={(_, row) => onChange(row ? [row] : [])} />;
  return <WindowSelect<DcEndpoint, string> {...common} mode="multiple" value={[...chosen.keys()]}
    onChange={(keys, row) => {
      const next = new Map(chosen);
      if (row) next.set(endpointKey(row), row);
      if (keys.every(key => next.has(key))) onChange(keys.map(key => next.get(key)!));
    }} />;
}

async function hasGroup(name: string, current: () => boolean) {
  let offset = 0;
  let revision: string | undefined;
  while (current()) {
    const page = await queryCalcSummary(offset, 128, name);
    if (!current() || (offset && revision !== page.revision)) throw new Error('分组列表已变化，请重新核对');
    if (page.legacy) return page.legacy.some(row => row.config?.group_name === name);
    if (page.items.some(row => row.group_name === name)) return true;
    if (offset + page.items.length >= page.total) return false;
    if (!page.items.length) throw new Error('分组目录不完整，请重新核对');
    offset += page.items.length;
    revision = page.revision;
  }
  throw new Error('设备已切换，请重新核对');
}

const CalcPage: React.FC = () => {
  const { modal: appModal } = App.useApp();
  const modal = useMemo(() => createReadConfirmations(appModal), [appModal]);
  const dataRouter = useContext(UNSAFE_DataRouterContext);
  const [messageApi, contextHolder] = message.useMessage();
  const { read, write, clear } = useConfigDraft<CalcDraft>('/calc');
  const [retained] = useState(() => read(draftKey));
  const retainedEditor = retained && 'editor' in retained ? retained.editor : null;
  const retainedGroup = retained && 'group' in retained ? retained : null;
  const [requested, setGroupName] = useState<string | null>(retainedEditor?.config.group_name ?? retainedGroup?.group.originalName ?? null);
  const target = useSyncExternalStore(subscribeModuleOpsConnectionChange, getModuleOpsConnectionChange, getModuleOpsConnectionChange);
  const currentTarget = useCallback(() => !target.pending && target === getModuleOpsConnectionChange(), [target]);
  const windowReader = useMemo(() => createCalcWindow(requested, currentTarget), [requested, currentTarget]);
  const [refreshing, setRefreshing] = useState(false);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [editorTarget, setEditorTarget] = useState(target);
  const readItems = useCallback(async (offset: number, limit: number) => {
    try { return await windowReader.read(offset, limit); }
    finally { setRefreshing(false); }
  }, [windowReader]);
  const page = useWindowPages({ enabled: !target.pending, read: readItems, initialSize: 7 });
  const { rows, style: windowStyle } = useWindowRows(page);
  const listRef = useWindowScroll(page.show);
  const group = rows[0]?.group;
  const config = group?.config;
  const groupName = config?.group_name ?? null;
  const groupCount = rows[0]?.groupCount ?? 0;
  const itemCount = rows[0]?.itemCount ?? 0;
  const visibleItems = useMemo(() => rows.flatMap(row => row.item ? [row.item] : []), [rows]);
  const display = useMemo(() => {
    const result = new Map<string, { text: string; outputs: DcEndpoint[]; info?: CalcItemInfo }>();
    for (const { item, group, routes } of rows) {
      if (!item || !group.config) continue;
      const draft = draftFromItem(group.config.group_name, item, routes);
      result.set(item.item_name, { text: formula(draft), outputs: draft.outputs,
        info: group.items.find(status => status.config?.item_name === item.item_name) });
    }
    return result;
  }, [rows]);
  const loadError = editorError ?? page.error;
  const loading = refreshing || page.loading || !!target.pending;
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [editor, setEditor] = useState<Editor | null>(retainedEditor);
  const [pending, setPending] = useState<CalcSaveError | null>(null);
  const [savedGroup, setSavedGroup] = useState<string | null>(null);
  const [saveFailed, setSaveFailed] = useState(false);
  const [groupDraft, setGroupDraft] = useState<GroupDraft | null>(retainedGroup?.group ?? null);
  const [groupModalOpen, setGroupModalOpen] = useState(false);
  const groupInitial = useRef(retainedGroup?.initial ?? '');
  const groupBaseline = useRef(retainedGroup?.baseline ?? null);
  const requestRef = useRef(0);
  // 每次写入前确认设备代次，避免跨设备完成未结束的路由或恢复步骤。
  const checked = () => {
    if (!currentTarget()) throw new Error('设备已切换，请重新核对分组和路由');
    return api;
  };
  const saveApi: CalcRouteApi = {
    calcGetGroup: name => checked().calcGetGroup(name),
    calcStopGroup: name => checked().calcStopGroup(name),
    calcStartGroup: name => checked().calcStartGroup(name),
    calcUpsertGroup: (value, createOnly) => checked().calcUpsertGroup(value, createOnly),
    dcUpsertRoutes: (routes, replace) => checked().dcUpsertRoutes(routes, replace),
    dcDeleteRoutes: routes => checked().dcDeleteRoutes(routes),
    readCalcAssociations: async (name, id, tags) => (await readCalcRoutes(name, id, tags, currentTarget)).routes,
  };
  const dirty = Boolean(editor && JSON.stringify(editor.draft) !== editor.initial);
  const groupDirty = Boolean(groupDraft && JSON.stringify(groupDraft) !== groupInitial.current);
  const locked = busy || Boolean(pending);
  const editorMoved = editorTarget !== target && (!!editor || !!groupDraft || !!pending);
  const readReady = page.ready && !loading && !loadError && !editorMoved;
  const actionsLocked = locked || !readReady;
  useLayoutEffect(() => modal.invalidate, [modal, groupName, page.revision, readReady, target]);
  const originalItemName = editor && editor.index !== null ? editor.config.items[editor.index].item_name : null;
  const detachedEditor = Boolean(editor && editor.config.group_name !== config?.group_name);
  const expressionDraft = editor?.draft.operatorKind === 11 ? editor.draft : null;
  const expressionInputNames = expressionDraft ? namedInputs(expressionDraft.inputs) : [];
  const expressionText = expressionDraft ? draftExpressionText(expressionDraft, expressionInputNames) : '';
  const expressionError = expressionDraft ? draftExpressionError(expressionDraft, expressionInputNames) : null;

  useLayoutEffect(() => () => { ++requestRef.current; windowReader.reset(); }, [windowReader]);
  const refresh = () => {
    ++requestRef.current;
    modal.invalidate();
    windowReader.reset();
    setRefreshing(true);
    setEditorError(null);
    page.refresh();
  };
  const refreshCurrent = () => { if (!busyRef.current && !loading) refresh(); };
  useLayoutEffect(() => {
    if (!pending && editor && dirty) write(draftKey, { editor });
    else if (!pending && groupDraft && groupDirty) write(draftKey, { group: groupDraft, initial: groupInitial.current, baseline: groupBaseline.current });
    else clear(draftKey);
  }, [clear, dirty, editor, groupDirty, groupDraft, pending, write]);
  useEffect(() => {
    if (!dirty && !pending && !groupDirty) return;
    const protect = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', protect);
    return () => window.removeEventListener('beforeunload', protect);
  }, [dirty, pending, groupDirty]);

  const guard = (action: () => void) => {
    if (busyRef.current) return;
    if (pending) { messageApi.warning('请先完成待重试的路由同步或恢复运行'); return; }
    if (dirty || groupDirty) modal.confirm({ title: '放弃未保存修改？', content: '当前计算草稿尚未保存。', okText: '放弃修改', cancelText: '继续编辑', onOk: () => { setGroupDraft(null); action(); } });
    else action();
  };
  const begin = () => { if (!currentTarget() || !readReady || busyRef.current) return false; busyRef.current = true; setBusy(true); return true; };
  const end = () => { busyRef.current = false; setBusy(false); };
  const openEditor = async (chosenName: string | null) => {
    if (!groupName || !begin()) return;
    const request = ++requestRef.current;
    const current = () => request === requestRef.current && currentTarget();
    try {
      const latest = await checked().calcGetGroup(groupName);
      if (!current()) return;
      if (latest.config?.group_name !== groupName) throw new Error('计算分组配置不存在');
      const index = chosenName === null ? null : latest.config.items.findIndex(value => value.item_name === chosenName);
      const item = index === null ? null : latest.config.items[index];
      if (chosenName !== null && !item) throw new Error('计算项已被其他操作修改，请刷新');
      // 允许在草稿中改名，基线须覆盖同一分组下所有旧名及潜在新名的关联。
      const { routes } = await readCalcRoutes(groupName, latest.conn_id, undefined, current);
      if (!current()) return;
      const draft = item ? draftFromItem(groupName, item, routes) : defaultItem('计算项' + (latest.config.items.length + 1));
      setEditorError(null);
      setSaveFailed(false);
      setEditorTarget(target);
      setEditor({ index, draft, initial: JSON.stringify(draft), config: latest.config, routes,
        status: latest.items?.find(row => row.config?.item_name === chosenName) });
      console.info('打开计算清单内编辑', { 分组: groupName, 计算项: draft.itemName, 新增: index === null });
    } catch (error) {
      if (current()) setEditorError('加载计算项及关联失败。' + formatErrorText(error));
    } finally { end(); }
  };
  const editDraft = (change: (draft: ItemDraft) => ItemDraft) => setEditor((current) => current ? { ...current, draft: change(current.draft) } : current);
  const updateInput = (index: number, patch: Partial<OperandDraft>) => editDraft((draft) =>
    replaceDraftInputs(draft, draft.inputs.map((input, i) => i === index ? { ...input, ...patch } : input)));
  const appendExpressionToken = (token: string) => editDraft((draft) => {
    const text = draftExpressionText(draft).trimEnd();
    return { ...draft, namedExpression: text ? `${text} ${token}` : token };
  });
  const changeOperator = (kind: number) => editDraft((draft) => {
    const count = kind === 5 ? 1 : kind === 11 ? Math.max(1, draft.inputs.length) : isMultiInput(kind) ? Math.max(2, draft.inputs.length) : 2;
    const inputs = Array.from({ length: count }, (_, index) => draft.inputs[index] ?? defaultOperand()).map((input): OperandDraft => {
      if (input.sourceKind !== 2 || isLogic(kind) === (input.constantType === 'bool')) return input;
      return { ...input, constantType: isLogic(kind) ? 'bool' : 'decimal', constantValue: isLogic(kind) ? false : '0' };
    });
    const expression = kind === 11 ? draft.expression ?? (draft.operatorKind === 5 ? `NOT ${inputAlias(0)}` : inputs.map((_, index) => inputAlias(index)).join(draft.operatorKind === 7 ? ' OR ' : draft.operatorKind === 8 ? ' XOR ' : ' AND ')) : draft.expression;
    console.info('切换计算运算方式', { 运算: kind, 输入数: inputs.length });
    const droppedInputs = inputs.length < draft.inputs.length;
    const next = droppedInputs
      ? { ...draft, inputs, namedExpression: undefined }
      : replaceDraftInputs(draft, inputs);
    return {
      ...next,
      operatorKind: kind,
      expression: droppedInputs ? undefined : expression,
      useOperandList: kind === draft.operatorKind ? draft.useOperandList : isMultiInput(kind),
    };
  });
  const handleSaveError = (error: unknown) => {
    if (error instanceof CalcSaveError && error.configSaved) {
      setPending(error);
      messageApi.warning(error.phase === 'restart' ? '计算与关联已保存，恢复分组运行失败' : '计算已保存，路由同步失败，请重试');
    } else {
      setSaveFailed(true);
      messageApi.error(error instanceof RuntimeRestartError ? error.message : `保存失败：${formatErrorText(error)}`);
    }
    console.error('保存计算与关联失败', error);
  };
  const saveItem = async () => {
    if (!editor || pending || loadError || loading || detachedEditor || !begin()) return;
    setSaveFailed(false);
    try {
      const error = validateDraft(editor.draft);
      if (error) { messageApi.warning(error); return; }
      if (editor.config.items.some((item, index) => index !== editor.index && item.item_name === editor.draft.itemName.trim())) { messageApi.warning('同一分组内计算项名称不能重复'); return; }
      const item = itemToConfig(editor.draft), items = [...editor.config.items];
      if (editor.index === null) items.push(item); else items[editor.index] = item;
      const plan = buildCalcRoutePlan({ groupName: editor.config.group_name,
        previousItem: editor.index === null ? null : editor.config.items[editor.index], item,
        inputSources: editor.draft.inputs.map((input) => input.sourceKind === 1 ? input.sources : []), outputs: editor.draft.outputs, baselineRoutes: editor.routes });
      await saveCalcWithRoutes({ config: { ...editor.config, items }, expectedConfig: editor.config, plan, api: saveApi });
      setSavedGroup(editor.config.group_name);
      setEditor(null); setPending(null); refresh(); messageApi.success('计算与关联已保存');
      console.info('计算与关联已保存', { 分组: editor.config.group_name, 计算项: item.item_name });
    } catch (error) { handleSaveError(error); refresh(); } finally { end(); }
  };
  const retry = async () => {
    if (!pending || !begin()) return;
    try { await retryCalcRoutes(pending, saveApi); setSavedGroup(pending.config.group_name); setPending(null); setEditor(null); refresh(); messageApi.success('计算与关联同步完成'); }
    catch (error) { handleSaveError(error); } finally { end(); }
  };
  const reloadPending = () => modal.confirm({
    title: '放弃旧重试计划并重新加载？',
    content: '计算配置可能已保存，部分路由可能已同步。重新加载将放弃当前草稿和旧重试计划，读取当前实际配置供你重新检查；不会修改设备配置或运行状态。',
    okText: '放弃并重新加载', cancelText: '继续处理',
    onOk: async () => { setPending(null); setEditor(null); refresh(); console.info('用户已放弃旧计算关联计划并重新加载'); },
  });
  const deleteItem = async (item: CalcItemConfig) => {
    if (!config || !begin()) return;
    setEditor(null);
    try {
      const latest = await checked().calcGetGroup(config.group_name);
      const full = latest.config;
      const original = full?.items.find(row => row.item_name === item.item_name);
      if (!full || full.group_name !== config.group_name || latest.conn_id !== group?.conn_id
        || full.items.length !== itemCount || JSON.stringify(original) !== JSON.stringify(item)) {
        throw new Error('分组或计算项已被其他操作修改，请刷新后重试');
      }
      if (full.items.length <= 1) throw new Error('分组至少保留一个计算项，可删除整个分组');
      const { routes: baselineRoutes } = await readCalcRoutes(full.group_name, latest.conn_id,
        [...calcInputTags(item), item.item_name.trim() + '/result'], currentTarget);
      const plan = buildCalcRoutePlan({ groupName: full.group_name, previousItem: item, item: null, inputSources: [], outputs: [], baselineRoutes });
      await saveCalcWithRoutes({ config: { ...full, items: full.items.filter(value => value.item_name !== item.item_name) },
        expectedConfig: full, plan, api: saveApi });
      setEditor(null); refresh(); messageApi.success('计算项及相关路由已删除');
    } catch (error) { handleSaveError(error); refresh(); } finally { end(); }
  };
  const openGroup = (create: boolean) => guard(async () => {
    if (!begin()) return;
    try {
      const latest = create || !groupName ? null : await checked().calcGetGroup(groupName);
      if (!currentTarget()) return;
      const baseline = latest?.config ?? null;
      if (!create && (!baseline || baseline.group_name !== groupName)) throw new Error('分组配置已变化，请刷新');
      const draft = {
        originalName: baseline?.group_name ?? null, name: baseline?.group_name ?? '计算组' + (groupCount + 1),
        trigger: baseline?.trigger_mode === 2 ? 2 : 1, period: baseline?.period_ms || 1000,
      };
      setEditor(null);
      setEditorTarget(target);
      groupInitial.current = JSON.stringify(draft);
      groupBaseline.current = baseline;
      setGroupDraft(draft);
      setGroupModalOpen(true);
    } catch (error) { if (currentTarget()) setEditorError(formatErrorText(error)); }
    finally { end(); }
  });
  const closeGroup = () => {
    if (busyRef.current) return;
    const discard = () => { setGroupModalOpen(false); setGroupDraft(null); };
    if (groupDirty) modal.confirm({ title: '放弃未保存的分组修改？', okText: '放弃修改', cancelText: '继续编辑', onOk: discard });
    else discard();
  };
  const saveGroup = async () => {
    if (!groupDraft || !begin()) return;
    try {
      const name = groupDraft.name.trim();
      if (!name || name.includes('/')) throw new Error('请填写不包含 / 的分组名称');
      if (name !== groupDraft.originalName && await hasGroup(name, currentTarget)) throw new Error('分组名称已存在');
      if (groupDraft.trigger === 2 && (!Number.isInteger(groupDraft.period) || groupDraft.period <= 0)) throw new Error('计算周期必须为正整数毫秒');
      if (!groupDraft.originalName) {
        const seed = defaultItem('计算项1'); seed.inputs[1] = { ...defaultOperand(), sourceKind: 2 };
        await checked().calcUpsertGroup({ group_name: name, trigger_mode: groupDraft.trigger, period_ms: groupDraft.period, items: [itemToConfig(seed)] }, true);
        if ((await checked().calcGetGroup(name)).state === 2) await checked().calcStopGroup(name);
      } else {
        const latest = await checked().calcGetGroup(groupDraft.originalName);
        if (!latest.config || JSON.stringify(latest.config) !== JSON.stringify(groupBaseline.current)) throw new Error('分组已变化，请刷新后编辑');
        await saveCalcWithRoutes({ config: { ...latest.config, trigger_mode: groupDraft.trigger, period_ms: groupDraft.period }, expectedConfig: latest.config, plan: { routes: [], removedRoutes: [] }, api: saveApi });
        if (name !== groupDraft.originalName) {
          const originalName = groupDraft.originalName;
          await runWithRuntimeRestart({
            initialState: (await checked().calcGetGroup(originalName)).state,
            stop: () => checked().calcStopGroup(originalName),
            run: async () => { await checked().calcRenameGroup(originalName, name); },
            start: async () => {
              // 重命名回执丢失时，按原连接编号确认实际生效的组名。
              let actual = originalName;
              if (await hasGroup(name, currentTarget) && (await checked().calcGetGroup(name)).conn_id === latest.conn_id) actual = name;
              if (actual === originalName && (await checked().calcGetGroup(actual)).conn_id !== latest.conn_id) {
                throw new Error('重命名后连接已变化，未恢复运行，请核对分组');
              }
              await checked().calcStartGroup(actual);
            },
          });
        }
      }
      setGroupModalOpen(false); setGroupDraft(null);
      if (requested === name) refresh(); else setGroupName(name); messageApi.success('分组配置已保存');
      console.info('保存计算分组设置完成', { 分组: name });
    } catch (error) { if (error instanceof CalcSaveError && error.configSaved) { setGroupModalOpen(false); setGroupDraft(null); } handleSaveError(error); } finally { end(); }
  };
  const toggleGroup = async () => {
    if (!groupName || !group || !begin()) return;
    const request = requestRef.current;
    const stop = group.state === 2;
    try {
      const latest = await checked().calcGetGroup(groupName);
      if (request !== requestRef.current) return;
      if (latest.config?.group_name !== groupName || (latest.state === 2) !== stop) {
        messageApi.warning('分组状态已变化，已取消本次操作，请核对后再操作');
      } else if (stop) await checked().calcStopGroup(groupName);
      else await checked().calcStartGroup(groupName);
    } catch (error) {
      if (request === requestRef.current) messageApi.error(`分组操作结果未确认，正在重新读取。\n${formatErrorText(error)}`);
    } finally {
      if (request === requestRef.current) refresh();
      end();
    }
  };
  const deleteGroup = async () => {
    if (!groupName || !begin()) return;
    try {
      await checked().calcDeleteGroup(groupName);
      setEditor(null);
      messageApi.success('计算分组已删除');
    } catch (error) {
      messageApi.error('删除分组结果未确认，正在重新读取。\n' + formatErrorText(error));
    } finally {
      if (requested) setGroupName(null); else refresh();
      end();
    }
  };
  const renderInput = (input: OperandDraft, index: number) => <div className={expressionDraft ? 'calc-operand-editor calc-named-operand' : 'calc-operand-editor'} key={index}>
    <Text strong ellipsis={{ tooltip: expressionInputNames[index] }}>{expressionInputNames[index] ?? `输入 ${index + 1}`}</Text>
    <Select aria-label={`输入${index + 1}来源`} value={input.sourceKind} options={[{ value: 1, label: '点位' }, { value: 2, label: '常量' }]} onChange={(sourceKind) => updateInput(index, changeOperandSource(input, sourceKind, editor!.draft.operatorKind))} />
    <div className="calc-operand-value">
      {input.sourceKind === 1 ? <>
        <PointSelect label={`输入${index + 1}关联点位`} points={input.sources} groupName={editor!.config.group_name}
          disabled={actionsLocked} multiple={input.sources.length > 1} onChange={sources => updateInput(index, { sources })} />
        {input.sources.length > 1 ? <Text type="warning" ellipsis={{ tooltip: true }}>已有 {input.sources.length} 个来源，数值以最后到达者为准；需要同时参与运算时请拆成独立输入。</Text> : null}
      </> : <>
        <Select aria-label={`输入${index + 1}常量类型`} value={input.constantType} options={isLogic(editor!.draft.operatorKind) ? [{ value: 'bool', label: '布尔值' }] : [{ value: 'decimal', label: '精确十进制' }, { value: 'int', label: '整数' }]} onChange={(constantType: OperandDraft['constantType']) => updateInput(index, { constantType, constantValue: constantType === 'bool' ? false : '0' })} />
        {input.constantType === 'bool' ? <Select aria-label={`输入${index + 1}常量值`} value={Boolean(input.constantValue)} options={[{ value: true, label: '真' }, { value: false, label: '假' }]} onChange={(constantValue) => updateInput(index, { constantValue })} /> : <InputNumber<string> aria-label={`输入${index + 1}常量值`} stringMode value={String(input.constantValue)} onChange={(constantValue) => updateInput(index, { constantValue: constantValue ?? '' })} />}
      </>}
    </div>
    {editor && isMultiInput(editor.draft.operatorKind) && editor.draft.inputs.length > (editor.draft.operatorKind === 11 ? 1 : 2) ? <Button type="text" danger icon={<DeleteOutlined />} aria-label={`移除输入${index + 1}`} onClick={() => {
      const draft = editor.draft;
      const next = draft.operatorKind === 11 ? removeDraftInput(draft, index)
        : { ...draft, expression: undefined, namedExpression: undefined, inputs: draft.inputs.filter((_, i) => i !== index) };
      if (next === null) { messageApi.warning(`请先从表达式中移除「${expressionInputNames[index]}」的引用`); return; }
      editDraft(() => next);
      console.info('移除计算输入', { 输入序号: index + 1 });
    }} /> : <span />}
  </div>;
  const renderEditor = () => editor ? <div className="calc-inline-editor">
    <div className="calc-editor-head"><Text strong>{editor.index === null ? '新增计算' : '编辑计算'}</Text>{!pending && dirty ? <Tag color={saveFailed ? 'error' : 'warning'}>{saveFailed ? '保存失败 · 草稿已暂存' : '未保存 · 草稿已暂存'}</Tag> : null}</div>
    <Form layout="vertical" disabled={actionsLocked}>
      <Form.Item label="配置模式"><Select aria-label="计算配置模式" value={editor.draft.operatorKind === 11 ? 'expression' : 'simple'} options={[{ value: 'simple', label: '简单运算' }, { value: 'expression', label: '逻辑表达式（混合与、或、非）' }]} onChange={(mode) => changeOperator(mode === 'expression' ? 11 : 6)} /></Form.Item>
      <div className="calc-item-basics"><Form.Item label="计算项名称" required><Input aria-label="计算项名称" value={editor.draft.itemName} onChange={(event) => editDraft((draft) => ({ ...draft, itemName: event.target.value }))} /></Form.Item>{editor.draft.operatorKind !== 11 ? <Form.Item label="运算方式" required><Select aria-label="运算方式" value={editor.draft.operatorKind} options={operators.filter((operator) => operator.value !== 11)} onChange={changeOperator} /></Form.Item> : null}</div>
      <div className="calc-input-section">
        <div className="calc-section-heading">
          <Text strong>输入数据</Text><Text type="secondary">{editor.draft.inputs.length} 项输入</Text>
          {isMultiInput(editor.draft.operatorKind) ? <Button size="small" type="text"
            disabled={isLogic(editor.draft.operatorKind) && editor.draft.inputs.length >= 256} icon={<PlusOutlined />}
            onClick={() => editDraft(draft => replaceDraftInputs(draft, [...draft.inputs, defaultOperand()]))}>添加输入</Button> : null}
        </div>
        {editor.draft.inputs.length > 8
          ? <DraftRows key={editor.index} rows={editor.draft.inputs} height={100} count={5}>{renderInput}</DraftRows>
          : editor.draft.inputs.map(renderInput)}
      </div>
      {expressionDraft ? <div className="calc-expression-editor">
        <Form.Item label="逻辑表达式" required validateStatus={expressionError ? 'error' : undefined} help={expressionError ?? '表达式有效，保存时会检查输入点位。'}>
          <Input.TextArea aria-label="逻辑表达式" autoSize={{ minRows: 2, maxRows: 6 }} value={expressionText} placeholder={'例如：("过压" 与 "并网运行") 或 非 "通信正常"'} onChange={(event) => editDraft((draft) => ({ ...draft, namedExpression: event.target.value }))} />
        </Form.Item>
        <Space wrap>{expressionTokens.map((token) => <Button key={token} size="small" onClick={() => appendExpressionToken(token)}>{token}</Button>)}</Space>
        <Space wrap className="calc-expression-points">{expressionInputNames.map((name, index) => (
          <Button key={index} size="small" title={name} disabled={expressionDraft.inputs[index].sourceKind === 1 && !expressionDraft.inputs[index].sources.length} onClick={() => appendExpressionToken(JSON.stringify(name))}>{name}</Button>
        ))}</Space>
        <p><Text type="secondary">点选名称可插入带双引号的点位。用括号指定顺序，每个输入都需引用。</Text></p>
      </div> : editor.draft.operatorKind === 8 ? <Text type="secondary">异或：为真的输入数量为奇数时，结果为真。</Text> : null}
      <div className="calc-formula-preview"><Text type="secondary">计算关系</Text><Text>{editor.draft.itemName || '计算结果'} = {formula(editor.draft)}</Text></div>
      <div className="calc-output-section"><Form.Item label="结果去向" help="可关联多个目标点；留空则仅生成结果点。">
        <PointSelect label="结果关联目标" points={editor.draft.outputs} groupName={editor.config.group_name}
          disabled={actionsLocked} multiple onChange={outputs => editDraft(draft => ({ ...draft, outputs }))} />
      </Form.Item></div>
      <details className="calc-advanced"><summary>高级设置与运行诊断</summary>
        {editor.draft.operatorKind === 10 ? <Form.Item label="平均值小数位数" help="不填写表示不主动舍入，合法范围为 0～20。"><InputNumber aria-label="平均值小数位数" min={0} max={20} precision={0} value={editor.draft.decimalPlaces} onChange={(value) => editDraft((draft) => ({ ...draft, decimalPlaces: value ?? undefined }))} /></Form.Item> : null}
        <Text type="secondary">结果点：Calc/{editor.config.group_name}/{editor.draft.itemName}/result</Text>
        {calcInputTags(itemToConfig(editor.draft)).map((tag, index) => <div key={tag}><Text type="secondary">输入{index + 1}：Calc/{editor.config.group_name}/{tag}</Text></div>)}
        {editor.status?.operand_status.map(input => <div key={input.index}><Text type={input.ready ? 'secondary' : 'warning'}>输入{input.index + 1}：{input.ready ? '已就绪' : input.reason || '等待输入'}</Text></div>)}
        {editor.status?.last_error && <Text type="danger">{editor.status.last_error}</Text>}
      </details>
    </Form>
    <div className="calc-editor-footer"><Text type="secondary">选择点位后，保存时统一同步路由。</Text><Space wrap><Button disabled={locked} onClick={() => guard(() => setEditor(null))}>取消</Button><Button type="primary" disabled={Boolean(pending) || !readReady || detachedEditor} loading={busy} onClick={() => void saveItem()}>保存计算与关联</Button></Space></div>
  </div> : null;
  const itemStatus = (item: CalcItemConfig) => {
    const info = display.get(item.item_name)?.info;
    if (group?.state !== 2) return <Tag>未运行</Tag>;
    if (info?.operand_status.some((input) => !input.ready)) return <Tag color="warning">等待输入</Tag>;
    if (info?.last_error) return <Tag color="error">计算异常</Tag>;
    return <Tag color="processing">运行中</Tag>;
  };
  const columns: ColumnsType<CalcItemConfig> = [
    { title: '计算项', dataIndex: 'item_name', key: 'name', className: 'calc-name-cell', width: '22%', render: (name: string) => <Text strong ellipsis={{ tooltip: name }}>{name}</Text> },
    { title: '运算摘要', key: 'formula', className: 'calc-formula-cell', render: (_, item) => <div className="calc-item-summary"><Text>{operators.find((operator) => operator.value === item.operator_kind)?.label ?? '未知运算'}</Text><Text type="secondary" ellipsis={{ tooltip: display.get(item.item_name)?.text }}>{display.get(item.item_name)?.text}</Text></div> },
    { title: '结果去向', key: 'output', className: 'calc-output-cell', width: '20%', render: (_, item) => { const outputs = display.get(item.item_name)?.outputs ?? []; return <Text type="secondary" ellipsis={{ tooltip: outputs.map(endpointLabel).join('；') }}>{outputs.length ? outputs.length === 1 ? endpointLabel(outputs[0]) : `${outputs.length} 个关联目标` : '仅生成结果点'}</Text>; } },
    { title: '状态', key: 'state', className: 'calc-state-cell', width: 100, render: (_, item) => itemStatus(item) },
    { title: '操作', key: 'actions', className: 'calc-actions-cell', width: 120, render: (_, item) => <Space size={4}><Button size="small" disabled={actionsLocked} onClick={() => guard(() => { if (originalItemName === item.item_name) setEditor(null); else void openEditor(item.item_name); })}>{originalItemName === item.item_name ? '收起' : '编辑'}</Button><Button size="small" danger aria-label={`删除${item.item_name}`} disabled={actionsLocked} icon={<DeleteOutlined />} onClick={() => guard(() => modal.confirm({ title: '删除计算项及相关路由？', content: item.item_name, okText: '删除', cancelText: '取消', okButtonProps: { danger: true }, onOk: () => deleteItem(item) }))} /></Space> },
  ];
  const state = groupStates[group?.state ?? 0] ?? groupStates[0];
  return <div className="calc-page">
    {contextHolder}
    {dataRouter ? <CalcNavigationGuard blocked={locked} /> : null}
    <div className="calc-page-header">
      <Text type="secondary">选择输入点，配置运算，并关联结果去向。</Text>
      <Space wrap>
        {groupDirty && !groupModalOpen && <Button disabled={actionsLocked && !editorMoved} onClick={() => setGroupModalOpen(true)}>继续编辑分组草稿</Button>}
        {readReady && !dirty && !groupDirty && !pending && savedGroup && savedGroup === groupName && <Tag color="success">已保存</Tag>}
        <Button disabled={busy || loading} loading={loading} icon={<ReloadOutlined />} onClick={refreshCurrent}>刷新</Button>
        <Button disabled={actionsLocked} icon={<PlusOutlined />} onClick={() => openGroup(true)}>新建分组</Button>
      </Space>
    </div>
    <RemoteReadState label="计算配置及路由" loading={loading} error={loadError}
      compact={!!config} stale={!!config} onRetry={busy ? undefined : refreshCurrent} />
    {editorMoved && <Alert type="warning" showIcon title="设备已切换，当前草稿不能在新设备上提交或同步" />}
    {detachedEditor && readReady && !pending ? <Alert type="warning" showIcon title="草稿对应的计算分组或计算项已不存在，草稿已保留。" /> : null}
    {pending ? <Alert type="warning" showIcon title={pending.phase === 'restart' ? '计算与关联已保存，恢复分组运行失败' : '计算已保存，路由同步失败'} description={formatErrorText(pending)} action={<Space wrap><Button disabled={busy || loading} onClick={reloadPending}>重新加载当前配置</Button><Button disabled={!readReady} loading={busy} onClick={() => void retry()}>{pending.phase === 'restart' ? '重试恢复运行' : '重试路由同步'}</Button></Space>} /> : null}
    <div className="calc-group-toolbar"><Space wrap>
      <WindowSelect aria-label="计算分组" placeholder="请选择计算分组" className="calc-group-select" value={groupName}
        read={queryCalcSummary} getValue={groupLabel} getLabel={groupLabel} disabled={actionsLocked}
        onChange={name => { if (name) guard(() => { setEditor(null); setGroupName(name); }); }} />
      {config ? <><Tag color={state.color}>{state.label}</Tag>
        <Text type="secondary">{config.trigger_mode === 2 ? `每 ${config.period_ms} ms 计算` : '输入变化时计算'} · {itemCount} 项</Text></> : null}
      </Space>
      {config ? <Space wrap className="calc-group-actions"><Button type="primary" disabled={actionsLocked} icon={<PlusOutlined />} onClick={() => guard(() => { void openEditor(null); })}>新增计算项</Button><Button disabled={actionsLocked} icon={group?.state === 2 ? <PauseCircleOutlined /> : <PlayCircleOutlined />} onClick={() => guard(() => { setEditor(null); void toggleGroup(); })}>{group?.state === 2 ? '停止分组' : '启动分组'}</Button><Dropdown disabled={actionsLocked} trigger={['click']} menu={{ items: [{ key: 'edit', label: '编辑分组', icon: <EditOutlined /> }, { key: 'delete', label: '删除分组', danger: true, icon: <DeleteOutlined /> }], onClick: ({ key }) => key === 'edit' ? openGroup(false) : guard(() => modal.confirm({ title: '删除计算分组？', content: groupName, okText: '删除', cancelText: '取消', okButtonProps: { danger: true }, onOk: deleteGroup })) }}><Button disabled={actionsLocked} icon={<MoreOutlined />} aria-label="更多分组操作" /></Dropdown></Space> : null}
    </div>
    {(config || readReady || (detachedEditor && !pending)) && <Card className="calc-list-card" size="small">{detachedEditor && !pending ? renderEditor() : null}{config ? <>
      {group?.last_error ? <details className="calc-group-diagnostic"><summary>分组诊断</summary><Text type="warning">{group.last_error}</Text></details> : null}
      {editor && !detachedEditor ? <div className="calc-new-editor">{renderEditor()}</div> : null}
      <div className="dsp-config-window" style={windowStyle} ref={listRef}>
        <Table<CalcItemConfig> className="calc-items-table" rowKey="item_name" size="middle" tableLayout="fixed"
          columns={columns} dataSource={visibleItems} loading={loading} pagination={false} />
      </div>
    </> : readReady && <div className="calc-empty"><Text type="secondary">暂无计算分组，请先新建。</Text><Button disabled={actionsLocked} icon={<PlusOutlined />} onClick={() => openGroup(true)}>新建分组</Button></div>}</Card>}
    <Modal title={groupDraft?.originalName ? '编辑计算分组' : '新建计算分组'} open={groupModalOpen} onOk={() => void saveGroup()} confirmLoading={busy} okButtonProps={{ disabled: actionsLocked }} okText="保存分组" cancelText="取消" onCancel={closeGroup} mask={{ closable: false }}
      footer={(_, { OkBtn, CancelBtn }) => <Space>{groupDirty && <Button disabled={busy} onClick={() => setGroupModalOpen(false)}>暂存并收起</Button>}<CancelBtn /><OkBtn /></Space>}>
      {groupDirty ? <Tag color="warning">未保存 · 草稿已暂存</Tag> : null}
      {groupDraft ? <Form layout="vertical" disabled={busy}><Form.Item label="分组名称" required><Input aria-label="分组名称" value={groupDraft.name} onChange={(event) => setGroupDraft({ ...groupDraft, name: event.target.value })} /></Form.Item><Form.Item label="触发方式"><Select value={groupDraft.trigger} options={[{ value: 1, label: '变化触发' }, { value: 2, label: '周期定时' }]} onChange={(trigger) => setGroupDraft({ ...groupDraft, trigger })} /></Form.Item>{groupDraft.trigger === 2 ? <Form.Item label="计算周期（毫秒）"><InputNumber min={1} precision={0} value={groupDraft.period} onChange={(period) => setGroupDraft({ ...groupDraft, period: period ?? 0 })} /></Form.Item> : null}</Form> : null}
    </Modal>
  </div>;
};

export default CalcPage;
