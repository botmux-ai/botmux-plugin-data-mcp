"""Replay the exact stdout of a declared read. Never invoke a real CLI."""

import json
import os
from pathlib import Path
import shutil
import sys


def main():
    config = Path(os.environ['BOTMUX_PROGRAM_REPLAY_CONFIG'])
    replay = json.loads(config.read_text(encoding='utf-8'))['replay']
    for command in replay['commands']:
        if command['argv'] == sys.argv[1:]:
            with (Path(replay['directory']) / command['file']).open('rb') as response:
                shutil.copyfileobj(response, sys.stdout.buffer)
            return
    raise ValueError('undeclared_read')


if __name__ == '__main__':
    try:
        main()
    except (OSError, KeyError, TypeError, ValueError):
        print('protected_lark_replay_unavailable', file=sys.stderr)
        sys.exit(72)
