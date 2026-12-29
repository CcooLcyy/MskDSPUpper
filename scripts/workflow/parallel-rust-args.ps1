# 仅向 Cargo 传入本次编译的额外参数。常规流程及原有的只验证模式仍由工作流控制。
$profileName = $env:PARALLEL_RUST_PROFILE
if (-not $profileName -or $profileName -ceq 'default') {
    return
}

if ($env:GITHUB_EVENT_NAME -cne 'workflow_dispatch' -or $env:GITHUB_REF -cne 'refs/heads/main' -or
    $env:PARALLEL_PACKAGE -ne 'true' -or $env:RUST_TEST_MODE -cne 'normal') {
    throw 'Rust 编译对照仅限 main 手动并行打包，需勾选 parallel_package 并选择 normal 测试模式'
}

$level = switch -CaseSensitive ($profileName) {
    'opt-level-0' { 0 }
    'opt-level-1' { 1 }
    default { throw '未知的上位机 Rust 编译对照参数' }
}
# 只覆盖本项目，依赖沿用默认 Release 优化等级和缓存。
'--config'
"profile.release.package.mskdsp-upper.opt-level=$level"
