"""lean assets: size, duplicate and naming report for an Unreal (or any Git LFS) repo, read from LFS pointers.

Works without downloading the assets: every LFS pointer file carries the real size and a SHA-256, so the
report needs no Unreal, no GPU and no model. Use it before asking Claude about disk space or asset clean-up.
"""
import re
from collections import defaultdict
from pathlib import Path

from .common import find_repo, git

PTR = re.compile(rb"^version https://git-lfs[^\r\n]*\r?\noid sha256:([0-9a-f]{64})\r?\nsize (\d+)", re.M)
UE_PREFIX = re.compile(r"^(A|ABP|AM|AS|BS|BP|BPI|BTT|BT|BB|CR|CT|CUR|DA|DT|E|EQS|FX|GS|IK|L|LS|M|MF|MI|MPC|MS|NS|NE|PH|PHYS|PM|RT|"
                       r"S|SC|SK|SKM|SM|SW|T|TC|UI|W|WBP|WS|ST|VT|MM|IKR|RTG|IMC|IA|LVL|MAP|Anim|ANIM|PS|P)_")


def gb(n: int) -> str:
    return f"{n / 1e9:.2f} GB" if n >= 1e8 else f"{n / 1e6:.1f} MB"


def run(args) -> int:
    repo = find_repo(args.repo)
    files = [f for f in git(repo, "ls-files").splitlines() if f]
    sizes, oids = {}, defaultdict(list)
    for f in files:
        p = repo / f
        try:
            if p.stat().st_size > 1024:
                if f.endswith((".uasset", ".umap")):
                    sizes[f] = p.stat().st_size  # real content checked out: use the file size
                continue
            head = p.read_bytes()[:400]
        except OSError:
            continue
        m = PTR.search(head)
        if m:
            sizes[f] = int(m.group(2))
            oids[m.group(1)].append(f)
    if not sizes:
        print(f"lean assets: no LFS pointers or .uasset files in {repo}")
        return 1
    total = sum(sizes.values())
    print(f"{repo.name}: {len(sizes)} assets, {gb(total)} (from LFS pointers and checked-out files)")
    depth = args.depth
    folders = defaultdict(int)
    for f, s in sizes.items():
        folders["/".join(f.split("/")[:depth])] += s
    print(f"Largest folders (depth {depth}):")
    for k, v in sorted(folders.items(), key=lambda kv: -kv[1])[: args.top]:
        print(f"  {gb(v):>10}  {v * 100 // total:>3}%  {k}")
    print("Largest files:")
    for f, s in sorted(sizes.items(), key=lambda kv: -kv[1])[: min(8, args.top)]:
        print(f"  {gb(s):>10}  {f}")
    dups = [v for v in oids.values() if len(v) > 1]
    if dups:
        waste = sum(sizes[v[0]] * (len(v) - 1) for v in dups)
        print(f"Identical files: {len(dups)} groups, {gb(waste)} stored more than once")
        for v in sorted(dups, key=lambda v: -sizes[v[0]] * (len(v) - 1))[:5]:
            print(f"  {len(v)}x {gb(sizes[v[0]])}  {v[0]}  (+ {v[1]})")
    else:
        print("Identical files: none")
    bad = [f for f in sizes if f.endswith(".uasset") and "/__External" not in f and not UE_PREFIX.match(Path(f).name)]
    if bad:
        by_top = defaultdict(int)
        for f in bad:
            by_top["/".join(f.split("/")[:2])] += 1
        print(f"Names without a usual Unreal prefix (T_, SM_, M_, BP_ ...): {len(bad)}; most in "
              + ", ".join(f"{k} ({v})" for k, v in sorted(by_top.items(), key=lambda kv: -kv[1])[:4]))
    return 0
