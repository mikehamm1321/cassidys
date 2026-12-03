"""lean index / lean search: ranked full-text search across every repo (SQLite FTS5, no model, no download).

Better than reading folders: one query returns the best few passages across all projects with path:line.
The index lives in ~/.lean/index.db and only re-reads files whose size or time changed.
Extra folders (research notes, exported docs) can be added with --add FOLDER; Markdown and text are indexed.
"""
import json
import os
import sqlite3
from pathlib import Path

from .common import STATE, git, repos

TEXT_EXT = {".md", ".mdx", ".txt", ".ts", ".tsx", ".js", ".mjs", ".cjs", ".jsx", ".py", ".sql", ".json", ".yaml", ".yml",
            ".toml", ".html", ".css", ".sh", ".ps1", ".gs", ".cs", ".h", ".hpp", ".cpp", ".ini", ".env.example", ".swift", ".go", ".rs"}
SKIP_PARTS = {"node_modules", ".git", ".next", "dist", "build", ".venv", "venv", "__pycache__", "legacy", "recordings",
              "Binaries", "Intermediate", "DerivedDataCache", "Saved", ".turbo", "coverage", ".logs", "logs"}
SKIP_NAMES = {"package-lock.json", "pnpm-lock.yaml", "yarn.lock", "poetry.lock", "Cargo.lock"}
MAX_BYTES = 400_000
CHUNK = 40


def db_path() -> Path:
    return Path(os.environ.get("LEAN_INDEX", STATE / "index.db"))


def connect() -> sqlite3.Connection:
    p = db_path()
    p.parent.mkdir(parents=True, exist_ok=True)
    c = sqlite3.connect(p)
    c.execute("create table if not exists files(path text primary key, repo text, size int, mtime real)")
    c.execute("create virtual table if not exists chunks using fts5(repo unindexed, path unindexed, start unindexed, body,"
              " tokenize='porter unicode61')")
    c.execute("create table if not exists extra(folder text primary key)")
    return c


def wanted(rel: str) -> bool:
    parts = rel.replace("\\", "/").split("/")
    if any(p in SKIP_PARTS for p in parts[:-1]) or parts[-1] in SKIP_NAMES:
        return False
    name = parts[-1]
    low = name.lower()
    if (low.startswith(".env") and low != ".env.example") or low.endswith((".pem", ".key", ".p12", ".pfx")) or \
            any(w in low for w in ("secret", "credential", "id_rsa", "token")):
        return False  # never copy anything secret-looking into the index
    if name.endswith((".min.js", ".map")):
        return False
    return any(name.endswith(e) for e in TEXT_EXT)


def list_files(root: Path) -> list:
    if (root / ".git").exists():
        out = git(root, "ls-files")
        return [f for f in out.splitlines() if wanted(f)]
    files = []
    for dp, dn, fn in os.walk(root):
        dn[:] = [d for d in dn if d not in SKIP_PARTS]
        for f in fn:
            rel = os.path.relpath(os.path.join(dp, f), root)
            if wanted(rel):
                files.append(rel)
    return files


def forget(c: sqlite3.Connection, key: str) -> None:
    c.execute("delete from chunks where path=?", (key,))
    c.execute("delete from files where path=?", (key,))


def index(args) -> int:
    c = connect()
    for f in args.add or []:
        c.execute("insert or ignore into extra values (?)", (str(Path(f).resolve()),))
    targets = [(r.name, r) for r in repos()] + [(Path(f).name, Path(f)) for (f,) in c.execute("select folder from extra")]
    added = skipped = removed = 0
    seen = set()
    for name, root in targets:
        for rel in list_files(root):
            p = root / rel
            key = str(p)
            try:
                st = p.stat()
            except OSError:
                continue
            seen.add(key)
            if st.st_size > MAX_BYTES:
                forget(c, key)
                continue
            row = c.execute("select size, mtime from files where path=?", (key,)).fetchone()
            if row and row[0] == st.st_size and abs(row[1] - st.st_mtime) < 1:
                skipped += 1
                continue
            try:
                text = p.read_text(encoding="utf-8")
            except (OSError, UnicodeDecodeError):
                forget(c, key)
                continue
            c.execute("delete from chunks where path=?", (key,))
            lines = text.splitlines()
            for i in range(0, max(1, len(lines)), CHUNK):
                body = "\n".join(lines[i:i + CHUNK])
                if body.strip():
                    c.execute("insert into chunks values (?,?,?,?)", (name, key, i + 1, body))
            c.execute("insert or replace into files values (?,?,?,?)", (key, name, st.st_size, st.st_mtime))
            added += 1
    for (key,) in c.execute("select path from files").fetchall():
        if key not in seen:
            c.execute("delete from chunks where path=?", (key,))
            c.execute("delete from files where path=?", (key,))
            removed += 1
    c.commit()
    total = c.execute("select count(*) from files").fetchone()[0]
    print(f"lean index: {total} files in {len(targets)} folders ({added} read, {skipped} unchanged, {removed} removed) -> {db_path()}")
    return 0


def fts_query(words: str, joiner: str = " ") -> str:
    """All words (FTS5 AND) by default; joiner " OR " for the loose fallback."""
    terms = [t for t in "".join(ch if ch.isalnum() or ch in "_-" else " " for ch in words).split() if len(t) > 1]
    return joiner.join(f'"{t}"' for t in terms) if terms else '""'


def search(args) -> int:
    if not db_path().exists():
        print("lean search: no index yet. Run: python tools/lean.py index")
        return 1
    c = connect()
    words = " ".join(args.query)
    sql = ("select repo, path, start, snippet(chunks, 3, '[', ']', ' … ', 18), bm25(chunks) from chunks where chunks match ?"
           + (" and repo = ?" if args.repo else "") + " order by bm25(chunks) limit ?")
    rows, seen = [], set()
    for q in (fts_query(words), fts_query(words, " OR ")):
        params = [q] + ([args.repo] if args.repo else []) + [args.n]
        try:
            found = c.execute(sql, params).fetchall()
        except sqlite3.OperationalError as e:
            print(f"lean search: {e}")
            return 2
        for row in found:
            if (row[1], row[2]) not in seen and len(rows) < args.n:
                seen.add((row[1], row[2]))
                rows.append(row)
        if rows:  # every word matched somewhere: do not pad with loose matches
            break
    if args.json:
        print(json.dumps([{"repo": r, "path": p, "line": s, "snippet": sn} for r, p, s, sn, _ in rows], indent=1))
        return 0
    if not rows:
        print("No matches.")
        return 1
    for repo, path, start, snip, _ in rows:
        root = next((r for r in repos() if r.name == repo), None)
        shown = os.path.relpath(path, root) if root and path.startswith(str(root)) else path
        print(f"{repo}/{shown}:{start}")
        print("   " + " ".join(snip.split())[:220])
    return 0


