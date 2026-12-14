//! 只改变 SSH 输入流，重建后仍由既有安装流程校验完整发布包。
use super::{
    build_user_upload_command, bytes_to_hex, execute_user_ssh_command, is_safe_file_name, is_sha256,
    shell_quote, LowerUpdateUploadRequestDto, LowerUpdateUploadTarget, LOWER_UPDATE_PRECHECK_TIMEOUT,
};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    io::{self, SeekFrom, Write},
};
use tokio::{
    fs,
    io::{AsyncReadExt, AsyncSeekExt, BufReader},
};

const MAX_HEADER: usize = 65536;
const MAX_COUNT: usize = 4096;
const MAX_CHUNK: u32 = 16 * 1024 * 1024;
const COPY: u32 = 1 << 31;
const MARKER: &str = "# MSKDSP_DELTA_V1=";
const HELPER: &[u8] = include_bytes!("lower_update_delta.py");

struct Index {
    header: u32,
    lengths: Vec<u32>,
}

fn parse_index(prefix: &[u8], total: u64) -> Option<Index> {
    if !prefix.starts_with(b"#!/usr/bin/env bash\n") {
        return None;
    }
    let mut index = None;
    let mut offset = 0;
    for line in prefix.split_inclusive(|b| *b == b'\n') {
        offset += line.len();
        if offset > MAX_HEADER {
            return None;
        }
        if line == b"__ARCHIVE_BELOW__\n" {
            let lengths: Vec<u32> = index?;
            let covered = offset as u64 + lengths.iter().map(|n| u64::from(*n)).sum::<u64>();
            return (covered == total).then_some(Index { header: offset as u32, lengths });
        }
        if let Some(raw) = line.strip_prefix(MARKER.as_bytes()) {
            if index.is_some() {
                return None;
            }
            let mut lengths = Vec::new();
            for value in std::str::from_utf8(raw.strip_suffix(b"\n")?).ok()?.split(',') {
                if lengths.len() == MAX_COUNT || value.starts_with('0')
                    || !value.bytes().all(|b| b.is_ascii_digit())
                {
                    return None;
                }
                let n = value.parse::<u32>().ok()?;
                if n == 0 || n > MAX_CHUNK {
                    return None;
                }
                lengths.push(n);
            }
            index = Some(lengths);
        }
    }
    None
}

#[derive(Deserialize)]
struct Baseline {
    name: String,
    chunks: Vec<(u32, String)>,
}

fn parse_baseline(reply: &str, platform: &str) -> Option<Baseline> {
    if reply.len() > 384 * 1024 {
        return None;
    }
    let base: Baseline = serde_json::from_str(reply).ok()?;
    let stem = base.name.strip_suffix(".run").unwrap_or(&base.name);
    if !stem.starts_with("mskdsp-") || !stem.ends_with(&format!("-{platform}"))
        || base.name.len() > 255 || !is_safe_file_name(&base.name)
        || !base.name.bytes().all(|b| b.is_ascii_alphanumeric() || b"-._".contains(&b))
        || base.chunks.is_empty() || base.chunks.len() > MAX_COUNT
        || base.chunks.iter().any(|(size, hash)| {
            *size == 0 || *size > MAX_CHUNK || !is_sha256(hash)
        })
    {
        return None;
    }
    Some(base)
}

struct Delta {
    base: String,
    // 指令字以及该指令对应的目标文件区间长度。
    steps: Vec<(u32, u32)>,
}

pub(super) struct Plan {
    pub bytes: u64,
    pub reason: &'static str,
    delta: Option<Delta>,
}

impl Plan {
    pub fn full(bytes: u64, reason: &'static str) -> Self {
        Self { bytes, reason, delta: None }
    }

    pub fn mode(&self) -> &'static str {
        if self.delta.is_some() { "delta" } else { "full" }
    }

    pub fn should_retry_full(&self, exit_code: Option<u32>) -> bool {
        self.delta.is_some() && exit_code == Some(42)
    }

    fn saves_bytes(&self, total: u64, overhead: usize) -> bool {
        self.bytes.saturating_add(overhead as u64) < total
    }

    pub fn command(&self, dir: &str, request: &LowerUpdateUploadRequestDto, total: u64) -> String {
        let Some(delta) = &self.delta else {
            return build_user_upload_command(dir, &request.package_name);
        };
        helper_command(&[
            "apply", dir, &request.platform, &delta.base, &request.package_name,
            &total.to_string(), &request.package_sha256.to_ascii_lowercase(),
        ])
    }

    pub async fn stream<'a>(&'a self, file: &'a mut fs::File) -> io::Result<UploadStream<'a>> {
        file.rewind().await?;
        Ok(UploadStream {
            file,
            steps: self.delta.as_ref().map(|delta| delta.steps.iter()),
            remaining: 0,
            skip: 0,
        })
    }
}

/// 保持同一个已打开的目标文件，不生成补丁文件，也不把整个安装包载入内存。
pub(super) struct UploadStream<'a> {
    file: &'a mut fs::File,
    steps: Option<std::slice::Iter<'a, (u32, u32)>>,
    remaining: usize,
    skip: i64,
}

