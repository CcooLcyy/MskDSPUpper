//! 只发布分项状态。持久记录不含配置内容、装置错误原文或可重放的许可。
use super::*;

pub(super) const BUSINESS: u32 = 1;
pub(super) const DISPATCH: u32 = 2;
pub(super) const VERTICAL: u32 = 4;
const TOP_LEVEL: u32 = BUSINESS | DISPATCH | VERTICAL;
// 与 backup.proto 的 scope_mask 一致。位 3 到 10 为协议、控制组、计算和控制编排。
const MODULES: u32 = 0x07f8;
const ROUTES: u32 = 1 << 11;
const STARTUP: u32 = 1 << 12;
const RELATED_ROUTES: u32 = 1 << 13;
const DETAILS: u32 = MODULES | ROUTES | STARTUP | RELATED_ROUTES;

// 新请求中的业务必须明确选择明细。旧业务位单独发送会连带恢复自启，禁止降级。
pub(super) fn valid_selection(value: u32) -> bool {
    if value == 0 || value & !(TOP_LEVEL | DETAILS) != 0 {
        return false;
    }
    if value & BUSINESS == 0 {
        return value & DETAILS == 0;
    }
    value & (MODULES | ROUTES) != 0
        && (value & RELATED_ROUTES == 0 || (value & ROUTES != 0 && value & MODULES != 0))
}

// 历史回执的 1..7 仍可查询，不能用来确认新的业务明细请求。
pub(super) fn valid_receipt_mask(value: u32) -> bool {
    (1..=TOP_LEVEL).contains(&value) || valid_selection(value)
}

pub(super) fn business_only(value: u32) -> bool {
    value & TOP_LEVEL == BUSINESS
}

pub(super) fn mask(
    business: bool,
    dispatch: bool,
    vertical: bool,
    business_mask: u32,
) -> Outcome<u32> {
    let value = (u32::from(business) * BUSINESS)
        | (u32::from(dispatch) * DISPATCH)
        | (u32::from(vertical) * VERTICAL)
        | business_mask;
    if value == 0 {
        return Err("请至少选择一项恢复内容");
    }
    if business_mask & !DETAILS != 0 || !valid_selection(value) {
        return Err("业务恢复范围无效，请重新选择业务模块和数据路由");
    }
    Ok(value)
}

#[derive(Clone, Copy, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Stage {
    #[default]
    Waiting,
    Running,
    Unchanged,
    Changed,
    Incomplete,
    Skipped,
}

#[derive(Clone, Copy, Serialize, Deserialize)]
pub(super) struct Record {
    pub mask: u32,
    pub pending_seen: bool,
    dispatch: Stage,
    vertical: Stage,
}

#[derive(Clone, Copy, Serialize)]
struct Section {
    state: &'static str,
    message: &'static str,
}

fn part(state: &'static str, message: &'static str) -> Section {
    Section { state, message }
}

#[derive(Clone, Copy, Serialize)]
pub struct Sections {
    #[serde(skip_serializing_if = "Option::is_none")]
    business: Option<Section>,
    #[serde(skip_serializing_if = "Option::is_none")]
    dispatch: Option<Section>,
    #[serde(skip_serializing_if = "Option::is_none")]
    vertical: Option<Section>,
}

impl Record {
    pub fn new(mask: u32) -> Self {
        Self {
            mask,
            pending_seen: false,
            dispatch: Stage::Waiting,
            vertical: Stage::Waiting,
        }
    }

    pub fn interrupt(&mut self) {
        for stage in [&mut self.dispatch, &mut self.vertical] {
            match stage {
                Stage::Running => *stage = Stage::Incomplete,
                Stage::Waiting => *stage = Stage::Skipped,
                _ => {}
            }
        }
    }

