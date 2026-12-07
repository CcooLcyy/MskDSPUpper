//! NSS3000 设备激活申请文件，供厂商签发设备授权。

use cbc::cipher::{block_padding::Pkcs7, BlockModeEncrypt, KeyIvInit};
use serde::Deserialize;
use sm4::Sm4;
use std::{
    fs::{self, File},
    io::{self, Cursor, Read, Write},
    path::{Path, PathBuf},
};
use zeroize::Zeroizing;
use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

// NSS3000 V1.1.E.4242 固定的申请包协议参数，仅用于厂商审核材料。
const REQUEST_KEY: [u8; 16] = *b"JeF8U9wHFOMfs2Y8";
const REQUEST_IV: [u8; 16] = *b"0000000000000000";
const PERSON_FILE: &str = "person.txt";
// ZIP 在内存中完成后加密，限制读入的附件大小。
const MAX_ATTACHMENT_BYTES: u64 = 32 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ActivationExportRequest {
    output_path: String,
    name: String,
    phone: String,
    organization: String,
    province: String,
    city: String,
    district: String,
    address: String,
    end_user: String,
    identity_path: String,
    address_photo_path: String,
    remote_note_path: Option<String>,
}

struct Attachment {
    name: String,
    label: &'static str,
    file: File,
    path: PathBuf,
}

impl Attachment {
    fn open(path: &str, label: &'static str) -> Result<Self, String> {
        let path = Path::new(path);
        let name = path
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or_else(|| format!("{label}文件名无效"))?;
        if !valid_field(name) || name.contains(['/', '\\']) || name.eq_ignore_ascii_case(PERSON_FILE)
        {
            return Err(format!(
                "{label}文件名不能包含逗号、控制字符、路径分隔符或使用 person.txt"
            ));
        }
        let metadata =
            fs::symlink_metadata(path).map_err(|_| format!("无法读取{label}文件信息"))?;
        if !metadata.is_file() || metadata.len() == 0 || metadata.len() > MAX_ATTACHMENT_BYTES {
            return Err(format!("{label}必须是非空普通文件，大小不能超过 32 MiB"));
        }
        let file = File::open(path).map_err(|_| format!("无法打开{label}文件"))?;
        let canonical =
            fs::canonicalize(path).map_err(|_| format!("无法获取{label}文件的完整路径"))?;
        Ok(Self {
            name: name.to_owned(),
            label,
            file,
            path: canonical,
        })
    }
}

pub(super) fn export(request: ActivationExportRequest, serial: &str) -> Result<(), String> {
    let output_path = Path::new(&request.output_path);
    if !output_path
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("zip"))
    {
        return Err("请将激活申请文件保存为 .zip".into());
    }

    let mut attachments = vec![
        Attachment::open(&request.identity_path, "身份证明")?,
        Attachment::open(&request.address_photo_path, "地址名称照片")?,
    ];
    if let Some(path) = request
        .remote_note_path
        .as_deref()
        .filter(|path| !path.is_empty())
    {
        attachments.push(Attachment::open(path, "异地激活说明")?);
    }
    for (index, attachment) in attachments.iter().enumerate() {
        if attachments[..index]
            .iter()
            .any(|other| other.name.eq_ignore_ascii_case(&attachment.name))
        {
            return Err("激活申请的附件必须使用不同的文件名".into());
        }
    }
    check_destination(output_path, &attachments)?;

    let person = person_record(&request, serial, &attachments)?;
    let mut archive = ZipWriter::new(Cursor::new(Vec::new()));
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    archive
        .start_file(PERSON_FILE, options)
        .map_err(|_| "无法创建激活资料清单")?;
    archive
        .write_all(person.as_bytes())
        .map_err(|_| "无法写入激活资料清单")?;

    for attachment in attachments {
        archive
            .start_file(attachment.name, options)
            .map_err(|_| format!("无法打包{}文件", attachment.label))?;
        let size = io::copy(
            &mut attachment.file.take(MAX_ATTACHMENT_BYTES + 1),
            &mut archive,
        )
        .map_err(|_| format!("无法读取或压缩{}文件", attachment.label))?;
        if size == 0 || size > MAX_ATTACHMENT_BYTES {
            return Err(format!("{}文件为空或大小超过 32 MiB", attachment.label));
        }
    }

    let mut bytes = Zeroizing::new(
        archive
            .finish()
            .map_err(|_| "无法完成激活申请 ZIP 打包")?
            .into_inner(),
    );
    let len = bytes.len();
    bytes.resize(len + 16, 0);
    let encrypted = cbc::Encryptor::<Sm4>::new(&REQUEST_KEY.into(), &REQUEST_IV.into())
        .encrypt_padded::<Pkcs7>(&mut bytes, len)
        .map_err(|_| "无法加密激活申请文件")?;
    write_atomically(output_path, encrypted)
}

fn valid_field(value: &str) -> bool {
    !value.chars().any(|ch| ch.is_control() || matches!(ch, ',' | '，'))
}

