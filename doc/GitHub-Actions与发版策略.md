# GitHub Actions 与发版策略

GitHub Actions 使用 `ci.yml` 验证和签名打包，再将冻结产物发布到 MskDSPPlatform。详细通道规则见 [上位机发布约定](../RELEASING.md)。

- 验证和签名打包在 GitHub 托管 Windows Runner 上执行。两个公开协议库均按源码记录的提交获取。
- 主干预编译成功后，签名作业只在 Runner 临时目录安装 Tauri CLI 和 Windows x64 后端。两个包的版本、下载地址和 SHA512 完整性值均取自本次检出的 `package-lock.json`，安装时禁用生命周期脚本。缺少锁定信息、版本不匹配或校验失败时停止打包。预编译产物不提供 npm 依赖。没有预编译 EXE 时仍完整安装前端依赖并构建。
- 平台发布使用独立作业，下载同一次运行的冻结产物。上传及发布前检查远端来源，完成后核对公开目录中的签名及来源，并回读安装包校验大小和 SHA256。
- 发布作业限时 40 分钟。单次 gRPC 流式上传（`UploadPackage`）限时 300 秒，查询进度、确认入库（`CompleteUpload`）和发布等普通调用仍为 60 秒。遇到暂时性错误时，客户端先查询平台已接收的字节数，再从该位置续传。上传与入库合计最多尝试 4 轮，已确认入库的包不会重复上传。日志区分上传和入库失败，并记录尝试次数和接收进度。
- 发布后通过 gRPC 回读时，单次下载限时 180 秒。遇到 `DEADLINE_EXCEEDED` 或 `UNAVAILABLE` 时，按已接收的字节数续传同一安装包，最多重试两次，依次等待 1 秒、2 秒。续传不会重复发布。分块不连续、缺少结束标记、大小或 SHA256 不符均判为失败。
- `release/X.Y` 只保留 Actions 产物。正式标签从已迁移工作流的 main 或匹配版本维护分支创建。手动重跑可使用 `gh workflow run ci.yml --ref <分支或标签>`。重跑历史正式标签会发布该版本，仅在需要回退时使用。
- 旧的 R2 发布和回填工作流已退役。上位机通过平台 gRPC 查询和下载更新。

## Rust 编译策略

| 来源 | Rust 测试和 EXE 的编译参数 |
| --- | --- |
| PR | 仅验证，应用包使用 `opt-level=0` |
| `main` 推送、常规手动运行、受保护的 `release/X.Y` | 测试和 EXE 均使用 `opt-level=0`，包括主干预编译和串行打包 |
| 正式标签的推送或手动运行 | 测试和 EXE 均沿用原生 Release 优化，拒绝降低优化等级的试跑参数 |

工作流从发布来源校验结果取得通道。仅对 `mskdsp-upper` 传入本次 Cargo 命令的包级配置，不改动依赖或源码清单。CI 版适合功能验证，评估运行性能请用原生 Release 对照包。签名作业直接封装本次预编译产物时不再运行 Rust 编译。

### 手动对照

在同一条 `main` 提交上手动运行 `ci.yml`，选择 `rust_test_mode=normal` 并勾选 `parallel_package`。每次只改变 `parallel_rust_profile`，选择 `default` 作基准，另两组为 `opt-level-1` 和 `opt-level-0`。三组均保留完整测试、签名打包和独立验签，产物仅保存在 Actions。未勾选 `parallel_package` 的常规主干手动运行可能发布到平台。

勾选并行打包时，`default` 保留原生 Release 优化，`opt-level-0` 对应日常 CI 参数。对比两个作业分别上传的 Cargo 计时报告、缓存命中、测试结果、EXE 和安装包字节数。两项编译并行执行，比较总耗时应取运行开始到独立验签完成的时间。原有 `rust_test_mode=baseline` 和 `opt-level-1` 仍只用于验证。

## NSIS 压缩对照

手动运行 `main` 的 `ci.yml`，选择 `rust_test_mode=normal`、`parallel_rust_profile=opt-level-0`，同时勾选 `parallel_package` 和 `compare_nsis`。工作流保留所有检查，禁止发布。常规 CI 和正式版继续使用原有压缩配置。

签名作业先构建常规包预热，再在同一台机器上依次使用 LZMA、ZLIB、ZLIB、LZMA。每次重新复制本次预编译的 EXE 并核对 SHA256。查看日志中的 `bundle_ms` 和 `bytes`，分别比较含签名的 Tauri 打包耗时和安装包大小。对照包独立保存一天，逐个核验大小、SHA256 和更新签名。

四次打包都在一次实验内执行，实验总时长不能代表切换算法后的日常 CI 耗时。估算发布耗时时，还要考虑包体变化对上传和回读的影响。

## GitHub 仓库配置

1. 为 `main`、`release/*` 和正式 `v*` 标签配置规则集，限制受信任的写入者。维护分支与标签需要受保护引用。
2. 创建 `upper-signing` 环境，仅允许受信任的 main、维护分支及正式标签。配置与已安装客户端公钥匹配的 `TAURI_SIGNING_PRIVATE_KEY`，私钥有密码时配置 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。
3. 创建 `upper-ci` 和 `upper-stable` 发布环境，分别限制为 main 和正式标签，配置 `PLATFORM_UPLOAD_TOKEN` 及下表变量。将部署限制和凭据配置一并完成。
4. 发布 Runner 需要访问 GitHub、平台 gRPC 和公开下载地址。默认使用 `ubuntu-latest`。若上传入口只在内网可达，将仓库变量 `UPPER_PUBLISH_RUNNER` 设为内网发布 Runner 的标签 JSON 数组，例如 `["self-hosted","linux","upper-publish"]`，该 Runner 需具备 PowerShell 7。

| 变量 | 用途 |
| --- | --- |
| `PLATFORM_GRPC_ENDPOINT` | 平台上传地址，格式为 `host:port` |
| `PLATFORM_PUBLIC_BASE_URL` | 可选的平台 HTTP(S) 根地址。配置后核对公开清单和 HTTP 下载包，留空则用同一个 gRPC 入口回读安装包 |
| `PLATFORM_GRPC_PLAINTEXT` | 使用明文入口时设为 `1`，默认 TLS |
| `PLATFORM_GRPC_PUBLIC_PLAINTEXT_ENDPOINT` | 公网明文例外，必须与上传地址的数字 IP 和端口完全一致 |
| `PLATFORM_GRPC_CA_FILE` | 使用私有 CA 时设置为发布 Runner 上的 CA 文件路径 |

首次切换应先验证 main 的 CI 通道及客户端更新，再发正式标签。验收以同一次 Actions 运行的签名安装包、平台记录和下载摘要为准。
