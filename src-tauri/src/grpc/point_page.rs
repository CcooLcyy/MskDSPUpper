use crate::proto::{dlt645_proto as dlt, iec104_proto as iec, modbus_rtu_proto as rtu};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
enum IoaCategory {
    Unclassified = 0,
    Teleindication = 1,
    Telemetry = 2,
    RemoteAdjust = 3,
    RemoteControl = 4,
    Parameter = 5,
}

// 四种协议的界面参数共用一份定义，未提供的枚举与显式零值必须区分。
#[derive(Debug, Clone, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct PointPageQuery {
    offset: u32,
    limit: u32,
    search: Option<String>,
    sort: Option<String>,
    point_type: Option<i32>,
    ioa_category: Option<IoaCategory>,
    function: Option<i32>,
    data_type: Option<i32>,
    di: Option<String>,
    access: Option<i32>,
    blocks: Option<bool>,
    tags: Option<Vec<String>>,
}

impl PointPageQuery {
    pub(crate) fn first_row() -> Self {
        Self { limit: 1, ..Self::default() }
    }

    pub(crate) fn validate(&self) -> anyhow::Result<()> {
        anyhow::ensure!((1..=1000).contains(&self.limit), "点表分页大小必须为 1 至 1000");
        anyhow::ensure!(
            self.tags.as_ref().is_none_or(|tags| tags.len() <= 512),
            "点表标签筛选最多 512 项"
        );
        Ok(())
    }
}

impl From<PointPageQuery> for rtu::PointPageQuery {
    fn from(page: PointPageQuery) -> Self {
        Self {
            offset: page.offset,
            limit: page.limit,
            search: page.search.unwrap_or_default(),
            sort: page.sort.unwrap_or_default(),
            function: page.function,
            data_type: page.data_type,
            selection: page.tags.map(|tags| rtu::PointTagSelection { tags }),
        }
    }
}

impl From<PointPageQuery> for iec::PointPageQuery {
    fn from(page: PointPageQuery) -> Self {
        Self {
            offset: page.offset,
            limit: page.limit,
            search: page.search.unwrap_or_default(),
            sort: page.sort.unwrap_or_default(),
            point_type: page.point_type,
            ioa_category: page.ioa_category.map(|value| value as i32),
            selection: page.tags.map(|tags| iec::PointTagSelection { tags }),
        }
    }
}

impl From<PointPageQuery> for dlt::PointPageQuery {
    fn from(page: PointPageQuery) -> Self {
        Self {
            offset: page.offset,
            limit: page.limit,
            search: page.search.unwrap_or_default(),
            sort: page.sort.unwrap_or_default(),
            data_type: page.data_type,
            access: page.access,
            di: page.di.unwrap_or_default(),
            blocks: page.blocks.unwrap_or_default(),
            selection: page.tags.map(|tags| dlt::PointTagSelection { tags }),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PointPageInfo {
    pub offset: u32,
    pub total: u32,
    pub unfiltered_total: u32,
    pub revision: String,
    pub point_count: u32,
    pub block_count: u32,
}

macro_rules! page_info {
    ($proto:ident) => {
        impl From<$proto::PointPageInfo> for PointPageInfo {
            fn from(info: $proto::PointPageInfo) -> Self {
                Self {
                    offset: info.offset,
                    total: info.total,
                    unfiltered_total: info.unfiltered_total,
                    revision: info.revision,
                    point_count: info.point_count,
                    block_count: info.block_count,
                }
            }
        }
    };
}

page_info!(rtu);
page_info!(iec);
page_info!(dlt);

pub(crate) fn check_revision(actual: Option<&str>, expected: &str) -> anyhow::Result<()> {
    let Some(actual) = actual.filter(|value| !value.is_empty()) else {
        anyhow::bail!("下位机不支持点表版本校验，请升级下位机后重新读取");
    };
    anyhow::ensure!(actual == expected, "下位机点表已变化，请重新读取并核对更新");
    Ok(())
}

// 提交的版本由写回执提供，不能改为事后重读，否则可能把其他客户端的修改当成本次提交。
pub(crate) fn saved_revision<T>(response: &tonic::Response<T>) -> Option<String> {
    response.metadata().get("x-msk-point-table-revision")
        .and_then(|value| value.to_str().ok())
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}