fn person_record(
    request: &ActivationExportRequest,
    serial: &str,
    attachments: &[Attachment],
) -> Result<Zeroizing<String>, String> {
    let serial = serial.trim();
    if serial.is_empty() || !valid_field(serial) {
        return Err("装置序列号无效".into());
    }
    let phone = request.phone.trim();
    if !valid_phone(phone) {
        return Err("请输入有效的实施人员联系方式".into());
    }
    let phone = phone.replace('-', "");
    let name = request.name.trim();
    let organization = request.organization.trim();
    let province = request.province.trim();
    let city = request.city.trim();
    let district = request.district.trim();
    let address = request.address.trim();
    let end_user = request.end_user.trim();
    for (label, value) in [
        ("实施人员姓名", name),
        ("实施人员单位名称", organization),
        ("详细地址", address),
        ("最终用户名称", end_user),
    ] {
        if value.is_empty() || value.encode_utf16().count() > 48 || !valid_field(value) {
            return Err(format!("{label}须为 1–48 字符，且不能包含逗号或控制字符"));
        }
    }
    if province.is_empty()
        || city.is_empty()
        || ![province, city, district].into_iter().all(valid_field)
    {
        return Err("请填写有效的省、市、区县，区县可留空".into());
    }
    // 原上位机使用 UTF-8、固定字段顺序及末尾逗号，无表头和换行。
    Ok(Zeroizing::new(
        [
            serial,
            name,
            &phone,
            organization,
            province,
            city,
            district,
            address,
            end_user,
            &attachments[0].name,
            &attachments[1].name,
            attachments
                .get(2)
                .map_or("", |attachment| attachment.name.as_str()),
            "",
        ]
        .join(","),
    ))
}

fn valid_phone(phone: &str) -> bool {
    let digits = |text: &str| text.bytes().all(|byte| byte.is_ascii_digit());
    if let Some((area, number)) = phone.split_once('-') {
        return area.starts_with('0')
            && matches!(area.len(), 3 | 4)
            && matches!(number.len(), 7 | 8)
            && digits(area)
            && digits(number);
    }
    digits(phone)
        && match phone.as_bytes() {
            [b'1', b'3' | b'8' | b'9', rest @ ..] => rest.len() == 9,
            [b'1', b'5', b'0'..=b'3' | b'5'..=b'9', rest @ ..]
            | [b'1', b'7', b'1'..=b'3' | b'5'..=b'8', rest @ ..] => rest.len() == 8,
            [b'5' | b'6' | b'8' | b'9', rest @ ..] => rest.len() == 7,
            _ => false,
        }
}

fn check_destination(path: &Path, attachments: &[Attachment]) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() => {
            let canonical = fs::canonicalize(path).map_err(|_| "无法检查激活申请保存位置")?;
            if attachments
                .iter()
                .any(|attachment| attachment.path == canonical)
            {
                return Err("激活申请文件不能覆盖附件".into());
            }
        }
        Ok(_) => return Err("激活申请保存位置必须是普通文件".into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(_) => return Err("无法检查激活申请保存位置".into()),
    }
    Ok(())
}

fn write_atomically(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let directory = path
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let mut temporary =
        tempfile::NamedTempFile::new_in(directory).map_err(|_| "无法创建激活申请临时文件")?;
    temporary
        .write_all(bytes)
        .and_then(|_| temporary.as_file().sync_all())
        .map_err(|_| "无法写入激活申请文件")?;
    temporary
        .persist(path)
        .map_err(|_| "无法保存激活申请文件")?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use cbc::cipher::BlockModeDecrypt;

    #[test]
    fn exports_vendor_person_record_and_original_attachment_bytes() {
        let directory = tempfile::tempdir().unwrap();
        let identity = directory.path().join("身份.png");
        let address = directory.path().join("地址.png");
        let output = directory.path().join("申请.zip");
        fs::write(&identity, b"synthetic identity").unwrap();
        fs::write(&address, b"synthetic address").unwrap();

        export(
            ActivationExportRequest {
                output_path: output.to_str().unwrap().into(),
                name: " 测试人员 ".into(),
                phone: "010-12345678".into(),
                organization: "测试单位".into(),
                province: "北京市".into(),
                city: "北京市".into(),
                district: String::new(),
                address: "测试地址".into(),
                end_user: "测试用户".into(),
                identity_path: identity.to_str().unwrap().into(),
                address_photo_path: address.to_str().unwrap().into(),
                remote_note_path: None,
            },
            "TEST-SERIAL",
        )
        .unwrap();

        let mut encrypted = fs::read(output).unwrap();
        let decrypted = cbc::Decryptor::<Sm4>::new(&REQUEST_KEY.into(), &REQUEST_IV.into())
            .decrypt_padded::<Pkcs7>(&mut encrypted)
            .unwrap();
        let mut zip = zip::ZipArchive::new(Cursor::new(decrypted)).unwrap();
        assert_eq!(zip.len(), 3);
        let mut text = String::new();
        zip.by_name("person.txt")
            .unwrap()
            .read_to_string(&mut text)
            .unwrap();
        assert_eq!(
            text,
            "TEST-SERIAL,测试人员,01012345678,测试单位,北京市,北京市,,测试地址,测试用户,身份.png,地址.png,,"
        );

        for (name, expected) in [
            ("身份.png", &b"synthetic identity"[..]),
            ("地址.png", &b"synthetic address"[..]),
        ] {
            let mut bytes = Vec::new();
            zip.by_name(name).unwrap().read_to_end(&mut bytes).unwrap();
            assert_eq!(bytes, expected);
        }
    }
}
