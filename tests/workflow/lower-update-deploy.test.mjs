import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
  assessLowerUpdateCacheFreshness,
  compareLowerUpdateImages,
  matchesLowerUpdateSelection,
} from '../../src/utils/lower-update-deploy.ts';

const readSource = (url) => readFileSync(url, 'utf8').replace(/\r\n?/g, '\n');

const pageSource = readSource(new URL('../../src/pages/AdvancedConfig/index.tsx', import.meta.url));
const backendSource = readSource(
  new URL('../../src-tauri/src/commands/lower_update.rs', import.meta.url),
);
const tauriAdapterSource = readSource(
  new URL('../../src/adapters/tauri.ts', import.meta.url),
);
const adapterTypesSource = readSource(
  new URL('../../src/adapters/types.ts', import.meta.url),
);

// 验证同一个 Docker 构建的镜像 ID 比较不区分大小写。
test('lower update treats image ids with different hex casing as the same build', () => {
  assert.equal(
    compareLowerUpdateImages(`sha256:${'A'.repeat(64)}`, `sha256:${'a'.repeat(64)}`),
    'same',
  );
});

// 验证未知目标镜像不能被误判为已是最新。
test('lower update does not treat missing image ids as the same build', () => {
  assert.equal(compareLowerUpdateImages(`sha256:${'a'.repeat(64)}`, '-'), 'unknown');
  assert.equal(compareLowerUpdateImages(`sha256:${'a'.repeat(64)}`, null), 'unknown');
});

// 验证不同镜像构建会继续进入下发流程。
test('lower update distinguishes different builds', () => {
  assert.equal(
    compareLowerUpdateImages(`sha256:${'a'.repeat(64)}`, `sha256:${'b'.repeat(64)}`),
    'different',
  );
});

function makeManifest(overrides = {}) {
  return {
    channel: 'ci',
    platform: 'linux-arm64',
    image_id: `sha256:${'a'.repeat(64)}`,
    asset: {
      sha256: 'a'.repeat(64),
    },
    ...overrides,
  };
}

function makeCachedPackage(manifest = makeManifest(), overrides = {}) {
  return {
    downloaded_at: 1,
    manifest,
    package_path: '/tmp/lower-update.tar.gz',
    package_size: 1,
    sha256: manifest.asset.sha256,
    ...overrides,
  };
}

// 验证切换架构或通道后不能继续下发旧选择对应的清单。
test('lower update only deploys manifests for the selected architecture and channel', () => {
  assert.equal(matchesLowerUpdateSelection(makeManifest(), 'linux-arm64', 'ci'), true);
  assert.equal(matchesLowerUpdateSelection(makeManifest(), 'linux-x64', 'ci'), false);
  assert.equal(matchesLowerUpdateSelection(makeManifest(), 'linux-arm64', 'stable'), false);
  assert.equal(matchesLowerUpdateSelection(null, 'linux-arm64', 'ci'), false);
  assert.equal(matchesLowerUpdateSelection(makeManifest({ platform: 'linux-x64' }), 'linux-x64', 'ci'), true);
});

