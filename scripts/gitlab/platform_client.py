#!/usr/bin/env python3
"""将冻结的上位机 CI/Stable 安装包续传入库并发布对应通道，不执行设备安装。"""
import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import hashlib
import importlib
import importlib.util
import ipaddress
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

from init_platform_proto import auth_environment, public_github_environment
from release_policy import release_identity, validate_version
from verify_stable_source import verify_stable_source


class ClientError(ValueError):
    """不包含底层异常和认证信息的可安全诊断。"""


def sha256_file(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def safe_component(value):
    return (isinstance(value, str) and len(value) <= 180 and value not in (".", "..")
            and not value.endswith(".") and bool(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._+-]*", value)))


def repository_url(value):
    parsed = urlsplit(value)
    return (parsed.scheme in ("http", "https") and bool(parsed.hostname) and not parsed.username
            and not parsed.password and not parsed.query and not parsed.fragment
            and not any(char.isspace() or ord(char) < 32 for char in value) and "\\" not in value)


def load_metadata(metadata_path, environ=None):
    environment = os.environ if environ is None else environ
    path = Path(metadata_path).absolute()
    if path.is_symlink() or not path.is_file() or path.stat().st_size > 64 * 1024:
        raise ClientError("缺少合法的冻结元数据文件")
    data = json.loads(path.read_text(encoding="utf-8"))
    fields = ("product", "version", "platform", "file_name", "size", "sha256", "signature", "notes",
              "source_repository", "source_ref", "source_sha", "channel", "pipeline_id")
    if not isinstance(data, dict) or any(name not in data for name in fields):
        raise ClientError("冻结元数据字段不完整")
    if (data["product"] != "mskdsp-upper" or data["channel"] not in ("ci", "stable")
            or data["platform"] != "windows-x86_64-nsis"
            or any(not safe_component(data[name]) for name in ("version", "file_name"))
            or not data["file_name"].endswith(".exe")
            or not isinstance(data["size"], int) or isinstance(data["size"], bool)
            or not 0 < data["size"] <= 512 * 1024 ** 2
            or not re.fullmatch(r"[a-f0-9]{64}", str(data["sha256"]))
            or not re.fullmatch(r"[a-f0-9]{40}", str(data["source_sha"]))
            or not isinstance(data["signature"], str) or not data["signature"].strip()
            or not repository_url(str(data["source_repository"]))):
        raise ClientError("上位机冻结身份、签名、文件或摘要不合法")
    try:
        context = release_identity(environment)
        if data["channel"] != context["channel"]:
            raise ValueError("分支渠道不匹配")
        validate_version(data["source_ref"], data["channel"], data["version"], data["source_sha"])
    except (ValueError, TypeError):
        raise ClientError("冻结产物的分支、真实版本或受保护渠道不合法") from None
    if (data["source_ref"] != context["ref"]
            or data["source_sha"] != context["sha"]
            or str(data["pipeline_id"]) != context["pipeline_id"]
            or not re.fullmatch(r"[1-9][0-9]*", str(data["pipeline_id"]))
            or data["source_repository"].rstrip("/") != context["repository"].rstrip("/")):
        raise ClientError("仅允许当前来源分支 push 或手动流水线发布自身冻结产物")
    archive = path.parent / data["file_name"]
    if (archive.is_symlink() or not archive.is_file() or archive.stat().st_size != data["size"]
            or sha256_file(archive) != data["sha256"]):
        raise ClientError("安装包文件、大小或 SHA256 与冻结元数据不一致")
    return archive, {name: data[name] for name in fields if name != "pipeline_id"}


def check_current_head(metadata, environ=None):
    environment = os.environ if environ is None else environ
    if environment.get("GITHUB_ACTIONS") == "true":
        try:
            context = release_identity(environment)
        except ValueError as error:
            raise ClientError(str(error)) from None
        if (metadata["source_ref"] != context["ref"] or metadata["source_sha"] != context["sha"]
                or metadata["channel"] != context["channel"]):
            raise ClientError("远端来源检查必须使用当前 Actions 引用和提交")
        repository = context["repository"]
        git_environment = public_github_environment(environment)
    else:
        _, git_environment = auth_environment(environment)
        repository = metadata["source_repository"].rstrip("/")
    if not repository.endswith(".git"):
        repository += ".git"
    if metadata["channel"] == "stable":
        try:
            verify_stable_source(repository, metadata["source_ref"], metadata["source_sha"], git_environment)
        except ValueError:
            raise ClientError("正式标签或 main/release 版本线历史来源不匹配，拒绝发布") from None
        print("已核对远端正式标签和 main/release 历史来源")
        return
    refs = ["refs/heads/" + metadata["source_ref"]]
    result = subprocess.run(["git", "ls-remote", "--exit-code", repository, *refs], env=git_environment,
                            capture_output=True, text=True, timeout=60, check=False)
    expected = metadata["source_sha"] + "\trefs/heads/" + metadata["source_ref"]
    if result.returncode or result.stdout.strip() != expected:
        raise ClientError("远端来源分支已变化或无法确认，拒绝发布旧构建")


def validate_endpoint(endpoint, *, plaintext=False, allowed_public_plaintext_endpoint=""):
    try:
        parsed = urlsplit("//" + endpoint)
        valid_port = parsed.port and 0 < parsed.port <= 65535
    except ValueError:
        raise ClientError("gRPC 地址必须为无凭据的 host:port") from None
    if (not parsed.hostname or not valid_port or parsed.username is not None or parsed.password is not None
            or parsed.path or parsed.query or parsed.fragment or "\\" in endpoint
            or any(char.isspace() or ord(char) < 32 for char in endpoint)):
        raise ClientError("gRPC 地址必须为无凭据的 host:port")
    if plaintext:
        try:
            address = ipaddress.ip_address(parsed.hostname)
            networks = ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "127.0.0.0/8", "::1/128", "fc00::/7")
            if (endpoint != allowed_public_plaintext_endpoint
                    and not any(address in ipaddress.ip_network(network) for network in networks)):
                raise ValueError()
        except ValueError:
            raise ClientError("明文上传仅允许内网、回环或显式配置的公网 IP 和端口") from None
    return endpoint


def generate_bindings(proto_root, output_dir):
    if not all(importlib.util.find_spec(name) for name in ("grpc", "grpc_tools")):
        raise ClientError("缺少 Python gRPC 依赖，请使用 CI 工具镜像")
    protocol = Path(proto_root).resolve() / "platform/v1/software.proto"
    if not protocol.is_file():
        raise ClientError("缺少固定的软件仓库协议")
    output = Path(output_dir).resolve()
    output.mkdir(parents=True, exist_ok=True)
    result = subprocess.run([sys.executable, "-m", "grpc_tools.protoc", f"-I{protocol.parent}",
                             f"--python_out={output}", f"--grpc_python_out={output}", protocol.name],
                            cwd=protocol.parent, capture_output=True, timeout=60, check=False)
    if result.returncode or not all((output / name).is_file() for name in ("software_pb2.py", "software_pb2_grpc.py")):
        raise ClientError("生成软件仓库 gRPC 绑定失败")
    return output


@contextmanager
def load_bindings(directory):
    names = ("software_pb2", "software_pb2_grpc")
    previous = {name: sys.modules.pop(name, None) for name in names}
    sys.path.insert(0, str(directory))
    importlib.invalidate_caches()
    try:
        yield tuple(importlib.import_module(name) for name in names)
    finally:
        sys.path.remove(str(directory))
        for name in names:
            sys.modules.pop(name, None)
            if previous[name] is not None:
                sys.modules[name] = previous[name]


def confirm_manifest(base_url, metadata, *, timeout=30):
    """通过公开清单核对发布身份；HTTP 请求不携带上传令牌。"""
    if not repository_url(base_url):
        raise ClientError("平台公开地址必须为无凭据 HTTP(S) 地址")
    if metadata["channel"] not in ("ci", "stable"):
        raise ClientError("不支持的上位机发布通道")
    request = Request(base_url.rstrip("/") + "/mskdsp-upper/" + metadata["channel"] + "/latest.json", headers={"Cache-Control": "no-cache"})
    with urlopen(request, timeout=timeout) as response:
        body = response.read(1024 * 1024 + 1)
    if len(body) > 1024 * 1024:
        raise ClientError("公开清单大小不合法")
    manifest = json.loads(body)
    entry = manifest.get("platforms", {}).get(metadata["platform"], {})
    expected_base = urlsplit(base_url)
    download = urlsplit(entry.get("url", ""))
    if (manifest.get("version") != metadata["version"] or entry.get("signature") != metadata["signature"]
            or (download.scheme, download.netloc) != (expected_base.scheme, expected_base.netloc)
            or not download.path.startswith("/software/packages/") or download.username or download.password):
        raise ClientError("公开清单身份或下载地址与本次安装包不一致")
    digest = hashlib.sha256()
    size = 0
    with urlopen(Request(entry["url"], headers={"Cache-Control": "no-cache"}), timeout=timeout) as response:
        if urlsplit(response.url).netloc != expected_base.netloc:
            raise ClientError("公开安装包重定向到其他来源")
        for block in iter(lambda: response.read(1024 * 1024), b""):
            size += len(block)
            if size > metadata["size"]:
                raise ClientError("公开安装包大小超过冻结身份")
            digest.update(block)
    if size != metadata["size"] or digest.hexdigest() != metadata["sha256"]:
        raise ClientError("公开安装包大小或 SHA256 与本次产物不一致")


def confirm_grpc_download(catalog, messages, package_id, metadata, *, timeout):
    """匿名回读同一安装包，临时中断后沿用已校验的偏移和摘要。"""
    import grpc
    expected_size = metadata["size"]
    expected_sha256 = metadata["sha256"]
    digest = hashlib.sha256()
    received = 0
    max_attempts = 3
    for attempt in range(1, max_attempts + 1):
        # 末块之后仍可能收到 RPC 错误。此时从文件末尾续传，要求新流返回空 EOF 并正常结束。
        eof = False
        request = messages.DownloadPackageRequest(package_id=package_id, offset=received)
        print(f"平台 gRPC 回读安装包，第 {attempt}/{max_attempts} 次，"
              f"偏移 {received}/{expected_size} 字节，限时 {timeout:g} 秒", flush=True)
        try:
            for chunk in catalog.DownloadPackage(request, timeout=timeout):
                if (eof or chunk.offset != received or chunk.total_size != expected_size
                        or chunk.sha256 != expected_sha256 or not (chunk.data or chunk.eof)):
                    raise ClientError("平台 gRPC 下载分块与冻结身份不一致")
                received += len(chunk.data)
                if received > expected_size or (chunk.eof and received != expected_size):
                    raise ClientError("平台 gRPC 下载大小与冻结身份不一致")
                digest.update(chunk.data)
                eof = chunk.eof
            break
        except grpc.RpcError as error:
            code = error.code()
            if attempt == max_attempts or code not in (grpc.StatusCode.DEADLINE_EXCEEDED, grpc.StatusCode.UNAVAILABLE):
                raise ClientError(f"平台 gRPC 下载验证失败：{code.name}，已接收 {received}/{expected_size} 字节") from None
            print(f"平台 gRPC 下载中断：{code.name}，已接收 {received}/{expected_size} 字节，"
                  f"{attempt} 秒后续传", flush=True)
            time.sleep(attempt)
    if not eof or received != expected_size or digest.hexdigest() != expected_sha256:
        raise ClientError("平台 gRPC 下载未完整结束，或安装包大小或 SHA256 不一致")
    print("已通过平台 gRPC 核对下载包大小和 SHA256")


def transfer(publisher, catalog, messages, archive, metadata, token, *, before_publish,
             attempts=4, retry_delay=1, timeout=60, upload_timeout=None,
             chunk_size=1024 * 1024, after_publish=None):
    import grpc
    channel = metadata["channel"]
    if channel not in ("ci", "stable"):
        raise ClientError("不支持的上位机发布通道")
    if upload_timeout is None:
        upload_timeout = timeout
    if (not 1 <= attempts <= 10 or not 0 < timeout <= 1800 or not 0 < upload_timeout <= 1800
            or not 1 <= chunk_size <= 1024 * 1024
            or not token or not token.isascii() or any(ord(char) < 33 or ord(char) > 126 for char in token)):
        raise ClientError("上传配置或发布令牌不合法")
    authorization = (("authorization", "Bearer " + token),)
    expected = messages.PackageMetadata(**metadata)
    retryable = (grpc.StatusCode.UNAVAILABLE, grpc.StatusCode.DEADLINE_EXCEEDED, grpc.StatusCode.CANCELLED)

    def call(method, request, *, authenticated=True):
        for attempt in range(attempts):
            try:
                return method(request, metadata=authorization if authenticated else (), timeout=timeout)
            except grpc.RpcError as error:
                if error.code() not in retryable or attempt == attempts - 1:
                    raise ClientError("平台 RPC 失败：" + error.code().name) from None
                time.sleep(retry_delay)

    created = call(publisher.CreateUpload, messages.CreateUploadRequest(metadata=expected)).upload
    if not created.id:
        raise ClientError("平台未返回上传任务身份")
    upload_id = created.id

    def state():
        current = call(publisher.GetUpload, messages.GetUploadRequest(upload_id=upload_id)).upload
        if (current.id != upload_id or current.metadata != expected or current.received_bytes > metadata["size"]
                or current.state not in ("uploading", "completed")
                or current.state == "completed" and (not current.package_id or current.received_bytes != metadata["size"])):
            raise ClientError("平台上传状态与冻结身份不一致")
        return current

    def chunks(offset):
        with Path(archive).open("rb") as source:
            source.seek(offset)
            while block := source.read(chunk_size):
                yield messages.UploadPackageRequest(upload_id=upload_id, offset=offset, data=block)
                offset += len(block)

    package_id = ""
    for attempt in range(attempts):
        current = state()
        if current.state == "completed":
            package_id = current.package_id
            break
        operation = "UploadPackage"
        try:
            if current.received_bytes < metadata["size"]:
                print(f"平台流式上传第 {attempt + 1}/{attempts} 次，"
                      f"起始偏移 {current.received_bytes}/{metadata['size']} 字节，限时 {upload_timeout:g} 秒",
                      flush=True)
                publisher.UploadPackage(chunks(current.received_bytes), metadata=authorization, timeout=upload_timeout)
                current = state()
            if current.received_bytes != metadata["size"]:
                raise ClientError("上传结束后实际长度仍不完整")
            operation = "CompleteUpload"
            package = publisher.CompleteUpload(messages.CompleteUploadRequest(upload_id=upload_id),
                                               metadata=authorization, timeout=timeout).package
            current = state()
            if (not package.id or package.metadata != expected or current.state != "completed"
                    or current.package_id != package.id):
                raise ClientError("完成入库响应与冻结身份不一致")
            package_id = package.id
            break
        except grpc.RpcError as error:
            code = error.code()
            current = state()
            print(f"平台 {operation} 第 {attempt + 1}/{attempts} 次返回 {code.name}，"
                  f"平台已接收 {current.received_bytes}/{metadata['size']} 字节", file=sys.stderr, flush=True)
            if current.state == "completed":
                package_id = current.package_id
                break
            if code not in retryable or attempt == attempts - 1:
                raise ClientError(f"平台 {operation} 失败：{code.name}") from None
            time.sleep(retry_delay)
    if not package_id:
        raise ClientError("平台未确认完成入库")
    print("上位机安装包已完成校验入库，准备发布 " + channel + " 通道")

    def confirm_public():
        package = call(catalog.GetPackage, messages.GetPackageRequest(package_id=package_id), authenticated=False).package
        packages = call(catalog.ListPackages, messages.ListPackagesRequest(product="mskdsp-upper", channel=channel,
                                                                          platform=metadata["platform"]), authenticated=False).packages
        if (package.id != package_id or package.metadata != expected or channel not in package.channels
                or not package.ever_published or not any(item.id == package_id and item.metadata == expected
                                                         and channel in item.channels for item in packages)):
            raise ClientError("公开目录 " + channel + " 通道与本次安装包不一致")

    for attempt in range(attempts):
        before_publish()
        try:
            package = publisher.PublishRelease(messages.PublishReleaseRequest(package_id=package_id, channel=channel),
                                               metadata=authorization, timeout=timeout).package
            if package.id != package_id or package.metadata != expected or channel not in package.channels:
                raise ClientError("平台发布响应与安装包身份不一致")
            confirm_public()
            if after_publish:
                after_publish()
            return dict(state="published", package_id=package_id, upload_id=upload_id)
        except grpc.RpcError as error:
            if error.code() not in retryable:
                raise ClientError("平台发布失败：" + error.code().name) from None
            try:
                confirm_public()
                if after_publish:
                    after_publish()
                return dict(state="published", package_id=package_id, upload_id=upload_id)
            except ClientError:
                if attempt == attempts - 1:
                    raise ClientError("无法确认平台 " + channel + " 通道发布结果") from None
            time.sleep(retry_delay)
    raise ClientError("平台通道发布未完成")


def upload(metadata, proto_root=Path(".ci/platform-proto"), timeout=60, grpc_download_timeout=None,
           upload_timeout=None):
    if upload_timeout is None:
        upload_timeout = timeout
    if not 0 < upload_timeout <= 1800:
        raise ClientError("平台 gRPC 上传超时必须大于 0 秒且不超过 1800 秒")
    if grpc_download_timeout is None:
        grpc_download_timeout = timeout
    if not 0 < grpc_download_timeout <= 1800:
        raise ClientError("平台 gRPC 下载超时必须大于 0 秒且不超过 1800 秒")
    archive, identity = load_metadata(metadata)
    if identity["channel"] == "ci" and identity["source_ref"] != "main":
        raise ClientError("候选分支只保留流水线产物，禁止写入全局 CI 通道")
    check_current_head(identity)
    plaintext = os.environ.get("PLATFORM_GRPC_PLAINTEXT", "0") == "1"
    endpoint = validate_endpoint(
        os.environ.get("PLATFORM_GRPC_ENDPOINT", ""), plaintext=plaintext,
        allowed_public_plaintext_endpoint=os.environ.get("PLATFORM_GRPC_PUBLIC_PLAINTEXT_ENDPOINT", ""),
    )
    ca_file = os.environ.get("PLATFORM_GRPC_CA_FILE")
    if plaintext and ca_file:
        raise ClientError("明文连接不能配置 TLS CA 文件")
    public_base = os.environ.get("PLATFORM_PUBLIC_BASE_URL", "")
    if public_base and not repository_url(public_base):
        raise ClientError("平台公开地址必须为无凭据 HTTP(S) 地址")
    with tempfile.TemporaryDirectory(prefix="upper-platform-grpc-") as temporary:
        generate_bindings(proto_root, temporary)
        import grpc
        with load_bindings(temporary) as (messages, services):
            if plaintext:
                # 明文入口直连，避免构建代理转发上传令牌。
                channel = grpc.insecure_channel(endpoint, options=(("grpc.enable_http_proxy", 0),))
            else:
                roots = Path(ca_file).read_bytes() if ca_file else None
                channel = grpc.secure_channel(endpoint, grpc.ssl_channel_credentials(roots))
            with channel:
                catalog = services.SoftwareCatalogServiceStub(channel)
                result = transfer(services.SoftwarePublishServiceStub(channel), catalog,
                                  messages, archive, identity, os.environ.get("PLATFORM_UPLOAD_TOKEN", ""),
                                  before_publish=lambda: check_current_head(identity), timeout=timeout,
                                  upload_timeout=upload_timeout,
                                  after_publish=(lambda: confirm_manifest(public_base, identity, timeout=timeout)) if public_base else None)
                if not public_base:
                    confirm_grpc_download(catalog, messages, result["package_id"], identity, timeout=grpc_download_timeout)
                return result


class SafeArgumentParser(argparse.ArgumentParser):
    def error(self, message):
        raise SystemExit("上传参数不合法；令牌仅从 CI 环境读取")


def main(argv=None):
    parser = SafeArgumentParser(description=__doc__)
    parser.add_argument("--metadata", type=Path, required=True)
    parser.add_argument("--proto-root", type=Path, default=Path(".ci/platform-proto"))
    parser.add_argument("--timeout", type=float, default=60)
    parser.add_argument("--upload-timeout", type=float, help="单次 gRPC 流式上传限时（秒），默认沿用 --timeout")
    parser.add_argument("--grpc-download-timeout", type=float, help="单次 gRPC 回读限时（秒），默认沿用 --timeout")
    args = parser.parse_args(argv)
    try:
        result = upload(**vars(args))
    except ClientError as error:
        print("上位机平台上传发布失败：" + str(error), file=sys.stderr)
        return 1
    except Exception as error:
        print("上位机平台上传发布失败（" + type(error).__name__ + "），请检查网络及协议；底层输出已隐藏", file=sys.stderr)
        return 1
    print("上位机平台通道发布完成：package_id=" + result["package_id"])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
