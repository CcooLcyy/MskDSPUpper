"""由上位机经 SSH 以普通用户执行，仅在安装目录内重建已指定摘要的完整包。"""

from contextlib import contextmanager
import errno
import hashlib
import json
import os
import re
import secrets
import stat
import sys


HEADER_LIMIT = 65536
CHUNK_LIMIT = 16 * 1024 * 1024
CHUNK_COUNT = 4096
BLOCK_SIZE = 256 * 1024
INDEX = b"# MSKDSP_DELTA_V1="
MARKER = b"\n__ARCHIVE_BELOW__\n"
COPY = 1 << 31
FALLBACK = 42
PACKAGE = re.compile(
    r"mskdsp-v?[0-9]+(?:\.[0-9]+){1,2}"
    r"(?:[-.][A-Za-z0-9][A-Za-z0-9._-]*)?-(linux-arm64|linux-x64)(?:\.run)?"
)


def package_name(name, platform):
    match = PACKAGE.fullmatch(name)
    return match is not None and match.group(1) == platform


def parse_header(header, size):
    if (len(header) > HEADER_LIMIT or not header.endswith(MARKER)
            or not header.startswith(b"#!/usr/bin/env bash\n") or header.count(MARKER) != 1):
        raise ValueError("安装包头或载荷分界无效")
    entries = [line[len(INDEX):] for line in header.split(b"\n") if line.startswith(INDEX)]
    if len(entries) != 1:
        raise ValueError("安装包缺少唯一的增量索引")
    fields = entries[0].split(b",")
    if len(fields) > CHUNK_COUNT or any(not re.fullmatch(rb"[1-9][0-9]{0,7}", part) for part in fields):
        raise ValueError("增量索引段数或长度格式无效")
    lengths = [int(field) for field in fields]
    if max(lengths) > CHUNK_LIMIT or sum(lengths) + len(header) != size:
        raise ValueError("增量索引越界或未覆盖完整载荷")
    return lengths


def read_index(source, size):
    prefix, marker, _ = source.read(HEADER_LIMIT).partition(MARKER)
    header = prefix + marker
    lengths = parse_header(header, size)
    offset = len(header)
    source.seek(offset)
    if source.read(3) != b"\x1f\x8b\x08":
        raise ValueError("基线缺少 gzip 载荷")
    chunks = []
    for length in lengths:
        chunks.append((offset, length))
        offset += length
    return chunks


def blocks(stream, remaining):
    while remaining:
        data = stream.read(min(remaining, BLOCK_SIZE))
        if not data:
            raise ValueError("基线或增量数据提前结束")
        remaining -= len(data)
        yield data


def instruction(stream):
    word = stream.read(4)
    if len(word) != 4:
        raise ValueError("增量指令不完整")
    return int.from_bytes(word, "big")


def rebuild(source, index, stream, output, size, expected):
    # 第一条必须为完整原文包头。目标索引同时限制指令总数、每段长度及总大小。
    length = instruction(stream)
    if not 0 < length <= HEADER_LIMIT:
        raise ValueError("增量包头指令无效")
    header = stream.read(length)
    if len(header) != length:
        raise ValueError("增量包头被截断")
    lengths = parse_header(header, size)
    digest = hashlib.sha256(header)
    output.write(header)
    for length in lengths:
        word = instruction(stream)
        if word & COPY:
            position = word & (COPY - 1)
            if position >= len(index) or index[position][1] != length:
                raise ValueError("增量引用越界或段长不匹配")
            source.seek(index[position][0])
            current = source
        else:
            if word != length:
                raise ValueError("增量原文长度不匹配")
            current = stream
        for data in blocks(current, length):
            digest.update(data)
            output.write(data)
    if stream.read(1) or output.tell() != size or digest.hexdigest() != expected:
        raise ValueError("增量数据存在尾随内容或重建整包校验失败")


@contextmanager
def install_directory(path):
    components = [item for item in path.split("/") if item and item != "."]
    if not path.startswith("/") or not components or ".." in components:
        raise ValueError("安装目录必须是无路径穿越的非根绝对目录")
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    directory = os.open("/", flags)
    try:
        for part in components:
            child = os.open(part, flags, dir_fd=directory)
            os.close(directory)
            directory = child
        if os.path.samestat(os.fstat(directory), os.stat("/")):
            raise ValueError("不能在根目录中执行增量更新")
        yield directory
    finally:
        os.close(directory)


