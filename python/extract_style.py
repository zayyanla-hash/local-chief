#!/usr/bin/env python3
"""WAL-safe per-contact iMessage style extractor for local-chief.

Copies ~/Library/Messages/chat.db (+ -wal/-shm) inside a TemporaryDirectory
so all temporary snapshot files are deleted immediately on exit, decodes
binary `attributedBody` (streamtyped) blobs when `message.text IS NULL`,
filters tapbacks/attachments/URL-only messages, collapses rapid same-sender
bursts (<= 90s), and writes up to 250 (them -> me) pairs per contact.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import sqlite3
import struct
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

COCOA_EPOCH_UNIX = 978307200  # 2001-01-01T00:00:00Z
BURST_WINDOW_SECONDS = 90
PAIR_WINDOW_SECONDS = 1800  # 30 minutes
DEFAULT_MAX_PAIRS = 250

URL_ONLY_RE = re.compile(r"^(?:https?://\S+|www\.\S+)$", re.IGNORECASE)
WHITESPACE_RE = re.compile(r"\s+")


def clean_text(raw: str) -> str:
    """Remove attachment placeholder chars and collapse excess whitespace."""
    cleaned = raw.replace("\ufffc", " ").replace("\x00", "")
    return WHITESPACE_RE.sub(" ", cleaned).strip()


def decode_attributed_body(blob: bytes | memoryview | None) -> str:
    """Decode Apple NSArchiver `streamtyped` attributedBody blobs to plain text."""
    if not blob:
        return ""
    data = bytes(blob)

    # Primary parser: locate NSString / NSMutableString marker followed by '+' (0x2b)
    for marker in (b"NSMutableString", b"NSString"):
        idx = data.find(marker)
        if idx == -1:
            continue
        search_start = idx + len(marker)
        plus_idx = data.find(b"+", search_start, min(len(data), search_start + 32))
        if plus_idx == -1 or plus_idx + 1 >= len(data):
            continue

        pos = plus_idx + 1
        tag = data[pos]
        if tag < 0x80:
            length = tag
            text_start = pos + 1
        elif tag == 0x81 and pos + 3 <= len(data):
            length = struct.unpack_from("<H", data, pos + 1)[0]
            text_start = pos + 3
        elif tag == 0x82 and pos + 5 <= len(data):
            length = struct.unpack_from("<I", data, pos + 1)[0]
            text_start = pos + 5
        elif tag == 0x83 and pos + 9 <= len(data):
            length = struct.unpack_from("<Q", data, pos + 1)[0]
            text_start = pos + 9
        else:
            continue

        if length <= 0 or text_start + length > len(data):
            continue

        raw_slice = data[text_start : text_start + length]
        decoded = raw_slice.decode("utf-8", errors="replace")
        cleaned = clean_text(decoded)
        if cleaned:
            return cleaned

    # Fallback parser for non-standard streamtyped headers: split on NSString marker
    if b"NSString" in data:
        try:
            tail = data.split(b"NSString", 1)[1]
            # Strip leading control/type bytes until printable or UTF-8 start
            end = tail.find(b"\x86\x84")
            if end != -1:
                segment = tail[:end]
                # Skip up to '+' if present
                plus = segment.find(b"+")
                if plus != -1 and plus + 2 < len(segment):
                    candidate = segment[plus + 2 :].decode("utf-8", errors="ignore")
                    cleaned = clean_text(candidate)
                    if cleaned:
                        return cleaned
        except Exception:
            pass

    return ""


def cocoa_to_unix_seconds(raw_date: int | float | None) -> float:
    """Convert Apple Messages date (nanoseconds or seconds since 2001-01-01) to Unix seconds."""
    if raw_date is None:
        return 0.0
    val = float(raw_date)
    if val == 0.0:
        return 0.0
    # Nanoseconds since 2001-01-01 are ~1e17 - 1e18; seconds are ~1e8 - 1e9
    if abs(val) > 1e12:
        val = val / 1e9
    return val + COCOA_EPOCH_UNIX


def normalize_handle(handle: str) -> str:
    """Normalize phone numbers (keep trailing 10 digits or E.164) and emails for matching."""
    h = handle.strip()
    if "@" in h:
        return h.lower()
    digits = re.sub(r"\D", "", h)
    if len(digits) == 11 and digits.startswith("1"):
        return digits[1:]
    return digits or h.lower()


def handle_matches(candidate: str | None, target_handle: str) -> bool:
    if not candidate:
        return False
    norm_cand = normalize_handle(candidate)
    norm_target = normalize_handle(target_handle)
    if norm_cand == norm_target:
        return True
    if "@" not in norm_cand and "@" not in norm_target and len(norm_target) >= 7:
        return norm_cand.endswith(norm_target) or norm_target.endswith(norm_cand)
    return False


def is_url_only(text: str) -> bool:
    return bool(URL_ONLY_RE.match(text.strip()))


def _snapshot_chat_db(source_db: Path, tmpdir: Path) -> Path:
    """Copy chat.db and sidecar -wal/-shm files into tmpdir for WAL-safe read-only querying."""
    if not source_db.exists():
        raise FileNotFoundError(f"Messages database not found: {source_db}")

    dest_db = tmpdir / source_db.name
    shutil.copy2(source_db, dest_db)
    for suffix in ("-wal", "-shm"):
        sidecar = Path(f"{source_db}{suffix}")
        if sidecar.exists():
            shutil.copy2(sidecar, tmpdir / f"{source_db.name}{suffix}")
    return dest_db


def _fetch_contact_messages(conn: sqlite3.Connection, target_handle: str) -> list[dict[str, Any]]:
    """Query 1:1 messages for the target handle, filtering tapbacks, attachments, and group chats."""
    # Identify 1:1 chats matching the handle:
    # A 1:1 chat either has style = 45 or exactly 1 participant in chat_handle_join.
    chats_sql = """
        SELECT c.ROWID, h.id AS handle_id
        FROM chat c
        JOIN chat_handle_join chj ON chj.chat_id = c.ROWID
        JOIN handle h ON h.ROWID = chj.handle_id
        WHERE c.ROWID IN (
            SELECT chat_id FROM chat_handle_join GROUP BY chat_id HAVING COUNT(DISTINCT handle_id) = 1
        )
    """
    matching_chat_ids: list[int] = []
    for chat_rowid, h_id in conn.execute(chats_sql):
        if handle_matches(h_id, target_handle):
            matching_chat_ids.append(int(chat_rowid))

    if not matching_chat_ids:
        return []

    placeholders = ",".join("?" for _ in matching_chat_ids)
    msgs_sql = f"""
        SELECT
            m.ROWID,
            m.text,
            m.attributedBody,
            m.is_from_me,
            m.date,
            m.associated_message_type,
            m.cache_has_attachments,
            m.is_empty,
            m.is_system_message,
            m.item_type,
            m.date_retracted
        FROM message m
        JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
        WHERE cmj.chat_id IN ({placeholders})
          AND COALESCE(m.associated_message_type, 0) = 0
          AND COALESCE(m.cache_has_attachments, 0) = 0
          AND COALESCE(m.is_empty, 0) = 0
          AND COALESCE(m.is_system_message, 0) = 0
          AND COALESCE(m.item_type, 0) = 0
          AND COALESCE(m.date_retracted, 0) = 0
        ORDER BY m.date ASC, m.ROWID ASC
    """
    results: list[dict[str, Any]] = []
    seen_rowids: set[int] = set()
    for row in conn.execute(msgs_sql, matching_chat_ids):
        (
            rowid,
            text,
            attr_body,
            is_from_me,
            raw_date,
            *_rest,
        ) = row
        if rowid in seen_rowids:
            continue
        seen_rowids.add(rowid)

        resolved = clean_text(text) if text else decode_attributed_body(attr_body)
        if not resolved or is_url_only(resolved):
            continue

        ts = cocoa_to_unix_seconds(raw_date)
        if ts <= 0:
            continue

        results.append(
            {
                "is_from_me": bool(is_from_me),
                "text": resolved,
                "ts": ts,
            }
        )
    return results


def build_style_pairs(
    messages: list[dict[str, Any]],
    max_pairs: int = DEFAULT_MAX_PAIRS,
) -> list[dict[str, Any]]:
    """Collapse rapid same-sender bursts (<= 90s) and pair (them -> me) within 30 minutes."""
    if not messages:
        return []

    turns: list[dict[str, Any]] = []
    for msg in messages:
        if (
            turns
            and turns[-1]["is_from_me"] == msg["is_from_me"]
            and (msg["ts"] - turns[-1]["last_ts"]) <= BURST_WINDOW_SECONDS
        ):
            turns[-1]["text"] = f"{turns[-1]['text']} {msg['text']}".strip()
            turns[-1]["last_ts"] = msg["ts"]
        else:
            turns.append(
                {
                    "is_from_me": msg["is_from_me"],
                    "text": msg["text"],
                    "first_ts": msg["ts"],
                    "last_ts": msg["ts"],
                }
            )

    pairs: list[dict[str, Any]] = []
    for i in range(len(turns) - 1):
        incoming = turns[i]
        reply = turns[i + 1]
        if incoming["is_from_me"] or not reply["is_from_me"]:
            continue
        delta = reply["first_ts"] - incoming["last_ts"]
        if 0 <= delta <= PAIR_WINDOW_SECONDS:
            iso_ts = datetime.fromtimestamp(reply["first_ts"], tz=timezone.utc).isoformat()
            pairs.append(
                {
                    "them": incoming["text"],
                    "me": reply["text"],
                    "timestamp": iso_ts,
                }
            )

    if len(pairs) > max_pairs:
        pairs = pairs[-max_pairs:]
    return pairs


def extract_for_contact(
    handle: str,
    slug: str,
    out_dir: Path,
    chat_db_path: Path | None = None,
    max_pairs: int = DEFAULT_MAX_PAIRS,
) -> dict[str, Any]:
    """Snapshot chat.db safely, extract style pairs for contact, and write compact JSON."""
    source_db = chat_db_path or (Path.home() / "Library" / "Messages" / "chat.db")
    with tempfile.TemporaryDirectory(prefix="local_chief_chatdb_") as tmpdir_str:
        tmpdir = Path(tmpdir_str)
        snap_db = _snapshot_chat_db(source_db, tmpdir)
        conn = sqlite3.connect(f"file:{snap_db}?mode=ro", uri=True)
        try:
            messages = _fetch_contact_messages(conn, handle)
        finally:
            conn.close()

    pairs = build_style_pairs(messages, max_pairs=max_pairs)
    payload = {
        "contact_slug": slug,
        "handle": handle,
        "extracted_at": datetime.now(timezone.utc).isoformat(),
        "pair_count": len(pairs),
        "pairs": pairs,
    }

    out_dir.mkdir(parents=True, exist_ok=True)
    target_file = out_dir / f"{slug}.json"
    tmp_out = out_dir / f".{slug}.{os.getpid()}.tmp"
    tmp_out.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    os.chmod(tmp_out, 0o600)
    os.replace(tmp_out, target_file)
    return payload


def verify_chat_db_decoding(chat_db_path: Path | None = None, sample_limit: int = 25) -> dict[str, Any]:
    """Read-only verification of WAL snapshot cleanup and attributedBody decoding (no private text printed)."""
    source_db = chat_db_path or (Path.home() / "Library" / "Messages" / "chat.db")
    tmp_path_seen: Path | None = None
    with tempfile.TemporaryDirectory(prefix="local_chief_verify_") as tmpdir_str:
        tmpdir = Path(tmpdir_str)
        tmp_path_seen = tmpdir
        snap_db = _snapshot_chat_db(source_db, tmpdir)
        conn = sqlite3.connect(f"file:{snap_db}?mode=ro", uri=True)
        try:
            rows = conn.execute(
                """
                SELECT attributedBody
                FROM message
                WHERE (text IS NULL OR text = '')
                  AND attributedBody IS NOT NULL
                  AND COALESCE(associated_message_type, 0) = 0
                  AND COALESCE(cache_has_attachments, 0) = 0
                ORDER BY date DESC
                LIMIT ?
                """,
                (sample_limit,),
            ).fetchall()
            decoded_count = sum(1 for (blob,) in rows if decode_attributed_body(blob))
        finally:
            conn.close()

    cleaned_up = not tmp_path_seen.exists() if tmp_path_seen else True
    return {
        "db_exists": source_db.exists(),
        "sampled_attributed_rows": len(rows),
        "decoded_non_empty": decoded_count,
        "temp_snapshot_cleaned_up": cleaned_up,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Extract per-contact iMessage style pairs.")
    parser.add_argument("--handle", help="Contact phone number (E.164) or Apple ID email")
    parser.add_argument("--slug", help="Contact slug for output JSON filename")
    parser.add_argument(
        "--out-dir",
        type=Path,
        default=Path.home() / ".local-chief" / "style_examples",
        help="Output directory for <slug>.json",
    )
    parser.add_argument(
        "--db",
        type=Path,
        default=Path.home() / "Library" / "Messages" / "chat.db",
        help="Path to Messages chat.db",
    )
    parser.add_argument("--max-pairs", type=int, default=DEFAULT_MAX_PAIRS)
    parser.add_argument(
        "--verify-only",
        action="store_true",
        help="Verify WAL snapshot cleanup and attributedBody decode rate without emitting message text",
    )
    args = parser.parse_args(argv)

    if args.verify_only:
        summary = verify_chat_db_decoding(args.db)
        print(json.dumps(summary, indent=2))
        return 0 if summary["temp_snapshot_cleaned_up"] and summary["decoded_non_empty"] > 0 else 1

    if not args.handle or not args.slug:
        parser.error("--handle and --slug are required unless --verify-only is set")

    result = extract_for_contact(
        handle=args.handle,
        slug=args.slug,
        out_dir=args.out_dir,
        chat_db_path=args.db,
        max_pairs=args.max_pairs,
    )
    print(
        json.dumps(
            {
                "contact_slug": result["contact_slug"],
                "pair_count": result["pair_count"],
                "output_path": str(args.out_dir / f"{args.slug}.json"),
            }
        )
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
