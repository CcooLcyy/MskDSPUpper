use std::env;
use std::fs;
use std::path::PathBuf;

fn main() {
    // 图标变更必须重新编译 Windows 资源，避免增量构建或 CI 缓存沿用旧图标。
    println!("cargo:rerun-if-changed=icons/icon.ico");
    println!("cargo:rerun-if-changed=icons/icon.png");
    // 主程序与 Rust 测试由 linker 统一生成相同清单，资源库仅保留图标与版本，避免重复清单资源。
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .windows_attributes(tauri_build::WindowsAttributes::new_without_app_manifest()),
    )
    .expect("生成上位机构建资源失败");
    // Rust 单元测试也链接原生对话框，声明相同的 Common Controls v6 依赖，避免测试进程入口缺失。
    #[cfg(windows)]
    {
        println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg=/MANIFESTUAC:NO");
        println!("cargo:rustc-link-arg=/MANIFESTDEPENDENCY:type='win32' name='Microsoft.Windows.Common-Controls' version='6.0.0.0' processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'");
    }

    // Proto files are provided by the repository-local submodule at ../proto.
    let manifest_dir =
        PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR is not set"));
    // protoc 的 Windows 路径参数不能可靠处理非 ASCII 仓库路径，使用构建目录相对路径。
    let proto_dir = PathBuf::from("../proto");
    let proto_out_dir = manifest_dir.join("src").join("proto_gen");

    let marker = proto_dir.join("ModuleManager.proto");
    if !marker.is_file() {
        panic!(
            "Proto directory is missing at {}. Run `git submodule update --init --recursive` from the repository root first.",
            proto_dir.display()
        );
    }

    let protos = [
        proto_dir.join("ModuleManager.proto"),
        proto_dir.join("Alarm.proto"),
        proto_dir.join("DataCenter.proto"),
        proto_dir.join("IEC104.proto"),
        proto_dir.join("ModbusRTU.proto"),
        proto_dir.join("ModbusTCP.proto"),
        proto_dir.join("DLT645.proto"),
        proto_dir.join("AGC.proto"),
        proto_dir.join("AVC.proto"),
        proto_dir.join("Calc.proto"),
        proto_dir.join("CellularDialer.proto"),
        proto_dir.join("ConfigPusher.proto"),
        proto_dir.join("IEC61850.proto"),
        proto_dir.join("ExportConfig.proto"),
        proto_dir.join("MQTTManager.proto"),
        proto_dir.join("ControlOrchestrator.proto"),
    ];

    for proto in &protos {
        println!("cargo:rerun-if-changed={}", proto.display());
    }

    fs::create_dir_all(&proto_out_dir).expect("Failed to create proto output directory");

    tonic_build::configure()
        .build_server(false)
        .build_client(true)
        .out_dir(&proto_out_dir)
        .compile_protos(&protos, &[&proto_dir])
        .expect("Failed to compile protobuf files");

    // 随机 localhost 管理器行为测试使用独立生成的服务端，不改变生产设备协议客户端。
    tonic_build::configure()
        .build_server(true)
        .build_client(false)
        .compile_protos(
            &[proto_dir.join("ModuleManager.proto")],
            &[proto_dir.clone()],
        )
        .expect("生成管理器测试服务端协议失败");

    // 读取行为测试按需实现服务方法，其余方法由测试桩返回 UNIMPLEMENTED。
    tonic_build::configure()
        .build_server(true)
        .build_client(false)
        .generate_default_stubs(true)
        .compile_protos(
            &[
                proto_dir.join("DataCenter.proto"),
                proto_dir.join("IEC104.proto"),
                proto_dir.join("ModbusRTU.proto"),
                proto_dir.join("AGC.proto"),
                proto_dir.join("CellularDialer.proto"),
            ],
            &[&proto_dir],
        )
        .expect("生成增量读取测试服务端协议失败");

    // 平台软件协议独立生成到 OUT_DIR，不与设备协议命名或输出目录混用。
    let platform_root = PathBuf::from("../proto-platform");
    let platform_protocol = platform_root.join("platform/v1/software.proto");
    let templates_protocol = platform_root.join("platform/v1/templates.proto");
    println!("cargo:rerun-if-changed={}", platform_protocol.display());
    println!("cargo:rerun-if-changed={}", templates_protocol.display());
    tonic_build::configure()
        .build_server(true)
        .build_client(true)
        .compile_protos(&[platform_protocol, templates_protocol], &[platform_root])
        .expect("生成平台软件仓库协议失败");

    let agent_root = PathBuf::from("proto-platform-agent");
    let agent_protocol = agent_root.join("platform/v1/agent.proto");
    let remote_protocol = agent_root.join("platform/v1/remote.proto");
    let backup_protocol = agent_root.join("platform/v1/backup.proto");
    let vertical_protocol = agent_root.join("platform/v1/vertical_credentials.proto");
    println!("cargo:rerun-if-changed={}", agent_protocol.display());
    println!("cargo:rerun-if-changed={}", remote_protocol.display());
    println!("cargo:rerun-if-changed={}", backup_protocol.display());
    println!("cargo:rerun-if-changed={}", vertical_protocol.display());
    tonic_build::configure()
        .build_server(true)
        .build_client(true)
        .compile_protos(&[agent_protocol, remote_protocol, backup_protocol, vertical_protocol], &[agent_root])
        .expect("生成平台账号与连接协议失败");

    // 本机维护口协议只在上下位机间使用，不修改平台账号、设备及备份服务。
    let local_root = PathBuf::from("proto-local");
    let maintenance = local_root.join("VerticalMaintenance.proto");
    println!("cargo:rerun-if-changed={}", maintenance.display());
    tonic_build::configure()
        .build_server(true)
        .build_client(true)
        .compile_protos(&[maintenance], &[local_root])
        .expect("生成纵密维护保护协议失败");
}
