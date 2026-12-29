import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');
const read = (file) => fs.readFileSync(path.join(repoRoot, file), 'utf8').replaceAll('\r\n', '\n');
const exists = (file) => fs.existsSync(path.join(repoRoot, file));
const workflow = read('.github/workflows/ci.yml');
const packager = read('scripts/workflow/build-platform-package.ps1');

function job(name) {
  const lines = workflow.split('\n');
  const start = lines.indexOf('  ' + name + ':', lines.indexOf('jobs:') + 1);
  assert.notEqual(start, -1, '缺少作业 ' + name);
  const end = lines.findIndex((line, index) => index > start && /^  \S/.test(line));
  return lines.slice(start, end === -1 ? undefined : end).join('\n');
}

function steps(jobText) {
  return jobText.split(/(?=^      - name: )/m).slice(1);
}

function stepUsing(jobText, action, withPath) {
  const block = steps(jobText)
    .find((step) => step.includes('uses: ' + action + '@') &&
      (withPath === undefined || step.includes('path: ' + withPath)));
  assert.ok(block, '缺少步骤 ' + action);
  return block;
}

function assertOrder(text, before, after) {
  const first = text.indexOf(before);
  const second = text.indexOf(after);
  assert.ok(first >= 0 && second > first, before + ' 必须先于 ' + after);
}

function assertJobGate(jobText, ...expected) {
  const gate = jobText.match(/^    if: >-\n((?: {6,}[^\n]+\n)+)/m)?.[1];
  assert.ok(gate, '缺少作业门禁');
  assert.equal(gate.trim().replaceAll(/\s+/g, ' '), expected.join(' '));
}

test('主干、维护分支、正式标签和 PR 使用统一验证入口', () => {
  const triggers = workflow.split(/^permissions:/m)[0];
  assert.match(triggers, /^  pull_request:$/m);
  assert.match(triggers, /^  push:\n    branches:\n      - main\n      - 'release\/\*'\n    tags:\n      - 'v\*'$/m);
  assert.match(triggers, /^  workflow_dispatch:$/m);
  const inputs = triggers.split(/(?=^      \w+:\n)/m);
  for (const [name, options] of [
    ['rust_test_mode', ['normal', 'baseline', 'opt-level-1']],
    ['parallel_rust_profile', ['default', 'opt-level-1', 'opt-level-0']],
  ]) {
    const input = inputs.find((block) => block.startsWith('      ' + name + ':\n'));
    assert.ok(input, '缺少手动选项 ' + name);
    assert.match(input, /^        type: choice$/m);
    assert.equal(input.match(/^        default: (\S+)$/m)?.[1], options[0]);
    assert.match(input, /^        options:$/m);
    assert.deepEqual([...input.matchAll(/^          - (\S+)$/gm)].map((match) => match[1]), options);
  }
  assert.match(triggers, /^      parallel_package:\n        description: .+\n        type: boolean\n        default: false$/m);
  assert.doesNotMatch(triggers, /beta/);
});

test('签名打包依赖验证通过，并行路径还要求正式 EXE 编译成功', () => {
  const packageJob = job('package');
  assert.match(packageJob, /^    needs: \[verify, checks, prebuild\]$/m);
  assertJobGate(packageJob,
    "${{ !cancelled() && needs.verify.result == 'success' && needs.checks.result == 'success'",
    "&& github.event_name != 'pull_request' && (github.event_name != 'workflow_dispatch' || inputs.rust_test_mode == 'normal')",
    "&& (needs.prebuild.result == 'success' || needs.prebuild.result == 'skipped' && !inputs.parallel_package",
    "&& (github.event_name != 'push' || github.ref != 'refs/heads/main')) }}",
  );
  assert.match(packageJob, /^    environment: upper-signing$/m);
  assert.match(packageJob, /TAURI_SIGNING_PRIVATE_KEY:.*secrets\.TAURI_SIGNING_PRIVATE_KEY\b/);
  for (const name of ['verify', 'checks']) {
    const validation = job(name);
    assert.doesNotMatch(validation, /^    (?:needs|if|environment):/m);
    assert.doesNotMatch(validation, /TAURI_SIGNING_PRIVATE_KEY|PLATFORM_UPLOAD_TOKEN/);
  }
});