def identity(info):
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def regular_file(directory, name):
    try:
        info = os.stat(name, dir_fd=directory, follow_symlinks=False)
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(info.st_mode):
        raise ValueError("安装包必须为普通文件")
    return identity(info)


@contextmanager
def baseline(directory, name):
    before = regular_file(directory, name)
    if before is None:
        raise ValueError("基线不存在")
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    with os.fdopen(fd, "rb") as source:
        if identity(os.fstat(fd)) != before:
            raise ValueError("基线在打开时发生变化")
        yield source, read_index(source, before[2])
        if regular_file(directory, name) != before:
            raise ValueError("基线在读取时发生变化")


def probe(directory, platform):
    candidates = []
    for name in os.listdir(directory):
        if not package_name(name, platform):
            continue
        try:
            info = regular_file(directory, name)
            if info is not None:
                candidates.append((info[3], name))
        except (OSError, ValueError):
            continue
    for _, name in sorted(candidates, reverse=True):
        try:
            with baseline(directory, name) as (source, index):
                chunks = []
                for offset, length in index:
                    source.seek(offset)
                    digest = hashlib.sha256()
                    for data in blocks(source, length):
                        digest.update(data)
                    chunks.append([length, digest.hexdigest()])
            return {"name": name, "chunks": chunks}
        except (OSError, ValueError):
            # 较新的包可能是旧格式、半包或在枚举后被清理。
            continue
    return None


def apply(directory, platform, base, target, size, expected, stream):
    if not package_name(base, platform) or not package_name(target, platform):
        raise ValueError("基线或目标文件名与平台不匹配")
    if not re.fullmatch(r"[0-9a-f]{64}", expected):
        raise ValueError("目标整包 SHA256 无效")
    original = regular_file(directory, target)
    temp = ".mskdsp-delta-" + secrets.token_hex(16)
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory)
    try:
        with os.fdopen(fd, "wb") as output:
            with baseline(directory, base) as (source, index):
                rebuild(source, index, stream, output, size, expected)
            output.flush()
            os.fchmod(fd, 0o700)
            os.fsync(fd)
            verified = identity(os.fstat(fd))
        if regular_file(directory, target) != original or regular_file(directory, temp) != verified:
            raise ValueError("重建期间目标包或临时文件发生变化")
        os.replace(temp, target, src_dir_fd=directory, dst_dir_fd=directory)
    except BaseException:
        try:
            os.unlink(temp, dir_fd=directory)
        except FileNotFoundError:
            pass
        raise


def main(args, stream):
    limit = 0
    try:
        if len(args) == 3 and args[0] == "probe":
            with install_directory(args[1]) as directory:
                result = probe(directory, args[2])
            print(json.dumps(result, separators=(",", ":")))
            return 0
        if len(args) != 7 or args[0] != "apply" or not re.fullmatch(r"[1-9][0-9]{0,10}", args[5]):
            raise ValueError("增量传输参数无效")
        _, path, platform, base, target, raw_size, expected = args
        size = int(raw_size)
        if size > HEADER_LIMIT + CHUNK_COUNT * CHUNK_LIMIT:
            raise ValueError("目标包过大")
        limit = size + 4 * (CHUNK_COUNT + 1)
        with install_directory(path) as directory:
            apply(directory, platform, base, target, size, expected, stream)
        return 0
    except (OSError, ValueError) as error:
        # 基线消失或校验失败时先读完本次传输，避免对端 SSH 写入中断掩盖明确的回退状态。
        while limit:
            block = stream.read(min(limit, BLOCK_SIZE))
            if not block:
                break
            limit -= len(block)
        print("设备增量传输失败: " + str(error), file=sys.stderr)
        if isinstance(error, OSError) and error.errno in (errno.ENOSPC, errno.EDQUOT):
            return 1
        return FALLBACK


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:], sys.stdin.buffer))
