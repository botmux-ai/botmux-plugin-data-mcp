"""Read-only SQL from a protected program through its inherited host channel."""

from decimal import Decimal, InvalidOperation
import fcntl
import json
import os
import re
import subprocess

_MAX_REPLY_BYTES = 17 * 1024 * 1024


class ProgramQueryError(Exception):
    def __init__(self, code, issues=()):
        super().__init__(code)
        self.code = code
        self.issues = tuple(issues)


def share_with_children():
    # subprocess closes every other descriptor in a child. Keep the channel
    # open there, because reports commonly run their own scripts.
    fd = os.environ.get("BOTMUX_PROGRAM_QUERY_FD")
    if fd is None or getattr(subprocess.Popen, "_query_channel", False):
        return
    original = subprocess.Popen.__init__

    def start(self, *args, **options):
        if options.get("close_fds", True):
            options["pass_fds"] = (*options.get("pass_fds", ()), int(fd))
        original(self, *args, **options)

    subprocess.Popen.__init__ = start
    subprocess.Popen._query_channel = True


def _converter(kind):
    # The service sends 64-bit integers, decimals and floats as strings to keep
    # them exact. Left as strings, max() or sorted() would silently be wrong.
    kind = kind.strip()
    while match := re.fullmatch(r"(?:Nullable|LowCardinality)\((.*)\)", kind):
        kind = match[1]
    kind = kind.lower()
    if re.fullmatch(r"u?int\d+|tinyint|smallint|int|integer|bigint|long", kind):
        return int
    if re.fullmatch(r"decimal\d*(\(.*\))?", kind):
        return Decimal
    if re.fullmatch(r"float\d*|double|real", kind):
        return float
    return None


def _typed(result):
    converters = [(index, column["name"], convert) for index, column in enumerate(result["columns"])
                  if (convert := _converter(column["type"]))]
    for row in result["rows"]:
        for index, name, convert in converters:
            cell = name if isinstance(row, dict) else index
            if row[cell] is not None:
                row[cell] = convert(row[cell])
    return result


def _next_id(counter):
    # The counter is shared by all processes of this program.
    value = int(os.pread(counter, 32, 0) or b"0") + 1
    os.pwrite(counter, b"%d" % value, 0)
    return value


def query(sql, datasource, allow_truncated=False):
    """Return the columns/rows of one separately validated read-only query.

    Incomplete results raise unless allow_truncated is set, so totals are never
    computed from part of the data by accident.
    """
    try:
        fd = int(os.environ["BOTMUX_PROGRAM_QUERY_FD"])
        lock_path = os.environ["BOTMUX_PROGRAM_QUERY_LOCK"]
    except (KeyError, ValueError):
        raise ProgramQueryError("query_channel_unavailable") from None
    # A fresh open is a distinct lock owner, including across threads. Keep no
    # Python lock or buffered reader that can be inherited while locked at fork.
    with open(lock_path, "r+b", buffering=0) as counter, os.fdopen(os.dup(fd), "rb") as reader:
        fcntl.flock(counter, fcntl.LOCK_EX)
        request_id = _next_id(counter.fileno())
        frame = b"\x1e" + json.dumps({"id": request_id, "sql": sql, "datasource": datasource},
                           ensure_ascii=False).encode("utf-8") + b"\n"
        try:
            remaining = memoryview(frame)
            while remaining:
                remaining = remaining[os.write(fd, remaining):]
            while True:
                reply = reader.readline(_MAX_REPLY_BYTES + 1)
                if not reply.endswith(b"\n") or len(reply) > _MAX_REPLY_BYTES:
                    raise ValueError
                try:
                    result = json.loads(reply)
                except ValueError:
                    continue
                # A process killed while waiting leaves its reply, or the rest
                # of it, behind for the next caller to skip.
                if isinstance(result, dict) and result.get("id") == request_id:
                    break
            if result["status"] != "success":
                raise ProgramQueryError(result["code"], result.get("issues", ()))
            if (result["result"].get("truncated") or result["result"].get("truncation_uncertain")) and not allow_truncated:
                raise ProgramQueryError("query_result_truncated")
            try:
                return _typed(result["result"])
            except (InvalidOperation, OverflowError, IndexError, KeyError, TypeError, ValueError):
                raise ProgramQueryError("query_numeric_value_invalid") from None
        except (OSError, ValueError, KeyError, TypeError):
            raise ProgramQueryError("query_channel_closed") from None
