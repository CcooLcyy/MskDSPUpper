import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const pageSource = readFileSync(new URL('../../src/pages/ModbusRTU/index.tsx', import.meta.url), 'utf8');
const pointTableSource = readFileSync(
  new URL('../../src/pages/ModbusRTU/components/PointTable.tsx', import.meta.url),
  'utf8',
);
const protocolPageCssSource = readFileSync(
  new URL('../../src/components/protocol/protocol-page.css', import.meta.url),
  'utf8',
);

function getLinkModalSource() {
  const start = pageSource.indexOf('const renderLinkModal');
  const end = pageSource.indexOf('const renderPointModal');
  assert.notEqual(start, -1, '连接弹窗渲染函数必须保留，便于检查连接与点表职责边界');
  assert.notEqual(end, -1, '点位弹窗渲染函数必须保留，便于检查连接与点表职责边界');
  return pageSource.slice(start, end);
}

// 连接弹窗只负责创建连接，读取策略和读取区间应在连接建立后的点表工作区配置。
test('ModbusRTU 连接弹窗不再渲染读取策略或读取区间编辑器', () => {
  const linkModalSource = getLinkModalSource();

  assert.doesNotMatch(linkModalSource, /读取策略/);
  assert.doesNotMatch(linkModalSource, /添加读取区间/);
  assert.doesNotMatch(linkModalSource, /read_plan_mode/);
  assert.doesNotMatch(linkModalSource, /read_plan_blocks/);
});

// 新交互用显式动作表达读取策略，避免同时暴露“逐点/区间”模式下拉和隐式保存。
test('ModbusRTU PointTable 暴露批量方案工作流', () => {
  assert.match(pointTableSource, /生成批量方案/);
  assert.match(pointTableSource, /启用批量读取/);
  assert.match(pointTableSource, /恢复逐点读取/);
  assert.match(pointTableSource, /候选|预览/);
  assert.match(
    pointTableSource,
    /读取区间[^\n]*(?:过期|失效)|(?:过期|失效)[^\n]*读取区间|readPlan(?:Stale|Outdated)/i,
  );
  assert.match(pointTableSource, /已覆盖/);
  assert.match(pointTableSource, /未覆盖/);
  assert.match(pointTableSource, /重新生成区间/);
});

test('ModbusRTU 批量读取区间支持折叠并限制列表高度', () => {
  assert.match(pointTableSource, /readPlanEditorExpanded/);
  assert.match(pointTableSource, /aria-expanded=\{readPlanEditorExpanded\}/);
  assert.match(pointTableSource, /hidden=\{!readPlanEditorExpanded\}/);
  assert.match(pointTableSource, /收起区间编辑/);
  assert.match(pointTableSource, /展开区间编辑/);
  assert.match(protocolPageCssSource, /\.protocol-read-plan-block-list[\s\S]*max-height:\s*min\(30vh, 240px\)/);
  assert.match(protocolPageCssSource, /\.protocol-read-plan-block-list[\s\S]*overflow-y:\s*auto/);
});

test('ModbusRTU 批量读取区间默认收起', () => {
  assert.match(
    pointTableSource,
    /\[expandedReadPlan,\s*setExpandedReadPlan\]\s*=\s*useState<string \| null>\(null\)/,
    '批量读取区间编辑器的初始状态应为收起',
  );
  assert.match(pointTableSource, /draftKey\s*=\s*[^;]*readPlanDraftKey\(selectedConn\)/);
  assert.match(pointTableSource, /savedReadPlanSignature\s*=\s*JSON\.stringify\(\[addressBase,\s*savedReadPlan\]\)/);
  assert.match(pointTableSource, /readPlanEditorKey\s*=\s*[^;]*JSON\.stringify\(\[draftKey,\s*savedReadPlanSignature\]\)/);
  assert.match(
    pointTableSource,
    /readPlanEditorExpanded\s*=\s*readPlanEditorKey !== null && expandedReadPlan === readPlanEditorKey/,
    '连接、地址基准或已保存方案变化时，不沿用原方案的展开状态',
  );
});

function getArrowFunctionSource(functionName) {
  const start = pointTableSource.indexOf(`const ${functionName} =`);
  assert.notEqual(start, -1, `PointTable 应提供 ${functionName} 操作处理函数`);
  const end = pointTableSource.indexOf('\n  };', start);
  assert.notEqual(end, -1, `${functionName} 操作处理函数应完整闭合`);
  return pointTableSource.slice(start, end);
}

function getButtonHandlerForLabel(label) {
  const labelIndex = pointTableSource.lastIndexOf(label);
  assert.notEqual(labelIndex, -1, `PointTable 应提供“${label}”按钮`);
  const handlerStart = pointTableSource.lastIndexOf('onClick={', labelIndex);
  assert.notEqual(handlerStart, -1, `“${label}”按钮应绑定明确动作`);
  const handlerMatch = pointTableSource.slice(handlerStart, labelIndex + label.length)
    .match(/onClick=\{([A-Za-z_$][\w$]*)\}/);
  assert.ok(handlerMatch, `“${label}”按钮应绑定命名动作`);
  return handlerMatch[1];
}

