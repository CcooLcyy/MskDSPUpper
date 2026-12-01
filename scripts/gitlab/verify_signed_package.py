import argparse
import base64
import hashlib
import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory


def verify_package(directory, config_path, source_sha, source_run):
    metadata = json.loads((directory / "upload-metadata.json").read_text(encoding="utf-8"))
    name = metadata["file_name"]
    if (Path(name).name != name or not name.endswith(".exe")
            or metadata["source_sha"] != source_sha or metadata["pipeline_id"] != source_run):
        raise SystemExit("安装包来源与原始流水线不一致")

    installer = directory / name
    with installer.open("rb") as contents:
        if hashlib.file_digest(contents, "sha256").hexdigest() != metadata["sha256"]:
            raise SystemExit("安装包 SHA256 与发布元数据不一致")

    config = json.loads(config_path.read_text(encoding="utf-8"))
    signature = installer.with_name(installer.name + ".sig").read_text(encoding="utf-8").strip()
    if signature != metadata["signature"]:
        raise SystemExit("更新签名与发布元数据不一致")

    with TemporaryDirectory() as tmp:
        key = Path(tmp) / "updater.pub"
        sig = Path(tmp) / "installer.minisig"
        key.write_bytes(base64.b64decode(config["plugins"]["updater"]["pubkey"], validate=True))
        sig.write_bytes(base64.b64decode(signature, validate=True))
        subprocess.run(["minisign", "-Vm", str(installer), "-p", str(key), "-x", str(sig)], check=True)
    print(f"安装包版本：{metadata['version']}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--package", type=Path, required=True)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--sha", required=True)
    parser.add_argument("--run-id", required=True)
    args = parser.parse_args()
    verify_package(args.package, args.config, args.sha, args.run_id)
