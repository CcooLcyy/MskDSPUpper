use std::{
    fs,
    path::{Path, PathBuf},
};

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;

use prost::Message;
use serde::{Deserialize, Serialize};

use crate::{
    commands::{
        agc::GroupConfigDto as AgcGroupConfigDto,
        agc::GroupControlProfileDto as AgcControlProfileDto,
        avc::GroupConfigDto as AvcGroupConfigDto,
        calc::CalcGroupConfigDto,
        dlt645::{Dlt645BlockDto, Dlt645LinkConfigDto, Dlt645MqttConfigDto, Dlt645PointDto},
        iec104::{LinkConfigDto as Iec104LinkConfigDto, PointDto as Iec104PointDto},
        modbus_rtu::{ModbusLinkConfigDto, ModbusMqttConfigDto, ModbusPointDto},
        modbus_tcp::ModbusTcpLinkConfigDto,
    },
    proto::{
        config_pusher_proto::{
            AgcConfig, AgcGroupTask, AvcConfig, AvcGroupTask, CalcConfig, CalcGroupTask, Config,
            DataCenterEndpoint, DataCenterRoute, DataCenterRoutes, Dlt645Config, Dlt645LinkTask,
            Iec104Config, Iec104LinkTask, ModbusRtuConfig, ModbusRtuLinkTask, ModbusTcpConfig,
            ModbusTcpLinkTask,
        },
        export_config_proto::{
            DataBusConfig as ExportDataBusConfig, DataBusConnTags, DataBusConnection,
            ExportMetadata, FullConfigExport, ModuleStartup, SourceInfo,
        },
    },
};

