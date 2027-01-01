"""File operations on trusted staging and schedule history roots."""

import fcntl
import json
import os
from pathlib import Path
import shutil
import stat
import sys


def retire(path):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return
    if not stat.S_ISDIR(info.st_mode):
        path.unlink()
        return
    if not shutil.rmtree.avoids_symlink_attacks:
        raise RuntimeError('secure cleanup is unavailable')
    shutil.rmtree(path)


def record(path, digest):
    lock = os.open(str(path) + '.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    with os.fdopen(lock, 'rb') as handle:
        fcntl.flock(handle, fcntl.LOCK_EX)
        try:
            previous = path.read_text(encoding='ascii')
        except FileNotFoundError:
            previous = ''
        temporary = path.with_suffix('.next')
        with temporary.open('w', encoding='ascii') as stream:
            stream.write(digest)
        os.replace(temporary, path)
        print(json.dumps(bool(previous and previous != digest)))


if __name__ == '__main__':
    action, path, *args = sys.argv[1:]
    if action == 'retire':
        retire(Path(path))
    elif action == 'record':
        record(Path(path), args[0])
    else:
        sys.exit(1)
