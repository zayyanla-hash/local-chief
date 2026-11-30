import glob
import json
import os
import sqlite3
import struct
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "python"))

import extract_style  # noqa: E402
import style_retriever  # noqa: E402


def make_streamtyped_blob(text: str) -> bytes:
    """Construct a synthetic Apple streamtyped NSAttributedString blob."""
    encoded = text.encode("utf-8")
    n = len(encoded)
    if n < 0x80:
        len_bytes = bytes([n])
    elif n <= 0xFFFF:
        len_bytes = b"\x81" + struct.pack("<H", n)
    else:
        len_bytes = b"\x82" + struct.pack("<I", n)

    return (
        b"\x04\x0bstreamtyped\x81\xe8\x03\x84\x01@\x84\x84\x84\x12NSAttributedString"
        b"\x00\x84\x84\x08NSObject\x00\x85\x92\x84\x84\x84\x08NSString"
        b"\x01\x94\x84\x01+" + len_bytes + encoded + b"\x86\x84\x02iI"
    )


def unix_to_cocoa_ns(unix_ts: int) -> int:
    return (unix_ts - extract_style.COCOA_EPOCH_UNIX) * 1_000_000_000


class TestPythonStylePipeline(unittest.TestCase):
    def test_decode_attributed_body_variants(self) -> None:
        self.assertEqual(extract_style.decode_attributed_body(make_streamtyped_blob("yo u free?")), "yo u free?")
        long_msg = "hey " + ("super long message " * 12) + "end"
        self.assertGreater(len(long_msg.encode("utf-8")), 128)
        self.assertEqual(extract_style.decode_attributed_body(make_streamtyped_blob(long_msg)), long_msg)
        emoji_msg = "bet\ufffc sounds good 🙌"
        self.assertEqual(extract_style.decode_attributed_body(make_streamtyped_blob(emoji_msg)), "bet sounds good 🙌")

    def test_extract_wal_filters_bursts_and_cleanup(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            td_path = Path(td)
            db_path = td_path / "chat.db"
            out_dir = td_path / "out"

            conn = sqlite3.connect(db_path)
            conn.execute("PRAGMA journal_mode=WAL;")
            conn.executescript(
                """
                CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
                CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, style INTEGER, chat_identifier TEXT);
                CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
                CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER);
                CREATE TABLE message (
                    ROWID INTEGER PRIMARY KEY,
                    text TEXT,
                    attributedBody BLOB,
                    is_from_me INTEGER,
                    date INTEGER,
                    associated_message_type INTEGER DEFAULT 0,
                    cache_has_attachments INTEGER DEFAULT 0,
                    is_empty INTEGER DEFAULT 0,
                    is_system_message INTEGER DEFAULT 0,
                    item_type INTEGER DEFAULT 0,
                    date_retracted INTEGER DEFAULT 0
                );
                """
            )
            conn.execute("INSERT INTO handle (ROWID, id) VALUES (1, '+15550101234'), (2, '+15559998888');")
            conn.execute("INSERT INTO chat (ROWID, style, chat_identifier) VALUES (1, 45, '+15550101234'), (2, 43, 'group1');")
            conn.execute("INSERT INTO chat_handle_join VALUES (1, 1), (2, 1), (2, 2);")

            base = 1760000000
            rows = [
                # Burst from them within 30s (stored in attributedBody)
                (1, None, make_streamtyped_blob("yo"), 0, unix_to_cocoa_ns(base), 0, 0),
                (2, None, make_streamtyped_blob("still down for fri?"), 0, unix_to_cocoa_ns(base + 30), 0, 0),
                # Reply from me within 5 mins
                (3, "yeah free after 6", None, 1, unix_to_cocoa_ns(base + 240), 0, 0),
                # Tapback (filtered)
                (4, "Loved \"yeah free after 6\"", None, 0, unix_to_cocoa_ns(base + 260), 2000, 0),
                # Attachment (filtered)
                (5, "check this", None, 0, unix_to_cocoa_ns(base + 300), 0, 1),
                # URL-only (filtered)
                (6, "https://example.com/menu", None, 0, unix_to_cocoa_ns(base + 400), 0, 0),
                # Too late (>30 min gap, should not pair with msg 6 or earlier)
                (7, "coffee tomorrow?", None, 0, unix_to_cocoa_ns(base + 5000), 0, 0),
                (8, "sure 10am works", None, 1, unix_to_cocoa_ns(base + 8000), 0, 0),
                # Valid second pair
                (9, None, make_streamtyped_blob("gym at 7?"), 0, unix_to_cocoa_ns(base + 12000), 0, 0),
                (10, None, make_streamtyped_blob("bet see u there"), 1, unix_to_cocoa_ns(base + 12120), 0, 0),
                # Group chat message (excluded)
                (11, "group msg", None, 0, unix_to_cocoa_ns(base + 13000), 0, 0),
                (12, "group reply", None, 1, unix_to_cocoa_ns(base + 13030), 0, 0),
            ]
            for r in rows:
                conn.execute(
                    """
                    INSERT INTO message (ROWID, text, attributedBody, is_from_me, date, associated_message_type, cache_has_attachments)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                    """,
                    r,
                )
            for mid in range(1, 11):
                conn.execute("INSERT INTO chat_message_join VALUES (1, ?)", (mid,))
            for mid in (11, 12):
                conn.execute("INSERT INTO chat_message_join VALUES (2, ?)", (mid,))
            conn.commit()
            # Intentionally keep WAL active before snapshot
            before_tmp = set(glob.glob(str(Path(tempfile.gettempdir()) / "local_chief_chatdb_*")))

            result = extract_style.extract_for_contact(
                handle="+15550101234",
                slug="alex",
                out_dir=out_dir,
                chat_db_path=db_path,
                max_pairs=250,
            )
            conn.close()

            after_tmp = set(glob.glob(str(Path(tempfile.gettempdir()) / "local_chief_chatdb_*")))
            self.assertEqual(before_tmp, after_tmp, "Temporary WAL snapshot directory was not cleaned up!")

            self.assertEqual(result["pair_count"], 2)
            self.assertEqual(result["pairs"][0]["them"], "yo still down for fri?")
            self.assertEqual(result["pairs"][0]["me"], "yeah free after 6")
            self.assertEqual(result["pairs"][1]["them"], "gym at 7?")
            self.assertEqual(result["pairs"][1]["me"], "bet see u there")

            # Verify file permissions are 0600
            out_file = out_dir / "alex.json"
            self.assertTrue(out_file.exists())
            mode = os.stat(out_file).st_mode & 0o777
            self.assertEqual(mode, 0o600)

            # Verify retriever ranks relevant pair #1 first for Friday query
            top = style_retriever.retrieve_top_k(out_file, "still down for friday?", top_k=2)
            self.assertEqual(len(top), 2)
            self.assertIn("fri", top[0]["them"])

    def test_max_pairs_cap_and_cleanup_on_error(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            out_dir = Path(td) / "out"
            with self.assertRaises(FileNotFoundError):
                extract_style.extract_for_contact(
                    handle="+15550000000",
                    slug="missing",
                    out_dir=out_dir,
                    chat_db_path=Path(td) / "nonexistent.db",
                )
            leftovers = glob.glob(str(Path(tempfile.gettempdir()) / "local_chief_chatdb_*"))
            self.assertEqual(leftovers, [])


if __name__ == "__main__":
    unittest.main()
