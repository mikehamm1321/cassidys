#!/usr/bin/env python3
"""lean: optional deterministic helpers, run by hand. Python standard library only. `lean --help` lists them.

Repos are found under the roots in ~/.lean/config.json ({"roots": ["C:/Dev"]}), or LEAN_ROOTS (separated by ; on
Windows, : elsewhere), or by default the folder that holds claude-home.
"""
import sys

sys.dont_write_bytecode = True  # no __pycache__ inside the repos lean is copied into
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from leanlib import cli  # noqa: E402

if __name__ == "__main__":
    sys.exit(cli.main(sys.argv[1:]))
