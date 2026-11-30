"""校验发布流水线身份和安装包版本，不读取或输出凭据。"""
from datetime import datetime
import json
import os
from pathlib import Path
import re

NUMBER = r"(?:0|[1-9][0-9]*)"
VERSION = rf"{NUMBER}\.{NUMBER}\.{NUMBER}"
BETA = rf"beta/({NUMBER}\.{NUMBER}(?:\.{NUMBER})?)"


def resolve_source(branch, base_version=None):
    if base_version is not None and not re.fullmatch(VERSION, base_version):
        raise ValueError("基础版本必须为合法的三段数字版本")
    if branch == "main":
        return "ci"
    tag = re.fullmatch(rf"v({VERSION})", branch or "")
    if tag:
        if base_version is not None and tag[1] != base_version:
            raise ValueError("正式标签必须与基础版本完全一致")
        return "stable"
    match = re.fullmatch(BETA, branch or "")
    if not match or (base_version is not None and match[1] not in
                     (base_version, ".".join(base_version.split(".")[:2]))):
        raise ValueError("仅允许 main、匹配的 Beta 分支或正式版本标签")
    return "beta"


def validate_pipeline(environment, channel):
    tag = environment.get("CI_COMMIT_TAG", "")
    branch = environment.get("CI_COMMIT_BRANCH", "")
    if (environment.get("CI_PIPELINE_SOURCE") not in ("push", "web")
            or (channel == "stable" and (not tag or branch))
            or (channel != "stable" and (tag or not branch))
            or channel in ("beta", "stable") and environment.get("CI_COMMIT_REF_PROTECTED") != "true"
            or environment.get("UPPER_RELEASE_CHANNEL", channel) != channel):
        raise ValueError("仅允许当前 push/web 流水线，Beta/Stable 必须使用受保护引用且渠道一致")


def resolve_github_source(ref, ref_type, base_version=None):
    if base_version is not None and not re.fullmatch(VERSION, base_version):
        raise ValueError("基础版本必须为合法的三段数字版本")
    if ref_type == "branch" and ref:
        return "ci"
    if ref_type == "tag" and re.fullmatch(rf"v{VERSION}", ref or ""):
        if base_version is None or ref == f"v{base_version}":
            return "stable"
        raise ValueError("正式标签必须与基础版本完全一致")
    raise ValueError("GitHub 发布仅接受分支或 vX.Y.Z 正式标签")


def release_identity(environment):
    if environment.get("GITHUB_ACTIONS") == "true":
        ref_type = environment.get("GITHUB_REF_TYPE")
        prefix = {"branch": "refs/heads/", "tag": "refs/tags/"}.get(ref_type)
        ref = environment.get("GITHUB_REF", "")
        if (not prefix or not ref.startswith(prefix)
                or environment.get("GITHUB_EVENT_NAME") not in ("push", "workflow_dispatch")):
            raise ValueError("GitHub 流水线必须由分支或标签的 push 或手动运行触发")
        ref = ref[len(prefix):]
        channel = resolve_github_source(ref, ref_type)
        tag = ref if ref_type == "tag" else ""
        if tag and environment.get("GITHUB_REF_PROTECTED") != "true":
            raise ValueError("正式标签必须是受保护引用")
        sha = environment.get("GITHUB_SHA", "")
        pipeline_id = environment.get("GITHUB_RUN_ID", "")
        server = environment.get("GITHUB_SERVER_URL", "")
        repository_name = environment.get("GITHUB_REPOSITORY", "")
        if (server != "https://github.com" or not re.fullmatch(r"[A-Za-z0-9-]+/[A-Za-z0-9_.-]+", repository_name)
                or repository_name.split("/")[1] in (".", "..")):
            raise ValueError("GitHub 发布仓库地址不合法")
        repository = f"{server}/{repository_name}"
    else:
        tag = environment.get("CI_COMMIT_TAG", "")
        ref = tag or environment.get("CI_COMMIT_BRANCH", "")
        channel = resolve_source(ref)
        validate_pipeline(environment, channel)
        sha = environment.get("CI_COMMIT_SHA", "")
        pipeline_id = environment.get("CI_PIPELINE_ID", "")
        repository = environment.get("CI_PROJECT_URL", "")
    return dict(channel=channel, ref=ref, tag=tag, sha=sha, pipeline_id=pipeline_id, repository=repository)


def validate_version(branch, channel, version, sha, *, github=False):
    if not isinstance(version, str) or not re.fullmatch(r"[a-f0-9]{40}", str(sha)):
        raise ValueError("安装包版本或源码提交不合法")
    if channel == "stable":
        if not re.fullmatch(VERSION, version) or branch != f"v{version}":
            raise ValueError("正式安装包必须使用与标签一致的纯版本")
        return
    match = re.fullmatch(rf"({VERSION})-(ci|beta(?:\.{NUMBER}){{2,3}})\.([0-9]{{8}}t[0-9]{{6}})\+sha\.([a-f0-9]{{7}})", version)
    if not match or match[4] != sha[:7]:
        raise ValueError("安装包版本与源码分支、渠道或提交不匹配")
    source_channel = resolve_github_source(branch, "branch", match[1]) if github else resolve_source(branch, match[1])
    if source_channel != channel:
        raise ValueError("安装包版本与源码分支、渠道或提交不匹配")
    expected = "ci" if channel == "ci" else "beta." + branch.removeprefix("beta/")
    if match[2] != expected:
        raise ValueError("禁止将 CI 产物改通道冒充 Beta 安装包")
    try:
        datetime.strptime(match[3], "%Y%m%dt%H%M%S")
    except ValueError:
        raise ValueError("安装包构建时间不合法") from None


def validate_stable_versions(root, base):
    import tomllib

    package_lock = json.loads((root / "package-lock.json").read_text(encoding="utf-8"))
    tauri = json.loads((root / "src-tauri/tauri.conf.json").read_text(encoding="utf-8"))
    cargo = tomllib.loads((root / "src-tauri/Cargo.toml").read_text(encoding="utf-8"))["package"]
    cargo_lock = tomllib.loads((root / "src-tauri/Cargo.lock").read_text(encoding="utf-8"))
    cargo_lock_versions = [package["version"] for package in cargo_lock["package"] if package["name"] == cargo["name"]]
    if (any(version != base for version in (package_lock["version"], package_lock["packages"][""]["version"],
                                           cargo["version"], tauri["version"])) or cargo_lock_versions != [base]):
        raise ValueError("正式发布的 npm、Cargo、锁文件和 Tauri 基础版本必须一致")


def release_context(root, environment=None):
    environment = os.environ if environment is None else environment
    root = Path(root)
    identity = release_identity(environment)
    channel, ref = identity["channel"], identity["ref"]
    base = json.loads((root / "package.json").read_text(encoding="utf-8"))["version"]
    if environment.get("GITHUB_ACTIONS") == "true":
        resolve_github_source(ref, environment["GITHUB_REF_TYPE"], base)
        if channel == "stable":
            validate_stable_versions(root, base)
    else:
        resolve_source(ref, base)
    return dict(channel=channel, ref=ref, tag=identity["tag"], metadata=f"package/metadata/{channel}.json",
                config=f"package/generated/tauri.{channel}.conf.json")


if __name__ == "__main__":
    try:
        print(json.dumps(release_context(Path.cwd())))
    except (ValueError, KeyError, OSError):
        raise SystemExit("无法确定发布渠道，请检查基础版本、分支及受保护流水线来源") from None
