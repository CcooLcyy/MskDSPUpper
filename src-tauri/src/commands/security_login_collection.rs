//! 受信下发已到达原 DSP 的只读采集程序后才准备输入，不使用前台登录的改密分支。
use super::{automatic_account, builtin, current_unix_time, protocol, MANAGED_PASSWORD};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Serialize;
use zeroize::Zeroizing;

#[cfg(test)]
#[path = "security_login_collection_tests.rs"]
mod tests;

const MAX_INPUT: usize = 1024 * 1024;
const UNAVAILABLE: &str = "纵密只读采集的配套身份不可用";

#[derive(Serialize)]
struct Account<'a> {
    username: &'a str,
    login_digest: &'a str,
}

#[derive(Serialize)]
struct Tls<'a> {
    server_name: &'static str,
    trust_der: [&'a str; 1],
    identity_pkcs12: &'a str,
    unlock: &'a str,
}

#[derive(Serialize)]
struct Profile<'a> {
    version: u8,
    operator: Account<'a>,
    administrator: Account<'a>,
    tls: Tls<'a>,
}

fn encode(
    (operator, administrator): (&str, &str),
    password: &str,
    identity: &[u8],
    trust: &[u8],
    unlock: &str,
) -> Result<Zeroizing<Vec<u8>>, String> {
    if operator == administrator
        || operator.is_empty()
        || administrator.is_empty()
        || password.is_empty()
        || identity.is_empty()
        || trust.is_empty()
        || unlock.is_empty()
        || identity.len().saturating_add(trust.len()) >= MAX_INPUT
    {
        return Err(UNAVAILABLE.into());
    }
    let reader = protocol::password_digest(operator, password);
    let manager = protocol::password_digest(administrator, password);
    let bundle = Zeroizing::new(STANDARD.encode(identity));
    let root = STANDARD.encode(trust);
    let profile = Profile {
        version: 2,
        operator: Account { username: operator, login_digest: &reader },
        administrator: Account { username: administrator, login_digest: &manager },
        tls: Tls {
            server_name: "NARI",
            trust_der: [&root],
            identity_pkcs12: &bundle,
            unlock,
        },
    };
    // 认证值能直接用于登录，按口令保护。禁止构造可调试打印的中间 JSON 对象。
    let mut data = Zeroizing::new(Vec::with_capacity(bundle.len() + root.len() + 2048));
    serde_json::to_writer(&mut *data, &profile).map_err(|_| UNAVAILABLE)?;
    if data.len() > MAX_INPUT {
        return Err(UNAVAILABLE.into());
    }
    data.push(b'\n');
    Ok(data)
}

pub(in crate::commands) fn managed_input() -> Result<Zeroizing<Vec<u8>>, String> {
    let resource = builtin::IDENTITIES.iter().find(|item| item.id == "new").ok_or(UNAVAILABLE)?;
    let [trust] = resource.trust else {
        return Err(UNAVAILABLE.into());
    };
    if !resource.validity()?.contains(current_unix_time()?) {
        return Err(UNAVAILABLE.into());
    }
    let (operator, _) = automatic_account(2).ok_or(UNAVAILABLE)?;
    let (administrator, _) = automatic_account(1).ok_or(UNAVAILABLE)?;
    let unlock = builtin::bundle_password(resource.unlock_seed);
    encode((operator, administrator), MANAGED_PASSWORD, resource.identity, trust, &unlock)
}
