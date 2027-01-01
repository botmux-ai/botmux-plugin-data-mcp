"""Lets every Python process of one protected program reach its query channel."""

import os
from pathlib import Path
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
            if command == 'python3':
                args = [sys.executable, *args[1:]]
            if command == 'lark-cli':
                args = [sys.executable, '-IBS', replay, *args[1:]]
        original(self, args, *positional, **options)

    subprocess.Popen.__init__ = start


def install_failure_status():
    previous = sys.excepthook

    def handle(kind, error, traceback):
        if isinstance(error, protected_program_query.ProgramQueryError):
            sys.exit(71)
        if isinstance(error, subprocess.CalledProcessError) and error.returncode in (71, 72):
            sys.exit(error.returncode)
        previous(kind, error, traceback)

    sys.excepthook = handle


if 'BOTMUX_PROGRAM_QUERY_FD' in os.environ:
    use_sandbox_commands()
    install_failure_status()
