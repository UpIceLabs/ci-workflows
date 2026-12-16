"""Pick the workspace packages a Rust change can affect, from `cargo metadata --no-deps` output.

Usage: python3 -I rust_select.py METADATA_JSON CHANGED_FILES_Z OUT_PACKAGES
CHANGED_FILES_Z holds NUL-separated names relative to the current directory.
Exit 0: OUT_PACKAGES lists the changed packages and every workspace package that depends on them,
directly or not, through any dependency kind (normal, dev or build), one name per line.
Exit 3: no safe selection; the reason is printed on stdout and the caller runs the full suite.
"""
import json
import os
import re
import sys

SAFE_NAME = re.compile(r"^[A-Za-z0-9_-]+$")


def fall_open(reason):
    print(reason)
    sys.exit(3)


def main(metadata_path, changed_path, out_path):
    try:
        with open(metadata_path, encoding="utf-8") as fh:
            meta = json.load(fh)
        packages = meta["packages"]
        members = set(meta["workspace_members"])
    except (OSError, ValueError, KeyError, TypeError):
        fall_open("cargo-metadata-unreadable")
    pkgs = [p for p in packages if p.get("id") in members]
    if not pkgs:
        fall_open("cargo-metadata-no-members")
    names = [p.get("name", "") for p in pkgs]
    if len(set(names)) != len(names) or not all(SAFE_NAME.match(n) for n in names):
        fall_open("ambiguous-package-names")
    dir_of = {p["name"]: os.path.realpath(os.path.dirname(p["manifest_path"])) for p in pkgs}
    by_dir = {d: n for n, d in dir_of.items()}
    proc_macro = {p["name"] for p in pkgs
                  if any("proc-macro" in t.get("kind", []) for t in p.get("targets", []))}

    # Reverse edges between workspace members. Path dependencies identify a member by directory.
    users = {n: set() for n in dir_of}
    for p in pkgs:
        for dep in p.get("dependencies", []):
            target = by_dir.get(os.path.realpath(dep["path"])) if dep.get("path") else None
            if target and target != p["name"]:
                users[target].add(p["name"])

    with open(changed_path, "rb") as fh:
        changed = [c.decode("utf-8", "surrogateescape") for c in fh.read().split(b"\0") if c]
    if not changed:
        fall_open("empty-diff")
    cwd = os.path.realpath(os.getcwd())
    ordered_dirs = sorted(by_dir, key=len, reverse=True)  # deepest package owns a nested path
    hit = set()
    for name in changed:
        full = os.path.normpath(os.path.join(cwd, name))
        owner = next((by_dir[d] for d in ordered_dirs if full == d or full.startswith(d + os.sep)), None)
        if owner is None:
            fall_open("file-outside-workspace-packages")  # data, docs or code no package owns
        hit.add(owner)

    selected, queue = set(hit), list(hit)
    while queue:
        for user in users[queue.pop()]:
            if user not in selected:
                selected.add(user)
                queue.append(user)
    if selected & proc_macro:
        fall_open("proc-macro-crate-affected")
    with open(out_path, "w", encoding="utf-8") as fh:
        fh.write("".join(f"{n}\n" for n in sorted(selected)))
    print(f"packages={len(selected)} changed-packages={len(hit)}")
    return 0


if __name__ == "__main__":
    if len(sys.argv) != 4:
        fall_open("bad-arguments")
    sys.exit(main(*sys.argv[1:]))