// 验证页面只负责启动全局任务，页面卸载不控制已启动任务的后续步骤。
test('lower update hands deployment to the global task service', () => {
  assert.match(pageSource, /return \(\) => \{ deploymentPageMountedRef\.current = false; \}/);
  assert.match(pageSource, /const runDeployFlow[\s\S]*?if \(!deploymentPageMountedRef\.current\) return;/);
  assert.match(pageSource, /await startDeployment\(/);
  assert.doesNotMatch(pageSource, /api\.uploadLowerUpdatePackage|api\.installLowerUpdatePackage|const runInstallStep|const runUploadStep/);
});

// 验证缓存新鲜度在未检查、无缓存、匹配和落后场景下保持明确语义。
test('lower update assesses cached package freshness against the online manifest', () => {
  const onlineManifest = makeManifest();
  assert.equal(assessLowerUpdateCacheFreshness(null, null), 'unknown');
  assert.equal(assessLowerUpdateCacheFreshness(onlineManifest, null), 'unavailable');
  assert.equal(
    assessLowerUpdateCacheFreshness(
      onlineManifest,
      makeCachedPackage(makeManifest({ image_id: `SHA256:${'A'.repeat(64)}`, asset: { sha256: 'A'.repeat(64) } })),
    ),
    'current',
  );
  assert.equal(
    assessLowerUpdateCacheFreshness(
      onlineManifest,
      makeCachedPackage(makeManifest({ asset: { sha256: 'b'.repeat(64) } }), { sha256: 'b'.repeat(64) }),
    ),
    'stale',
  );
  assert.equal(
    assessLowerUpdateCacheFreshness(
      onlineManifest,
      makeCachedPackage(makeManifest({ image_id: `sha256:${'b'.repeat(64)}` })),
    ),
    'stale',
  );
  assert.equal(
    assessLowerUpdateCacheFreshness(
      onlineManifest,
      makeCachedPackage(makeManifest({ channel: 'stable' })),
    ),
    'stale',
  );
  assert.equal(
    assessLowerUpdateCacheFreshness(
      onlineManifest,
      makeCachedPackage(makeManifest({ image_id: null }), { sha256: 'a'.repeat(64) }),
    ),
    'unknown',
  );
});

// 验证启动全局任务前仍核对当前选择，并提交固定清单、包文件与连接参数。
test('lower update page preserves selection and submits a deployment snapshot', () => {
  assert.match(pageSource, /matchesLowerUpdateSelection\(selectedManifest, selection\.platform, selection\.channel\)/);
  assert.match(pageSource, /manifest: selectedManifest/);
  assert.match(pageSource, /packageResult: selectedDownloadResult/);
  assert.match(pageSource, /upload_account: effectiveUploadAccount/);
  assert.match(pageSource, /remote_target: remoteTarget/);
  assert.match(pageSource, /targetUploadAccount\.trim\(\)/);
  assert.match(pageSource, /reuseSshPasswordForSudo/);
  assert.match(pageSource, /rememberPassword/);
});

// 验证 Rust 安装接口在执行安装命令前也会校验期望镜像。
test('lower update backend checks the expected image before running the package', () => {
  assert.match(backendSource, /pub expected_image_id: String/);
  assert.match(backendSource, /if should_skip_install\([\s\S]*?already_current: true/);
  const preflightIndex = backendSource.indexOf('query_lower_update_runtime_info(&target');
  const installCommandIndex = backendSource.indexOf('let output = tokio::time::timeout(', preflightIndex);
  assert.ok(preflightIndex >= 0, '安装接口应查询目标机运行镜像');
  assert.ok(installCommandIndex > preflightIndex, '安装命令必须在镜像预检之后执行');
});

// 验证上位机能够在不访问在线清单的情况下恢复已校验缓存包。
test('lower update restores verified cached packages when the page opens', () => {
  assert.match(backendSource, /pub async fn list_cached_lower_updates\(/);
  assert.match(tauriAdapterSource, /listCachedLowerUpdates[\s\S]*?invoke<[^>]+>\('list_cached_lower_updates'/);
  assert.match(pageSource, /api\.listCachedLowerUpdates\(channel, platform\)/);
  assert.match(pageSource, /visibleCachedPackages = cachedPackages\.slice\(/);
  assert.match(pageSource, /visibleCachedPackages\.map/);
  assert.match(pageSource, /total=\{cachedPackages\.length\}/);
  assert.match(pageSource, /activeUpdateTab !== 'lower'/);
  assert.match(pageSource, /handleDeployCachedPackage\(cachedPackage\)/);
  assert.match(pageSource, /downloaded_at/);
  assert.match(pageSource, /无法确认线上最新版本，缓存版本可能不是最新/);
  assert.match(pageSource, /cacheFreshness/);
  assert.match(pageSource, /const nextCacheFreshness = summarizeCachedPackageFreshness\(manifest, cachedPackages\)/);
  assert.match(pageSource, /setCacheFreshness\(nextCacheFreshness\)/);
  assert.match(pageSource, /assessLowerUpdateCacheFreshness\(manifest, cachedPackage\) === 'current'/);
  assert.match(pageSource, /与线上最新版本一致/);
  assert.match(pageSource, /缓存版本不是线上最新版本/);
});

// 验证“下发已缓存版本”入口只复用缓存清单和本地包，不隐式触发检查或下载。
test('lower update can deploy a cached package without check or download', () => {
  assert.match(pageSource, /下发已缓存版本/);
  const handler = pageSource.match(
    /const handleDeployCachedPackage = async \([^)]*\): Promise<void> => \{([\s\S]*?)\n  \};/,
  );
  assert.ok(handler, '应提供独立的缓存包下发处理函数');
  assert.match(handler[1], /runDeployFlow/);
  assert.doesNotMatch(handler[1], /handleCheckUpdate|handleDownload|checkLowerUpdate|downloadLowerUpdate/);
});

// 验证并行或排队的下载请求只消费属于自身任务和通道的进度事件。
test('lower update download progress is correlated by task and channel', () => {
  const progressType = adapterTypesSource.match(
    /export interface LowerUpdateDownloadProgress \{([\s\S]*?)\n\}/,
  );
  assert.ok(progressType, '应声明下位机下载进度类型');
  assert.match(progressType[1], /task_id: string/);
  assert.match(progressType[1], /channel: LowerUpdateChannel/);

  const adapterDownload = tauriAdapterSource.match(
    /downloadLowerUpdate: async \(([\s\S]*?)\n  \},\n  uploadLowerUpdatePackage:/,
  );
  assert.ok(adapterDownload, '应声明 Tauri 下位机下载适配器');
  assert.match(adapterDownload[1], /crypto\.randomUUID\(\)/);
  assert.match(adapterDownload[1], /event\.payload\.task_id !== taskId/);
  assert.match(adapterDownload[1], /event\.payload\.channel !== manifest\.channel/);
  assert.match(adapterDownload[1], /'download_lower_update', \{ manifest, taskId \}/);

  assert.match(backendSource, /pub task_id: String/);
  assert.match(backendSource, /pub channel: String/);
  assert.match(backendSource, /task_id = %task_id,[\s\S]*?收到下位机更新包下载请求/);
  assert.match(
    backendSource,
    /pub async fn download_lower_update\([\s\S]*?task_id: String,[\s\S]*?emit_download_progress\([\s\S]*?&task_id/,
  );
});

// 验证只有缓存未命中并准备发起 gRPC 下载时才记录“开始下载”。
test('lower update logs network download only after cache miss', () => {
  const requestLogIndex = backendSource.indexOf('"收到下位机更新包下载请求"');
  const cacheCheckIndex = backendSource.indexOf('if output_path.is_file()');
  const networkLogIndex = backendSource.indexOf('"开始通过平台 gRPC 下载下位机更新包"');
  const requestSendIndex = backendSource.indexOf('catalog.download(&package, &partial_path', networkLogIndex);

  assert.ok(requestLogIndex >= 0, '下载命令入口应记录收到请求');
  assert.ok(cacheCheckIndex > requestLogIndex, '收到请求日志应在缓存检查前');
  assert.ok(networkLogIndex > cacheCheckIndex, '开始下载日志应在缓存检查后');
  assert.ok(requestSendIndex > networkLogIndex, '开始下载日志应紧邻实际 gRPC 下载之前');
});
