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
import sysconfig
import time


DIRECTORY_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
FILE_FLAGS = os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW


def probe():
    configured = Path(sys.argv[2])
    config = next((directory / "pyvenv.cfg" for directory in (configured.parent, configured.parent.parent)
                   if (directory / "pyvenv.cfg").is_file()), None)
    package_roots = []
    if config is not None:
        root = str(config.parent)
        locations = sysconfig.get_paths("posix_prefix", vars={"base": root, "platbase": root})
        package_roots.extend([locations["purelib"], locations["platlib"]])
    include_system = config is None or any(
        line.strip().lower().replace(" ", "") == "include-system-site-packages=true"
        for line in config.read_text(encoding="utf-8").splitlines()
    )
    if include_system:
        locations = sysconfig.get_paths(vars={"base": sys.base_prefix, "platbase": sys.base_exec_prefix})
        package_roots.extend([locations["purelib"], locations["platlib"]])
    print(json.dumps([sys.base_prefix, sysconfig.get_path("stdlib"), *package_roots]))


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
    # Child interpreters start from the base installation, so hand them the
    # same packages explicitly.
    os.environ["PYTHONPATH"] = os.pathsep.join(config["packages"])
    os.environ["PYTHONDONTWRITEBYTECODE"] = "1"
    os.environ["PYTHONNOUSERSITE"] = "1"
    if "BOTMUX_PROGRAM_QUERY_FD" in os.environ:
        site = str(Path(__file__).with_name("protected-program-site"))
        os.environ["PYTHONPATH"] = os.pathsep.join([site, *config["packages"]])
        sys.path.insert(0, site)
        if replay := config.get("replay"):
            os.environ["BOTMUX_PROGRAM_REPLAY_CONFIG"] = sys.argv[2]
            os.environ["BOTMUX_PROGRAM_INPUT_DIR"] = replay["directory"]
        import sitecustomize
    sys.argv = [str(entry), *config["args"]]
    try:
        runpy.run_path(str(entry), run_name="__main__")
    except Exception as error:
        if "BOTMUX_PROGRAM_QUERY_FD" in os.environ:
            from protected_program_query import ProgramQueryError
            if isinstance(error, ProgramQueryError):
                sys.exit(71)
            if isinstance(error, subprocess.CalledProcessError) and error.returncode == 72:
                sys.exit(72)
        raise


def discard(root):
    # A program can create a directory with mode 000. The task has exited, so
    # restore permissions on its directories without following any links.
    for directory, subdirs, _ in os.walk(root, followlinks=False):
        for name in subdirs:
            path = os.path.join(directory, name)
            if not os.path.islink(path):
                os.chmod(path, 0o700)
    shutil.rmtree(root)


def group_usage(group, timeout):
    sample = subprocess.run(["/bin/ps", "-axo", "pgid=,rss=,stat="],
                            capture_output=True, timeout=timeout, check=True)
    rows = (line.split() for line in sample.stdout.splitlines())
    sizes = [int(rss) for pgid, rss, state in rows if int(pgid) == group and not state.startswith(b"Z")]
    return len(sizes), sum(sizes)


def retire(group):
    # The caller holds the leader unreaped, so no unrelated process can reuse
    # its PID while we still address this group. Ignore inert zombie members.
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        try:
            os.killpg(group, signal.SIGKILL)
        except ProcessLookupError:
            return True
        except PermissionError:
            pass
        try:
            if group_usage(group, max(0.001, min(0.5, deadline - time.monotonic())))[0] == 0:
                return True
        except (OSError, ValueError, subprocess.SubprocessError):
            pass
        time.sleep(0.01)
    return False


def watch_exit(pid):
    # os.waitid is missing from macOS Python before 3.13. kqueue also reports an
    # exit without reaping it, which keeps the PID and its group reserved.
    queue = select.kqueue()
    try:
        queue.control([select.kevent(pid, select.KQ_FILTER_PROC, select.KQ_EV_ADD,
                                     select.KQ_NOTE_EXIT)], 0)
    except ProcessLookupError:
        return lambda: True
    return lambda: bool(queue.control(None, 1, 0))


def notify_host(frame):
    try:
        os.write(3, json.dumps(frame).encode("ascii") + b"\n")
    except BrokenPipeError:
        pass


def supervise():
    """Own the sandbox PID even if the application that started it exits."""
    launch = json.loads(Path(sys.argv[2]).read_text(encoding="utf-8"))
    owner = int(sys.argv[3])
    deadline = time.monotonic() + max(0, launch["deadlineMs"] / 1000 - time.time())
    reason = "cancelled"
    status = None
    exited = False
    task = None
    try:
        if os.getppid() == owner and time.monotonic() < deadline:
            query_fds = (4,) if launch["queries"] else ()
            task = subprocess.Popen(launch["command"], stdin=subprocess.DEVNULL,
                                    env=os.environ, start_new_session=True, pass_fds=query_fds)
            if query_fds:
                os.close(4)
                notify_host({"pid": task.pid})
            has_exited = watch_exit(task.pid)
            while True:
                if has_exited():
                    exited = True
                    break
                if os.getppid() != owner or select.select([0], [], [], 0.05)[0]:
                    break
                if time.monotonic() >= deadline:
                    reason = "timeout"
                    break
                try:
                    count, resident = group_usage(task.pid, max(0.001, min(0.5, deadline - time.monotonic())))
                except (OSError, ValueError, subprocess.SubprocessError):
                    reason = "monitor_failed"
                    break
                if count > launch["maxProcesses"]:
                    reason = "process_limit"
                    break
                if resident > launch["memoryKiB"]:
                    reason = "memory_limit"
                    break
        elif os.getppid() == owner:
            reason = "timeout"
    except (OSError, ValueError):
        reason = "runtime_unavailable"
    finally:
        if task is not None:
            if launch["queries"]:
                notify_host({"retiring": True})
            if retire(task.pid):
                code = task.wait()
                if exited:
                    status = code
            else:
                reason = "cleanup_failed"
        if os.getppid() != owner:
            discard(launch["root"])
    result = {"status": status} if status is not None else {"error": reason}
    notify_host(result)


if __name__ == "__main__":
    if sys.argv[1] == "probe":
        probe()
    elif sys.argv[1] == "snapshot":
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
