"""Read-only SQL from a protected program through its inherited host channel."""

import itertools
import json
import os
import threading

_MAX_REPLY_BYTES = 17 * 1024 * 1024
_lock = threading.Lock()
_ids = itertools.count(1)
_reader = None


class ProgramQueryError(Exception):
    def __init__(self, code, issues=()):
        super().__init__(code)
        self.code = code
        self.issues = tuple(issues)


def query(sql, datasource):
    """Return the columns/rows of one separately validated read-only query."""
    global _reader
    try:
        fd = int(os.environ["BOTMUX_PROGRAM_QUERY_FD"])
    except (KeyError, ValueError):
        raise ProgramQueryError("query_channel_unavailable") from None
    with _lock:
        request_id = next(_ids)
        frame = json.dumps({"id": request_id, "sql": sql, "datasource": datasource},
                           ensure_ascii=False).encode("utf-8") + b"\n"
        try:
            if _reader is None:
                _reader = os.fdopen(os.dup(fd), "rb")
            remaining = memoryview(frame)
            while remaining:
                remaining = remaining[os.write(fd, remaining):]
            reply = _reader.readline(_MAX_REPLY_BYTES + 1)
            if not reply.endswith(b"\n") or len(reply) > _MAX_REPLY_BYTES:
                raise ValueError
            result = json.loads(reply)
            if result["id"] != request_id:
                raise ValueError
            if result["status"] != "success":
                raise ProgramQueryError(result["code"], result.get("issues", ()))
            return result["result"]
        except (OSError, ValueError, KeyError, TypeError):
            raise ProgramQueryError("query_channel_closed") from None