test('main 推送和显式试点预编译正式 EXE，并把同次尝试的产物交给签名打包', () => {
  const prebuild = job('prebuild');
  const packageJob = job('package');
  assertJobGate(prebuild,
    "github.ref == 'refs/heads/main'",
    "&& (github.event_name == 'push' || github.event_name == 'workflow_dispatch' && inputs.parallel_package && inputs.rust_test_mode == 'normal')",
  );
  assert.doesNotMatch(prebuild, /^    (?:needs|environment):|TAURI_SIGNING_PRIVATE_KEY|PLATFORM_UPLOAD_TOKEN/m);
  assertOrder(prebuild, 'run: npm ci', 'run: ./scripts/workflow/build-platform-package.ps1 -Prebuild');
  assertOrder(prebuild, 'run: ./scripts/workflow/build-platform-package.ps1 -Prebuild', 'actions/upload-artifact@');

  const artifactPath = 'package/prebuilt/';
  const artifact = '          name: upper-prebuilt-exe-${{ github.run_id }}-${{ github.run_attempt }}';
  const upload = stepUsing(prebuild, 'actions/upload-artifact', artifactPath);
  const download = stepUsing(packageJob, 'actions/download-artifact', artifactPath);
  assert.ok(upload.split('\n').includes(artifact));
  assert.ok(download.split('\n').includes(artifact));
  assert.match(upload, /^          if-no-files-found: error$/m);
  assert.match(download, /^        if: needs\.prebuild\.result == 'success'$/m);
  const prebuilt = "${{ needs.prebuild.result == 'success' && 'true' || 'false' }}";
  assert.ok(packageJob.split('\n').includes('      prebuilt: ' + prebuilt));
  assert.ok(packageJob.split('\n').includes('          BUNDLE_PREBUILT: ' + prebuilt));
  assertOrder(packageJob, 'actions/download-artifact@', 'run: ./scripts/workflow/build-platform-package.ps1 -BundlePrebuilt:');
  assert.match(packageJob, /^        run: \.\/scripts\/workflow\/build-platform-package\.ps1 -BundlePrebuilt:\(\$env:BUNDLE_PREBUILT -eq 'true'\)$/m);
});

