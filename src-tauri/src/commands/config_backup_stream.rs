//! 只解析公开头部并保留原始字节。密文完整性由接收方验证，上位机不持有设备密钥。
use super::*;
use std::future::Future;
use tokio::sync::mpsc;
use tokio_stream::wrappers::ReceiverStream;

pub(super) enum Transfer<'a> {
    Upload(&'a BackupStatus, &'a str),
    Restore(&'a RestoreSelection),
}

pub(super) fn valid_hex(value: &str, size: usize) -> bool {
    value.len() == size
        && value
            .bytes()
            .all(|v| v.is_ascii_digit() || (b'a'..=b'f').contains(&v))
}

pub(super) fn valid_content(digest: &str, size: u64, schema: u32) -> bool {
    matches!(schema, 1 | 2) && (1..=67_108_864).contains(&size) && valid_hex(digest, 64)
}

pub(super) fn valid_states(schema: u32, address: &str, device: &str) -> bool {
    match schema {
        1 => address.is_empty() && device.is_empty(),
        2 => {
            matches!(address, "ready" | "missing" | "error")
                && matches!(
                    device,
                    "ready"
                        | "unconfigured"
                        | "unauthorized"
                        | "unavailable"
                        | "busy"
                        | "error"
                        | "stale"
                )
        }
        _ => false,
    }
}

pub(super) fn read_header(frame: &BackupFrame, transfer: &Transfer<'_>) -> Outcome<BackupHeader> {
    if !frame.data.is_empty() || !(1..=4096).contains(&frame.header.len()) {
        return Err(INVALID);
    }
    let header = BackupHeader::decode(frame.header.as_slice()).map_err(|_| INVALID)?;
    if header.nonce.len() != 12
        || !valid_content(&header.sha256, header.byte_count, header.schema_version)
        || !valid_states(
            header.schema_version,
            &header.address_state,
            &header.device_state,
        )
    {
        return Err(INVALID);
    }
    let matches = match transfer {
        Transfer::Upload(status, base) => {
            header.purpose == "upload"
                && header.device_id == status.device_id
                && header.base_id == *base
                && header.sha256 == status.sha256
                && header.byte_count == status.byte_count
                && header.section_count == status.section_count
                && header.schema_version == status.schema_version
                && header.address_state == status.address_state
                && header.device_state == status.device_state
                && header.restore.is_none()
                && header.source_sn.is_empty()
                && header.target_sn.is_empty()
        }
        Transfer::Restore(selection) => {
            if header.purpose != "restore-scoped" {
                return Err("平台未确认独立恢复范围，请升级平台后重新预演");
            }
            let mask = selection.scope_mask.ok_or(INVALID)?;
            if !progress::valid_selection(mask)
                || header.restore.as_ref().and_then(|r| r.scope_mask) != Some(mask)
            {
                return Err("平台未确认所选恢复范围，请升级平台后重新预演");
            }
            (header.schema_version == 2 || progress::business_only(mask))
                && header.device_id == selection.target_device_id
                && header.base_id.is_empty()
                && header.restore.as_ref() == Some(*selection)
                && [&header.source_sn, &header.target_sn]
                    .iter()
                    .all(|sn| !sn.trim().is_empty() && text(sn, 256))
        }
    };
    if !matches {
        return Err(INVALID);
    }
    Ok(header)
}

pub(super) fn remaining(frame: &BackupFrame, bytes: u64) -> Outcome<u64> {
    if !frame.header.is_empty() || !(1..=262_144).contains(&frame.data.len()) {
        return Err(INVALID);
    }
    bytes.checked_sub(frame.data.len() as u64).ok_or(INVALID)
}

/// 有界通道施加背压。确认源流已正常结束才发送最后一帧，截断或尾随帧都不能形成有效提交。
pub(super) async fn forward<T, F>(
    context: &Context<'_>,
    mut source: tonic::Streaming<BackupFrame>,
    transfer: Transfer<'_>,
    consume: impl FnOnce(ReceiverStream<BackupFrame>) -> F,
) -> Outcome<(BackupHeader, T)>
where
    F: Future<Output = Outcome<T>>,
{
    let step = match &transfer {
        Transfer::Upload(..) => Step::Export,
        Transfer::Restore(_) => Step::Prepare,
    };
    let read_error = move |error| step.error(error);
    let first = source.message().await.map_err(read_error)?.ok_or(INVALID)?;
    let header = read_header(&first, &transfer)?;
    context.verify()?;
    let (sender, receiver) = mpsc::channel(2);
    let mut left = header.byte_count + 16;
    let pump = async move {
        // 接收端提前关闭时等它返回真实拒绝原因，避免把下位机繁忙误报成协议损坏。
        if sender.send(first).await.is_err() {
            return Ok(false);
        }
        loop {
            let frame = source.message().await.map_err(read_error)?.ok_or(INVALID)?;
            left = remaining(&frame, left)?;
            if left == 0 && source.message().await.map_err(read_error)?.is_some() {
                return Err(INVALID);
            }
            context.verify()?;
            if sender.send(frame).await.is_err() {
                return Ok(false);
            }
            if left == 0 {
                return Ok(true);
            }
        }
    };
    let (complete, response) = tokio::try_join!(pump, consume(ReceiverStream::new(receiver)))?;
    if !complete {
        return Err(INVALID);
    }
    context.verify()?;
    Ok((header, response))
}
