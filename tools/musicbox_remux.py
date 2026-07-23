#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
MusicBox DASH/碎片化 MP4 批量转 progressive 工具。

用途：
    Android ExoPlayer 无法播放含 moof/sidx/dash 的碎片化 MP4。
    本脚本扫描音乐缓存目录，识别不可播容器，用 ffmpeg 无损重封装为
    progressive MP4（moov 前置），并在覆盖前把源文件备份到 backup 目录。

示例：
    # 仅探测，不改动文件
    python tools/musicbox_remux.py --dry-run

    # 转化全部碎片化文件
    python tools/musicbox_remux.py

    # 只处理文件名包含关键词的
    python tools/musicbox_remux.py --filter 难念的经

    # 自定义目录与 ffmpeg
    python tools/musicbox_remux.py --music-dir E:\\MusicBox --ffmpeg-dir D:\\Tools\\ffmpeg\\bin
"""

from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Iterable, List, Optional, Sequence, Tuple


# 默认音乐缓存目录
DEFAULT_MUSIC_DIR = Path(r"E:\MusicBox")
# 默认 ffmpeg 所在目录
DEFAULT_FFMPEG_DIR = Path(r"D:\Tools\ffmpeg\bin")
# 备份目录名（位于音乐目录下）
BACKUP_DIR_NAME = "backup"
# 扫描时跳过的目录名
SKIP_DIR_NAMES = {
    BACKUP_DIR_NAME,
    "_dash_backup",
    "_remux_work",
    ".git",
    "__pycache__",
}
# 参与检测/转化的扩展名
MEDIA_EXTS = {".mp4", ".m4a", ".m4s", ".mov"}
# 读取文件头字节数，用于判断碎片化结构
PROBE_HEAD_BYTES = 128 * 1024
# 碎片化容器相关 box / brand 标记
FRAG_MARKERS = (b"moof", b"sidx", b"dash", b"dsms", b"msix")


@dataclass
class ProbeResult:
    """单文件探测结果。"""

    path: Path
    size: int
    is_fragmented: bool
    markers: List[str]
    duration: Optional[float] = None
    codec_summary: str = ""
    error: str = ""


def resolve_tool(ffmpeg_dir: Path, name: str) -> Path:
    """
    解析 ffmpeg / ffprobe 可执行文件路径。

    :param ffmpeg_dir: 工具所在目录。
    :param name: 工具名（不含扩展名）。
    :return: 可执行文件路径。
    """
    candidates = [
        ffmpeg_dir / f"{name}.exe",
        ffmpeg_dir / name,
        Path(shutil.which(name) or ""),
    ]
    for item in candidates:
        if item and item.is_file():
            return item
    raise FileNotFoundError(f"找不到 {name}，请检查 --ffmpeg-dir: {ffmpeg_dir}")


def iter_media_files(music_dir: Path, recursive: bool = True) -> Iterable[Path]:
    """
    遍历音乐目录下的媒体文件，跳过备份与工作目录。

    :param music_dir: 音乐根目录。
    :param recursive: 是否递归子目录。
    :return: 媒体文件路径迭代器。
    """
    if recursive:
        for path in music_dir.rglob("*"):
            if not path.is_file():
                continue
            if any(part in SKIP_DIR_NAMES for part in path.parts):
                continue
            if path.suffix.lower() in MEDIA_EXTS:
                yield path
    else:
        for path in music_dir.iterdir():
            if path.is_file() and path.suffix.lower() in MEDIA_EXTS:
                yield path


def detect_fragmented_markers(path: Path, head_size: int = PROBE_HEAD_BYTES) -> List[str]:
    """
    读取文件前缀，检测 DASH/碎片化相关标记。

    :param path: 媒体文件路径。
    :param head_size: 读取字节数。
    :return: 命中的标记列表，如 moof/sidx/dash。
    """
    with path.open("rb") as fp:
        head = fp.read(head_size)

    found: List[str] = []
    for mark in FRAG_MARKERS:
        if mark in head:
            found.append(mark.decode("ascii"))
    # 去重且保持稳定顺序
    return list(dict.fromkeys(found))


def ffprobe_summary(ffprobe: Path, path: Path) -> Tuple[Optional[float], str]:
    """
    用 ffprobe 获取时长与流信息摘要。

    :param ffprobe: ffprobe 可执行路径。
    :param path: 媒体文件。
    :return: (时长秒数, 流摘要字符串)。
    """
    cmd = [
        str(ffprobe),
        "-v",
        "error",
        "-show_entries",
        "format=duration:stream=index,codec_type,codec_name",
        "-of",
        "json",
        str(path),
    ]
    try:
        completed = subprocess.run(
            cmd,
            check=True,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
        data = json.loads(completed.stdout or "{}")
    except (subprocess.CalledProcessError, json.JSONDecodeError, OSError) as exc:
        return None, f"ffprobe失败: {exc}"

    duration_raw = (data.get("format") or {}).get("duration")
    duration: Optional[float]
    try:
        duration = float(duration_raw) if duration_raw is not None else None
    except (TypeError, ValueError):
        duration = None

    streams = data.get("streams") or []
    parts = []
    for stream in streams:
        codec_type = stream.get("codec_type") or "?"
        codec_name = stream.get("codec_name") or "?"
        parts.append(f"{codec_type}:{codec_name}")
    return duration, ",".join(parts) if parts else "无流信息"


def probe_file(path: Path, ffprobe: Optional[Path] = None) -> ProbeResult:
    """
    探测单个媒体文件是否为碎片化容器。

    :param path: 文件路径。
    :param ffprobe: 可选 ffprobe，用于补充时长/编码信息。
    :return: 探测结果。
    """
    try:
        size = path.stat().st_size
        markers = detect_fragmented_markers(path)
        duration = None
        codec_summary = ""
        if ffprobe is not None:
            duration, codec_summary = ffprobe_summary(ffprobe, path)
        return ProbeResult(
            path=path,
            size=size,
            is_fragmented=bool(markers),
            markers=markers,
            duration=duration,
            codec_summary=codec_summary,
        )
    except OSError as exc:
        return ProbeResult(
            path=path,
            size=0,
            is_fragmented=False,
            markers=[],
            error=str(exc),
        )


def unique_backup_path(backup_dir: Path, src: Path) -> Path:
    """
    生成不冲突的备份路径；同名已存在时追加时间戳。

    :param backup_dir: 备份根目录。
    :param src: 源文件路径。
    :return: 可用的备份目标路径。
    """
    target = backup_dir / src.name
    if not target.exists():
        return target
    stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    return backup_dir / f"{src.stem}__{stamp}{src.suffix}"


def backup_source(src: Path, backup_dir: Path) -> Path:
    """
    将源文件复制到 backup 目录。

    :param src: 源文件。
    :param backup_dir: 备份目录。
    :return: 备份后的完整路径。
    """
    backup_dir.mkdir(parents=True, exist_ok=True)
    dest = unique_backup_path(backup_dir, src)
    shutil.copy2(src, dest)
    return dest


def remux_to_progressive(ffmpeg: Path, src: Path, dest: Path) -> None:
    """
    用 ffmpeg 无损重封装为 progressive MP4（moov 前置）。

    :param ffmpeg: ffmpeg 可执行路径。
    :param src: 源碎片化文件。
    :param dest: 输出文件路径。
    """
    dest.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        str(ffmpeg),
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        str(src),
        "-c",
        "copy",
        "-movflags",
        "+faststart",
        str(dest),
    ]
    completed = subprocess.run(
        cmd,
        check=False,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    if completed.returncode != 0:
        detail = (completed.stderr or completed.stdout or "").strip()
        raise RuntimeError(f"ffmpeg 失败 (code={completed.returncode}): {detail}")


def verify_progressive(path: Path) -> Tuple[bool, List[str]]:
    """
    转化后再次检测是否仍含碎片化标记。

    :param path: 输出文件。
    :return: (是否已是 progressive, 仍存在的标记)。
    """
    markers = detect_fragmented_markers(path)
    # progressive 合法文件也可能在 metadata 字符串里出现 'dash' 字样，
    # 以 moof/sidx 作为硬失败条件更可靠。
    hard = [m for m in markers if m in {"moof", "sidx"}]
    return len(hard) == 0, markers


def convert_one(
    path: Path,
    ffmpeg: Path,
    ffprobe: Path,
    backup_dir: Path,
    dry_run: bool = False,
    force: bool = False,
) -> Tuple[str, str]:
    """
    处理单个文件：探测 → 备份 → 转化 → 覆盖。

    :param path: 源文件。
    :param ffmpeg: ffmpeg 路径。
    :param ffprobe: ffprobe 路径。
    :param backup_dir: 备份目录。
    :param dry_run: 仅探测不写入。
    :param force: 即使未检测到碎片化也强制转化。
    :return: (状态, 说明)。状态: skip/ok/fail/dry-run。
    """
    result = probe_file(path, ffprobe)
    if result.error:
        return "fail", f"探测失败: {result.error}"

    if not result.is_fragmented and not force:
        return "skip", f"已是 progressive 或无需处理 markers={result.markers}"

    markers = ",".join(result.markers) if result.markers else "force"
    duration_text = f"{result.duration:.1f}s" if result.duration is not None else "?"
    summary = (
        f"markers=[{markers}] size={result.size} duration={duration_text} "
        f"streams={result.codec_summary or '-'}"
    )

    if dry_run:
        return "dry-run", f"将转化: {summary}"

    # 先备份源文件
    try:
        backup_path = backup_source(path, backup_dir)
    except OSError as exc:
        return "fail", f"备份失败: {exc}"

    # 写到临时文件，成功后再原子替换，避免中途损坏原文件
    tmp_dir = path.parent / ".remux_tmp"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    tmp_out = tmp_dir / f"{path.stem}.progressive{path.suffix}"

    try:
        remux_to_progressive(ffmpeg, path, tmp_out)
        ok, remain = verify_progressive(tmp_out)
        if not ok:
            return (
                "fail",
                f"转化后仍含碎片标记 {remain}，已备份至 {backup_path}，原文件未覆盖",
            )

        # 覆盖源文件
        shutil.move(str(tmp_out), str(path))
        return "ok", f"已转化并备份 → {backup_path.name} | {summary}"
    except Exception as exc:  # noqa: BLE001 - 批量任务需汇总错误
        return "fail", f"{exc} | 源备份: {backup_path}"
    finally:
        if tmp_out.exists():
            try:
                tmp_out.unlink()
            except OSError:
                pass
        # 尝试清理空临时目录
        try:
            if tmp_dir.exists() and not any(tmp_dir.iterdir()):
                tmp_dir.rmdir()
        except OSError:
            pass


def filter_paths(paths: Sequence[Path], keyword: Optional[str]) -> List[Path]:
    """
    按文件名关键词过滤。

    :param paths: 文件列表。
    :param keyword: 关键词，None 表示不过滤。
    :return: 过滤后的列表。
    """
    if not keyword:
        return list(paths)
    key = keyword.casefold()
    return [p for p in paths if key in p.name.casefold()]


def parse_args(argv: Optional[Sequence[str]] = None) -> argparse.Namespace:
    """解析命令行参数。"""
    parser = argparse.ArgumentParser(
        description="批量将 MusicBox 中 DASH/碎片化 MP4 转为 Android 可播的 progressive 格式",
    )
    parser.add_argument(
        "--music-dir",
        type=Path,
        default=DEFAULT_MUSIC_DIR,
        help=f"音乐缓存目录（默认: {DEFAULT_MUSIC_DIR}）",
    )
    parser.add_argument(
        "--ffmpeg-dir",
        type=Path,
        default=DEFAULT_FFMPEG_DIR,
        help=f"ffmpeg/ffprobe 所在目录（默认: {DEFAULT_FFMPEG_DIR}）",
    )
    parser.add_argument(
        "--backup-dir",
        type=Path,
        default=None,
        help=f"备份目录（默认: <music-dir>/{BACKUP_DIR_NAME}）",
    )
    parser.add_argument(
        "--filter",
        type=str,
        default=None,
        help="仅处理文件名包含该关键词的文件",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="只探测并打印计划，不备份、不转化",
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="即使未检测到碎片化标记也强制转化",
    )
    parser.add_argument(
        "--no-recursive",
        action="store_true",
        help="不递归子目录，只处理音乐目录根下的文件",
    )
    parser.add_argument(
        "--limit",
        type=int,
        default=0,
        help="最多处理 N 个待转化文件（0 表示不限制）",
    )
    return parser.parse_args(argv)


def main(argv: Optional[Sequence[str]] = None) -> int:
    """脚本入口。"""
    # Windows 控制台尽量使用 UTF-8，避免中文文件名乱码
    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8")
            sys.stderr.reconfigure(encoding="utf-8")
        except Exception:  # noqa: BLE001
            pass

    args = parse_args(argv)
    music_dir: Path = args.music_dir.resolve()
    ffmpeg_dir: Path = args.ffmpeg_dir.resolve()
    backup_dir: Path = (
        args.backup_dir.resolve()
        if args.backup_dir
        else (music_dir / BACKUP_DIR_NAME).resolve()
    )

    if not music_dir.is_dir():
        print(f"[错误] 音乐目录不存在: {music_dir}")
        return 2

    try:
        ffmpeg = resolve_tool(ffmpeg_dir, "ffmpeg")
        ffprobe = resolve_tool(ffmpeg_dir, "ffprobe")
    except FileNotFoundError as exc:
        print(f"[错误] {exc}")
        return 2

    print(f"音乐目录 : {music_dir}")
    print(f"备份目录 : {backup_dir}")
    print(f"ffmpeg   : {ffmpeg}")
    print(f"ffprobe  : {ffprobe}")
    print(f"模式     : {'dry-run 探测' if args.dry_run else '备份 + 转化'}")
    print("-" * 60)

    all_files = sorted(
        iter_media_files(music_dir, recursive=not args.no_recursive),
        key=lambda p: p.name.casefold(),
    )
    all_files = filter_paths(all_files, args.filter)
    print(f"扫描到媒体文件: {len(all_files)}")

    stats = {"ok": 0, "skip": 0, "fail": 0, "dry-run": 0}
    processed_convert = 0

    for index, path in enumerate(all_files, start=1):
        # 先快速探测，避免 force 时对全部文件重封装
        quick = probe_file(path)
        if quick.error:
            print(f"[{index}/{len(all_files)}] FAIL  {path.name} | {quick.error}")
            stats["fail"] += 1
            continue

        need = quick.is_fragmented or args.force
        if not need:
            stats["skip"] += 1
            continue

        if args.limit and processed_convert >= args.limit:
            print(f"已达 --limit={args.limit}，停止继续转化")
            break

        processed_convert += 1
        status, message = convert_one(
            path=path,
            ffmpeg=ffmpeg,
            ffprobe=ffprobe,
            backup_dir=backup_dir,
            dry_run=args.dry_run,
            force=args.force,
        )
        stats[status] = stats.get(status, 0) + 1
        tag = status.upper()
        rel = path.relative_to(music_dir) if path.is_relative_to(music_dir) else path
        print(f"[{index}/{len(all_files)}] {tag:7} {rel} | {message}")

    print("-" * 60)
    print(
        "完成: "
        f"转化成功={stats.get('ok', 0)}, "
        f"dry-run={stats.get('dry-run', 0)}, "
        f"跳过={stats.get('skip', 0)}, "
        f"失败={stats.get('fail', 0)}"
    )
    if not args.dry_run and stats.get("ok", 0) > 0:
        print(f"源文件备份位置: {backup_dir}")
        print("若 WebDAV 使用远程副本，请把转化后的文件同步上传到服务器。")

    return 1 if stats.get("fail", 0) else 0


if __name__ == "__main__":
    raise SystemExit(main())
