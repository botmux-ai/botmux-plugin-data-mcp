"""Lets every Python process of one protected program reach its query channel."""

import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

import protected_program_query

protected_program_query.share_with_children()


def use_sandbox_commands():
    original = subprocess.Popen.__init__
    replay = str(Path(__file__).with_name('replay_lark.py'))

    def start(self, args, *positional, **options):
        if not positional and not options.get('shell') and not options.get('executable') and isinstance(args, (list, tuple)) and args:
            command = os.path.basename(os.fsdecode(args[0]))
            if re.fullmatch(r'python(3(\.\d+)?)?', command):
                args = [sys.executable, *args[1:]]
            if command == 'lark-cli':
                args = [sys.executable, '-IBS', replay, *args[1:]]
        original(self, args, *positional, **options)

    subprocess.Popen.__init__ = start


def install_failure_status():
    previous = sys.excepthook

    def report(label, traceback, error, codes=()):
        # The host shows only these fields, in the protected topic.
        root = os.environ.get('BOTMUX_PROGRAM_ROOT', '')
        place = {}
        while traceback is not None:
            path = traceback.tb_frame.f_code.co_filename
            if root and path.startswith(root + os.sep):
                place = {'file': os.path.relpath(path, root), 'line': traceback.tb_lineno}
            traceback = traceback.tb_next
        if isinstance(error, SyntaxError) and root and (error.filename or '').startswith(root + os.sep):
            place = {'file': os.path.relpath(error.filename, root), 'line': error.lineno}
        query_codes = [code for code in codes[:17]
                       if isinstance(code, str) and re.fullmatch(r'[a-z][a-z0-9_]{0,79}', code)]
        print('\x1e' + json.dumps({'error': label, **place, 'queryCodes': query_codes}), file=sys.stderr, flush=True)

    def captured_query_codes(stderr):
        if isinstance(stderr, bytes):
            stderr = stderr[-4096:].decode('utf-8', errors='replace')
        if not isinstance(stderr, str):
            return ()
        _, marker, record = stderr[-4096:].rpartition('\x1e')
        if marker:
            try:
                data = json.loads(record.split('\n', 1)[0])
                if isinstance(data, dict) and isinstance(data.get('queryCodes'), list):
                    return data['queryCodes']
            except ValueError:
                pass
        return ()

    def handle(kind, error, traceback):
        if isinstance(error, protected_program_query.ProgramQueryError):
            report('ProgramQueryError', traceback, error, (*error.issues[:16], error.code))
            sys.exit(71)
        if isinstance(error, subprocess.CalledProcessError) and error.returncode in (71, 72):
            if error.returncode == 72 or error.stderr is not None:
                codes = captured_query_codes(error.stderr) if error.returncode == 71 else ()
                report('CalledProcessError', traceback, error, codes)
            sys.exit(error.returncode)
        previous(kind, error, traceback)
        report(kind.__name__ if kind.__module__ == 'builtins' else 'Exception', traceback, error)

    sys.excepthook = handle


def keep_file_copies_working():
    # shutil.copystat already skips flags if chflags is unavailable. Limit
    # that view to shutil so direct calls still receive the sandbox denial.
    class CopyOS:
        def __getattr__(self, name):
            if name == 'chflags':
                raise AttributeError(name)
            return getattr(os, name)

    shutil.os = CopyOS()


if 'BOTMUX_PROGRAM_QUERY_FD' in os.environ:
    keep_file_copies_working()
    use_sandbox_commands()
    install_failure_status()
