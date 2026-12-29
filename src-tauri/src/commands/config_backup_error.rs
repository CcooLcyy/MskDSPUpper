//! 根据调用方向和状态码给出固定提示。服务端正文、凭据和传输层调试信息均不进入日志或界面。
use super::{Code, Status};

#[derive(Clone, Copy, Debug)]
pub(super) enum Step {
    Probe,
    Head,
    History,
    Export,
    Upload,
    Prepare,
    Preview,
    Authorize,
    Lookup,
}

// 限流、消息超限与写入前抢锁失败都能返回 RESOURCE_EXHAUSTED。
// 只有下位机明确附带这个标记时，才可以按尚未受理处理。
pub(super) fn busy_before_write(status: &Status) -> bool {
    status.code() == Code::ResourceExhausted
        && status
            .metadata()
            .get("x-mskdsp-backup-reason")
            .is_some_and(|value| value == "busy")
}

impl Step {
    pub(super) fn error(self, status: Status) -> &'static str {
        let lower = matches!(
            self,
            Self::Probe | Self::Export | Self::Preview | Self::Lookup
        );
        let busy = lower && busy_before_write(&status);
        tracing::warn!(step = ?self, code = ?status.code(), busy, "配置备份与恢复调用未完成");
        if busy {
            return "下位机正在处理其他配置操作，请稍后重试";
        }
        match status.code() {
            Code::Unimplemented if lower => "当前下位机不支持此备份操作，请升级下位机",
            Code::Unimplemented => "当前平台不支持此备份操作，请升级平台",
            Code::DataLoss if matches!(self, Self::Preview) => {
                "下位机无法校验恢复包，请核对备份完整性和下位机版本是否支持分项恢复"
            }
            Code::Unauthenticated if lower => "下位机未能验证设备接入凭据，请核对平台接入",
            Code::Unauthenticated => "平台登录已失效，请重新登录",
            Code::PermissionDenied => "没有备份或恢复权限，请核对来源和目标设备的授权",
            Code::AlreadyExists if lower => "下位机正在处理恢复任务，请等待重启后查询结果",
            Code::Aborted => "配置或备份版本已变化，请重新读取并预演",
            Code::FailedPrecondition => "请核实设备接入、双方铭牌编号、当前配置备份及预演有效期",
            Code::NotFound => match self {
                Self::Prepare | Self::Authorize => "平台未找到所选设备或备份版本，请刷新备份历史",
                _ if lower => "下位机未找到所需的配置记录，请核对连接目标",
                _ => "平台未找到设备，请核对设备备案和当前账号",
            },
            Code::DeadlineExceeded if lower => "下位机响应超时，请检查设备连接及重启状态",
            Code::DeadlineExceeded => "平台响应超时，请检查上位机到平台的连接",
            Code::Unavailable if lower => "下位机备份服务暂不可用，请检查设备连接或等待重启完成",
            Code::Unavailable => "平台备份服务暂不可用，请检查上位机到平台的连接",
            Code::ResourceExhausted if lower => "下位机备份资源不足或配置超出限制",
            Code::ResourceExhausted => "平台备份服务繁忙或配置超出限制",
            _ if lower => "下位机未能完成操作，请核对设备状态和版本",
            _ => "平台未能完成操作，请核对平台状态和授权",
        }
    }
}
