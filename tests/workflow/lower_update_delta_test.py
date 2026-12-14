from contextlib import redirect_stderr
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest
import zlib


SCRIPT = Path(__file__).resolve().parents[2] / "src-tauri/src/commands/lower_update_delta.py"
SPEC = importlib.util.spec_from_file_location("lower_update_delta", SCRIPT)
delta = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(delta)
BASE = "mskdsp-0.3.0-ci-p123-b456-j457-abcdef0-linux-arm64"
TARGET = "mskdsp-0.4.0-linux-arm64"
PLATFORM = "linux-arm64"
PREFIX = b'#!/usr/bin/env bash\nCONTAINER_NAME="mskdsp"\n'
INDEX = b"# MSKDSP_DELTA_V1="
MARKER = b"__ARCHIVE_BELOW__\n"


def digest(data):
    return hashlib.sha256(data).hexdigest()


def header(lengths):
    return PREFIX + INDEX + b",".join(str(n).encode() for n in lengths) + b"\n" + MARKER


def package(*parts):
    # 单成员 gzip，使用与发布端一致的完整刷新边界，最后一段包含流尾。
    compressor = zlib.compressobj(wbits=31)
    chunks = [compressor.compress(data) + compressor.flush(zlib.Z_FULL_FLUSH) for data in parts[:-1]]
    chunks.append(compressor.compress(parts[-1]) + compressor.flush())
    return header(map(len, chunks)), chunks


def word(number):
    return number.to_bytes(4, "big")


def literal(data):
    return word(len(data)) + data


def reference(index):
    return word(0x80000000 | index)


OLD_HEAD, OLD = package(b"start", b"left", b"right", b"end")
NEW_HEAD, NEW = package(b"new", b"right", b"left", b"right", b"end")
ORIGINAL = OLD_HEAD + b"".join(OLD)
EXPECTED = NEW_HEAD + b"".join(NEW)
COMMANDS = literal(NEW_HEAD) + literal(NEW[0]) + reference(2) + reference(1) + reference(2) + literal(NEW[-1])


class DeltaStreamTest(unittest.TestCase):
    def rebuild(self, commands, size=len(EXPECTED), sha256=digest(EXPECTED)):
        source = io.BytesIO(ORIGINAL)
        index = delta.read_index(source, len(ORIGINAL))
        output = io.BytesIO()
        delta.rebuild(source, index, io.BytesIO(commands), output, size, sha256)
        return output.getvalue()

    def test_reorders_and_reuses_actual_compressed_bytes(self):
        self.assertEqual(self.rebuild(COMMANDS), EXPECTED)
        self.assertEqual(zlib.decompress(b"".join(NEW), 31), b"newrightleftrightend")

    def test_local_import_name_retains_architecture_check(self):
        for name in [BASE, TARGET]:
            self.assertTrue(delta.package_name(name + ".run", PLATFORM))
            self.assertFalse(delta.package_name(name + ".run", "linux-x64"))
            self.assertFalse(delta.package_name(name + ".run.uploading", PLATFORM))

    def test_rejects_legacy_ambiguous_or_out_of_bounds_index(self):
        payload = b"".join(OLD)
        length = str(len(payload)).encode()
        for entry in [b"", b"0", b"0" + length, b"+" + length, length + b" ", b"1,,2",
                      b"16777217", b"1," * 4096 + b"1", length + b"\n" + INDEX + length]:
            with self.subTest(entry=entry[:30]), self.assertRaises(ValueError):
                head = PREFIX + INDEX + entry + b"\n" + MARKER
                delta.read_index(io.BytesIO(head + payload), len(head) + len(payload))
        for data in [PREFIX + MARKER + payload, ORIGINAL[:-1], ORIGINAL + b"x",
                     PREFIX + MARKER + ORIGINAL, OLD_HEAD + b"x" * len(payload),
                     b"#" * 65536 + ORIGINAL]:
            with self.subTest(size=len(data)), self.assertRaises(ValueError):
                delta.read_index(io.BytesIO(data), len(data))

    def test_accepts_exact_header_and_chunk_count_limits(self):
        head = header([1] * 4096)
        head = head.replace(PREFIX, PREFIX + b"#" * (65536 - len(head) - 1) + b"\n")
        data = head + b"\x1f\x8b\x08" + bytes(4093)
        self.assertEqual(len(delta.read_index(io.BytesIO(data), len(data))), 4096)
        with self.assertRaises(ValueError):
            delta.read_index(io.BytesIO(data.replace(PREFIX, PREFIX + b"#", 1)), len(data) + 1)
        for count, length in [(4096, 1), (1, 16777216)]:
            valid = header([length] * count)
            self.assertEqual(delta.parse_header(valid, len(valid) + count * length), [length] * count)
            invalid = header([length] * (count + 1) if count > 1 else [length + 1])
            with self.assertRaises(ValueError):
                delta.parse_header(invalid, len(invalid) + count * length + 1)

    def test_fallback_drains_large_input_even_if_rejected_before_rebuild(self):
        data = bytes(1024 * 1024)
        stream = io.BytesIO(data)
        args = ["apply", "/tmp/../tmp", PLATFORM, BASE, TARGET, str(len(data)), digest(data)]
        with redirect_stderr(io.StringIO()):
            self.assertEqual(delta.main(args, stream), 42)
        self.assertEqual(stream.tell(), len(data))

    def test_rejects_invalid_commands_truncation_and_hash_mismatch(self):
        for commands in [b"", word(0), reference(0), word(16777217), COMMANDS[:3], COMMANDS[:-1],
                         COMMANDS + b"x", literal(NEW_HEAD) + reference(len(OLD)),
                         literal(NEW_HEAD) + literal(b"".join(NEW)), literal(NEW_HEAD) + word(0)]:
            with self.subTest(size=len(commands)), self.assertRaises(ValueError):
                self.rebuild(commands)
        with self.assertRaises(ValueError):
            self.rebuild(COMMANDS, size=len(EXPECTED) + 1)
        with self.assertRaises(ValueError):
            self.rebuild(COMMANDS, sha256=digest(ORIGINAL))


