//! 会话内的纵密只读快照。只缓存列表或配置行，不保存证书正文、密钥和登录值。
use super::{AdminResult, OperatorResult, admin::AdminCertificate, tunnels::TunnelStatus};
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, sync::atomic::{AtomicU64, Ordering}};

const EXPIRED: &str = "配置快照已失效，请重新读取后再操作";
static NEXT_REVISION: AtomicU64 = AtomicU64::new(1);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SecurityWindow {
    offset: usize,
    limit: usize,
    revision: Option<String>,
    #[serde(default)]
    references: bool,
}

#[derive(Debug, Serialize)]
pub struct SecurityPage {
    offset: usize,
    total: usize,
    revision: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    reference_count: Option<usize>,
}

impl SecurityWindow {
    pub(super) fn validate(&self, action: &str) -> Result<(), String> {
        if !(1..=256).contains(&self.limit) || self.offset > 102400
            || !matches!(action, "list_certificates" | "list_tunnels" | "read" | "save")
            || (self.cached() && action == "save")
            || (self.references && (action != "read" || !self.cached()))
            || self.revision.as_ref().is_some_and(|id| id.is_empty() || id.len() > 128)
        {
            return Err("纵密列表分页参数无效".into());
        }
        Ok(())
    }
    pub(super) fn cached(&self) -> bool {
        self.revision.is_some()
    }

    fn slice<T: Clone>(&self, rows: &[T], revision: &str) -> Result<(Vec<T>, SecurityPage), String> {
        if self.revision.as_deref().is_some_and(|id| id != revision) {
            return Err(EXPIRED.into());
        }
        let total = rows.len();
        // 状态轮询中总数可能缩小，此时回到实际末页。
        let offset = if self.offset >= total {
            total.saturating_sub(1) / self.limit * self.limit
        } else {
            self.offset
        };
        let end = (offset + self.limit).min(total);
        let page = SecurityPage { offset, total, revision: revision.into(), reference_count: None };
        Ok((rows[offset..end].to_vec(), page))
    }
}

#[derive(Default)]
pub(super) struct SessionTables {
    certificates: Option<(String, Vec<AdminCertificate>)>,
    tunnels: Option<(String, Vec<TunnelStatus>)>,
    operators: HashMap<String, OperatorResult>,
}

impl SessionTables {
    pub(super) fn invalidate_admin(&mut self, action: &str) {
        match action {
            "list_certificates" | "import_certificate" | "delete_certificate" => self.certificates = None,
            "list_tunnels" | "reset_tunnel" => self.tunnels = None,
            _ => {}
        }
    }

    pub(super) fn store_admin(
        &mut self, action: &str, result: AdminResult, window: &SecurityWindow,
    ) -> Result<AdminResult, String> {
        let id = NEXT_REVISION.fetch_add(1, Ordering::Relaxed).to_string();
        match action {
            "list_certificates" => self.certificates = Some((id, result.certificates)),
            "list_tunnels" => self.tunnels = Some((id, result.tunnels)),
            _ => return Err(EXPIRED.into()),
        }
        let mut page = self.admin_page(action, window)?;
        page.message = result.message;
        Ok(page)
    }

    pub(super) fn admin_page(&self, action: &str, window: &SecurityWindow) -> Result<AdminResult, String> {
        let mut result = AdminResult::default();
        match action {
            "list_certificates" => {
                let (id, rows) = self.certificates.as_ref().ok_or(EXPIRED)?;
                let (items, page) = window.slice(rows, id)?;
                result.certificates = items;
                result.window = Some(page);
            }
            "list_tunnels" => {
                let (id, rows) = self.tunnels.as_ref().ok_or(EXPIRED)?;
                let (items, page) = window.slice(rows, id)?;
                result.tunnels = items;
                result.window = Some(page);
            }
            _ => return Err(EXPIRED.into()),
        }
        Ok(result)
    }

    pub(super) fn invalidate_operator(&mut self, kind: &str, saving: bool) {
        self.operators.remove(kind);
        if saving {
            if kind == "network" { self.operators.remove("routes"); }
            if kind == "tunnels" { self.operators.remove("policies"); }
        }
    }

    pub(super) fn store_operator(
        &mut self, result: OperatorResult, window: &SecurityWindow,
    ) -> Result<OperatorResult, String> {
        let kind = result.kind.clone();
        self.operators.insert(kind.clone(), result);
        self.operator_page(&kind, window)
    }

