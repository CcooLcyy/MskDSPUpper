//! 离线解析和生成写回草稿。只接受装置原始表和第 5 类公开证书。
use super::{admin, operator, operator_codec as codec};
use base64::{engine::general_purpose::STANDARD, Engine};
use codec::Row;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

pub(super) const KINDS: [&str; 4] = ["network", "routes", "tunnels", "policies"];
pub(super) const LABELS: [&str; 4] = ["网络", "路由", "隧道", "策略"];
pub(super) const MAX_TOTAL: usize = 32 * 1024 * 1024;
const MAX_FILE: usize = 4 * 1024 * 1024;
const MAX_COUNT: usize = 1024;
pub(super) type Names = BTreeMap<String, u8>;
pub(super) type Certificates = BTreeMap<String, Vec<u8>>;

pub(super) struct Bundle {
    pub files: [Vec<u8>; 4],
    pub certificates: Certificates,
}

pub(super) struct Draft {
    pub imports: Certificates,
    pub tables: [Option<Vec<Row>>; 4],
    pub changes: Vec<String>,
}

#[derive(Deserialize)]
struct Encoded<'a> {
    version: u32,
    device_state: &'a str,
    #[serde(borrow)]
    tables: EncodedTables<'a>,
    #[serde(borrow)]
    certificates: Vec<EncodedCertificate<'a>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EncodedTables<'a> {
    network: &'a str,
    routes: &'a str,
    tunnels: &'a str,
    policies: &'a str,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EncodedCertificate<'a> {
    name: &'a str,
    data: &'a str,
}

fn decode(value: &str) -> Result<Vec<u8>, String> {
    if value.len() > MAX_FILE.div_ceil(3) * 4 {
        return Err("纵密备份文件超过 4 MiB".into());
    }
    let data = STANDARD.decode(value).map_err(|_| "纵密备份文件编码无效")?;
    if data.len() > MAX_FILE {
        return Err("纵密备份文件超过 4 MiB".into());
    }
    Ok(data)
}

// 仅检查单张公开证书的文件结构。不将证书设为信任根，也不改密钥容器。
pub(super) fn validate_certificate(data: &[u8]) -> Result<(), String> {
    let invalid = "纵密加密网关证书必须为单张 DER 或 PEM 公开证书";
    if data.is_empty() || data.len() > MAX_FILE {
        return Err(invalid.into());
    }
    let decoded;
    let der = if data.first() == Some(&0x30) {
        data
    } else {
        let pem = std::str::from_utf8(data).map_err(|_| invalid)?.trim();
        let body = pem
            .strip_prefix("-----BEGIN CERTIFICATE-----")
            .and_then(|p| p.strip_suffix("-----END CERTIFICATE-----"))
            .ok_or(invalid)?;
        let base64: Vec<_> = body.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
        decoded = STANDARD.decode(base64).map_err(|_| invalid)?;
        &decoded[..]
    };
    let cert = native_tls::Certificate::from_der(der).map_err(|_| invalid)?;
    if cert.to_der().map_err(|_| invalid)?.as_slice() != der {
        return Err(invalid.into());
    }
    Ok(())
}

pub(super) fn parse_bundle(bytes: &[u8]) -> Result<Bundle, String> {
    if bytes.len() > MAX_TOTAL {
        return Err("纵密备份超过 32 MiB".into());
    }
    let encoded: Encoded<'_> =
        serde_json::from_slice(bytes).map_err(|_| "纵密装置备份缺少完整四表和证书，或格式无效")?;
    if encoded.version != 1
        || encoded.device_state != "ready"
        || encoded.certificates.len() > MAX_COUNT
    {
        return Err("纵密装置尚未完整采集或备份版本不受支持".into());
    }
    let files = [
        decode(encoded.tables.network)?,
        decode(encoded.tables.routes)?,
        decode(encoded.tables.tunnels)?,
        decode(encoded.tables.policies)?,
    ];
    let mut certificates = Certificates::new();
    let mut occupied = BTreeSet::new();
    for item in encoded.certificates {
        if item.name.contains('/')
            || !admin::valid_catalog_name(item.name)
            || !occupied.insert(item.name.to_ascii_lowercase())
        {
            return Err("纵密加密网关证书文件名无效或重复".into());
        }
        let data = decode(item.data)?;
        validate_certificate(&data)?;
        certificates.insert(item.name.into(), data);
    }
    Ok(Bundle {
        files,
        certificates,
    })
}

pub(super) fn catalog_names(list: &[admin::AdminCertificate]) -> Result<Names, String> {
    let mut names = Names::new();
    let mut occupied = BTreeSet::new();
    for entry in list {
        let name = entry.name.rsplit('/').next().unwrap_or_default();
        if entry.certificate_type > 5
            || !admin::valid_catalog_name(&entry.name)
            || !occupied.insert(name.to_ascii_lowercase())
        {
            return Err("目标纵密装置证书目录异常或基本名冲突，无法安全恢复".into());
        }
        names.insert(name.to_string(), entry.certificate_type);
    }
    Ok(names)
}

pub(super) fn check_inventory(
    expected: &Certificates,
    current: &Certificates,
) -> Result<(), String> {
    if expected == current {
        Ok(())
    } else {
        Err("目标纵密加密网关证书与最近备份不一致，请重新采集后预演".into())
    }
}

pub(super) fn check_table(index: usize, expected: &[u8], current: &[u8]) -> Result<(), String> {
    if expected == current {
        Ok(())
    } else {
        Err(format!(
            "目标纵密{}表与最近备份不一致，请重新采集后预演",
            LABELS[index]
        ))
    }
}

fn short_name(
    name: &str,
    digest: &[u8; 32],
    occupied: &BTreeSet<String>,
) -> Result<String, String> {
    if admin::valid_upload_name(name) && !occupied.contains(&name.to_ascii_lowercase()) {
        return Ok(name.to_string());
    }
    let extension = name
        .rsplit('.')
        .next()
        .ok_or("纵密证书文件名无效")?
        .to_ascii_lowercase();
    let prefix = u64::from_be_bytes(digest[..8].try_into().expect("固定长度摘要"));
    for number in 0..=MAX_COUNT {
        let alias = format!("gw-{prefix:016x}-{number}.{extension}");
        if admin::valid_upload_name(&alias) && !occupied.contains(&alias) {
            return Ok(alias);
        }
    }
    Err("没有可用的纵密证书文件名".into())
}

// 指纹只用于查找候选，是否复用仍以原文件的完整字节为准。
fn map_certificates(
    source: Certificates,
    target: &Certificates,
    names: &Names,
    draft: &mut Draft,
) -> Result<BTreeMap<String, String>, String> {
    let mut mapped = BTreeMap::new();
    let mut occupied: BTreeSet<_> = names.keys().map(|n| n.to_ascii_lowercase()).collect();
    let mut known = BTreeMap::<[u8; 32], String>::new();
    for (name, data) in target {
        if names.get(name) != Some(&5) {
            return Err("目标纵密证书目录与采集结果不一致".into());
        }
        known
            .entry(Sha256::digest(data).into())
            .or_insert_with(|| name.clone());
    }
    for (name, data) in source {
        let digest: [u8; 32] = Sha256::digest(&data).into();
        let chosen = if target.get(&name) == Some(&data) {
            name.clone()
        } else if let Some(existing) = known.get(&digest) {
            if target.get(existing).or_else(|| draft.imports.get(existing)) != Some(&data) {
                return Err("纵密证书内容无法唯一识别，已停止恢复".into());
            }
            existing.clone()
        } else {
            if occupied.len() >= MAX_COUNT {
                return Err("目标纵密证书目录已满，请核对后再恢复".into());
            }
            let chosen = short_name(&name, &digest, &occupied)?;
            occupied.insert(chosen.to_ascii_lowercase());
            known.insert(digest, chosen.clone());
            draft.imports.insert(chosen.clone(), data);
            chosen
        };
        mapped.insert(name, chosen);
    }
    Ok(mapped)
}

fn preserve_management(rows: &mut Vec<Row>, current: &[Row]) -> Result<(), String> {
    let managed = |r: &Row| r["interface_type"] == "CONFIG" || r["interface"] == "eth0";
    rows.retain(|row| !managed(row));
    let addresses: BTreeSet<_> = rows.iter().map(|r| r["ip"].clone()).collect();
    let slots: BTreeSet<_> = rows
        .iter()
        .map(|r| (r["interface"].clone(), r["vlan"].clone()))
        .collect();
    let mut business = std::mem::take(rows).into_iter();
    for row in current {
        if !managed(row) {
            if let Some(next) = business.next() {
                rows.push(next);
            }
            continue;
        }
        if addresses.contains(&row["ip"])
            || slots.contains(&(row["interface"].clone(), row["vlan"].clone()))
        {
            return Err("备份业务地址或接口与目标纵密管理口冲突，已停止恢复".into());
        }
        rows.push(row.clone());
    }
    rows.extend(business);
    Ok(())
}

fn row_changes(before: &[Row], after: &[Row]) -> String {
    let mut old = BTreeMap::<&Row, usize>::new();
    for row in before {
        *old.entry(row).or_default() += 1;
    }
    let mut unchanged = 0usize;
    for row in after {
        if let Some(count) = old.get_mut(row) {
            if *count > 0 {
                *count -= 1;
                unchanged += 1;
            }
        }
    }
    if before.len() == unchanged && after.len() == unchanged {
        "仅调整行顺序".into()
    } else {
        format!(
            "移除 {} 行，写入 {} 行（修改按替换计）",
            before.len() - unchanged,
            after.len() - unchanged
        )
    }
}

fn remap_tunnels(rows: &mut [Row], mapped: &BTreeMap<String, String>) -> Result<usize, String> {
    let mut changed = 0;
    for row in rows {
        if row["mode"] == "2" {
            continue;
        }
        for field in ["primary_certificate", "backup_certificate"] {
            if field == "backup_certificate" && row["backup_ip"] == "0.0.0.0" {
                continue;
            }
            let value = row.get_mut(field).ok_or("纵密隧道证书字段缺失")?;
            let next = mapped
                .get(value.as_str())
                .ok_or("备份缺少纵密隧道引用的加密网关证书")?;
            if value != next {
                *value = next.clone();
                changed += 1;
            }
        }
    }
    Ok(changed)
}

pub(super) fn build(
    source: Bundle,
    target: &Bundle,
    names: &Names,
    bidirectional: bool,
) -> Result<Draft, String> {
    let mut draft = Draft {
        imports: Certificates::new(),
        tables: Default::default(),
        changes: Vec::new(),
    };
    let mapped = map_certificates(source.certificates, &target.certificates, names, &mut draft)?;
    if !draft.imports.is_empty() {
        draft.changes.push(format!(
            "纵密装置新增 {} 张加密网关证书，保留目标已有证书",
            draft.imports.len()
        ));
    }
    let available: Vec<_> = target
        .certificates
        .keys()
        .chain(draft.imports.keys())
        .cloned()
        .collect();
    let mut interfaces: Vec<_> = (1..=5).map(|i| format!("eth{i}")).collect();
    let mut ids = Vec::new();
    for (index, kind) in KINDS.iter().copied().enumerate() {
        let label = LABELS[index];
        let mut rows = codec::parse(kind, &source.files[index])
            .map_err(|e| format!("来源纵密{label}表无效，{e}"))?;
        let current = codec::parse(kind, &target.files[index])
            .map_err(|e| format!("目标纵密{label}表无效，{e}"))?;
        if kind == "network" {
            preserve_management(&mut rows, &current)?;
            interfaces.extend(rows.iter().map(|row| {
                if row["interface"] == "BRIDGE" {
                    row["description"].clone()
                } else {
                    row["interface"].clone()
                }
            }));
        } else if kind == "tunnels" {
            let count = remap_tunnels(&mut rows, &mapped)?;
            if count > 0 && rows != current {
                draft
                    .changes
                    .push(format!("纵密隧道的 {count} 处主备证书引用将改用目标文件名"));
            }
            ids = rows.iter().map(|row| row["id"].clone()).collect();
        }
        operator::validate_references(kind, &rows, &interfaces, &available, &ids, bidirectional)
            .map_err(|e| format!("纵密{label}表引用校验失败，{}", e.message))?;
        if rows == current {
            continue;
        }
        // 写入前即检查装置格式、大小和枚举，防止导入证书后才发现表不可写。
        codec::encode(kind, &rows).map_err(|e| format!("纵密{label}表不可写，{e}"))?;
        let suffix = if index == 0 {
            "，保留目标管理口"
        } else {
            ""
        };
        draft.changes.push(format!(
            "纵密{label}表整表替换，{}{suffix}",
            row_changes(&current, &rows)
        ));
        draft.tables[index] = Some(rows);
    }
    if draft.tables.iter().any(Option::is_some) {
        draft
            .changes
            .push("写回并核对后，需由系统管理员在维护窗口手动重启纵密装置".into());
    }
    Ok(draft)
}
