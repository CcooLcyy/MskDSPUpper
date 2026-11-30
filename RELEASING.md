# 上位机发布约定

GitHub Actions 负责验证和 Windows NSIS 签名打包，MskDSPPlatform 提供 `ci`、`stable` 和客户端 gRPC 更新。

| 来源 | 验证及交付 |
| --- | --- |
| PR | 前端、完整 Rust 和发布工具检查 |
| 上游任意分支推送 | 完整验证、签名打包，尝试发布平台 `ci` |
| 上游受保护的 `vX.Y.Z` 标签推送 | 对标签提交完整验证、签名打包，发布平台 `stable` |
| 手动运行 | 完整验证，常规模式可生成签名安装包供下载 |

每次发布前校验安装包的 SHA256 和 Tauri 更新签名。发布客户端同时核对安装包来源仓库、引用、提交和 Actions 运行编号。各通道分别排队，发布开始后继续执行。`ci` 在上传前及发布前检查对应分支的远端 HEAD，旧构建保留 Actions 产物。

正式标签可指向任意分支的提交，并且必须与源码中的 `package.json`、`package-lock.json`、`Cargo.toml`、`Cargo.lock` 和 Tauri 配置的基础版本一致。正式标签当前解析出的远端提交必须等于 Actions 运行的提交，轻量标签和附注标签均适用。

## GitHub Actions 配置

- 仓库启用正式标签的 `v*` 规则集，保护正式标签免遭更新与删除。
- `upper-signing` 用于签名打包。通过 `TAURI_SIGNING_PRIVATE_KEY` 提供与上位机更新公钥配套的私钥。加密私钥同时需要 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。
- `upper-ci` 提供 `PLATFORM_UPLOAD_TOKEN` 和 `PLATFORM_GRPC_ENDPOINT`，供 `ci` 和 `stable` 发布使用。TLS 可选 `PLATFORM_GRPC_CA_FILE`。明文连接需要启用 `PLATFORM_GRPC_PLAINTEXT`，指定明文公网入口时同时设置 `PLATFORM_GRPC_PUBLIC_PLAINTEXT_ENDPOINT`。
- 设置 `PLATFORM_PUBLIC_BASE_URL` 时通过公开 HTTP 清单和下载地址校验已发布的安装包。默认从平台 gRPC 目录回读。`UPPER_PUBLISH_RUNNER` 可通过仓库变量指定 JSON runner 标签列表，默认使用 `ubuntu-latest`。

原 GitHub Beta、独立 Stable、R2 回填和 GitLab 发布入口已退役。历史 GitLab 配置保留在 `tests/gitlab/fixtures/gitlab-ci.yml` 供回归使用。
