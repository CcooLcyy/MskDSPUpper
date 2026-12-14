use super::*;
use std::io::Write;

fn header(lengths: &str) -> Vec<u8> {
    format!("#!/usr/bin/env bash\n# MSKDSP_DELTA_V1={lengths}\n__ARCHIVE_BELOW__\n").into_bytes()
}

fn file(data: &[u8]) -> fs::File {
    let mut tmp = tempfile::tempfile().unwrap();
    tmp.write_all(data).unwrap();
    fs::File::from_std(tmp)
}

fn digest(data: &[u8]) -> String {
    bytes_to_hex(&Sha256::digest(data))
}

// 旧包、尾随字节、重复索引、异常长度及超大头只能走全量。
#[test]
fn requires_exact_coverage_and_a_single_bounded_index() {
    let good = header("10,25");
    let total = good.len() as u64 + 35;
    let parsed = parse_index(&good, total).unwrap();
    assert_eq!(parsed.header as usize, good.len());
    assert_eq!(parsed.lengths, [10, 25]);
    assert!(parse_index(&good, total + 1).is_none());
    assert!(parse_index(b"#!/bin/bash\n__ARCHIVE_BELOW__\n", 100).is_none());
    for bad in ["", "35,0", "35,", "-35", "035", " 35", "+35", "35\n# MSKDSP_DELTA_V1=35"] {
        let data = header(bad);
        assert!(parse_index(&data, data.len() as u64 + 35).is_none());
    }
    let oversized = header("16777217");
    assert!(parse_index(&oversized, oversized.len() as u64 + 16777217).is_none());
    let big = header(&vec!["1"; 4097].join(","));
    assert!(parse_index(&big, big.len() as u64 + 4097).is_none());
    let mut over = vec![b'\n'; 65536];
    over.extend(&good);
    assert!(parse_index(&over, over.len() as u64 + 35).is_none());
}

async fn collect(file: &mut fs::File, plan: &Plan, step: usize) -> Vec<u8> {
    let mut stream = plan.stream(file).await.unwrap();
    let mut result = Vec::new();
    let mut buffer = vec![0; step];
    loop {
        let n = stream.read(&mut buffer).await.unwrap();
        if n == 0 {
            break;
        }
        result.extend_from_slice(&buffer[..n]);
    }
    assert_eq!(result.len() as u64, plan.bytes);
    result
}

// 同一基础版本的 CI 和 Stable 基线均可跨位置复用，重复块只传引用。
#[tokio::test]
async fn matches_bytes_across_names_and_preserves_wire_order() {
    let head = header("262144,5,262144,3");
    let same = vec![0x58; 262144];
    let data = [&head[..], &same, b"hello", &same, b"end"].concat();
    for name in ["mskdsp-0.5.0-ci-p236-linux-arm64", "mskdsp-0.5.0-linux-arm64", "mskdsp-0.5.0-linux-arm64.run"] {
        let reply = serde_json::json!({
            "name": name, "chunks": [[3, digest(b"end")], [same.len(), digest(&same)]]
        });
        let mut source = file(&data);
        let index = parse_index(&head, data.len() as u64).unwrap();
        let plan = from_probe(&mut source, index, data.len() as u64, "linux-arm64", &reply.to_string()).await.unwrap();
        assert_eq!(plan.mode(), "delta");
        let mut expected = (head.len() as u32).to_be_bytes().to_vec();
        expected.extend(&head);
        expected.extend(0x80000001u32.to_be_bytes());
        expected.extend(5u32.to_be_bytes());
        expected.extend(b"hello");
        expected.extend(0x80000001u32.to_be_bytes());
        expected.extend(0x80000000u32.to_be_bytes());
        for step in [7, 64 * 1024] {
            assert_eq!(collect(&mut source, &plan, step).await, expected);
        }
        // 明确重建失败仅回退一次，网络故障、空间不足等不能误判成重建失败。
        assert!(!plan.should_retry_full(Some(1)));
        assert!(!plan.should_retry_full(None));
        assert!(plan.should_retry_full(Some(42)));
        let full = Plan::full(data.len() as u64, "重建失败");
        assert!(!full.should_retry_full(Some(42)));
        assert_eq!(collect(&mut source, &full, 65536).await, data);
    }
}