test('ModbusRTU 生成批量方案只更新候选预览，不直接保存', () => {
  const buttonIndex = pointTableSource.indexOf('生成批量方案');
  assert.notEqual(buttonIndex, -1);
  const buttonSource = pointTableSource.slice(Math.max(0, buttonIndex - 500), buttonIndex + 80);
  const handlerMatch = buttonSource.match(/onClick=\{([A-Za-z_$][\w$]*)\}/);
  assert.ok(handlerMatch, '生成批量方案按钮应绑定明确的本地预览动作');

  const previewSource = getArrowFunctionSource(handlerMatch[1]);
  assert.match(previewSource, /storeReadPlan\(\{ mode: 2, blocks: buildReadPlanBlocks\(points\) \}\)/);
  const storeSource = getArrowFunctionSource('storeReadPlan');
  assert.match(storeSource, /write\(draftKey,/);
  assert.doesNotMatch(
    previewSource + storeSource,
    /requestReadPlanApply|persistReadPlan|onReadPlanSave/,
    '生成批量方案只能更新候选状态，不得直接保存读取策略',
  );
});

test('ModbusRTU 应用批量或恢复逐点读取必须显式保存', () => {
  const batchApplySource = getArrowFunctionSource(getButtonHandlerForLabel('启用批量读取'));
  assert.match(batchApplySource, /requestReadPlanApply|persistReadPlan|onReadPlanSave/);

  const restoreApplySource = getArrowFunctionSource(getButtonHandlerForLabel('恢复逐点读取'));
  assert.match(restoreApplySource, /requestReadPlanApply|persistReadPlan|onReadPlanSave/);
});

test('ModbusRTU 区间应用对未覆盖点位提供确认语义', () => {
  assert.match(pointTableSource, /uncoveredPoints\.length/);
  assert.match(
    pointTableSource,
    /(?:uncoveredPoints\.length|coveredTags\.length)[\s\S]{0,260}(?:disabled|确认|confirm|warning|警告)/i,
    '应用批量方案应根据覆盖情况禁用或明确确认/警告',
  );
  assert.match(pointTableSource, /on(?:Click|Confirm)=\{(?:applyReadPlan|restorePointReadPlan)\}/);
});

test('ModbusRTU 读取策略两次确认均绑定当前点表，迟到或重复确认不写入', async () => {
  const start = pointTableSource.indexOf('const pendingReadPlan =');
  const end = pointTableSource.indexOf('const visiblePoints =', start);
  assert.ok(start !== -1 && end > start);
  const handlers = ts.transpileModule(pointTableSource.slice(start, end), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  assert.match(pageSource, /const handleReadPlanSave = useCallback[^\n]*\s+if \([^\n]*!pointTableOwner\?\.isCurrent\(\) \|\| pointWriteBlocked/);
  assert.match(pointTableSource, /\[readPlanEditorKey, draft, points, readConfirmed, actionsDisabled, runtimeRunning\]/);
  for (const invalidateAt of ['coverage', 'restart', 'cancel', 'never']) {
    const dialogs = [];
    const saves = [];
    let invalidate;
    const apply = vm.runInNewContext(handlers + '\napplyReadPlan', {
      useRef: current => ({ current }),
      useLayoutEffect: effect => { invalidate = effect(); },
      modal: {
        confirm: options => {
          const dialog = { ...options, destroyed: false, destroy: () => { dialog.destroyed = true; } };
          dialogs.push(dialog);
          return dialog;
        },
      },
      readPlanEditorKey: '连接一', draft: undefined, points: [], readConfirmed: true, actionsDisabled: false,
      runtimeRunning: true, readPlanMode: 2, currentReadPlan: { mode: 2 }, draftConflict: false, draftKey: null,
      readPlanInvalid: false, readPlanStale: true, uncoveredPoints: [{}],
      onReadPlanSave: async plan => { saves.push(plan.mode); return true; },
    });
    apply();
    assert.equal(dialogs[0].okText, '仍然应用');
    if (invalidateAt === 'coverage') {
      invalidate();
      assert.equal(dialogs[0].destroyed, true);
    }
    dialogs[0].onOk();
    dialogs[0].onOk();
    assert.deepEqual(saves, []);
    assert.equal(dialogs.length, invalidateAt === 'coverage' ? 1 : 2);
    if (invalidateAt === 'coverage') continue;
    assert.equal(dialogs[1].okText, '应用并重启');
    if (invalidateAt === 'restart') {
      invalidate();
      assert.equal(dialogs[1].destroyed, true);
    }
    if (invalidateAt === 'cancel') dialogs[1].onCancel();
    await dialogs[1].onOk();
    await dialogs[1].onOk();
    assert.deepEqual(saves, invalidateAt === 'never' ? [2] : []);
  }
});

// 无论连接新建还是点表首次进入，默认策略必须保持 POINT（逐点读取，协议值 1）。
test('ModbusRTU 默认读取策略保持 POINT/逐点读取', () => {
  const hasNamedPointDefault = /(?:DEFAULT_)?(?:READ_)?PLAN_MODE[^\n]*POINT/i.test(pageSource)
    || /(?:DEFAULT_)?(?:READ_)?PLAN_MODE[^\n]*POINT/i.test(pointTableSource)
    || /(?:readPlanMode|read_plan_mode)[^\n]*(?:'POINT'|"POINT")/i.test(pageSource)
    || /(?:readPlanMode|read_plan_mode)[^\n]*(?:'POINT'|"POINT")/i.test(pointTableSource);
  const hasNumericPointDefault = /(?:DEFAULT_)?(?:READ_)?PLAN_MODE[^\n]*(?:[:=][^\n]*\b1\b)/i.test(pageSource)
    || /(?:DEFAULT_)?(?:READ_)?PLAN_MODE[^\n]*(?:[:=][^\n]*\b1\b)/i.test(pointTableSource)
    || /mode\s*:\s*1\b/.test(pageSource)
    || /mode\s*:\s*1\b/.test(pointTableSource);

  assert.ok(
    hasNamedPointDefault || hasNumericPointDefault,
    '应明确保留 POINT（逐点读取）作为默认策略，而不是默认区间读取',
  );
  assert.match(`${pageSource}\n${pointTableSource}`, /逐点读取/);
});
