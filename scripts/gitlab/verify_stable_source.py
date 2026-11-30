"""核对轻量或 annotated 正式标签解析出的远端提交。"""
import argparse
import os
import re
import subprocess

from init_platform_proto import public_github_environment
from release_policy import VERSION


def verify_stable_source(repository, tag_name, sha, environment=None, *, require_beta=False):
    if not re.fullmatch(rf"v{VERSION}", tag_name) or not re.fullmatch(r"[a-f0-9]{40}", sha):
        raise ValueError("正式发布来源身份不合法")
    tag = f"refs/tags/{tag_name}"
    peeled = tag + "^{}"
    beta = f"refs/heads/beta/{tag_name[1:]}"
    refs = [tag, peeled]
    if require_beta:
        refs.append(beta)
    result = subprocess.run(["git", "ls-remote", "--exit-code", repository, *refs], env=environment,
                            capture_output=True, text=True, timeout=60, check=False)
    if result.returncode:
        raise ValueError("无法读取远端来源引用")
    observed = {}
    for line in result.stdout.splitlines():
        values = line.split("\t")
        if (len(values) != 2 or values[1] not in refs or values[1] in observed
                or not re.fullmatch(r"[a-f0-9]{40}", values[0])):
            raise ValueError("远端引用响应不合法")
        observed[values[1]] = values[0]
    if tag not in observed or observed.get(peeled, observed[tag]) != sha:
        raise ValueError("正式标签缺失或已移动")
    if require_beta and observed.get(beta) != sha:
        raise ValueError("历史 GitLab 发布要求同版本 Beta HEAD 指向正式标签提交")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repository", required=True)
    parser.add_argument("--tag", required=True)
    parser.add_argument("--sha", required=True)
    args = parser.parse_args()
    environment = public_github_environment(os.environ)
    repository = args.repository
    try:
        if repository == "origin":
            result = subprocess.run(["git", "remote", "get-url", "origin"], env=environment,
                                    capture_output=True, text=True, check=True)
            repository = result.stdout.strip()
        verify_stable_source(repository, args.tag, args.sha, environment)
    except (ValueError, OSError, subprocess.SubprocessError):
        raise SystemExit("远端正式标签校验失败") from None
    print("已核对远端正式标签指向本次提交")


if __name__ == "__main__":
    main()
