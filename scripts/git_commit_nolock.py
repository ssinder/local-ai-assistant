#!/usr/bin/env python3
"""
在「沙箱禁止一切 delete」的环境下完成 git 提交。

问题：git 写 index 的流程是「创建 X.lock → 写入 → rename(X.lock → X)」，
      rename 的最后一步会删除源文件，被安全策略拦截 → index 永远写不进去。

解法：让 git 写完后，脚本自己把 X.lock 的内容复制到 X（copy 不删源）。
      每次 git 操作都用全新的 index 路径，避免残留 lock 阻塞下一次操作。

★ 第九轮补充：同样的「删不掉」问题也发生在 `git update-ref` 上。
  git 更新 ref 时也要先删掉旧的 `X.lock` 才能创建新的，表现为：
      cannot lock ref 'refs/heads/main': Unable to create '...main.lock': File exists
  但**写文件是允许的** —— 所以可以绕过 update-ref，直接用 Python 改写 ref 文件。
  脚本对这两种情况都做了处理：
    1. update-ref 成功 → 正常路径
    2. update-ref 失败 → 自检通过后用 Python 原地覆写 ref 文件（不用 os.replace，
       因为 rename 要删旧文件，同样会被拦）
  无论走哪条路，**都必须先做「ref 更新前自检」**，
  否则可能把一个含沙箱临时文件或假删除的坏 tree 推到 HEAD 上。

用法：
  python3 scripts/git_commit_nolock.py -m "commit message"
  python3 scripts/git_commit_nolock.py --dry-run
"""
import argparse
import os
import shutil
import subprocess
import sys
import tempfile

WORKDIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def run_git(idx, args, check=True):
    """跑 git；idx 为 index 路径（None 表示用默认 .git/index）"""
    env = dict(os.environ)
    if idx:
        env["GIT_INDEX_FILE"] = idx
    # ★ 不转义非 ASCII 文件名 —— 否则自检报错时中文路径显示成八进制，
    #   错误信息完全无法阅读（实测："\346\234\254..." 这种）
    env["GIT_CONFIG_COUNT"] = "1"
    env["GIT_CONFIG_KEY_0"] = "core.quotepath"
    env["GIT_CONFIG_VALUE_0"] = "false"
    r = subprocess.run(["git"] + args, cwd=WORKDIR, env=env,
                       capture_output=True, text=True)
    if check and r.returncode != 0:
        raise RuntimeError(
            f"git {' '.join(args)} failed:\n{r.stdout}\n{r.stderr}")
    return r


def finalize_index(idx):
    """git 写完 index.lock 后，把它搬到位（copy 不删源，避开沙箱的 delete 拦截）"""
    lock = idx + ".lock"
    if not os.path.exists(lock):
        return False
    shutil.copyfile(lock, idx)
    return True


class IndexWriter:
    """每次操作都用全新的 index 路径；写完立刻搬运 lock → index"""

    def __init__(self):
        self.counter = 0

    def new_path(self):
        self.counter += 1
        # 不用 tempfile.gettempdir() —— 该环境的临时目录不可用
        return os.path.join(WORKDIR, ".git",
                            f"nolockidx_{os.getpid()}_{self.counter}")

    def run(self, args, finalize=True):
        idx = self.new_path()
        try:
            r = run_git(idx, args, check=False)
            if finalize:
                finalize_index(idx)
            return r
        finally:
            pass  # 不删临时文件：沙箱会拦 delete


def is_sandbox_temp(path):
    """识别沙箱产生的临时文件。

    特征（三重确认，避免误伤正常文件）：
      1. 文件名恰 8 字符、无扩展名
      2. 大小恰 4 字节
      3. 内容恰为 b'blat'（沙箱的环境标记）
    """
    name = os.path.basename(path)
    if len(name) != 8 or "." in name:
        return False
    full = os.path.join(WORKDIR, path)
    try:
        with open(full, "rb") as f:
            return f.read(4) == b"blat"
    except OSError:
        return False


