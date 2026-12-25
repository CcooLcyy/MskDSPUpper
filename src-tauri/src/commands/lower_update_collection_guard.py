"""更新完成后的固定宿主机检查。参数仅含两个公开摘要，不接收远程路径或命令。"""

import hashlib
import os
import stat
import subprocess
import sys

PROGRAM = '/usr/local/libexec/mskdsp-vertical-backup.pyz'
LIMIT = 1024 * 1024
READY = b'MSKDSP_COLLECTOR_READY_V1\n'


def transfer(child, source, sink):
    state = child.stdout.readline(64)
    if state in (b'existing\n', b'paused\n'):
        if child.wait(timeout=5) != 0:
            raise ValueError('本机采集状态未确认')
        sink.write(state)
        sink.flush()
        return
    if state != READY:
        raise ValueError('采集程序未就绪')
    sink.write(READY)
    sink.flush()
    line = source.readline(LIMIT + 2)
    if len(line) < 2 or len(line) > LIMIT + 1 or not line.endswith(b'\n'):
        raise ValueError('采集输入不完整')
    reply, _ = child.communicate(line[:-1], timeout=15)
    if child.returncode != 0 or reply not in (b'prepared\n', b'existing\n', b'paused\n'):
        raise ValueError('采集程序未确认准备结果')
    sink.write(reply)
    sink.flush()


def main():
    import resource
    import signal

    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    signal.alarm(45)
    if os.geteuid() != 0 or len(sys.argv) != 3:
        raise PermissionError('缺少已核对的部署信息')
    digest, image = sys.argv[1:]
    env = {'PATH': '/usr/bin:/bin:/usr/local/bin', 'LC_ALL': 'C'}
    docker = subprocess.run(
        ['docker', 'inspect', '--type=container', '--format', '{{.State.Running}} {{.Image}}', 'mskdsp'],
        env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=8,
    )
    if docker.returncode or docker.stdout.strip() != ('true ' + image).encode('ascii'):
        raise ValueError('运行镜像已变化')
    fd = os.open(PROGRAM, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as program:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1
                or info.st_mode & 0o022 or not 0 < info.st_size <= LIMIT):
            raise PermissionError('采集程序文件不可信')
        if hashlib.sha256(program.read(LIMIT + 1)).hexdigest() != digest:
            raise ValueError('采集程序与安装包不匹配')
        # 复用已验证的打开文件，程序只接收匿名管道。原始输出不会转给上位机。
        program.seek(0)
        with subprocess.Popen(
            ['/usr/bin/python3', '-I', '-B', f'/proc/self/fd/{fd}', 'provision'],
            env=env, pass_fds=(fd,), stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        ) as child:
            transfer(child, sys.stdin.buffer, sys.stdout.buffer)


if __name__ == '__main__':
    try:
        main()
    except Exception:
        # 不把异常内容、受信身份或底层程序输出发往客户端。
        sys.exit(1)
