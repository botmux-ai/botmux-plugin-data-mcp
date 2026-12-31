"""Trusted snapshot helper and entry point for the macOS program sandbox."""

import hashlib
import json
import os
from pathlib import Path
import resource
import runpy
import select
import shutil
import signal
import stat
import subprocess
import sys
import time


DIRECTORY_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
FILE_FLAGS = os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW


def open_directory(parts, *, parent=None, device=None):
    # Every component is opened relative to an already-open directory. An
    # intermediate rename cannot redirect the next open to a different tree.
    fd = os.open("/", DIRECTORY_FLAGS) if parent is None else os.dup(parent)
    try:
        for name in parts:
            nested = os.open(name, DIRECTORY_FLAGS, dir_fd=fd)
            os.close(fd)
            fd = nested
            if device is not None and os.fstat(fd).st_dev != device:
                raise ValueError("mount")
        return fd
    except BaseException:
        os.close(fd)
        raise


def file_state(fd):
    info = os.fstat(fd)
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns,
            info.st_ctime_ns, info.st_nlink)


def copy_file(root, relative, destination, limit):
    parts = relative.split("/")
    if any(not part or part in (".", "..") for part in parts):
        raise ValueError("path")
    device = os.fstat(root).st_dev
    directory = open_directory(parts[:-1], parent=root, device=device)
    try:
        fd = os.open(parts[-1], FILE_FLAGS, dir_fd=directory)
    finally:
        os.close(directory)
    with os.fdopen(fd, "rb", buffering=0) as source:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
                or info.st_dev != device or info.st_size > limit):
            raise ValueError("source")
        initial = file_state(fd)
        digest = hashlib.sha256()
        size = 0
        target = destination.joinpath(*parts)
        target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with target.open("xb") as output:
            while chunk := source.read(min(64 * 1024, limit - size + 1)):
                size += len(chunk)
                if size > limit:
                    raise ValueError("size")
                output.write(chunk)
                digest.update(chunk)
        if size != initial[2] or initial != file_state(fd):
            raise ValueError("changed")
        return {"name": relative, "size": size, "sha256": digest.hexdigest()}


def snapshot():
    request = json.load(sys.stdin)
    base = Path(request["source"])
    if not base.is_absolute() or base.anchor != "/" or ".." in base.parts:
        raise ValueError("root")
    fd = open_directory(base.parts[1:])
    destination = Path(request["destination"])
    remaining = request["maxBytes"]
    try:
        files = []
        for name in request["files"]:
            try:
                record = copy_file(fd, name, destination,
                                   min(remaining, request["maxFileBytes"]))
            except FileNotFoundError:
                if request["optional"]:
                    continue
                raise
            remaining -= record["size"]
            files.append(record)
        print(json.dumps(files))
    finally:
        os.close(fd)


def run():
    config = json.loads(Path(sys.argv[2]).read_text(encoding="utf-8"))
    limits = (
        (resource.RLIMIT_CPU, config["cpuSeconds"]),
        (resource.RLIMIT_FSIZE, config["maxFileBytes"]),
        (resource.RLIMIT_NOFILE, 64),
        (resource.RLIMIT_CORE, 0),
    )
    for kind, cap in limits:
        _, hard = resource.getrlimit(kind)
        limit = cap if hard == resource.RLIM_INFINITY else min(hard, cap)
        resource.setrlimit(kind, (limit, limit))

    os.umask(0o077)
    entry = Path(config["entry"])
    sys.path[:0] = [str(entry.parent), config["input"]]
    sys.path.extend(config["packages"])
    sys.argv = [str(entry), *config["args"]]
    runpy.run_path(str(entry), run_name="__main__")


def discard(root):
    # A program can create a directory with mode 000. The task has exited, so
    # restore permissions on its directories without following any links.
    for directory, subdirs, _ in os.walk(root, followlinks=False):
        for name in subdirs:
            path = os.path.join(directory, name)
            if not os.path.islink(path):
                os.chmod(path, 0o700)
    shutil.rmtree(root)


def supervise():
    """Own the sandbox PID even if the application that started it exits."""
    launch = json.loads(Path(sys.argv[2]).read_text(encoding="utf-8"))
    owner = int(sys.argv[3])
    deadline = time.monotonic() + max(0, launch["deadlineMs"] / 1000 - time.time())
    reason = "cancelled"
    status = None
    task = None
    try:
        if os.getppid() == owner and time.monotonic() < deadline:
            task = subprocess.Popen(launch["command"], stdin=subprocess.DEVNULL,
                                    env=os.environ, start_new_session=True, close_fds=True)
            while (status := task.poll()) is None:
                if os.getppid() != owner or select.select([0], [], [], 0.05)[0]:
                    break
                if time.monotonic() >= deadline:
                    reason = "timeout"
                    break
                try:
                    sample = subprocess.run(["/bin/ps", "-o", "rss=", "-p", str(task.pid)],
                                            capture_output=True, timeout=0.25, check=True)
                    if int(sample.stdout) > launch["memoryKiB"]:
                        reason = "memory_limit"
                        break
                except (OSError, ValueError, subprocess.SubprocessError):
                    status = task.poll()
                    if status is None:
                        reason = "memory_monitor_failed"
                    break
        elif os.getppid() == owner:
            reason = "timeout"
    except (OSError, ValueError):
        reason = "runtime_unavailable"
    finally:
        if task is not None and task.poll() is None:
            try:
                os.killpg(task.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            task.wait()
        if os.getppid() != owner:
            discard(launch["root"])
    result = {"status": status} if status is not None else {"error": reason}
    os.write(3, json.dumps(result).encode("ascii"))


if __name__ == "__main__":
    if sys.argv[1] == "snapshot":
        try:
            snapshot()
        except (OSError, ValueError):
            sys.exit(1)
    elif sys.argv[1] == "run":
        run()
    elif sys.argv[1] == "supervise":
        supervise()
    elif sys.argv[1] == "discard":
        discard(sys.argv[2])
    else:
        sys.exit(1)