test('预编译签名独立安装锁定的 CLI，未预编译时仍完整安装前端依赖', () => {
  const packageJob = job('package');
  assert.match(packageJob, /^        if: needs\.prebuild\.result != 'success'\n        run: npm ci$/m);
  assert.match(packageJob, /^        if: needs\.prebuild\.result == 'success'\n        run: \|\n          node scripts\/workflow\/prepare-signing-cli\.mjs$/m);
  assertOrder(packageJob, 'node scripts/workflow/prepare-signing-cli.mjs', 'npm ci --prefix "$env:RUNNER_TEMP/upper-signing-cli" --ignore-scripts');
  assertOrder(packageJob, 'npm ci --prefix', 'actions/download-artifact@');
  assert.match(packager, /if \(\$BundlePrebuilt\) \{\s*\$tauriCli = Join-Path \$env:RUNNER_TEMP 'upper-signing-cli\/node_modules\/@tauri-apps\/cli\/tauri\.js'/);
  assert.match(packager, /@\('-e', \$tauriBuild, \$tauriCli\) \+ \$tauriArguments/);
});

test('两个并行验证作业覆盖原有测试、前端类型和完整 Rust 目标', () => {
  const verify = job('verify');
  const checks = job('checks');
  assert.match(workflow, /^  NODE_VERSION: '24\.22\.2'$/m);
  assert.match(verify, /^    runs-on: windows-latest$/m);
  assert.match(checks, /^    runs-on: windows-latest$/m);
  const verifyNode = stepUsing(verify, 'actions/setup-node');
  assert.ok(verifyNode.includes('node-version: ${{ env.NODE_VERSION }}'));
  assert.doesNotMatch(verifyNode, /cache: npm/);
  assert.doesNotMatch(verify, /run: npm\b/);
  assert.match(verify, /^          cargo test --release --locked --manifest-path src-tauri\/Cargo\.toml --target \$env:RUST_TARGET --timings @profileArgs$/m);
  assert.doesNotMatch(verify, /--lib\b/);
  for (const command of ['test:workflow', 'test:offline', 'lint', 'build']) {
    assertOrder(checks, 'run: npm ci', 'run: npm run ' + command);
  }
  assert.match(checks, /python -B -m unittest discover -s tests\/gitlab\b/);
});

test('完整 Rust 测试和 EXE 预编译接收相同对照输入，签名和发布不接受手动覆盖', () => {
  const verify = steps(job('verify')).find((step) => step.includes('cargo test --release'));
  const prebuild = steps(job('prebuild')).find((step) => step.includes('build-platform-package.ps1 -Prebuild'));
  for (const step of [verify, prebuild]) {
    assert.ok(step, '缺少 Rust 测试或预编译步骤');
    const envBlock = step.match(/^        env:\n((?:          .+\n)+)/m)?.[1];
    assert.ok(envBlock, '对照参数必须传入实际编译步骤');
    const env = envBlock.split('\n').map((line) => line.trim());
    for (const binding of [
      'RUST_TEST_MODE: ${{ inputs.rust_test_mode }}',
      'PARALLEL_PACKAGE: ${{ inputs.parallel_package }}',
      "PARALLEL_RUST_PROFILE: ${{ inputs.parallel_rust_profile || 'default' }}",
    ]) {
      assert.ok(env.includes(binding), '缺少输入映射 ' + binding);
    }
  }
  for (const name of ['checks', 'package', 'verify_parallel_package', 'publish']) {
    assert.doesNotMatch(job(name), /^\s+(?:RUST_BUILD_CHANNEL|RUST_TEST_MODE|PARALLEL_PACKAGE|PARALLEL_RUST_PROFILE):|rust-profile-args\.ps1/m);
  }
});

test('Rust 测试仅对 PR 直接使用 ci，分支和正式标签使用来源检查输出的渠道', () => {
  const verify = steps(job('verify')).find((step) => step.includes('cargo test --release'));
  assert.ok(verify, '缺少完整 Rust 测试步骤');
  assert.ok(verify.includes("RUST_BUILD_CHANNEL: ${{ github.event_name == 'pull_request' && 'ci' || steps.source.outputs.channel }}"));
  const loadArgs = '$profileArgs = @(./scripts/workflow/rust-profile-args.ps1 -Channel $env:RUST_BUILD_CHANNEL)';
  assertOrder(verify, loadArgs, 'cargo test --release');
  // 统一由参数脚本选择优化等级，防止工作流或打包脚本对正式版再施加全局覆盖。
  for (const source of [workflow, packager]) {
    assert.doesNotMatch(source, /CARGO_PROFILE_RELEASE_OPT_LEVEL|profile\.release\.(?:package\.mskdsp-upper\.)?opt-level/);
  }
});

test('预编译和完整 Tauri 构建按发布渠道选择 Cargo 参数，已编译 EXE 只签名打包', () => {
  const loadArgs = '$profileArgs = @(./scripts/workflow/rust-profile-args.ps1 -Channel $release.channel)';
  const selection = packager.match(/^if \(-not \$BundlePrebuilt\) \{([\s\S]*?)^\}/m)?.[1];
  assert.ok(selection?.includes(loadArgs), '仅在需要编译时按已验证渠道生成参数');
  assert.doesNotMatch(packager.replace(selection, ''), /rust-profile-args\.ps1/);
  assertOrder(packager, 'scripts/gitlab/release_policy.py', loadArgs);
  assertOrder(packager, '$release = $releaseJson | ConvertFrom-Json', loadArgs);
  const prebuild = packager.match(/^    if \(\$Prebuild\) \{([\s\S]*?)^    \}/m)?.[1];
  assert.ok(prebuild, '缺少独立预编译分支');
  assertOrder(packager, loadArgs, prebuild);
  assert.match(prebuild, /\$prebuildArgs = @\(.*'--no-bundle'.*'--', '--timings'\)/);
  assertOrder(prebuild, "'--timings'", "Invoke-Checked 'node' ($prebuildArgs + $profileArgs)");
  const branches = packager.match(/^    if \(\$BundlePrebuilt\) \{\s*(\$tauriCli = [\s\S]*?)^    \} else \{([\s\S]*?)^    \}/m);
  assert.ok(branches, '签名打包必须区分复用 EXE 和完整构建');
  const [, bundle, build] = branches;
  assert.match(bundle, /\$tauriArguments = @\('bundle', .*'--config', \$release\.config\)/);
  assert.doesNotMatch(bundle, /\$profileArgs|--timings/);
  assert.match(build, /\$tauriArguments = @\('build', .*'--', '--timings'\) \+ \$profileArgs/);
});

test('验证与打包都检出设备协议，发布作业无需协议子模块', () => {
  for (const name of ['verify', 'checks', 'prebuild', 'package']) {
    const checkout = stepUsing(job(name), 'actions/checkout');
    assert.match(checkout, /submodules:\s*(?:true|recursive)\b/);
    assert.match(checkout, /persist-credentials: false\b/);
  }
  assert.doesNotMatch(stepUsing(job('publish'), 'actions/checkout'), /submodules:\s*(?:true|recursive)\b/);
});

test('签名验证恢复夹具原始字节，打包保留 Tauri 更新签名', () => {
  assertOrder(job('verify'), 'git restore --source=HEAD --worktree -- src-tauri/testdata/updater/fixture.bin', 'cargo test');
  assert.match(job('package'), /run: \.\/scripts\/workflow\/build-platform-package\.ps1/);
  assert.match(packager, /'--updater-artifacts', 'true'/);
  assert.match(packager, /\.plugins\.updater\.endpoints = @\(\)/);
  assertOrder(packager, 'stage-release.mjs', 'freeze_metadata.py');
  assert.match(packager, /finally\s*\{\s*Invoke-Checked 'node' @\('scripts\/workflow\/restore-manifests\.mjs'/);
});

test('所有签名安装包使用打包环境的默认 SSH 凭据', () => {
  const secret = 'MSKDSP_PACKAGED_DEFAULT_SSH_PASSWORD';
  for (const name of ['verify', 'checks', 'prebuild', 'publish']) {
    assert.equal(job(name).includes(secret), false);
  }
  assert.ok(job('package').includes('          ' + secret + ': ${{ secrets.' + secret + ' }}'));
  assert.match(packager, /\[string\]::IsNullOrWhiteSpace\(\$packagedSshPassword\)/);
  assertOrder(packager, '重新生成的 Tauri 配置与预构建产物不一致', '$tauriConfig.bundle.resources[');
  assertOrder(packager, 'Remove-Item Env:MSKDSP_PACKAGED_DEFAULT_SSH_PASSWORD', 'scripts/gitlab/release_policy.py');
  assertOrder(packager, 'Remove-Item -LiteralPath $temporarySshDefault', 'stage-release.mjs');
});

test('发布仅接受常规主干或标签运行，并行打包产物须先验证签名', () => {
  const packageJob = job('package');
  const publish = job('publish');
  assert.match(publish, /^    needs: \[package, verify_parallel_package\]$/m);
  assertJobGate(publish,
    "${{ !cancelled() && needs.package.result == 'success'",
    "&& (needs.package.outputs.prebuilt == 'true' && needs.verify_parallel_package.result == 'success'",
    "|| needs.package.outputs.prebuilt == 'false' && needs.verify_parallel_package.result == 'skipped')",
    "&& github.event_name != 'pull_request' && !inputs.parallel_package",
    "&& (github.event_name != 'workflow_dispatch' || inputs.parallel_rust_profile == 'default')",
    "&& (github.ref == 'refs/heads/main' || github.ref_type == 'tag') }}",
  );

  const name = packageJob.match(/^      artifact_name:\s*(.+)$/m)?.[1];
  const upload = stepUsing(packageJob, 'actions/upload-artifact', 'package/platform/');
  assert.ok(name, '缺少冻结安装包的产物名称');
  assert.match(name, /steps\.build\.outputs\.artifact_base_name/);
  assert.ok(upload.includes('name: ' + name), '发布作业必须接收实际上传的产物名称');
  assert.match(upload, /if-no-files-found: error\b/);

  const download = stepUsing(publish, 'actions/download-artifact');
  assert.match(download, /name:.*needs\.package\.outputs\.artifact_name\b/);
  assert.match(download, /path: package\/platform\//);
  assertOrder(publish, 'actions/download-artifact@', 'init_platform_proto.py');
  assertOrder(publish, 'init_platform_proto.py', 'platform_client.py');
  assert.match(publish, /^    timeout-minutes: 40$/m);
  assert.match(publish, /platform_client\.py --metadata package\/platform\/upload-metadata\.json --upload-timeout 300 --grpc-download-timeout 180$/m);
});

test('并行打包独立验证安装包的 SHA256 和更新签名', () => {
  const validation = job('verify_parallel_package');
  assert.match(validation, /^    needs: package$/m);
  assert.match(validation, /^    if: \$\{\{ !cancelled\(\) && needs\.package\.result == 'success' && needs\.package\.outputs\.prebuilt == 'true' \}\}$/m);
  assert.doesNotMatch(validation, /^    environment:|TAURI_SIGNING_PRIVATE_KEY|PLATFORM_UPLOAD_TOKEN/m);
  const download = stepUsing(validation, 'actions/download-artifact', 'package/platform/');
  assert.match(download, /^          name: \$\{\{ needs\.package\.outputs\.artifact_name \}\}$/m);
  assertOrder(validation, 'actions/download-artifact@', 'sudo apt-get install -y minisign');
  assert.match(validation, /hashlib\.file_digest\(contents, "sha256"\)\.hexdigest\(\) != metadata\["sha256"\]/);
  assert.match(validation, /signature != metadata\["signature"\]/);
  assert.match(validation, /Path\("src-tauri\/tauri\.conf\.json"\)/);
  assert.match(validation, /config\["plugins"\]\["updater"\]\["pubkey"\]/);
  assert.match(validation, /subprocess\.run\(\["minisign", "-Vm", str\(installer\), "-p", str\(key\), "-x", str\(sig\)\], check=True\)/);
});

test('平台发布按通道串行，新提交不能取消正在发布的作业', () => {
  const globalSettings = workflow.split(/^jobs:/m)[0];
  const publish = job('publish');
  assert.doesNotMatch(globalSettings, /^concurrency:/m);
  assert.match(publish, /^      group: upper-platform-.*github\.ref_type == 'tag' && 'stable' \|\| 'ci'/m);
  assert.match(publish, /^      cancel-in-progress: false$/m);
  assert.match(publish, /^      queue: max$/m);
  const pilotSuffix = "${{ inputs.parallel_package && '-parallel-package' || '' }}";
  const profileSuffix = "${{ inputs.parallel_rust_profile && inputs.parallel_rust_profile != 'default' && format('-{0}', inputs.parallel_rust_profile) || '' }}";
  for (const name of ['verify', 'checks', 'prebuild', 'package']) {
    const validation = job(name);
    const mode = ['verify', 'checks'].includes(name) ? "-${{ inputs.rust_test_mode || 'normal' }}" : '';
    const group = validation.match(/^      group: (.+)$/m)?.[1];
    assert.equal(group, 'upper-' + name + '-${{ github.ref }}' + mode + pilotSuffix + profileSuffix);
    assert.match(validation, /^      cancel-in-progress: true$/m);
  }
});

test('正式版在构建前检查远端标签和来源历史，验证作业输出已校验的渠道', () => {
  const verify = job('verify');
  const source = steps(verify).find((step) => /^        id: source$/m.test(step));
  assert.ok(source, '缺少发布来源步骤');
  assert.match(source, /^        if: github\.event_name != 'pull_request'$/m);
  assertOrder(source, 'release_policy.py', 'verify_stable_source.py');
  assert.match(source, /if \(\$env:GITHUB_REF_TYPE -eq 'tag'\) \{/);
  assert.match(source, /verify_stable_source\.py --repository origin --tag \$env:GITHUB_REF_NAME --sha \$env:GITHUB_SHA/);
  const channel = '$channel = ($releaseJson | ConvertFrom-Json).channel';
  assertOrder(source, '$releaseJson = python -B scripts/gitlab/release_policy.py', channel);
  assertOrder(source, channel, '"channel=$channel" >> $env:GITHUB_OUTPUT');
  assert.match(source, /if \(\$channel -notin @\('ci', 'stable'\)\) \{ throw /);
  assertOrder(verify, 'verify_stable_source.py', 'cargo test --release');
});

test('验证和打包报告 Rust 缓存命中并允许在线解析', () => {
  assert.doesNotMatch(workflow, /CARGO_NET_OFFLINE/);
  for (const name of ['verify', 'prebuild', 'package']) {
    const block = job(name);
    const cache = stepUsing(block, 'Swatinem/rust-cache');
    const id = cache.match(/^\s*id:\s*([\w-]+)$/m)?.[1];
    assert.ok(id, 'Rust 缓存需要步骤标识以报告命中状态');
    assert.match(cache, /cache-targets: 'true'/);
    assert.ok(block.includes('steps.' + id + '.outputs.cache-hit'), '需要报告 Rust 缓存命中状态');
  }
  const verifyCache = stepUsing(job('verify'), 'Swatinem/rust-cache');
  assert.ok(verifyCache.includes("save-if: ${{ github.event_name != 'workflow_dispatch' || (!inputs.parallel_package && inputs.rust_test_mode == 'normal' && inputs.parallel_rust_profile == 'default') }}"));
  const prebuildCache = stepUsing(job('prebuild'), 'Swatinem/rust-cache');
  assert.ok(prebuildCache.includes('shared-key: upper-${{ env.RUST_TARGET }}-package'));
  assert.match(prebuildCache, /^          save-if: \$\{\{ github\.event_name == 'push' \}\}$/m);
  const packageCache = stepUsing(job('package'), 'Swatinem/rust-cache');
  assert.match(packageCache, /^        if: needs\.prebuild\.result != 'success'$/m);
  assert.match(packageCache, /^          save-if: 'false'$/m);
});

test('验证和打包分别上传 Cargo 编译计时，报告缺失时保留原作业结果', () => {
  assert.match(packager, /\$release\.config, '--', '--timings'\)/);
  for (const name of ['verify', 'prebuild', 'package']) {
    const upload = stepUsing(job(name), 'actions/upload-artifact', 'src-tauri/target/cargo-timings/cargo-timing.html');
    assert.ok(upload.includes('name: upper-' + name + '-cargo-timings-${{ github.run_id }}-${{ github.run_attempt }}'));
    assert.match(upload, name === 'package' ? /^        if: always\(\) && needs\.prebuild\.result != 'success'$/m : /^        if: always\(\)$/m);
    assert.match(upload, /^          if-no-files-found: ignore$/m);
  }
});

test('发布工作流使用 PowerShell 7，支持中文脚本与原生命令退出码', () => {
  for (const name of ['verify', 'checks', 'prebuild', 'package', 'publish']) {
    assert.match(job(name), /^    defaults:\n      run:\n        shell: pwsh$/m);
  }
  assert.doesNotMatch(workflow, /^\s*shell:\s*powershell\b/m);
});

test('已退役的 R2、Beta 和 GitLab 发布入口保持关闭', () => {
  assert.doesNotMatch(workflow, /Publish-R2StaticUpdater|R2_ACCESS_KEY|STATIC_UPDATE_BASE_URL/);
  for (const file of [
    '.gitlab-ci.yml',
    '.github/workflows/beta.yml',
    '.github/workflows/release.yml',
    '.github/workflows/sync-static-updater.yml',
  ]) {
    assert.equal(exists(file), false, '退役入口仍存在 ' + file);
  }
});