impl UploadStream<'_> {
    pub async fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let Some(steps) = &mut self.steps else {
            return self.file.read(buffer).await;
        };
        let mut used = 0;
        while used < buffer.len() {
            if self.remaining == 0 {
                if buffer.len() - used < 4 {
                    break;
                }
                let Some(&(word, size)) = steps.next() else { break };
                buffer[used..used + 4].copy_from_slice(&word.to_be_bytes());
                used += 4;
                if word & COPY != 0 {
                    self.skip += i64::from(size);
                    continue;
                }
                if self.skip > 0 {
                    self.file.seek(SeekFrom::Current(self.skip)).await?;
                    self.skip = 0;
                }
                self.remaining = size as usize;
            }
            let n = self.remaining.min(buffer.len() - used);
            self.file.read_exact(&mut buffer[used..used + n]).await?;
            self.remaining -= n;
            used += n;
        }
        Ok(used)
    }
}

// 仅通过普通用户 SSH 在内存运行助手。压缩后使用 ASCII，兼容 Windows OpenSSH。
fn helper_command(args: &[&str]) -> String {
    let mut encoder = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
    let code = match encoder.write_all(HELPER).and_then(|_| encoder.finish()) {
        Ok(data) => format!("import zlib;exec(zlib.decompress(bytes.fromhex('{}')))", bytes_to_hex(&data)),
        Err(_) => return "exit 42".into(),
    };
    let arguments = args.iter().map(|arg| shell_quote(arg)).collect::<Vec<_>>().join(" ");
    format!("exec python3 -I -B -c {} {}", shell_quote(&code), arguments)
}

async fn from_probe(
    file: &mut fs::File,
    index: Index,
    total: u64,
    platform: &str,
    reply: &str,
) -> io::Result<Plan> {
    let Some(baseline) = parse_baseline(reply, platform) else {
        return Ok(Plan::full(total, "设备没有可用的同架构增量安装包"));
    };
    let mut by_hash = HashMap::new();
    for (i, pair) in baseline.chunks.into_iter().enumerate() {
        by_hash.insert(pair, i as u32);
    }
    file.seek(SeekFrom::Start(u64::from(index.header))).await?;
    let mut input = BufReader::with_capacity(128 * 1024, file);
    let mut buf = vec![0; 128 * 1024];
    let mut steps = vec![(index.header, index.header)];
    let mut bytes = u64::from(index.header) + 4;
    for size in index.lengths {
        let mut remaining = size as usize;
        let mut hash = Sha256::new();
        while remaining > 0 {
            let n = remaining.min(buf.len());
            input.read_exact(&mut buf[..n]).await?;
            hash.update(&buf[..n]);
            remaining -= n;
        }
        let key = (size, bytes_to_hex(&hash.finalize()));
        let word = match by_hash.get(&key) {
            Some(&position) => COPY | position,
            None => {
                bytes += u64::from(size);
                size
            }
        };
        steps.push((word, size));
        bytes += 4;
    }
    if bytes >= total {
        return Ok(Plan::full(total, "可复用数据不足以抵消增量传输开销"));
    }
    Ok(Plan {
        bytes,
        reason: "复用设备安装包中内容相同的压缩块",
        delta: Some(Delta { base: baseline.name, steps }),
    })
}

pub(super) async fn select(
    file: &mut fs::File,
    total: u64,
    dir: &str,
    target: &LowerUpdateUploadTarget,
    request: &LowerUpdateUploadRequestDto,
) -> Result<Plan, String> {
    let stem = request.package_name.strip_suffix(".run").unwrap_or(&request.package_name);
    if !stem.starts_with("mskdsp-") || !stem.ends_with(&format!("-{}", request.platform)) {
        return Ok(Plan::full(total, "目标安装包名称没有标准架构标识"));
    }
    let mut prefix = vec![0; total.min(MAX_HEADER as u64) as usize];
    file.read_exact(&mut prefix).await.map_err(|e| format!("读取安装包分块索引失败: {e}"))?;
    let Some(index) = parse_index(&prefix, total) else {
        return Ok(Plan::full(total, "目标安装包没有可用的增量索引"));
    };
    let command = helper_command(&["probe", dir, &request.platform]);
    let output = tokio::time::timeout(
        LOWER_UPDATE_PRECHECK_TIMEOUT,
        execute_user_ssh_command(target, &request.auth, &command),
    ).await.map_err(|_| "查询下位机增量安装包超时".to_string())??;
    match output.exit_code {
        Some(0) => {
            let plan = from_probe(file, index, total, &request.platform, &output.stdout)
                .await.map_err(|e| format!("计算更新包分块摘要失败: {e}"))?;
            // SSH 助手随两个命令分别下发，连同探测响应计入收益，避免为小块增加流量。
            if plan.delta.is_some() {
                let overhead = command.len() + output.stdout.len() + plan.command(dir, request, total).len();
                if !plan.saves_bytes(total, overhead) {
                    return Ok(Plan::full(total, "可复用数据不足以抵消增量传输开销"));
                }
            }
            Ok(plan)
        }
        None | Some(255) => Err("查询下位机增量安装包时 SSH 连接异常".into()),
        Some(_) => Ok(Plan::full(total, "设备无法提供增量安装包索引")),
    }
}

#[cfg(test)]
#[path = "lower_update_delta_tests.rs"]
mod tests;