// 探测结果不可信、基线缺失、架构不符或无可复用内容均退回原始上传流。
#[tokio::test]
async fn treats_unusable_baselines_as_full_transfer() {
    let head = header("65536");
    let data = [&head[..], &vec![3; 65536]].concat();
    let total = data.len() as u64;
    let mut source = file(&data);
    let reply = |name: &str, hash: String| {
        serde_json::json!({"name": name, "chunks": [[65536, hash]]}).to_string()
    };
    let correct = digest(&data[head.len()..]);
    let small_saving = reply("mskdsp-1.0-linux-x64", correct.clone());
    let plan = from_probe(
        &mut source, parse_index(&head, total).unwrap(), total, "linux-x64", &small_saving,
    ).await.unwrap();
    assert!(!plan.saves_bytes(total, 65536));
    assert!(plan.saves_bytes(total, 1024));
    for input in [
        "null".to_string(),
        "broken".to_string(),
        reply("../mskdsp-1.0-linux-x64", correct.clone()),
        reply("mskdsp-1.0-linux-arm64", correct),
        reply("mskdsp-1.0-linux-x64", digest(&[2])),
        reply("mskdsp-1.0-linux-x64", "x".repeat(64)),
    ] {
        let plan = from_probe(&mut source, parse_index(&head, total).unwrap(), total, "linux-x64", &input).await.unwrap();
        assert_eq!(plan.mode(), "full");
        assert_eq!(collect(&mut source, &plan, 8192).await, data);
    }
}

// 跨语言契约使用真实 gzip 和随程序嵌入的助手，验证传输指令可还原逐字节相同的完整包。
#[tokio::test]
async fn python_helper_rebuilds_the_rust_stream() {
    use std::process::{Command, Stdio};

    let make_package = |first: u8| {
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::none());
        encoder.write_all(&[first]).unwrap();
        encoder.write_all(&vec![7; 512 * 1024]).unwrap();
        let gzip = encoder.finish().unwrap();
        let mut data = header(&format!("256,{},256", gzip.len() - 512));
        let raw = data.len();
        data.extend(gzip);
        (data, raw)
    };
    let (old, start) = make_package(1);
    let (new, end) = make_package(2);
    let chunks = [&old[start..start + 256], &old[start + 256..old.len() - 256], &old[old.len() - 256..]]
        .iter().map(|data| (data.len(), digest(data))).collect::<Vec<_>>();
    let reply = serde_json::json!({
        "name": "mskdsp-0.5.0-ci-p241-linux-arm64", "chunks": chunks
    });
    let mut source = file(&new);
    let total = new.len() as u64;
    let plan = from_probe(
        &mut source, parse_index(&new[..end], total).unwrap(), total, "linux-arm64",
        &reply.to_string(),
    ).await.unwrap();
    assert_eq!(plan.mode(), "delta");
    let wire = collect(&mut source, &plan, 128).await;
    assert!(wire.len() < 1024);
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().join("base");
    let target = dir.path().join("target");
    std::fs::write(&base, &old).unwrap();
    let mut child = Command::new(if cfg!(windows) { "python" } else { "python3" })
        .args(["-I", "-B", "-c", r#"
import os, runpy, sys
helper = runpy.run_path(sys.argv[1])
with open(sys.argv[2], "rb") as source, open(sys.argv[3], "wb") as output:
    index = helper["read_index"](source, os.fstat(source.fileno()).st_size)
    helper["rebuild"](source, index, sys.stdin.buffer, output, int(sys.argv[4]), sys.argv[5])
"#])
        .arg(concat!(env!("CARGO_MANIFEST_DIR"), "/src/commands/lower_update_delta.py"))
        .arg(base).arg(&target).arg(total.to_string()).arg(digest(&new))
        .stdin(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
    child.stdin.take().unwrap().write_all(&wire).unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    assert_eq!(digest(&std::fs::read(target).unwrap()), digest(&new));
}