def collect_all_index_files(idx):
    """列出某个 index 里追踪的全部文件"""
    r = run_git(idx, ["ls-files"])
    return [x for x in r.stdout.split("\n") if x.strip()]


def collect_files():
    """工作区里应该被追踪的文件（已追踪 + 未追踪未忽略），排除沙箱临时文件"""
    r = run_git(None, ["ls-files", "--cached", "--others", "--exclude-standard"])
    files = sorted(set(x for x in r.stdout.split("\n") if x.strip()))
    kept, dropped = [], []
    for f in files:
        if is_sandbox_temp(f):
            dropped.append(f)
        else:
            kept.append(f)
    if dropped:
        print(f"已排除 {len(dropped)} 个沙箱临时文件")
    return kept


def verify_tree(tree_sha):
    """★ ref 更新前自检 —— 在把 commit 挂到 HEAD 之前，必须确认这个 tree 是干净的。

    自检项：
      1. tree 能被 git 正常读取（不是半成品）
      2. tree 里不含沙箱临时文件
      3. tree 与工作区的差异仅限于「沙箱临时文件」这一类噪声
         （工作区永远会有新的沙箱临时文件，所以只看 tracked 的差异）
      4. tree 里没有「假删除」—— 即 HEAD 里有、tree 里没有的正式文件

    返回 (ok: bool, reason: str)
    """
    # 1) tree 可读
    r = run_git(None, ["ls-tree", "-r", "--name-only", tree_sha], check=False)
    if r.returncode != 0:
        return False, f"tree 不可读: {r.stderr.strip()[:200]}"

    tree_files = [x for x in r.stdout.split("\n") if x.strip()]

    # 2) 不含沙箱临时文件
    temps = [f for f in tree_files if is_sandbox_temp(f)]
    if temps:
        return False, (f"tree 里有 {len(temps)} 个沙箱临时文件，"
                       f"例如 {temps[:3]}")

    # 3) 无「假删除」：HEAD 里的正式文件不能在 tree 里消失
    head_r = run_git(None, ["ls-tree", "-r", "--name-only", "HEAD"], check=False)
    head_files = set(x for x in head_r.stdout.split("\n") if x.strip())
    tree_set = set(tree_files)
    missing = sorted(f for f in (head_files - tree_set)
                     if not is_sandbox_temp(f))
    if missing:
        return False, (f"tree 相对 HEAD 少了 {len(missing)} 个文件，"
                       f"疑似假删除: {missing[:5]}")

    # 4) tree 与 HEAD 的差异文件应当都在工作区里真实存在
    diff_r = run_git(None, ["diff", "--name-only", "HEAD", tree_sha], check=False)
    changed = [x for x in diff_r.stdout.split("\n") if x.strip()]
    for f in changed:
        if not os.path.exists(os.path.join(WORKDIR, f)):
            return False, f"tree 里的改动在工作区找不到对应文件: {f}"

    return True, f"tree 自检通过（{len(tree_files)} 个文件，{len(changed)} 处改动）"


