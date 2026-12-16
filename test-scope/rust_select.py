"""Pick the workspace packages a Rust change can affect, from `cargo metadata --no-deps` output.

Usage: python3 -I rust_select.py METADATA_JSON CHANGED_FILES_Z OUT_PACKAGES
CHANGED_FILES_Z holds NUL-separated names relative to the current directory.
Exit 0: OUT_PACKAGES lists the changed packages and every workspace package that depends on them,
directly or not, through any dependency kind (normal, dev or build), one name per line.
Only .rs changes narrow: any other file (fixture, data, docs) may be read by any crate, so it falls open.
It also falls open when any crate outside the selection could read code outside its own folder: an
include-like macro or an attribute `path =` that is not a plain literal resolving inside it, or a
symlink pointing out of it. A path dependency on a non-member always falls open.
Exit 3: no safe selection; the reason is printed on stdout and the caller runs the full suite.
"""
import json
import os
import re
import sys

SAFE_NAME = re.compile(r"^[A-Za-z0-9_-]+$")
LITERAL = re.compile(r'\s*r?(#*)"([^"\\]*)"\1')  # a plain string literal without escapes
INCLUDE = re.compile(r'\binclude\w*\s*!\s*[(\[{]')  # include!, include_str!, include_bytes!, include_dir!, ...
ATTR_START = re.compile(r'#\s*!?\s*\[')
PATH_KEY = re.compile(r'\bpath\s*=')


def attributes(text):
    """Yield the text of every #[...] / #![...] attribute, brackets balanced, strings skipped."""
    for m in ATTR_START.finditer(text):
        i, depth, in_str = m.end(), 1, False
        while i < len(text) and depth:
            c = text[i]
            if in_str:
                if c == "\\":
                    i += 1
                elif c == '"':
                    in_str = False
            elif c == '"':
                in_str = True
            elif c == "[":
                depth += 1
            elif c == "]":
                depth -= 1
            i += 1
        yield text[m.end():i]


def reads_outside(pkg_dir, owner_dir, member_dirs):
    """Reason this package may compile or read code outside its own folder, or None.

    Conservative by design: no module-tree or include-chain modelling. Every include-like macro and every
    `path =` inside an attribute must be a plain literal that resolves, from the file's own directory, to
    a file this package owns; no symlink inside the package may point outside it.
    """
    def inside(target):
        return owner_dir(os.path.realpath(target)) == pkg_dir

    for root, dirs, files in os.walk(pkg_dir):
        dirs[:] = [d for d in dirs if d not in ("target", ".git")
                   and os.path.join(root, d) not in member_dirs]  # nested members are scanned on their own
        for entry in dirs + files:
            full = os.path.join(root, entry)
            if os.path.islink(full) and not inside(full):
                return "symlink-outside-crate"
        for f in files:
            if not f.endswith(".rs"):
                continue
            try:
                with open(os.path.join(root, f), encoding="utf-8", errors="replace") as fh:
                    text = fh.read()
            except OSError:
                return "unreadable-source"
            spots = [text[m.end():] for m in INCLUDE.finditer(text)]
            spots += [a[m.end():] for a in attributes(text) for m in PATH_KEY.finditer(a)]
            for rest in spots:
                lit = LITERAL.match(rest)
                if not lit:
                    return "unresolved-source-include"
                if not inside(os.path.join(root, lit.group(2))):
                    return "source-include-outside-crate"
    return None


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
            if not dep.get("path"):
                if dep.get("name") in dir_of:
                    fall_open("non-path-dependency-on-member")  # [patch]/[replace] hides the edge
                continue
            target = by_dir.get(os.path.realpath(dep["path"]))
            if target is None:
                fall_open("path-dependency-on-non-member")  # its changes are owned by no tested crate
            if target and target != p["name"]:
                users[target].add(p["name"])

    with open(changed_path, "rb") as fh:
        changed = [c.decode("utf-8", "surrogateescape") for c in fh.read().split(b"\0") if c]
    if not changed:
        fall_open("empty-diff")
    if not all(name.endswith(".rs") for name in changed):
        fall_open("non-rust-file-changed")  # any crate may read a fixture or data file
    cwd = os.path.realpath(os.getcwd())
    ordered_dirs = sorted(by_dir, key=len, reverse=True)  # deepest package owns a nested path

    def owner_dir(full):
        return next((d for d in ordered_dirs if full == d or full.startswith(d + os.sep)), None)

    hit = set()
    for name in changed:
        owner = owner_dir(os.path.normpath(os.path.join(cwd, name)))
        if owner is None:
            fall_open("file-outside-workspace-packages")
        hit.add(by_dir[owner])

    selected, queue = set(hit), list(hit)
    while queue:
        for user in users[queue.pop()]:
            if user not in selected:
                selected.add(user)
                queue.append(user)
    member_dirs = set(by_dir)
    for name in sorted(set(dir_of) - selected):  # selected crates are tested whatever they read
        reason = reads_outside(dir_of[name], owner_dir, member_dirs)
        if reason:
            fall_open(reason)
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