const EXPORT_EXTENSION: &str = "mskcfg";
const MODULE_STARTUP_SOURCE_RUNNING_MODULE_INFO: i32 = 1;
const EXPORT_SCOPE_UNSPECIFIED: i32 = 0;
const EXPORT_SCOPE_FULL: i32 = 1;
const EXPORT_SCOPE_PARTIAL: i32 = 2;

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct FullConfigExportSnapshotDto {
    pub schema_version: u32,
    pub exported_at: String,
    pub source: ExportSourceDto,
    pub module_startup: ModuleStartupDto,
    pub config: FullConfigExportConfigDto,
    #[serde(default)]
    pub agc_control_profiles: Vec<AgcControlProfileDto>,
    #[serde(default)]
    pub metadata: ExportMetadataDto,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ExportSourceDto {
    pub manager_addr: String,
    pub app_version: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ModuleStartupDto {
    pub source: String,
    pub modules: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone, Default)]
pub struct ExportMetadataDto {
    pub scope: String,
    pub included_sections: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct FullConfigExportConfigDto {
    pub iec104: Iec104ExportConfigDto,
    pub modbus_rtu: ModbusRtuExportConfigDto,
    #[serde(default)]
    pub modbus_tcp: ModbusTcpExportConfigDto,
    pub dlt645: Dlt645ExportConfigDto,
    pub agc: AgcExportConfigDto,
    #[serde(default)]
    pub avc: AvcExportConfigDto,
    #[serde(default)]
    pub calc: CalcExportConfigDto,
    pub data_bus: DataBusExportConfigDto,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Iec104ExportConfigDto {
    pub links: Vec<Iec104ExportTaskDto>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Iec104ExportTaskDto {
    pub link: Iec104LinkRequestDto,
    pub point_table: Iec104PointTableRequestDto,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Iec104LinkRequestDto {
    pub config: Iec104LinkConfigDto,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Iec104PointTableRequestDto {
    pub conn_name: String,
    pub points: Vec<Iec104PointDto>,
    pub replace: bool,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ModbusRtuExportConfigDto {
    pub mqtt: Option<ModbusMqttConfigDto>,
    pub links: Vec<ModbusRtuExportTaskDto>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ModbusRtuExportTaskDto {
    pub link: ModbusRtuLinkRequestDto,
    pub point_table: ModbusRtuPointTableRequestDto,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ModbusRtuLinkRequestDto {
    pub config: ModbusLinkConfigDto,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ModbusRtuPointTableRequestDto {
    pub conn_name: String,
    pub points: Vec<ModbusPointDto>,
    pub replace: bool,
    #[serde(default)]
    pub template_bindings_json: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone, Default)]
pub struct ModbusTcpExportConfigDto {
    pub links: Vec<ModbusTcpExportTaskDto>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ModbusTcpExportTaskDto {
    pub link: ModbusTcpLinkRequestDto,
    pub point_table: ModbusTcpPointTableRequestDto,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ModbusTcpLinkRequestDto {
    pub config: ModbusTcpLinkConfigDto,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ModbusTcpPointTableRequestDto {
    pub conn_name: String,
    pub points: Vec<ModbusPointDto>,
    pub replace: bool,
    #[serde(default)]
    pub template_bindings_json: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Dlt645ExportConfigDto {
    pub mqtt: Option<Dlt645MqttConfigDto>,
    pub links: Vec<Dlt645ExportTaskDto>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Dlt645ExportTaskDto {
    pub link: Dlt645LinkRequestDto,
    pub point_table: Dlt645PointTableRequestDto,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Dlt645LinkRequestDto {
    pub config: Dlt645LinkConfigDto,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Dlt645PointTableRequestDto {
    pub conn_name: String,
    pub points: Vec<Dlt645PointDto>,
    pub blocks: Vec<Dlt645BlockDto>,
    pub replace: bool,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct AgcExportConfigDto {
    pub groups: Vec<AgcExportTaskDto>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct AgcExportTaskDto {
    pub upsert: AgcUpsertRequestDto,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct AgcUpsertRequestDto {
    pub config: AgcGroupConfigDto,
}

#[derive(Debug, Serialize, Deserialize, Clone, Default)]
pub struct AvcExportConfigDto {
    pub groups: Vec<AvcExportTaskDto>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct AvcExportTaskDto {
    pub upsert: AvcUpsertRequestDto,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct AvcUpsertRequestDto {
    pub config: AvcGroupConfigDto,
}

#[derive(Debug, Serialize, Deserialize, Clone, Default)]
pub struct CalcExportConfigDto {
    pub groups: Vec<CalcExportTaskDto>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct CalcExportTaskDto {
    pub upsert: CalcUpsertRequestDto,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct CalcUpsertRequestDto {
    pub config: CalcGroupConfigDto,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct DataBusExportConfigDto {
    #[serde(default)]
    pub connections: Vec<DataBusConnectionDto>,
    #[serde(default)]
    pub conn_tags: Vec<DataBusConnTagsDto>,
    pub routes: DataBusRoutesDto,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct DataBusConnectionDto {
    pub module_name: String,
    pub conn_name: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct DataBusConnTagsDto {
    pub module_name: String,
    pub conn_name: String,
    pub tags: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct DataBusRoutesDto {
    pub replace: bool,
    pub items: Vec<StableDataBusRouteDto>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct StableDataBusRouteDto {
    pub src: StableDataBusEndpointDto,
    pub dst: StableDataBusEndpointDto,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct StableDataBusEndpointDto {
    pub module_name: String,
    pub conn_name: String,
    pub tag: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conn_id: Option<u32>,
}

impl FullConfigExportSnapshotDto {
    fn to_proto(&self) -> Result<FullConfigExport, String> {
        Ok(FullConfigExport {
            schema_version: self.schema_version,
            exported_at: self.exported_at.clone(),
            source: Some(self.source.to_proto()),
            module_startup: Some(self.module_startup.to_proto()?),
            config: Some(self.config.to_proto()?),
            data_bus: Some(self.config.data_bus.to_proto()),
            metadata: Some(self.metadata.to_proto()?),
            agc_control_profiles: self
                .agc_control_profiles
                .iter()
                .map(AgcControlProfileDto::to_proto)
                .collect(),
        })
    }

    fn from_proto(export: FullConfigExport) -> Result<Self, String> {
        if export.schema_version == 0 {
            return Err("Invalid config export: schema_version must be greater than 0".to_string());
        }

        Ok(Self {
            schema_version: export.schema_version,
            exported_at: export.exported_at,
            source: export
                .source
                .map(ExportSourceDto::from_proto)
                .unwrap_or_else(|| ExportSourceDto {
                    manager_addr: String::new(),
                    app_version: None,
                }),
            module_startup: ModuleStartupDto::from_proto(export.module_startup)?,
            config: FullConfigExportConfigDto::from_proto(export.config, export.data_bus)?,
            agc_control_profiles: export
                .agc_control_profiles
                .into_iter()
                .map(Into::into)
                .collect(),
            metadata: ExportMetadataDto::from_proto(export.metadata)?,
        })
    }
}

impl ExportSourceDto {
    fn to_proto(&self) -> SourceInfo {
        SourceInfo {
            manager_addr: self.manager_addr.clone(),
            app_version: self.app_version.clone(),
        }
    }

    fn from_proto(source: SourceInfo) -> Self {
        Self {
            manager_addr: source.manager_addr,
            app_version: source.app_version,
        }
    }
}

impl ModuleStartupDto {
    fn to_proto(&self) -> Result<ModuleStartup, String> {
        let source = match self.source.as_str() {
            "get_running_module_info" => MODULE_STARTUP_SOURCE_RUNNING_MODULE_INFO,
            other => {
                return Err(format!(
                    "Unsupported module_startup.source value for export: {other}"
                ))
            }
        };

        Ok(ModuleStartup {
            source,
            modules: self.modules.clone(),
        })
    }

    fn from_proto(startup: Option<ModuleStartup>) -> Result<Self, String> {
        let Some(startup) = startup else {
            return Ok(Self {
                source: String::new(),
                modules: Vec::new(),
            });
        };

        let source = match startup.source {
            MODULE_STARTUP_SOURCE_RUNNING_MODULE_INFO => "get_running_module_info".to_string(),
            0 => String::new(),
            other => {
                return Err(format!(
                    "Unsupported module_startup.source value in config export: {other}"
                ))
            }
        };

        Ok(Self {
            source,
            modules: startup.modules,
        })
    }
}

impl ExportMetadataDto {
    fn to_proto(&self) -> Result<ExportMetadata, String> {
        let scope = match self.scope.as_str() {
            "" | "full" => EXPORT_SCOPE_FULL,
            "partial" => EXPORT_SCOPE_PARTIAL,
            other => return Err(format!("Unsupported export metadata.scope value: {other}")),
        };

        Ok(ExportMetadata {
            scope,
            included_sections: self.included_sections.clone(),
        })
    }

    fn from_proto(metadata: Option<ExportMetadata>) -> Result<Self, String> {
        let Some(metadata) = metadata else {
            return Ok(Self {
                scope: "full".to_string(),
                included_sections: Vec::new(),
            });
        };

        let scope = match metadata.scope {
            EXPORT_SCOPE_UNSPECIFIED | EXPORT_SCOPE_FULL => "full".to_string(),
            EXPORT_SCOPE_PARTIAL => "partial".to_string(),
            other => return Err(format!("Unsupported export metadata.scope value: {other}")),
        };

        Ok(Self {
            scope,
            included_sections: metadata.included_sections,
        })
    }
}

impl FullConfigExportConfigDto {
    fn to_proto(&self) -> Result<Config, String> {
        Ok(Config {
            iec104: Some(self.iec104.to_proto()),
            modbus_rtu: Some(self.modbus_rtu.to_proto()),
            modbus_tcp: Some(self.modbus_tcp.to_proto()),
            dlt645: Some(self.dlt645.to_proto()),
            agc: Some(self.agc.to_proto()),
            avc: Some(self.avc.to_proto()),
            calc: Some(self.calc.to_proto()?),
            iec61850: None,
            control_orchestrator: None,
        })
    }

    fn from_proto(
        config: Option<Config>,
        data_bus: Option<ExportDataBusConfig>,
    ) -> Result<Self, String> {
        let config = config.unwrap_or(Config {
            iec104: None,
            modbus_rtu: None,
            modbus_tcp: None,
            dlt645: None,
            agc: None,
            avc: None,
            calc: None,
            iec61850: None,
            control_orchestrator: None,
        });

        Ok(Self {
            iec104: Iec104ExportConfigDto::from_proto(config.iec104)?,
            modbus_rtu: ModbusRtuExportConfigDto::from_proto(config.modbus_rtu)?,
            modbus_tcp: ModbusTcpExportConfigDto::from_proto(config.modbus_tcp)?,
            dlt645: Dlt645ExportConfigDto::from_proto(config.dlt645)?,
            agc: AgcExportConfigDto::from_proto(config.agc)?,
            avc: AvcExportConfigDto::from_proto(config.avc)?,
            calc: CalcExportConfigDto::from_proto(config.calc)?,
            data_bus: DataBusExportConfigDto::from_proto(data_bus)?,
        })
    }
}

impl Iec104ExportConfigDto {
    fn to_proto(&self) -> Iec104Config {
        Iec104Config {
            links: self.links.iter().map(|task| task.to_proto()).collect(),
        }
    }

    fn from_proto(config: Option<Iec104Config>) -> Result<Self, String> {
        let Some(config) = config else {
            return Ok(Self { links: Vec::new() });
        };

        Ok(Self {
            links: config
                .links
                .into_iter()
                .enumerate()
                .map(|(index, task)| Iec104ExportTaskDto::from_proto(index, task))
                .collect::<Result<Vec<_>, _>>()?,
        })
    }
}

impl Iec104ExportTaskDto {
    fn to_proto(&self) -> Iec104LinkTask {
        Iec104LinkTask {
            link: Some(crate::proto::iec104_proto::UpsertLinkRequest {
                config: Some(self.link.config.to_proto()),
                create_only: false,
            }),
            point_table: Some(crate::proto::iec104_proto::UpsertPointTableRequest {
                conn_name: self.point_table.conn_name.clone(),
                expected_revision: None,
                points: self
                    .point_table
                    .points
                    .iter()
                    .map(|point| point.to_proto())
                    .collect(),
                replace: self.point_table.replace,
            }),
            start: false,
        }
    }

    fn from_proto(index: usize, task: Iec104LinkTask) -> Result<Self, String> {
        let link = task
            .link
            .ok_or_else(|| format!("IEC104 export task #{index} is missing link"))?;
        let config = link
            .config
            .ok_or_else(|| format!("IEC104 export task #{index} is missing link.config"))?;
        let fallback_conn_name = config.conn_name.clone();

        let point_table = match task.point_table {
            Some(point_table) => Iec104PointTableRequestDto {
                conn_name: if point_table.conn_name.is_empty() {
                    fallback_conn_name
                } else {
                    point_table.conn_name
                },
                points: point_table.points.into_iter().map(Into::into).collect(),
                replace: point_table.replace,
            },
            None => Iec104PointTableRequestDto {
                conn_name: fallback_conn_name,
                points: Vec::new(),
                replace: false,
            },
        };

        Ok(Self {
            link: Iec104LinkRequestDto {
                config: config.into(),
            },
            point_table,
        })
    }
}

impl ModbusRtuExportConfigDto {
    fn to_proto(&self) -> ModbusRtuConfig {
        ModbusRtuConfig {
            links: self.links.iter().map(|task| task.to_proto()).collect(),
            mqtt: self.mqtt.as_ref().map(|mqtt| mqtt.to_proto()),
        }
    }

    fn from_proto(config: Option<ModbusRtuConfig>) -> Result<Self, String> {
        let Some(config) = config else {
            return Ok(Self {
                mqtt: None,
                links: Vec::new(),
            });
        };

        Ok(Self {
            mqtt: config.mqtt.map(Into::into),
            links: config
                .links
                .into_iter()
                .enumerate()
                .map(|(index, task)| ModbusRtuExportTaskDto::from_proto(index, task))
                .collect::<Result<Vec<_>, _>>()?,
        })
    }
}

impl ModbusRtuExportTaskDto {
    fn to_proto(&self) -> ModbusRtuLinkTask {
        ModbusRtuLinkTask {
            link: Some(crate::proto::modbus_rtu_proto::UpsertLinkRequest {
                config: Some(self.link.config.to_proto()),
                create_only: false,
                expected_config: None,
                expected_point_table_revision: None,
            }),
            point_table: Some(crate::proto::modbus_rtu_proto::UpsertPointTableRequest {
                conn_name: self.point_table.conn_name.clone(),
                points: self
                    .point_table
                    .points
                    .iter()
                    .map(|point| point.to_proto())
                    .collect(),
                replace: self.point_table.replace,
                expected_revision: None,
                template_bindings_json: self.point_table.template_bindings_json.clone(),
                expected_link_config: None,
            }),
            start: false,
        }
    }

    fn from_proto(index: usize, task: ModbusRtuLinkTask) -> Result<Self, String> {
        let link = task
            .link
            .ok_or_else(|| format!("Modbus RTU export task #{index} is missing link"))?;
        let config = link
            .config
            .ok_or_else(|| format!("Modbus RTU export task #{index} is missing link.config"))?;
        let fallback_conn_name = config.conn_name.clone();

        let point_table = match task.point_table {
            Some(point_table) => ModbusRtuPointTableRequestDto {
                conn_name: if point_table.conn_name.is_empty() {
                    fallback_conn_name
                } else {
                    point_table.conn_name
                },
                points: point_table.points.into_iter().map(Into::into).collect(),
                replace: point_table.replace,
                template_bindings_json: point_table.template_bindings_json,
            },
            None => ModbusRtuPointTableRequestDto {
                conn_name: fallback_conn_name,
                points: Vec::new(),
                replace: false,
                template_bindings_json: None,
            },
        };

        Ok(Self {
            link: ModbusRtuLinkRequestDto {
                config: config.into(),
            },
            point_table,
        })
    }
}

impl ModbusTcpExportConfigDto {
    fn to_proto(&self) -> ModbusTcpConfig {
        ModbusTcpConfig {
            links: self
                .links
                .iter()
                .map(ModbusTcpExportTaskDto::to_proto)
                .collect(),
        }
    }

    fn from_proto(config: Option<ModbusTcpConfig>) -> Result<Self, String> {
        let Some(config) = config else {
            return Ok(Self::default());
        };

        Ok(Self {
            links: config
                .links
                .into_iter()
                .enumerate()
                .map(|(index, task)| ModbusTcpExportTaskDto::from_proto(index, task))
                .collect::<Result<Vec<_>, _>>()?,
        })
    }
}

impl ModbusTcpExportTaskDto {
    fn to_proto(&self) -> ModbusTcpLinkTask {
        ModbusTcpLinkTask {
            link: Some(crate::proto::modbus_tcp_proto::UpsertLinkRequest {
                config: Some(self.link.config.to_proto()),
                create_only: false,
                expected_config: None,
                expected_point_table_revision: None,
            }),
            point_table: Some(crate::proto::modbus_tcp_proto::UpsertPointTableRequest {
                conn_name: self.point_table.conn_name.clone(),
                points: self
                    .point_table
                    .points
                    .iter()
                    .map(ModbusPointDto::to_proto)
                    .collect(),
                replace: self.point_table.replace,
                expected_revision: None,
                template_bindings_json: self.point_table.template_bindings_json.clone(),
                expected_link_config: None,
            }),
            start: false,
        }
    }

    fn from_proto(index: usize, task: ModbusTcpLinkTask) -> Result<Self, String> {
        let link = task
            .link
            .ok_or_else(|| format!("ModbusTCP 导出任务第 {} 项缺少 link", index + 1))?;
        let config = link
            .config
            .ok_or_else(|| format!("ModbusTCP 导出任务第 {} 项缺少 link.config", index + 1))?;
        let fallback_conn_name = config.conn_name.clone();
        let point_table = match task.point_table {
            Some(point_table) => ModbusTcpPointTableRequestDto {
                conn_name: if point_table.conn_name.is_empty() {
                    fallback_conn_name
                } else {
                    point_table.conn_name
                },
                points: point_table.points.into_iter().map(Into::into).collect(),
                replace: point_table.replace,
                template_bindings_json: point_table.template_bindings_json,
            },
            None => ModbusTcpPointTableRequestDto {
                conn_name: fallback_conn_name,
                points: Vec::new(),
                replace: false,
                template_bindings_json: None,
            },
        };

        Ok(Self {
            link: ModbusTcpLinkRequestDto {
                config: config.into(),
            },
            point_table,
        })
    }
}

impl Dlt645ExportConfigDto {
    fn to_proto(&self) -> Dlt645Config {
        Dlt645Config {
            mqtt: self.mqtt.as_ref().map(|mqtt| mqtt.to_proto()),
            links: self.links.iter().map(|task| task.to_proto()).collect(),
        }
    }

    fn from_proto(config: Option<Dlt645Config>) -> Result<Self, String> {
        let Some(config) = config else {
            return Ok(Self {
                mqtt: None,
                links: Vec::new(),
            });
        };

        Ok(Self {
            mqtt: config.mqtt.map(Into::into),
            links: config
                .links
                .into_iter()
                .enumerate()
                .map(|(index, task)| Dlt645ExportTaskDto::from_proto(index, task))
                .collect::<Result<Vec<_>, _>>()?,
        })
    }
}

impl Dlt645ExportTaskDto {
    fn to_proto(&self) -> Dlt645LinkTask {
        Dlt645LinkTask {
            link: Some(crate::proto::dlt645_proto::UpsertLinkRequest {
                config: Some(self.link.config.to_proto()),
                create_only: false,
            }),
            point_table: Some(crate::proto::dlt645_proto::UpsertPointTableRequest {
                conn_name: self.point_table.conn_name.clone(),
                expected_revision: None,
                points: self
                    .point_table
                    .points
                    .iter()
                    .map(|point| point.to_proto())
                    .collect(),
                replace: self.point_table.replace,
                blocks: self
                    .point_table
                    .blocks
                    .iter()
                    .map(|block| block.to_proto())
                    .collect(),
            }),
            start: false,
            device_nos: Vec::new(),
        }
    }

    fn from_proto(index: usize, task: Dlt645LinkTask) -> Result<Self, String> {
        if !task.device_nos.is_empty() {
            return Err(format!(
                "DLT645 export task #{index} uses device_nos expansion, which is not supported by the current import DTO"
            ));
        }

        let link = task
            .link
            .ok_or_else(|| format!("DLT645 export task #{index} is missing link"))?;
        let config = link
            .config
            .ok_or_else(|| format!("DLT645 export task #{index} is missing link.config"))?;
        let fallback_conn_name = config.conn_name.clone();

        let point_table = match task.point_table {
            Some(point_table) => Dlt645PointTableRequestDto {
                conn_name: if point_table.conn_name.is_empty() {
                    fallback_conn_name
                } else {
                    point_table.conn_name
                },
                points: point_table.points.into_iter().map(Into::into).collect(),
                blocks: point_table.blocks.into_iter().map(Into::into).collect(),
                replace: point_table.replace,
            },
            None => Dlt645PointTableRequestDto {
                conn_name: fallback_conn_name,
                points: Vec::new(),
                blocks: Vec::new(),
                replace: false,
            },
        };

        Ok(Self {
            link: Dlt645LinkRequestDto {
                config: config.into(),
            },
            point_table,
        })
    }
}

impl AgcExportConfigDto {
    fn to_proto(&self) -> AgcConfig {
        AgcConfig {
            groups: self.groups.iter().map(|task| task.to_proto()).collect(),
        }
    }

    fn from_proto(config: Option<AgcConfig>) -> Result<Self, String> {
        let Some(config) = config else {
            return Ok(Self { groups: Vec::new() });
        };

        Ok(Self {
            groups: config
                .groups
                .into_iter()
                .enumerate()
                .map(|(index, task)| AgcExportTaskDto::from_proto(index, task))
                .collect::<Result<Vec<_>, _>>()?,
        })
    }
}

impl AgcExportTaskDto {
    fn to_proto(&self) -> AgcGroupTask {
        AgcGroupTask {
            upsert: Some(crate::proto::agc_proto::UpsertGroupRequest {
                config: Some(self.upsert.config.to_proto()),
                create_only: false,
            }),
            start: false,
        }
    }

    fn from_proto(index: usize, task: AgcGroupTask) -> Result<Self, String> {
        let upsert = task
            .upsert
            .ok_or_else(|| format!("AGC export group #{index} is missing upsert"))?;
        let config = upsert
            .config
            .ok_or_else(|| format!("AGC export group #{index} is missing upsert.config"))?;

        Ok(Self {
            upsert: AgcUpsertRequestDto {
                config: config.into(),
            },
        })
    }
}

impl CalcExportConfigDto {
    fn to_proto(&self) -> Result<CalcConfig, String> {
        Ok(CalcConfig {
            groups: self
                .groups
                .iter()
                .map(CalcExportTaskDto::to_proto)
                .collect::<Result<Vec<_>, _>>()?,
        })
    }

    fn from_proto(config: Option<CalcConfig>) -> Result<Self, String> {
        let Some(config) = config else {
            return Ok(Self { groups: Vec::new() });
        };

        Ok(Self {
            groups: config
                .groups
                .into_iter()
                .enumerate()
                .map(|(index, task)| CalcExportTaskDto::from_proto(index, task))
                .collect::<Result<Vec<_>, _>>()?,
        })
    }
}

impl CalcExportTaskDto {
    fn to_proto(&self) -> Result<CalcGroupTask, String> {
        Ok(CalcGroupTask {
            upsert: Some(crate::proto::calc_proto::UpsertGroupRequest {
                config: Some(self.upsert.config.to_proto()?),
                create_only: false,
            }),
            start: false,
        })
    }

    fn from_proto(index: usize, task: CalcGroupTask) -> Result<Self, String> {
        let upsert = task
            .upsert
            .ok_or_else(|| format!("Calc 导出计算组第 {} 项缺少 upsert", index + 1))?;
        let config = upsert
            .config
            .ok_or_else(|| format!("Calc 导出计算组第 {} 项缺少 upsert.config", index + 1))?;

        Ok(Self {
            upsert: CalcUpsertRequestDto {
                config: config.into(),
            },
        })
    }
}

impl AvcExportConfigDto {
    fn to_proto(&self) -> AvcConfig {
        AvcConfig {
            groups: self.groups.iter().map(|task| task.to_proto()).collect(),
        }
    }

    fn from_proto(config: Option<AvcConfig>) -> Result<Self, String> {
        let Some(config) = config else {
            return Ok(Self { groups: Vec::new() });
        };

        Ok(Self {
            groups: config
                .groups
                .into_iter()
                .enumerate()
                .map(|(index, task)| AvcExportTaskDto::from_proto(index, task))
                .collect::<Result<Vec<_>, _>>()?,
        })
    }
}

impl AvcExportTaskDto {
    fn to_proto(&self) -> AvcGroupTask {
        AvcGroupTask {
            upsert: Some(crate::proto::avc_proto::UpsertGroupRequest {
                config: Some(self.upsert.config.to_proto()),
                create_only: false,
            }),
            start: false,
        }
    }

    fn from_proto(index: usize, task: AvcGroupTask) -> Result<Self, String> {
        let upsert = task
            .upsert
            .ok_or_else(|| format!("AVC export group #{index} is missing upsert"))?;
        let config = upsert
            .config
            .ok_or_else(|| format!("AVC export group #{index} is missing upsert.config"))?;

        Ok(Self {
            upsert: AvcUpsertRequestDto {
                config: config.into(),
            },
        })
    }
}

impl DataBusExportConfigDto {
    fn to_proto(&self) -> ExportDataBusConfig {
        ExportDataBusConfig {
            routes: Some(self.routes.to_proto()),
            connections: self
                .connections
                .iter()
                .map(|connection| DataBusConnection {
                    module_name: connection.module_name.clone(),
                    conn_name: connection.conn_name.clone(),
                })
                .collect(),
            conn_tags: self
                .conn_tags
                .iter()
                .map(|tags| DataBusConnTags {
                    module_name: tags.module_name.clone(),
                    conn_name: tags.conn_name.clone(),
                    tags: tags.tags.clone(),
                })
                .collect(),
        }
    }

    fn from_proto(data_bus: Option<ExportDataBusConfig>) -> Result<Self, String> {
        Ok(Self {
            connections: data_bus
                .as_ref()
                .map(|config| {
                    config
                        .connections
                        .iter()
                        .map(|connection| DataBusConnectionDto {
                            module_name: connection.module_name.clone(),
                            conn_name: connection.conn_name.clone(),
                        })
                        .collect()
                })
                .unwrap_or_default(),
            conn_tags: data_bus
                .as_ref()
                .map(|config| {
                    config
                        .conn_tags
                        .iter()
                        .map(|tags| DataBusConnTagsDto {
                            module_name: tags.module_name.clone(),
                            conn_name: tags.conn_name.clone(),
                            tags: tags.tags.clone(),
                        })
                        .collect()
                })
                .unwrap_or_default(),
            routes: DataBusRoutesDto::from_proto(data_bus.and_then(|config| config.routes))?,
        })
    }
}

impl DataBusRoutesDto {
    fn to_proto(&self) -> DataCenterRoutes {
        DataCenterRoutes {
            routes: self.items.iter().map(|route| route.to_proto()).collect(),
            replace: self.replace,
        }
    }

    fn from_proto(routes: Option<DataCenterRoutes>) -> Result<Self, String> {
        let Some(routes) = routes else {
            return Ok(Self {
                replace: false,
                items: Vec::new(),
            });
        };

        Ok(Self {
            replace: routes.replace,
            items: routes
                .routes
                .into_iter()
                .enumerate()
                .map(|(index, route)| StableDataBusRouteDto::from_proto(index, route))
                .collect::<Result<Vec<_>, _>>()?,
        })
    }
}

impl StableDataBusRouteDto {
    fn to_proto(&self) -> DataCenterRoute {
        DataCenterRoute {
            src: Some(self.src.to_proto()),
            dst: Some(self.dst.to_proto()),
        }
    }

    fn from_proto(index: usize, route: DataCenterRoute) -> Result<Self, String> {
        let src = route
            .src
            .ok_or_else(|| format!("Data bus route #{index} is missing src"))?;
        let dst = route
            .dst
            .ok_or_else(|| format!("Data bus route #{index} is missing dst"))?;

        Ok(Self {
            src: StableDataBusEndpointDto::from_proto(src),
            dst: StableDataBusEndpointDto::from_proto(dst),
        })
    }
}

impl StableDataBusEndpointDto {
    fn to_proto(&self) -> DataCenterEndpoint {
        DataCenterEndpoint {
            module_name: self.module_name.clone(),
            conn_name: self.conn_name.clone(),
            tag: self.tag.clone(),
        }
    }

    fn from_proto(endpoint: DataCenterEndpoint) -> Self {
        Self {
            module_name: endpoint.module_name,
            conn_name: endpoint.conn_name,
            tag: endpoint.tag,
            conn_id: None,
        }
    }
}

fn ensure_export_path(file_path: &str) -> Result<PathBuf, String> {
    let trimmed = file_path.trim();
    if trimmed.is_empty() {
        return Err("Export path cannot be empty".to_string());
    }

    let mut path = PathBuf::from(trimmed);
    if path.extension().is_none() {
        path.set_extension(EXPORT_EXTENSION);
    }

    Ok(path)
}

fn ensure_import_path(file_path: &str) -> Result<PathBuf, String> {
    let trimmed = file_path.trim();
    if trimmed.is_empty() {
        return Err("Import path cannot be empty".to_string());
    }

    Ok(PathBuf::from(trimmed))
}

fn ensure_script_path(file_path: &str) -> Result<PathBuf, String> {
    let trimmed = file_path.trim();
    if trimmed.is_empty() {
        return Err("脚本保存路径不能为空".to_string());
    }

    let mut path = PathBuf::from(trimmed);
    if path.extension().is_none() {
        path.set_extension("sh");
    }

    Ok(path)
}

fn write_export_file(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|err| err.to_string())?;
        }
    }

    fs::write(path, bytes).map_err(|err| err.to_string())
}

fn decode_full_config_export(bytes: &[u8]) -> Result<FullConfigExportSnapshotDto, String> {
    let export = FullConfigExport::decode(bytes).map_err(|err| {
        format!("Failed to decode .mskcfg file as FullConfigExport protobuf: {err}")
    })?;

    FullConfigExportSnapshotDto::from_proto(export)
}

fn read_full_config_export_snapshot(path: &Path) -> Result<FullConfigExportSnapshotDto, String> {
    let bytes = fs::read(path).map_err(|err| {
        format!(
            "Failed to read config export file '{}': {err}",
            path.display()
        )
    })?;
    decode_full_config_export(&bytes)
}

#[tauri::command]
pub async fn save_full_config_export(
    file_path: String,
    snapshot: FullConfigExportSnapshotDto,
) -> Result<String, String> {
    tracing::info!(file_path = %file_path, "开始导出上位机配置");
    let export = snapshot.to_proto()?;
    let final_path = ensure_export_path(&file_path)?;

    let mut bytes = Vec::with_capacity(export.encoded_len());
    export.encode(&mut bytes).map_err(|error| {
        tracing::error!(error = %error, "编码上位机配置导出文件失败");
        error.to_string()
    })?;
    write_export_file(&final_path, &bytes).map_err(|error| {
        tracing::error!(file_path = %final_path.display(), error = %error, "写入上位机配置导出文件失败");
        error
    })?;

    tracing::info!(file_path = %final_path.display(), bytes = bytes.len(), "上位机配置导出完成");
    Ok(final_path.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn save_vertical_security_script(
    file_path: String,
    content: String,
) -> Result<String, String> {
    let final_path = ensure_script_path(&file_path)?;
    if content.trim().is_empty() {
        return Err("纵密配置脚本内容不能为空".to_string());
    }

    tracing::info!(file_path = %final_path.display(), "开始保存纵密配置脚本");
    write_export_file(&final_path, content.as_bytes()).map_err(|error| {
        tracing::error!(file_path = %final_path.display(), error = %error, "写入纵密配置脚本失败");
        error
    })?;

    #[cfg(unix)]
    {
        let mut permissions = fs::metadata(&final_path)
            .map_err(|error| format!("读取纵密配置脚本权限失败: {error}"))?
            .permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(&final_path, permissions)
            .map_err(|error| format!("设置纵密配置脚本权限失败: {error}"))?;
    }

    tracing::info!(file_path = %final_path.display(), bytes = content.len(), "纵密配置脚本保存完成");
    Ok(final_path.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn load_full_config_export(
    file_path: String,
) -> Result<FullConfigExportSnapshotDto, String> {
    tracing::info!(file_path = %file_path, "开始导入上位机配置");
    let import_path = ensure_import_path(&file_path)?;
    let snapshot = read_full_config_export_snapshot(&import_path).map_err(|error| {
        tracing::error!(file_path = %import_path.display(), error = %error, "读取上位机配置导入文件失败");
        error
    })?;
    tracing::info!(file_path = %import_path.display(), "上位机配置导入文件读取完成");
    Ok(snapshot)
}

#[cfg(test)]
mod tests {
    // 备份往返保留模板来源，但目标设备保存版本不能沿用源设备的并发版本。
    #[test]
    fn modbus_exports_keep_provenance_without_source_device_revision() {
        let source = "{\"schema_version\":1,\"applications\":[]}".to_string();
        let rtu = super::ModbusRtuExportTaskDto::from_proto(
            0,
            crate::proto::config_pusher_proto::ModbusRtuLinkTask {
                link: Some(crate::proto::modbus_rtu_proto::UpsertLinkRequest {
                    config: Some(Default::default()),
                    ..Default::default()
                }),
                point_table: Some(crate::proto::modbus_rtu_proto::UpsertPointTableRequest {
                    expected_revision: Some(77),
                    template_bindings_json: Some(source.clone()),
                    replace: true,
                    ..Default::default()
                }),
                ..Default::default()
            },
        )
        .unwrap();
        let point_table = rtu.to_proto().point_table.unwrap();
        assert_eq!(point_table.expected_revision, None);
        assert_eq!(
            point_table.template_bindings_json.as_deref(),
            Some(source.as_str())
        );
        let tcp = super::ModbusTcpExportTaskDto::from_proto(
            0,
            crate::proto::config_pusher_proto::ModbusTcpLinkTask {
                link: Some(crate::proto::modbus_tcp_proto::UpsertLinkRequest {
                    config: Some(Default::default()),
                    ..Default::default()
                }),
                point_table: Some(crate::proto::modbus_tcp_proto::UpsertPointTableRequest {
                    expected_revision: Some(88),
                    template_bindings_json: Some(source.clone()),
                    replace: true,
                    ..Default::default()
                }),
                ..Default::default()
            },
        )
        .unwrap();
        let point_table = tcp.to_proto().point_table.unwrap();
        assert_eq!(point_table.expected_revision, None);
        assert_eq!(
            point_table.template_bindings_json.as_deref(),
            Some(source.as_str())
        );
    }
    use std::{
        fs,
        time::{SystemTime, UNIX_EPOCH},
    };

    use prost::Message;

    use super::{
        AgcExportConfigDto, AvcExportConfigDto, CalcExportConfigDto, DataBusExportConfigDto,
        DataBusRoutesDto, Dlt645ExportConfigDto, ExportMetadataDto, ExportSourceDto,
        FullConfigExportConfigDto, FullConfigExportSnapshotDto, Iec104ExportConfigDto,
        ModbusRtuExportConfigDto, ModbusTcpExportConfigDto, ModuleStartupDto,
    };

    #[test]
    fn ensure_export_path_appends_default_extension() {
        let path = super::ensure_export_path("C:\\temp\\demo-export").unwrap();
        assert_eq!(
            path.extension().and_then(|value| value.to_str()),
            Some("mskcfg")
        );
    }

    #[test]
    fn ensure_import_path_rejects_empty_value() {
        let err = super::ensure_import_path("   ").unwrap_err();
        assert_eq!(err, "Import path cannot be empty");
    }

    #[test]
    fn snapshot_round_trips_through_protobuf() {
        use crate::proto::agc_proto::UpperLimitPolicy;

        let legacy_agc_group: super::AgcGroupConfigDto =
            serde_json::from_value(serde_json::json!({
                "group_name": "legacy-group",
                "members": [],
            }))
            .unwrap();
        assert_eq!(
            legacy_agc_group.upper_limit_policy,
            UpperLimitPolicy::Reject as i32
        );
        let clamp_agc_group = super::AgcGroupConfigDto {
            group_name: "clamp-group".into(),
            upper_limit_policy: UpperLimitPolicy::Clamp as i32,
            setpoint_refresh_interval_seconds: Some(90),
            ..legacy_agc_group.clone()
        };
        let disabled_agc_group = super::AgcGroupConfigDto {
            group_name: "disabled-refresh-group".into(),
            setpoint_refresh_interval_seconds: Some(0),
            ..legacy_agc_group.clone()
        };
        let snapshot = FullConfigExportSnapshotDto {
            schema_version: 1,
            exported_at: "2026-04-10T10:00:00Z".to_string(),
            source: ExportSourceDto {
                manager_addr: "127.0.0.1:17000".to_string(),
                app_version: Some("0.1.0".to_string()),
            },
            module_startup: ModuleStartupDto {
                source: "get_running_module_info".to_string(),
                modules: vec!["AGC".to_string(), "DataCenter".to_string()],
            },
            config: FullConfigExportConfigDto {
                iec104: Iec104ExportConfigDto { links: Vec::new() },
                modbus_rtu: ModbusRtuExportConfigDto {
                    mqtt: None,
                    links: Vec::new(),
                },
                modbus_tcp: ModbusTcpExportConfigDto::default(),
                dlt645: Dlt645ExportConfigDto {
                    mqtt: None,
                    links: Vec::new(),
                },
                agc: AgcExportConfigDto {
                    groups: [legacy_agc_group, clamp_agc_group, disabled_agc_group]
                        .into_iter()
                        .map(|config| super::AgcExportTaskDto {
                            upsert: super::AgcUpsertRequestDto { config },
                        })
                        .collect(),
                },
                avc: AvcExportConfigDto { groups: Vec::new() },
                calc: CalcExportConfigDto { groups: Vec::new() },
                data_bus: DataBusExportConfigDto {
                    connections: Vec::new(),
                    conn_tags: Vec::new(),
                    routes: DataBusRoutesDto {
                        replace: true,
                        items: vec![super::StableDataBusRouteDto {
                            src: super::StableDataBusEndpointDto {
                                module_name: "IEC104".to_string(),
                                conn_name: "line-1".to_string(),
                                tag: "P_CMD_SRC".to_string(),
                                conn_id: None,
                            },
                            dst: super::StableDataBusEndpointDto {
                                module_name: "AGC".to_string(),
                                conn_name: "g-1".to_string(),
                                tag: "P_CMD".to_string(),
                                conn_id: None,
                            },
                        }],
                    },
                },
            },
            agc_control_profiles: Vec::new(),
            metadata: ExportMetadataDto {
                scope: "partial".to_string(),
                included_sections: vec!["agc".to_string(), "data_bus".to_string()],
            },
        };

        let export = snapshot.to_proto().unwrap();
        let mut bytes = Vec::new();
        export.encode(&mut bytes).unwrap();

        let decoded_snapshot = super::decode_full_config_export(bytes.as_slice()).unwrap();
        let agc_groups = &decoded_snapshot.config.agc.groups;
        // 旧配置缺省、指定间隔与显式关闭经过文件编解码后仍然可区分。
        let intervals: Vec<_> = agc_groups
            .iter()
            .map(|group| group.upsert.config.setpoint_refresh_interval_seconds)
            .collect();
        assert_eq!(intervals, [None, Some(90), Some(0)]);
        assert_eq!(
            agc_groups[0].upsert.config.upper_limit_policy,
            UpperLimitPolicy::Reject as i32
        );
        assert_eq!(
            agc_groups[1].upsert.config.upper_limit_policy,
            UpperLimitPolicy::Clamp as i32
        );
        assert_eq!(decoded_snapshot.schema_version, 1);
        assert_eq!(decoded_snapshot.exported_at, "2026-04-10T10:00:00Z");
        assert_eq!(decoded_snapshot.source.manager_addr, "127.0.0.1:17000");
        assert_eq!(decoded_snapshot.module_startup.modules.len(), 2);
        assert!(decoded_snapshot.config.data_bus.routes.replace);
        assert_eq!(
            decoded_snapshot.config.data_bus.routes.items[0]
                .src
                .module_name,
            "IEC104"
        );
        assert_eq!(
            decoded_snapshot.config.data_bus.routes.items[0]
                .src
                .conn_name,
            "line-1"
        );
        assert_eq!(
            decoded_snapshot.config.data_bus.routes.items[0].src.tag,
            "P_CMD_SRC"
        );
        assert_eq!(
            decoded_snapshot.config.data_bus.routes.items[0]
                .dst
                .module_name,
            "AGC"
        );
        assert_eq!(decoded_snapshot.metadata.scope, "partial");
        assert_eq!(
            decoded_snapshot.metadata.included_sections,
            vec!["agc".to_string(), "data_bus".to_string()]
        );
    }

    #[test]
    fn unknown_module_startup_source_is_rejected() {
        let startup = ModuleStartupDto {
            source: "manual".to_string(),
            modules: Vec::new(),
        };

        assert!(startup.to_proto().is_err());
    }

    #[test]
    fn zero_schema_version_is_rejected_on_import() {
        let err = FullConfigExportSnapshotDto::from_proto(
            crate::proto::export_config_proto::FullConfigExport {
                schema_version: 0,
                exported_at: String::new(),
                source: None,
                module_startup: None,
                config: None,
                data_bus: None,
                metadata: None,
                agc_control_profiles: Vec::new(),
            },
        )
        .unwrap_err();

        assert_eq!(
            err,
            "Invalid config export: schema_version must be greater than 0"
        );
    }

    #[test]
    fn prost_decode_errors_are_wrapped_with_clear_message() {
        let err = super::decode_full_config_export(&[0xFF]).unwrap_err();
        assert!(err.contains("Failed to decode .mskcfg file as FullConfigExport protobuf"));
    }

    #[test]
    fn read_full_config_export_snapshot_reads_file_contents() {
        let snapshot = FullConfigExportSnapshotDto {
            schema_version: 1,
            exported_at: "2026-04-10T10:00:00Z".to_string(),
            source: ExportSourceDto {
                manager_addr: "127.0.0.1:17000".to_string(),
                app_version: Some("0.1.0".to_string()),
            },
            module_startup: ModuleStartupDto {
                source: "get_running_module_info".to_string(),
                modules: vec!["AGC".to_string()],
            },
            config: FullConfigExportConfigDto {
                iec104: Iec104ExportConfigDto { links: Vec::new() },
                modbus_rtu: ModbusRtuExportConfigDto {
                    mqtt: None,
                    links: Vec::new(),
                },
                modbus_tcp: ModbusTcpExportConfigDto::default(),
                dlt645: Dlt645ExportConfigDto {
                    mqtt: None,
                    links: Vec::new(),
                },
                agc: AgcExportConfigDto { groups: Vec::new() },
                avc: AvcExportConfigDto { groups: Vec::new() },
                calc: CalcExportConfigDto { groups: Vec::new() },
                data_bus: DataBusExportConfigDto {
                    connections: Vec::new(),
                    conn_tags: Vec::new(),
                    routes: DataBusRoutesDto {
                        replace: false,
                        items: Vec::new(),
                    },
                },
            },
            agc_control_profiles: Vec::new(),
            metadata: ExportMetadataDto {
                scope: "full".to_string(),
                included_sections: vec![
                    "iec104".to_string(),
                    "modbus_rtu".to_string(),
                    "modbus_tcp".to_string(),
                    "dlt645".to_string(),
                    "agc".to_string(),
                    "data_bus".to_string(),
                ],
            },
        };
        let export = snapshot.to_proto().unwrap();
        let mut bytes = Vec::new();
        export.encode(&mut bytes).unwrap();

        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!("mskdsp-upper-import-{unique}.mskcfg"));
        fs::write(&path, bytes).unwrap();

        let loaded = super::read_full_config_export_snapshot(&path).unwrap();
        assert_eq!(loaded.schema_version, 1);
        assert_eq!(loaded.module_startup.modules, vec!["AGC".to_string()]);
        assert_eq!(loaded.metadata.scope, "full");

        fs::remove_file(path).unwrap();
    }
}