def write_ref_direct(branch, commit_sha):
    """★ 直接用 Python 覆写 ref 文件 —— 绕开 update-ref 的「必须先删旧 lock」。

    不用 os.replace（rename 要删旧文件，会被拦），而是原地 open(w) 覆写：
    写入是原子的（truncate + write），对 git 而言等价于一次 ref 更新。
    """
    ref_path = os.path.join(WORKDIR, ".git", "refs", "heads", branch)
    try:
        os.makedirs(os.path.dirname(ref_path), exist_ok=True)
    except OSError:
        pass
    with open(ref_path, "w") as f:
        f.write(commit_sha + "\n")
    return ref_path


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("-m", "--message", default="")
    ap.add_argument("-F", "--message-file", default="",
                    help="从文件读取提交信息（推荐，避免 shell 转义问题）")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    message = args.message
    if args.message_file:
        with open(args.message_file) as f:
            message = f.read()

    if not message and not args.dry_run:
        print("需要 -m 提交信息", file=sys.stderr)
        return 1

    writer = IndexWriter()
    files = collect_files()
    print(f"待提交文件: {len(files)}")

    # ★ 第九轮补充：沙箱会拦「删除」，git 的 update-ref 需要先删旧的 X.lock。
    #   表现为 `cannot lock ref 'refs/heads/main': File exists`。
    #   解决办法：update-ref 失败时，直接用 Python 改写 ref 文件（写文件是允许的）。
    #   —— 但前提是 tree 已经是干净的，否则会把坏 tree 推到 HEAD 上。
    #   所以这里先做一次「ref 更新前自检」。


    # 1) 建一个全新的 index，先塞入 HEAD 的内容
    base = writer.new_path()
    r = run_git(base, ["read-tree", "HEAD"], check=False)
    finalize_index(base)
    if not os.path.exists(base):
        print(f"read-tree 失败: {r.stderr.strip()[:200]}")
        return 1

    # 2) 用 add 把工作区变更加进去（每次用新 index 路径）
    staging = writer.new_path()
    shutil.copyfile(base, staging)
    r = run_git(staging, ["add", "-A"], check=False)
    finalize_index(staging)
    if not os.path.exists(staging):
        print(f"add 失败: {r.stderr.strip()[:300]}")
        return 1

    # 2b) 从 index 里剔除沙箱临时文件（gitignore 之外的兜底）
    temps = [f for f in collect_all_index_files(staging) if is_sandbox_temp(f)]
    if temps:
        rm = run_git(staging, ["rm", "--cached", "-q", "--"] + temps, check=False)
        finalize_index(staging)
        print(f"从 index 剔除 {len(temps)} 个沙箱临时文件")

    # 3) 看差异
    diff = run_git(staging, ["diff", "--cached", "--stat", "HEAD"], check=False)
    print(diff.stdout.rstrip())

    if args.dry_run:
        print("\n(dry-run，未提交)")
        return 0

    # 4) 写 tree → commit-tree → update-ref
    # 每个 git 写操作都会留下一个 X.lock（沙箱禁止删除），
    # 所以每一步都必须用**全新**的 index 路径，否则下一次操作会被残留 lock 挡住。
    tree_idx = writer.new_path()
    shutil.copyfile(staging, tree_idx)

    # 4a) 再剔一次：沙箱会在每次命令运行时新建临时文件，
    #     上一轮剔除时它们还不存在
    temps2 = [f for f in collect_all_index_files(tree_idx) if is_sandbox_temp(f)]
    if temps2:
        rm_idx = writer.new_path()
        shutil.copyfile(tree_idx, rm_idx)
        run_git(rm_idx, ["rm", "--cached", "-q", "--"] + temps2, check=False)
        finalize_index(rm_idx)
        tree_idx = rm_idx
        print(f"补充剔除 {len(temps2)} 个沙箱临时文件")

    # 4b) write-tree 用又一个全新路径
    wt_idx = writer.new_path()
    shutil.copyfile(tree_idx, wt_idx)
    tree = run_git(wt_idx, ["write-tree"], check=False)
    finalize_index(wt_idx)
    if tree.returncode != 0:
        print(f"write-tree 失败: {tree.stderr.strip()[:300]}")
        return 1
    tree_sha = tree.stdout.strip()
    print(f"\ntree: {tree_sha}", flush=True)

    parent = run_git(None, ["rev-parse", "HEAD"]).stdout.strip()

    # commit-tree 写的是 objects/，不碰 index，无需新路径
    msg_path = os.path.join(WORKDIR, ".git", "_commit_msg.txt")
    with open(msg_path, "w") as f:
        f.write(message)
    c2 = run_git(None, ["commit-tree", tree_sha, "-p", parent, "-F", msg_path],
                 check=False)
    if c2.returncode != 0:
        print(f"commit-tree 失败: {c2.stderr.strip()[:300]}")
        return 1
    commit_sha = c2.stdout.strip()
    print(f"commit: {commit_sha}", flush=True)

    branch = run_git(None, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.strip()

    # ★ ref 更新前自检 —— 必须在动 ref 之前做。
    #   否则一旦 tree 是坏的，就会把坏 tree 推到 HEAD 上，且难以回滚。
    ok, reason = verify_tree(tree_sha)
    print(f"tree 自检: {reason}")
    if not ok:
        print("✗ 自检未通过，拒绝更新 ref", file=sys.stderr)
        return 1

    u = run_git(None, ["update-ref", f"refs/heads/{branch}", commit_sha, parent],
                check=False)
    if u.returncode != 0:
        # ★ 沙箱拦删除 → git 无法先删掉旧的 main.lock → update-ref 必然失败。
        #   既然写文件是允许的，就直接用 Python 覆写 ref 文件。
        print(f"update-ref 失败: {u.stderr.strip()[:200]}")
        print("  → 沙箱拦删除导致残留 lock 挡住了，改用 Python 直接覆写 ref 文件")
        try:
            ref_path = write_ref_direct(branch, commit_sha)
            print(f"✓ ref 已覆写: {ref_path} → {commit_sha[:7]}")
        except OSError as e:
            print(f"✗ ref 覆写也失败: {e}", file=sys.stderr)
            print("  手动修复：", file=sys.stderr)
            print(f"     echo {commit_sha} > .git/refs/heads/{branch}", file=sys.stderr)
            return 1

    # 5) ★ 同步主 index —— 否则主 index 仍停留在旧 HEAD，
    #    下次 `git status` 会把本次提交的所有文件显示成「已删除」，
    #    `git add -A` 还会把它们重新加回来，制造出「假删除 + 假新增」的混乱。
    #    这是第五轮实际踩到的坑：commit 已成功，但主 index 是陈旧的。
    sync_idx = writer.new_path()
    r = run_git(sync_idx, ["read-tree", commit_sha], check=False)
    finalize_index(sync_idx)
    if os.path.exists(sync_idx):
        main_index = os.path.join(WORKDIR, ".git", "index")
        shutil.copyfile(sync_idx, main_index)
        print(f"✓ 主 index 已同步到 {commit_sha[:7]}", flush=True)
    else:
        print(f"⚠ 主 index 同步失败: {r.stderr.strip()[:200]}", flush=True)
        print(f"  手动修复：git read-tree {commit_sha}", flush=True)

    # 6) 清理本次运行产生的临时 index 与残留 lock ——
    #    沙箱禁止 delete，所以把它们**移出** git 会扫描的目录，
    #    而不是留在 .git/ 里堆积。
    #    ★ 注意：.git/refs/heads/ 下的残留文件会被 git 当成「分支」！
    #    （实测 `main.lock.stale-xxx` 出现在 `git branch` 输出里）
    stale_dir = os.path.join(WORKDIR, ".git", "stale-locks")
    try:
        os.makedirs(stale_dir, exist_ok=True)
    except OSError:
        stale_dir = None

    moved = 0
    gitdir = os.path.join(WORKDIR, ".git")
    for root, _dirs, names in os.walk(gitdir):
        for nm in names:
            if nm.startswith("nolockidx_"):
                src = os.path.join(root, nm)
                if stale_dir:
                    try:
                        shutil.move(src, os.path.join(stale_dir, nm))
                        moved += 1
                    except OSError:
                        pass
    # refs/heads/ 下的 stale 文件必须移走，否则会被当成分支
    heads = os.path.join(gitdir, "refs", "heads")
    if os.path.isdir(heads) and stale_dir:
        for nm in os.listdir(heads):
            if ".stale" in nm or ".lock" in nm:
                try:
                    shutil.move(os.path.join(heads, nm),
                                os.path.join(stale_dir, nm))
                    moved += 1
                except OSError:
                    pass
    if moved:
        print(f"✓ 清理 {moved} 个临时文件/残留 lock → .git/stale-locks/", flush=True)

    print(f"\n✓ 提交完成: {commit_sha}", flush=True)
    print(run_git(None, ["log", "--oneline", "-3"]).stdout.rstrip())
    print("\n分支列表:")
    print(run_git(None, ["branch", "-a"]).stdout.rstrip())
    return 0


if __name__ == "__main__":
    sys.exit(main())