@unittest.skipUnless(sys.platform.startswith("linux"), "目录描述符及 SSH 助手需要 Linux")
class DeltaFilesystemTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="mskdsp-delta-test-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.directory = self.root / "packages"
        self.directory.mkdir()
        self.base = self.directory / BASE
        self.base.write_bytes(ORIGINAL)

    def invoke(self, action, *args, data=b"", directory=None, code=0):
        result = subprocess.run(
            [sys.executable, "-I", "-B", "-c", SCRIPT.read_text(encoding="utf-8"),
             action, str(directory or self.directory), PLATFORM, *args],
            input=data, capture_output=True, timeout=5,
        )
        self.assertEqual(result.returncode, code, result.stderr)
        return result.stdout

    def apply(self, target=TARGET, base=BASE, data=COMMANDS, **kwargs):
        return self.invoke("apply", base, target, str(len(EXPECTED)), digest(EXPECTED), data=data, **kwargs)

    def test_probe_selects_latest_usable_same_platform_package(self):
        older = self.directory / TARGET
        older.write_bytes(EXPECTED)
        os.utime(older, (1, 1))
        (self.directory / "mskdsp-1.0-linux-x64").write_bytes(EXPECTED)
        (self.directory / "mskdsp-1.1-linux-arm64").write_bytes(PREFIX + MARKER + b"legacy")
        (self.directory / (BASE + ".uploading")).write_bytes(ORIGINAL)
        (self.directory / "mskdsp-1.2-linux-arm64").symlink_to(self.base)
        os.mkfifo(self.directory / "mskdsp-1.3-linux-arm64")
        expected = {"name": BASE, "chunks": [[len(chunk), digest(chunk)] for chunk in OLD]}
        self.assertEqual(self.invoke("probe"), json.dumps(expected, separators=(",", ":")).encode() + b"\n")
        self.base.unlink()
        older.unlink()
        self.assertEqual(self.invoke("probe"), b"null\n")

    def test_apply_new_and_same_name_only_publishes_verified_file(self):
        self.assertEqual(self.apply(), b"")
        self.assertEqual(self.base.read_bytes(), ORIGINAL)
        self.assertEqual((self.directory / TARGET).read_bytes(), EXPECTED)
        self.apply(target=BASE)
        self.assertEqual(self.base.read_bytes(), EXPECTED)
        self.assertTrue(self.base.stat().st_mode & stat.S_IXUSR)
        self.assertEqual(set(os.listdir(self.directory)), {BASE, TARGET})

    def test_failed_apply_preserves_destination_and_removes_temporary_files(self):
        for data in [COMMANDS[:-1], COMMANDS + b"x", COMMANDS[:-1] + bytes([COMMANDS[-1] ^ 1])]:
            self.apply(target=BASE, data=data, code=42)
            self.assertEqual(self.base.read_bytes(), ORIGINAL)
            self.assertEqual(os.listdir(self.directory), [BASE])
        # 探测完成后，引用的段即使仅改变一个字节也不能通过目标整包摘要校验。
        changed = bytearray(ORIGINAL)
        changed[len(OLD_HEAD) + len(OLD[0])] ^= 1
        self.base.write_bytes(changed)
        self.apply(target=BASE, code=42)
        self.assertEqual(self.base.read_bytes(), changed)
        self.base.unlink()
        stream = io.BytesIO(COMMANDS)
        args = ["apply", str(self.directory), PLATFORM, BASE, TARGET, str(len(EXPECTED)), digest(EXPECTED)]
        with redirect_stderr(io.StringIO()):
            self.assertEqual(delta.main(args, stream), 42)
        self.assertEqual(stream.tell(), len(COMMANDS))
        self.assertEqual(os.listdir(self.directory), [])

    def test_refuses_traversal_links_fifo_and_platform_mismatch(self):
        alias = self.root / "alias"
        alias.symlink_to(self.root)
        outside = self.root / TARGET
        outside.write_bytes(ORIGINAL)
        for directory in [alias / "packages", self.directory / ".." / "packages", "/", "relative"]:
            self.apply(directory=directory, code=42)
        for name in ["../" + TARGET, str(outside), TARGET.replace("arm64", "x64")]:
            self.apply(target=name, code=42)
            self.apply(base=name, code=42)
        target = self.directory / TARGET
        target.symlink_to(outside)
        self.apply(code=42)
        self.apply(base=TARGET, target=BASE, code=42)
        self.assertTrue(target.is_symlink())
        self.assertEqual(outside.read_bytes(), ORIGINAL)
        target.unlink()
        os.mkfifo(target)
        self.apply(code=42)
        self.apply(base=TARGET, target=BASE, code=42)
        self.assertTrue(stat.S_ISFIFO(target.stat().st_mode))
        self.assertEqual(self.base.read_bytes(), ORIGINAL)


if __name__ == "__main__":
    unittest.main()
