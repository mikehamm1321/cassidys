#!/usr/bin/env python3
"""lean: small, deterministic helpers that save Claude tokens. Python standard library only.

    python tools/lean.py audit   [--days 14] [--project NAME] [--json]   measure Claude Code token use from transcripts
    python tools/lean.py run     [--name X] [--explain] -- CMD ...        run a command, full log to ~/.lean/logs, short summary
    python tools/lean.py section FILE [HEADING] [--newest]                print one markdown section (or list headings)
    python tools/lean.py brief   [REPO]                                    one-screen project brief
    python tools/lean.py changes [--since "3 days ago"]                    what changed across every repo
    python tools/lean.py index   / search "words" [--repo X]               ranked full-text search over every repo
    python tools/lean.py assets  [REPO]                                    Unreal/LFS asset size and duplicate report
    python tools/lean.py local   --task "..." [--file F] [--json]          ask the local Ollama model (loopback only)

Repos are found under the roots in ~/.lean/config.json ({"roots": ["C:/Dev", "C:/Users/me/Desktop"]}),
or LEAN_ROOTS (separated by ; on Windows, : elsewhere), or by default the folder that holds claude-home.
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from leanlib import cli  # noqa: E402

if __name__ == "__main__":
    sys.exit(cli.main(sys.argv[1:]))
