param(
    [Parameter(Mandatory)]
    [ValidateSet('ci', 'stable')]
    [string]$Channel
)

# 通道由发布来源校验给出。禁止让正式标签误用日常 CI 的编译参数。
$isTag = $env:GITHUB_REF_TYPE -eq 'tag' -or $env:GITHUB_REF -clike 'refs/tags/*'
if ($isTag -ne ($Channel -eq 'stable')) {
    throw 'Rust 编译通道与正式标签不匹配'
}

$profileName = $env:PARALLEL_RUST_PROFILE
if ($profileName -and $profileName -cne 'default') {
    if ($Channel -ne 'ci' -or $env:GITHUB_EVENT_NAME -cne 'workflow_dispatch' -or
        $env:GITHUB_REF -cne 'refs/heads/main' -or $env:PARALLEL_PACKAGE -ne 'true' -or
        $env:RUST_TEST_MODE -cne 'normal') {
        throw 'Rust 编译对照仅限 main 手动并行打包，需勾选 parallel_package 并选择 normal 测试模式'
    }
    $level = switch -CaseSensitive ($profileName) {
        'opt-level-0' { 0 }
        'opt-level-1' { 1 }
        default { throw '未知的上位机 Rust 编译对照参数' }
    }
} elseif ($env:RUST_TEST_MODE -eq 'opt-level-1') {
    if ($Channel -ne 'ci' -or $env:GITHUB_EVENT_NAME -ne 'workflow_dispatch') {
        throw '仅允许手动验证 CI 分支时降低 Rust 测试优化等级'
    }
    $level = 1
} elseif ($Channel -eq 'stable' -or $env:RUST_TEST_MODE -eq 'baseline' -or $env:PARALLEL_PACKAGE -eq 'true') {
    # Stable 及手动对照基准都沿用 Cargo 原生 Release 优化。
    return
} else {
    $level = 0
}

# 只覆盖本项目，依赖沿用默认 Release 优化等级和缓存。
'--config'
"profile.release.package.mskdsp-upper.opt-level=$level"