    pub fn sections(&self, dsp: &str, live: bool) -> Sections {
        let local = match dsp {
            "checking" => part("waiting", "正在核对目标备份和恢复许可"),
            "submitting" => part("running", "正在向 DSP 提交恢复请求"),
            "pending" => part("running", "等待 DSP 应用重启并回读配置"),
            "rolled_back" => part("rolled_back", "DSP 已回滚至恢复前的配置"),
            "rollback_failed" => part("failed", "DSP 回滚失败，请先检查设备"),
            "failed" => part("failed", "DSP 未完成恢复"),
            "not_accepted" => part("skipped", "DSP 明确未受理，本次未执行"),
            _ => part("uncertain", "尚未确认 DSP 回执，请查询原请求"),
        };
        let business = (self.mask & BUSINESS != 0).then(|| match dsp {
            "applied" => part("completed", "所选 DSP 业务配置已应用并回读一致"),
            _ => local,
        });
        let dispatch = (self.mask & DISPATCH != 0).then(|| {
            if dsp != "applied" {
                return local;
            }
            match self.dispatch {
                Stage::Waiting if live => part("waiting", "拨号已回读，等待核对地址脚本"),
                Stage::Running if live => part("running", "拨号已回读，正在核对或部署地址脚本"),
                Stage::Changed => part("completed", "拨号已回读，脚本已部署，等待 PPP 上线"),
                Stage::Unchanged => part("completed", "拨号已回读，保留目标地址脚本"),
                Stage::Skipped => part("incomplete", "拨号已回读，未执行地址脚本核对"),
                Stage::Incomplete => part("incomplete", "拨号已回读，地址脚本核对或部署未完成，请检查现场"),
                _ => part("uncertain", "拨号已回读，地址脚本缺少完成回执，请核实"),
            }
        });
        let vertical = (self.mask & VERTICAL != 0).then(|| {
            if matches!(dsp, "rolled_back" | "rollback_failed" | "failed" | "not_accepted") {
                return part("skipped", "DSP 未完成恢复，未写入纵密装置");
            }
            if !matches!(dsp, "applied" | "authorized") {
                if matches!(self.vertical, Stage::Skipped) {
                    return part("skipped", "未确认 DSP 回执，未写入纵密装置");
                }
                return if live || dsp == "pending" {
                    part("waiting", "等待 DSP 确认原请求")
                } else {
                    part("uncertain", "尚未确认 DSP 回执，请先查询原请求")
                };
            }
            match self.vertical {
                Stage::Waiting if live => part("waiting", "等待核对纵密装置"),
                Stage::Running if live => part("running", "正在核对或写回纵密配置和证书"),
                Stage::Changed => part("completed", "纵密已回读，请在系统管理员工作台确认重启装置"),
                Stage::Unchanged => part("completed", "纵密配置和证书已核对"),
                Stage::Skipped => part("skipped", "未执行纵密装置写入"),
                Stage::Incomplete => part("incomplete", "装置操作未完成，可能已部分写入，请检查现场"),
                _ => part("uncertain", "缺少装置完成回执，请核实纵密配置和证书"),
            }
        });
        Sections {
            business,
            dispatch,
            vertical,
        }
    }
}

// 传输锁保证同一时刻只有一个确认流程。读取进度不等待该锁，也不访问平台或设备。
pub(super) struct Snapshot {
    target: TargetKey,
    request: String,
    sections: Sections,
}

impl BackupTasks {
    pub(super) fn progress_for(&self, target: &TargetKey, id: &str) -> Option<Sections> {
        let slot = self.progress.lock();
        let snapshot = slot.as_ref()?;
        (snapshot.target == *target && snapshot.request == id).then_some(snapshot.sections)
    }
}

pub(super) struct Live<'a> {
    tasks: &'a BackupTasks,
    pub record: Record,
}

impl<'a> Live<'a> {
    pub fn start(tasks: &'a BackupTasks, target: &TargetKey, id: &str, mask: u32) -> Self {
        let record = Record::new(mask);
        *tasks.progress.lock() = Some(Snapshot {
            target: target.clone(),
            request: id.into(),
            sections: record.sections("checking", true),
        });
        Self { tasks, record }
    }

    pub fn publish(&self, state: &str) {
        if let Some(slot) = self.tasks.progress.lock().as_mut() {
            slot.sections = self.record.sections(state, true);
        }
    }

    pub fn step(&mut self, scope: u32, stage: Stage) {
        match scope {
            DISPATCH => self.record.dispatch = stage,
            VERTICAL => self.record.vertical = stage,
            _ => unreachable!("只有专网脚本和纵密装置在上位机执行"),
        }
        self.publish_applied();
    }

    pub fn publish_applied(&self) {
        self.publish(if self.record.mask == VERTICAL {
            "authorized"
        } else {
            "applied"
        });
    }
}

impl Drop for Live<'_> {
    fn drop(&mut self) {
        self.tasks.progress.lock().take();
    }
}
