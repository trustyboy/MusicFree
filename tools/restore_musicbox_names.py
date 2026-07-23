#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
根据 MusicFree 备份中 downloadData.path 的原始路径，
把被误改成 .mp4 的文件名还原为原始扩展名（主要是 .m4s）。
"""

from __future__ import annotations

import argparse
import json
from collections import defaultdict
from datetime import datetime
from pathlib import Path
from typing import Dict, List, Optional, Sequence, Tuple


VALID_EXTS = {".m4s", ".mp3", ".m4a", ".mp4", ".flac", ".wav", ".aac", ".ogg"}
# 解析脏路径时按优先级匹配的扩展名
DETECT_EXTS = [".m4s", ".m4a", ".mp3", ".mp4", ".flac"]


def find_key(obj, key: str, acc: Optional[list] = None) -> list:
    """递归查找 JSON 中指定键的所有值。"""
    if acc is None:
        acc = []
    if isinstance(obj, dict):
        if key in obj:
            acc.append(obj[key])
        for value in obj.values():
            find_key(value, key, acc)
    elif isinstance(obj, list):
        for item in obj:
            find_key(item, key, acc)
    return acc


def parse_media_path(raw: str) -> Tuple[Path, str]:
    """
    从备份 path 中提取干净文件名与扩展名。
    兼容异常记录（如 .mp3&fromtag=...）。
    """
    path = Path(raw)
    name = path.name
    lower = name.lower()
    for ext in DETECT_EXTS:
        idx = lower.find(ext)
        if idx != -1:
            clean_name = name[: idx + len(ext)]
            return path.parent / clean_name, ext
    return path, path.suffix.lower()


def collect_original_paths(backup_json: Path) -> List[str]:
    """读取备份文件中所有 downloadData.path。"""
    with backup_json.open("r", encoding="utf-8") as fp:
        data = json.load(fp)

    paths: List[str] = []
    for item in find_key(data, "downloadData"):
        if isinstance(item, dict) and isinstance(item.get("path"), str):
            paths.append(item["path"])
    return paths


def build_rename_plans(
    original_paths: Sequence[str],
    music_dir: Path,
) -> Tuple[List[Tuple[Path, Path]], Dict[str, int]]:
    """
    构建重命名计划：当前 <stem>.mp4 → 备份中的原始文件名。
    """
    plans: List[Tuple[Path, Path]] = []
    stats: Dict[str, int] = defaultdict(int)
    seen_targets = set()

    for raw in original_paths:
        clean, ext = parse_media_path(raw)
        if ext not in VALID_EXTS:
            stats["skip_invalid_ext"] += 1
            continue
        # 原始就是 mp4 的不处理
        if ext == ".mp4":
            stats["orig_already_mp4"] += 1
            continue

        target = music_dir / clean.name
        wrong = music_dir / f"{Path(clean.name).stem}.mp4"

        if target.exists():
            stats["already_correct_name"] += 1
            continue
        if not wrong.exists():
            stats["missing_source_mp4"] += 1
            continue

        key = str(target).casefold()
        if key in seen_targets:
            stats["dup_target"] += 1
            continue
        seen_targets.add(key)
        plans.append((wrong, target))
        stats[f"plan_to_{ext}"] += 1

    return plans, stats


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="按备份还原 MusicBox 文件扩展名")
    parser.add_argument(
        "--backup",
        type=Path,
        default=Path(r"Z:\backup\MusicFree\MusicFreeBackup.json"),
        help="MusicFree 备份 JSON 路径",
    )
    parser.add_argument(
        "--music-dir",
        type=Path,
        default=Path(r"E:\MusicBox"),
        help="当前音乐文件目录",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="只打印计划，不实际重命名",
    )
    args = parser.parse_args(argv)

    backup_json: Path = args.backup.resolve()
    music_dir: Path = args.music_dir.resolve()

    if not backup_json.is_file():
        print(f"[错误] 备份文件不存在: {backup_json}")
        return 2
    if not music_dir.is_dir():
        print(f"[错误] 音乐目录不存在: {music_dir}")
        return 2

    original_paths = collect_original_paths(backup_json)
    plans, stats = build_rename_plans(original_paths, music_dir)

    print(f"备份文件 : {backup_json}")
    print(f"音乐目录 : {music_dir}")
    print(f"downloadData 条数: {len(original_paths)}")
    print(f"待重命名 : {len(plans)}")
    print(f"统计     : {dict(stats)}")
    print("-" * 60)

    ok = fail = 0
    log_lines = [
        f"time={datetime.now().isoformat(timespec='seconds')}",
        f"backup={backup_json}",
        f"music_dir={music_dir}",
        f"downloadData={len(original_paths)}",
        f"plans={len(plans)}",
        f"stats={dict(stats)}",
        f"dry_run={args.dry_run}",
        "-" * 60,
    ]

    for wrong, target in plans:
        msg = f"{wrong.name}  ->  {target.name}"
        if args.dry_run:
            print(f"DRY  {msg}")
            log_lines.append(f"DRY  {msg}")
            ok += 1
            continue
        try:
            wrong.rename(target)
            print(f"OK   {msg}")
            log_lines.append(f"OK   {msg}")
            ok += 1
        except OSError as exc:
            print(f"FAIL {msg} | {exc}")
            log_lines.append(f"FAIL {msg} | {exc}")
            fail += 1

    remain_mp4 = sorted(
        p.name for p in music_dir.iterdir() if p.is_file() and p.suffix.lower() == ".mp4"
    )
    remain_m4s = sum(
        1 for p in music_dir.iterdir() if p.is_file() and p.suffix.lower() == ".m4s"
    )

    log_lines.append("-" * 60)
    log_lines.append(f"done ok={ok} fail={fail}")
    log_lines.append(f"root_m4s_now={remain_m4s}")
    log_lines.append(f"root_mp4_remain={len(remain_mp4)}")
    for name in remain_mp4:
        log_lines.append(f"remain_mp4: {name}")

    log_path = music_dir / f"rename_restore_{datetime.now().strftime('%Y%m%d_%H%M%S')}.log"
    log_path.write_text("\n".join(log_lines), encoding="utf-8")

    print("-" * 60)
    print(f"完成: ok={ok}, fail={fail}")
    print(f"当前根目录 m4s={remain_m4s}, 仍为 mp4={len(remain_mp4)}")
    print(f"日志: {log_path}")
    if remain_mp4:
        print("仍为 mp4 的文件（备份中无对应非 mp4 原始名，或本就不是误改）：")
        for name in remain_mp4[:30]:
            print(f"  {name}")
        if len(remain_mp4) > 30:
            print(f"  ... 共 {len(remain_mp4)} 个")

    return 1 if fail else 0


if __name__ == "__main__":
    raise SystemExit(main())