    pub(super) fn operator_page(&self, kind: &str, window: &SecurityWindow) -> Result<OperatorResult, String> {
        let full = self.operators.get(kind).ok_or(EXPIRED)?;
        // 每种表至多引用一个候选集合。浏览时只传小集合或首选值，确认草稿仍需核对完整集合。
        let candidates = match kind {
            "network" | "routes" => &full.interfaces,
            "tunnels" => &full.certificates,
            "policies" => &full.tunnel_ids,
            _ => return Err(EXPIRED.into()),
        };
        let (rows, mut page, options) = if window.references {
            let (options, page) = window.slice(candidates, &full.revision)?;
            (vec![], page, options)
        } else {
            let (rows, page) = window.slice(&full.rows, &full.revision)?;
            let options = if window.cached() || kind == "network" {
                vec![]
            } else if candidates.len() > 64 {
                candidates[..1].to_vec()
            } else {
                candidates.clone()
            };
            (rows, page, options)
        };
        if !window.references && kind != "network" && candidates.len() > 64 {
            page.reference_count = Some(candidates.len());
        }
        let (interfaces, certificates, tunnel_ids) = match kind {
            "tunnels" => (vec![], options, vec![]),
            "policies" => (vec![], vec![], options),
            _ => (options, vec![], vec![]),
        };
        Ok(OperatorResult {
            kind: full.kind.clone(), revision: full.revision.clone(), rows,
            interfaces, certificates, tunnel_ids, bidirectional_allowed: full.bidirectional_allowed,
            message: full.message.clone(), verified: full.verified, raw: full.raw.clone(), window: Some(page),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::operator_codec::Row;

    fn window(offset: usize, revision: Option<&str>) -> SecurityWindow {
        SecurityWindow { offset, limit: 2, revision: revision.map(String::from), references: false }
    }

    #[test]
    fn certificate_pages_are_scoped_and_invalidated_before_writes() {
        let mut tables = SessionTables::default();
        let list = AdminResult {
            certificates: (1..=3).map(|i| AdminCertificate {
                name: format!("cert{i}.cer"), certificate_type: 5,
            }).collect(),
            ..Default::default()
        };
        let first = tables.store_admin("list_certificates", list, &window(0, None)).unwrap();
        let page = first.window.unwrap();
        assert_eq!(page.total, 3);
        assert_eq!(first.certificates.len(), 2);
        let next = window(2, Some(&page.revision));
        let last = tables.admin_page("list_certificates", &next).unwrap();
        assert_eq!(last.certificates[0].name, "cert3.cer");
        assert!(tables.admin_page("list_tunnels", &next).is_err());
        assert!(SessionTables::default().admin_page("list_certificates", &next).is_err());
        tables.invalidate_admin("delete_certificate");
        assert!(tables.admin_page("list_certificates", &next).is_err());
        assert!(next.validate("reset_tunnel").is_err());
    }

    #[test]
    fn operator_pages_preserve_order_and_reject_replaced_revision() {
        let mut tables = SessionTables::default();
        let snapshot = |revision: &str| OperatorResult {
            kind: "policies".into(), revision: revision.into(),
            rows: (1..=5).map(|i| Row::from([("id".into(), i.to_string())])).collect(),
            interfaces: vec![], certificates: vec![], tunnel_ids: vec!["7".into()],
            bidirectional_allowed: true, message: "读取成功".into(), verified: true,
            raw: Default::default(), window: None,
        };
        let first = tables.store_operator(snapshot("v1"), &window(0, None)).unwrap();
        assert_eq!(first.tunnel_ids, ["7"]);
        assert_eq!(first.rows.len(), 2);
        let next = window(4, Some("v1"));
        let last = tables.operator_page("policies", &next).unwrap();
        assert_eq!(last.rows.len(), 1);
        assert_eq!(last.rows[0]["id"], "5");
        assert!(last.tunnel_ids.is_empty());
        assert_eq!(last.window.unwrap().total, 5);
        assert!(tables.operator_page("tunnels", &next).is_err());
        tables.store_operator(snapshot("v2"), &window(0, None)).unwrap();
        assert!(tables.operator_page("policies", &next).is_err());
        assert!(next.validate("save").is_err());
        let mut full = snapshot("v3");
        full.tunnel_ids = (1..=300).map(|n| n.to_string()).collect();
        let page = tables.store_operator(full, &window(0, None)).unwrap();
        assert_eq!(page.tunnel_ids, ["1"]);
        assert_eq!(page.window.unwrap().reference_count, Some(300));
        let mut options = window(298, Some("v3"));
        options.references = true;
        assert!(options.validate("read").is_ok());
        assert!(options.validate("list_tunnels").is_err());
        let last = tables.operator_page("policies", &options).unwrap();
        assert!(last.rows.is_empty());
        assert_eq!(last.tunnel_ids, ["299", "300"]);
    }
}
