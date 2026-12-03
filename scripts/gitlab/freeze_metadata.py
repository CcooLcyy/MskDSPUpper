"""从已有 staging 产物冻结上位机 CI/候选分支/Stable 平台身份。"""
import argparse
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
from platform_client import ClientError, repository_url, sha256_file
from release_policy import release_identity, resolve_source, validate_version


def release_notes(metadata, context, tauri_config_path):
    notes = metadata["releaseTitle"]
    if tauri_config_path is None or os.environ.get("GITHUB_ACTIONS") != "true":
        return notes

    channel = context["channel"]
    config_path = Path(tauri_config_path)
    config = json.loads(config_path.read_text(encoding="utf-8"))
    bundle = config.get("bundle", {})
    hook = bundle.get("windows", {}).get("nsis", {}).get("installerHooks")
    expected_hook = config_path.with_name(f"install-source.{channel}.nsh")
    template = Path(__file__).resolve().parents[1] / "workflow/install-source.nsh"
    expected_content = f"!define MSKDSP_UPPER_{channel.upper()}_INSTALLER\n" + template.read_text(encoding="utf-8")
    if (config.get("version") != metadata["effectiveVersion"] or bundle.get("targets") != "nsis"
            or not isinstance(hook, str) or (Path("src-tauri") / hook).resolve() != expected_hook.resolve()
            or not expected_hook.is_file() or expected_hook.read_text(encoding="utf-8") != expected_content):
        raise ClientError("签名安装包配置缺少与当前通道匹配的安装来源 Hook")
    if context["ref"] == "main" or channel == "stable":
        return notes + "\n[mskdsp-upper-channel-switch-v1]"
    return notes


def freeze(metadata_path, target_dir, tauri_config_path=None):
    metadata = json.loads(Path(metadata_path).read_text(encoding="utf-8"))
    context = release_identity(os.environ)
    sha = context["sha"]
    actual = subprocess.run(["git", "rev-parse", "HEAD"], capture_output=True, text=True, check=True).stdout.strip()
    resolve_source(context["ref"], metadata["baseVersion"])
    validate_version(context["ref"], context["channel"], metadata["effectiveVersion"], sha)
    if (metadata["channel"] != context["channel"] or metadata["shortSha"] != sha[:7] or actual != sha
            or metadata["effectiveVersion"] != json.loads(Path("package.json").read_text(encoding="utf-8"))["version"]
            or metadata.get("betaLine") is not None or not repository_url(context["repository"])
            or not re.fullmatch(r"[1-9][0-9]*", context["pipeline_id"])):
        raise ClientError("构建与冻结源码身份不一致")
    stage = Path("package/staging") / metadata["channelLabel"] / metadata["platform"]
    manifest = json.loads((stage / "staging-manifest.json").read_text(encoding="utf-8"))
    installers = manifest["installers"]
    if len(installers) != 1 or not installers[0].endswith(".exe"):
        raise ClientError("必须提供唯一 NSIS 安装包")
    source = stage / installers[0]
    if source.is_symlink() or not source.is_file():
        raise ClientError("安装包必须为普通文件")
    signature_file = Path(str(source) + ".sig")
    if signature_file.is_symlink() or not signature_file.is_file():
        raise ClientError("缺少真实 Tauri 更新签名，停止平台发布")
    signature = signature_file.read_text(encoding="utf-8").strip()
    if not signature:
        raise ClientError("Tauri 更新签名为空")
    notes = release_notes(metadata, context, tauri_config_path)
    target = Path(target_dir)
    target.mkdir(parents=True, exist_ok=True)
    archive = target / source.name
    shutil.copyfile(source, archive)
    shutil.copyfile(signature_file, target / signature_file.name)
    identity = dict(product="mskdsp-upper", version=metadata["effectiveVersion"], platform="windows-x86_64-nsis",
                    file_name=archive.name, size=archive.stat().st_size, sha256=sha256_file(archive),
                    signature=signature, notes=notes, source_repository=context["repository"],
                    source_ref=context["ref"], source_sha=sha, channel=context["channel"], pipeline_id=context["pipeline_id"])
    (target / "upload-metadata.json").write_text(json.dumps(identity, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (target / "SHA256SUMS").write_text(identity["sha256"] + "  " + archive.name + "\n", encoding="utf-8")
    print("已冻结上位机 " + context["channel"] + " 平台产物：" + archive.name)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--metadata", default="package/metadata/ci.json")
    parser.add_argument("--output", default="package/platform")
    parser.add_argument("--tauri-config")
    args = parser.parse_args()
    freeze(args.metadata, args.output, args.tauri_config)
