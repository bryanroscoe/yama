"""Build and validate Yama's global MPC Fill fallback vector gallery (.ympc).

Subcommands:
    discover  Poll mpcfill.com metadata for Yama deck/collection/catalog cards into SQLite.
    embed     Fetch small MPC Fill thumbnails politely in memory and store 128-d float16 vectors.
    export    Deduplicate vs Scryfall + intra-card, add CSLS hub penalties, cluster IVF, write .ympc.
    validate  Evaluate built .ympc against real scan photos for zero false-positive overrides.

Robots & privacy policy:
    - Never store or ship any card images anywhere; decode in memory and drop pixels immediately.
    - Respect mpcfill.com's Content-Signal (search=yes, ai-train=no): freeze-extract vectors only
      using the shipped bundle's embed.onnx; never train or fine-tune any model on MPC Fill art.
    - Polite sequential HTTP requests (>= 180 ms pause, single request at a time, exponential backoff).
"""
from __future__ import annotations

import argparse
import base64
import dataclasses
import gzip
import hashlib
import json
import math
import os
import re
import sqlite3
import struct
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

MPCFILL_BASE = "https://mpcfill.com"
IMAGE_HOST = "img.mpcautofill.com"
USER_AGENT = "Yama/1.0 (+https://yama.ing; proxy-gallery)"
DIM = 128
BATCH_SIZE = 17
HUB_K = 10
MAX_TRIES = 5
MAX_IMAGE_BYTES = 8_000_000
MAX_CONSECUTIVE_ERRORS = 4
CARD_W = 63.0
CARD_H = 88.0

FRAME_NAMES = ["modern", "old", "extended"]
FRAME_TO_IDX = {name: i for i, name in enumerate(FRAME_NAMES)}
CUT_BOXES: dict[str, tuple[float, float, float, float]] = {
    "modern": (0.080, 0.1143, 0.920, 0.5514),
    "old": (0.120, 0.100, 0.880, 0.5371),
    "extended": (0.0, 0.120, 1.0, 0.560),
}

MEAN = (0.485, 0.456, 0.406)
STD = (0.229, 0.224, 0.225)
GLOBAL_FLOOR = 0.68
PRIMARY_FLOOR = 0.70
PRIMARY_LEAD_MARGIN = 0.10
MAX_DRIVE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{20,80}$")

MAX_GALLERY_BYTES = 192 * 1024 * 1024
MAX_GALLERY_HEADER_BYTES = 64 * 1024 * 1024
MAX_GALLERY_DIM = 512
MAX_GALLERY_FRAMES = 16
MAX_GALLERY_N_PROBE = 256
MAX_GALLERY_K = 4096
MAX_GALLERY_SCALE = 0.02
MIN_GALLERY_PENALTY = 0.0
MAX_GALLERY_PENALTY = 0.50

# Matches server/src/scan_mpc.rs::printing_for ranking.
MAIN_SET_TYPES = (
    "'expansion','core','commander','draft_innovation','masters','starter',"
    "'box','duel_deck','from_the_vault','spellbook','arsenal'"
)
REPRINT_LIST_SETS = "('plst','plist','mb1','mb2')"
ODD_SET_TYPES = "('memorabilia','promo','token','minigame','funny')"
EXCLUDED_LAYOUTS = ("art_series", "token", "double_faced_token", "emblem")


def utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def is_drive_id(s: str | None) -> bool:
    return bool(s and MAX_DRIVE_ID_RE.match(s))


def mpc_query(name: str) -> str:
    return " ".join(name.split()).lower()


def classify_frame(tags: list[str] | tuple[str, ...] | None, label: str | None) -> str:
    """Classify an MPC Fill card's frame (matching server/src/scan_mpc.rs::frame_sql)."""
    low_tags = [str(t).lower() for t in (tags or ()) if isinstance(t, str)]
    lbl = (label or "").lower()
    if any(k in t for t in low_tags for k in ("extended", "borderless", "full art", "full-art")) or any(
        k in lbl for k in ("extended", "borderless", "full art", "full-art")
    ):
        return "extended"
    if any(k in t for t in low_tags for k in ("retro", "old border", "old frame")) or any(
        k in lbl for k in ("retro frame", "retro border", "(retro", " retro)", "old border", "old frame")
    ):
        return "old"
    return "modern"


def bleed_px(w: float, h: float) -> float:
    """Pixel bleed around card (matching server/src/scan_mpc.rs::bleed_px / packages/core detectBleedPx)."""
    if w <= 0 or h <= 0:
        return 0.0
    b = (CARD_H * w - CARD_W * h) / (2.0 * (CARD_H - CARD_W))
    if b > w * 0.01 and 2.0 * b < min(w, h) / 2.0:
        return b
    return 0.0


def art_box_pixels(w: int, h: int, frame: str) -> tuple[int, int, int, int]:
    """Compute integer pixel art-box crop (x0, y0, x1, y1) after bleed trimming."""
    b = bleed_px(float(w), float(h))
    cw = float(w) - 2.0 * b
    ch = float(h) - 2.0 * b
    bx = CUT_BOXES.get(frame, CUT_BOXES["modern"])
    x0 = min(w, max(0, round(b + bx[0] * cw)))
    y0 = min(h, max(0, round(b + bx[1] * ch)))
    x1 = min(w, max(0, round(b + bx[2] * cw)))
    y1 = min(h, max(0, round(b + bx[3] * ch)))
    return x0, y0, x1, y1


def retry_backoff_seconds(streak: int, retry_after: float | None = None, base: float = 2.0) -> float:
    delay = base * (2.0 ** max(0, streak - 1))
    if retry_after is not None and retry_after > delay:
        return min(retry_after, 60.0)
    return min(delay, 60.0)


def parse_retry_after(header_val: str | None) -> float | None:
    if not header_val:
        return None
    try:
        secs = float(header_val.strip())
        return max(0.0, secs)
    except ValueError:
        return None


class SameHostNoRedirect(urllib.request.HTTPRedirectHandler):
    """Refuse cross-host redirects when fetching MPC Fill image URLs."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        old_host = urllib.parse.urlparse(req.full_url).netloc.lower()
        new_host = urllib.parse.urlparse(urllib.parse.urljoin(req.full_url, newurl)).netloc.lower()
        if new_host != old_host:
            raise urllib.error.HTTPError(req.full_url, code, f"refused cross-host redirect to {new_host}", headers, fp)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


class ServiceUnavailable(Exception):
    def __init__(self, msg: str, retry_after: float | None = None) -> None:
        super().__init__(msg)
        self.retry_after = retry_after


class ContentMissing(Exception):
    pass


class PoliteHttp:
    """Sequential, politely paced HTTP client with exponential backoff."""

    def __init__(self, pause_s: float = 0.18, timeout_s: float = 30.0) -> None:
        self.pause_s = max(0.0, pause_s)
        self.timeout_s = timeout_s
        self._last_end = 0.0
        self._opener = urllib.request.build_opener(SameHostNoRedirect())

    def _pace(self) -> None:
        if self._last_end > 0.0 and self.pause_s > 0.0:
            gap = time.monotonic() - self._last_end
            if gap < self.pause_s:
                time.sleep(self.pause_s - gap)

    def request_bytes(
        self,
        url: str,
        *,
        data: bytes | None = None,
        headers: dict[str, str] | None = None,
        max_bytes: int = MAX_IMAGE_BYTES,
    ) -> bytes:
        hdrs = {"User-Agent": USER_AGENT, **(headers or {})}
        req = urllib.request.Request(url, data=data, headers=hdrs, method="POST" if data is not None else "GET")
        self._pace()
        try:
            with self._opener.open(req, timeout=self.timeout_s) as resp:
                cl = resp.headers.get("Content-Length")
                if cl and cl.isdigit() and int(cl) > max_bytes:
                    raise ContentMissing(f"response too large: {cl}")
                chunks: list[bytes] = []
                total = 0
                while True:
                    chunk = resp.read(65536)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > max_bytes:
                        raise ContentMissing("response exceeded max_bytes")
                    chunks.append(chunk)
                return b"".join(chunks)
        except urllib.error.HTTPError as e:
            if e.code in (404, 410):
                raise ContentMissing(f"HTTP {e.code}") from e
            if e.code in (408, 429) or 500 <= e.code <= 599:
                ra = parse_retry_after(e.headers.get("Retry-After") if e.headers else None)
                raise ServiceUnavailable(f"HTTP {e.code}", ra) from e
            raise ContentMissing(f"HTTP {e.code}: {e.reason}") from e
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            raise ServiceUnavailable(str(e)) from e
        finally:
            self._last_end = time.monotonic()

    def json_with_backoff(self, url: str, body: dict[str, Any] | None = None, attempts: int = 4) -> dict[str, Any]:
        payload = json.dumps(body).encode("utf-8") if body is not None else None
        hdrs = {"Accept": "application/json"}
        if payload is not None:
            hdrs["Content-Type"] = "application/json"
        for attempt in range(1, attempts + 1):
            try:
                raw = self.request_bytes(url, data=payload, headers=hdrs, max_bytes=16 * 1024 * 1024)
                return json.loads(raw.decode("utf-8"))
            except ServiceUnavailable as e:
                if attempt >= attempts:
                    raise
                delay = retry_backoff_seconds(attempt, e.retry_after)
                print(f"[backoff] {url} -> {e}; sleeping {delay:.1f}s", file=sys.stderr, flush=True)
                time.sleep(delay)
        raise RuntimeError("unreachable")


def bundle_model_id(bundle_dir: Path) -> str:
    """Stable identity for the bundle's embed graph (`<version>/embed:<sha256[:16]>`)."""
    manifest = json.loads((bundle_dir / "manifest.json").read_text())
    version = str(manifest["version"]).strip()
    embed_path = bundle_dir / "embed.onnx"
    digest = hashlib.sha256(embed_path.read_bytes()).hexdigest()[:16]
    return f"{version}/embed:{digest}"


def open_work_db(work_dir: Path) -> sqlite3.Connection:
    work_dir.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(work_dir / "mpc_work.sqlite"), timeout=30.0)
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS meta (
            k TEXT PRIMARY KEY,
            v TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS cards (
            canonical_name TEXT PRIMARY KEY,
            oracle_id TEXT,
            scryfall_id TEXT NOT NULL,
            set_code TEXT NOT NULL,
            collector_number TEXT NOT NULL,
            priority INTEGER NOT NULL,
            searched INTEGER NOT NULL DEFAULT 0,
            searched_at TEXT
        );
        CREATE TABLE IF NOT EXISTS images (
            drive_id TEXT NOT NULL,
            frame TEXT NOT NULL CHECK (frame IN ('modern', 'old', 'extended')),
            canonical_name TEXT NOT NULL,
            label TEXT,
            source TEXT,
            tags TEXT,
            rank_in_card INTEGER NOT NULL DEFAULT 0,
            priority INTEGER NOT NULL,
            vec BLOB,
            model_id TEXT,
            tries INTEGER NOT NULL DEFAULT 0,
            error TEXT,
            failed_at TEXT,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (drive_id, frame)
        );
        CREATE INDEX IF NOT EXISTS idx_images_pending ON images(priority, tries, rank_in_card) WHERE vec IS NULL;
        CREATE INDEX IF NOT EXISTS idx_images_card ON images(canonical_name, frame);
        """
    )
    cols = {row[1] for row in conn.execute("PRAGMA table_info(images)").fetchall()}
    if "model_id" not in cols:
        conn.execute("ALTER TABLE images ADD COLUMN model_id TEXT")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_images_model ON images(model_id, frame) WHERE vec IS NOT NULL")
    conn.commit()
    return conn


def resolve_catalog_priorities(
    ro_db_path: Path,
    staples_limit: int = 2500,
    popular_limit: int = 7500,
) -> list[tuple[str, str, str, str, str, int]]:
    """Return ordered list of (canonical_name, oracle_id, scryfall_id, set_code, collector_number, priority)
    using strictly public catalog tables (`cards` and `printings`), never private user data."""
    uri = f"file:{ro_db_path}?mode=ro"
    db = sqlite3.connect(uri, uri=True, timeout=30.0)
    db.row_factory = sqlite3.Row

    # Rank strictly by public catalog signals (EDHREC rank, then English paper printing count)
    # and select preferred printing per oracle_id matching scan_mpc.rs ranking.
    printing_rows = db.execute(
        f"""
        WITH ranked AS (
            SELECT
                p.oracle_id,
                c.name AS canonical_name,
                c.edhrec_rank AS edhrec_rank,
                p.scryfall_id,
                p.set_code,
                p.collector_number,
                ROW_NUMBER() OVER (
                    PARTITION BY p.oracle_id
                    ORDER BY
                        CASE
                            WHEN p.set_type IN ({MAIN_SET_TYPES})
                                 AND p.set_code NOT IN {REPRINT_LIST_SETS}
                                 AND (p.promo_types IS NULL OR p.promo_types = '' OR p.promo_types = '[]') THEN 0
                            WHEN (p.set_type IS NULL OR p.set_type = '')
                                 AND p.set_code NOT IN {REPRINT_LIST_SETS}
                                 AND (p.promo_types IS NULL OR p.promo_types = '' OR p.promo_types = '[]') THEN 1
                            WHEN IFNULL(p.set_type, '') NOT IN {ODD_SET_TYPES} THEN 2
                            WHEN p.set_type = 'promo' THEN 3
                            ELSE 4
                        END,
                        CASE
                            WHEN p.border_color = 'black' THEN 0
                            WHEN p.border_color IS NULL OR p.border_color = '' THEN 1
                            ELSE 2
                        END,
                        IFNULL(p.released_at, '') DESC,
                        p.set_code,
                        p.collector_number
                ) AS rn,
                COUNT(*) OVER (PARTITION BY p.oracle_id) AS printing_count
            FROM printings p
            JOIN cards c ON c.oracle_id = p.oracle_id
            WHERE p.lang = 'en'
              AND IFNULL(p.digital, 0) = 0
              AND IFNULL(c.layout, 'normal') NOT IN {EXCLUDED_LAYOUTS}
        )
        SELECT oracle_id, canonical_name, scryfall_id, set_code, collector_number
        FROM ranked
        WHERE rn = 1
        ORDER BY edhrec_rank IS NULL, edhrec_rank ASC, printing_count DESC, canonical_name ASC
        """
    ).fetchall()
    db.close()

    out: list[tuple[str, str, str, str, str, int]] = []
    for idx, r in enumerate(printing_rows):
        if idx < staples_limit:
            prio = 0
        elif idx < staples_limit + popular_limit:
            prio = 1
        else:
            prio = 2
        out.append((r["canonical_name"], r["oracle_id"], r["scryfall_id"], r["set_code"], r["collector_number"], prio))

    return out


def build_search_batches(todo: list[tuple[str, int]], max_queries: int = 300):
    """Group (canonical_name, priority) rows so each /2/editorSearch/ payload stays <= max_queries."""
    batches = []
    cur_items: list[tuple[str, int, str, str | None]] = []
    cur_payload: list[dict[str, str]] = []
    seen_q: set[str] = set()
    for cname, prio in todo:
        q = mpc_query(cname)
        half = mpc_query(cname.split(" // ", 1)[0]) if " // " in cname else None
        add: list[dict[str, str]] = []
        if q not in seen_q:
            add.append({"query": q, "cardType": "CARD"})
        if half and half not in seen_q and half != q:
            add.append({"query": half, "cardType": "CARD"})
        if cur_payload and len(cur_payload) + len(add) > max_queries:
            batches.append((cur_items, cur_payload))
            cur_items = []
            cur_payload = []
            seen_q = set()
            add = [{"query": q, "cardType": "CARD"}]
            if half and half != q:
                add.append({"query": half, "cardType": "CARD"})
        for item in add:
            seen_q.add(item["query"])
            cur_payload.append(item)
        cur_items.append((cname, prio, q, half))
    if cur_payload:
        batches.append((cur_items, cur_payload))
    return batches


def chunked(seq: list[Any], n: int):
    for i in range(0, len(seq), n):
        yield seq[i : i + n]


def cmd_discover(args: argparse.Namespace) -> None:
    db_path = Path(args.db)
    work_dir = Path(args.work_dir)
    conn = open_work_db(work_dir)
    print(f"Resolving playable English cards from {db_path} ...", flush=True)
    catalog = resolve_catalog_priorities(db_path, staples_limit=args.staples, popular_limit=args.popular)
    print(
        f"Resolved {len(catalog)} cards: "
        f"P0={sum(1 for r in catalog if r[5] == 0)}, "
        f"P1={sum(1 for r in catalog if r[5] == 1)}, "
        f"P2={sum(1 for r in catalog if r[5] == 2)}",
        flush=True,
    )

    with conn:
        for cname, oid, sid, sc, cn, prio in catalog:
            conn.execute(
                """
                INSERT INTO cards (canonical_name, oracle_id, scryfall_id, set_code, collector_number, priority)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT (canonical_name) DO UPDATE SET
                    oracle_id = excluded.oracle_id,
                    scryfall_id = excluded.scryfall_id,
                    set_code = excluded.set_code,
                    collector_number = excluded.collector_number,
                    priority = excluded.priority
                """,
                (cname, oid, sid, sc, cn, prio),
            )

    todo = conn.execute(
        """
        SELECT canonical_name, priority
        FROM cards
        WHERE searched = 0 AND priority <= ?
        ORDER BY priority ASC, canonical_name ASC
        """,
        (args.max_priority,),
    ).fetchall()
    if args.max_cards is not None:
        todo = todo[: args.max_cards]
    if not todo:
        print("All requested cards already discovered.", flush=True)
        conn.close()
        return

    http = PoliteHttp(pause_s=args.pause_ms / 1000.0)
    src_resp = http.json_with_backoff(f"{MPCFILL_BASE}/2/sources/")
    pks = sorted({int(v["pk"]) for v in (src_resp.get("results") or {}).values() if isinstance(v, dict) and "pk" in v})
    if not pks:
        raise RuntimeError("mpcfill.com returned no sources")
    settings = {
        "filterSettings": {
            "excludesTags": ["NSFW"],
            "includesTags": [],
            "languages": ["EN"],
            "maximumDPI": 1500,
            "maximumSize": 30,
            "minimumDPI": 0,
        },
        "searchTypeSettings": {"filterCardbacks": False, "fuzzySearch": False},
        "sourceSettings": {"sources": [[pk, True] for pk in pks]},
    }
    print(f"Discovering MPC Fill IDs for {len(todo)} cards across {len(pks)} sources ...", flush=True)

    done_cards = 0
    new_images = 0
    for queries_list, payload_queries in build_search_batches(todo, max_queries=300):
        search_res = http.json_with_backoff(
            f"{MPCFILL_BASE}/2/editorSearch/",
            {"queries": payload_queries, "searchSettings": settings},
        )
        results_map = search_res.get("results") or {}

        card_hits: list[tuple[str, int, list[str]]] = []
        detail_ids: list[str] = []
        seen_detail: set[str] = set()
        for cname, prio, q, half in queries_list:
            hits = ((results_map.get(q) or {}).get("CARD") or [])
            if not hits and half:
                hits = ((results_map.get(half) or {}).get("CARD") or [])
            trimmed = [str(x) for x in hits[: args.per_card] if is_drive_id(str(x))]
            card_hits.append((cname, prio, trimmed))
            for did in trimmed:
                if did not in seen_detail:
                    seen_detail.add(did)
                    detail_ids.append(did)

        details: dict[str, dict[str, Any]] = {}
        for id_chunk in chunked(detail_ids, 1000):
            det_res = http.json_with_backoff(f"{MPCFILL_BASE}/2/cards/", {"cardIdentifiers": id_chunk})
            for did, info in (det_res.get("results") or {}).items():
                if isinstance(info, dict) and info.get("sourceType", "Google Drive") == "Google Drive" and is_drive_id(did):
                    details[did] = info

        now_str = utc_now()
        with conn:
            for cname, prio, hits in card_hits:
                for rank, did in enumerate(hits):
                    info = details.get(did)
                    if not info:
                        continue
                    tags = [str(t)[:40] for t in (info.get("tags") or [])[:12] if isinstance(t, str) and t]
                    if any(t.upper() == "NSFW" for t in tags):
                        continue
                    label = str(info.get("name") or "")[:150]
                    source = str(info.get("sourceVerbose") or info.get("sourceName") or info.get("source") or "")[:200]
                    frame = classify_frame(tags, label)
                    existed = conn.execute(
                        "SELECT 1 FROM images WHERE drive_id = ? AND frame = ?",
                        (did, frame),
                    ).fetchone() is not None
                    conn.execute(
                        """
                        INSERT INTO images (drive_id, frame, canonical_name, label, source, tags, rank_in_card, priority, updated_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                        ON CONFLICT (drive_id, frame) DO UPDATE SET
                            priority = MIN(images.priority, excluded.priority)
                        """,
                        (did, frame, cname, label, source, json.dumps(tags), rank, prio, now_str),
                    )
                    if not existed:
                        new_images += 1
                conn.execute(
                    "UPDATE cards SET searched = 1, searched_at = ? WHERE canonical_name = ?",
                    (now_str, cname),
                )
                done_cards += 1

        print(f"Discovered {done_cards}/{len(todo)} cards ({len(detail_ids)} details in batch) ...", flush=True)

    total_imgs = conn.execute("SELECT COUNT(*) FROM images").fetchone()[0]
    print(f"Discover complete. Searched {done_cards} cards; {total_imgs} unique (drive_id, frame) rows tracked.", flush=True)
    conn.close()


def crop_and_normalise_art(image_bytes: bytes, frame: str):
    """Decode image in memory, trim bleed, crop art box, resize to 128x128 RGB INTER_AREA, ImageNet-normalise."""
    import cv2
    import numpy as np

    buf = np.frombuffer(image_bytes, dtype=np.uint8)
    bgr = cv2.imdecode(buf, cv2.IMREAD_COLOR)
    if bgr is None:
        raise ContentMissing("undecodable image bytes")
    h, w = bgr.shape[:2]
    if w < 32 or h < 32 or w > 6000 or h > 6000:
        raise ContentMissing(f"unsupported dimensions {w}x{h}")
    x0, y0, x1, y1 = art_box_pixels(w, h, frame)
    if x1 < x0 + 8 or y1 < y0 + 8:
        raise ContentMissing("art box too small")
    crop_bgr = bgr[y0:y1, x0:x1]
    resized_bgr = cv2.resize(crop_bgr, (DIM, DIM), interpolation=cv2.INTER_AREA)
    rgb = resized_bgr[:, :, ::-1].astype(np.float32) / 255.0
    mean = np.array(MEAN, dtype=np.float32).reshape(1, 1, 3)
    std = np.array(STD, dtype=np.float32).reshape(1, 1, 3)
    norm = (rgb - mean) / std
    return norm.transpose(2, 0, 1)  # (3, 128, 128) float32


def load_sub_embedder(bundle_dir: Path):
    """Slice embed.onnx from /Div_5_output_0 -> embeddings and verify >= 0.999 cosine parity across all frames."""
    import cv2
    import numpy as np
    import onnx
    import onnxruntime as ort

    embed_path = bundle_dir / "embed.onnx"
    manifest = json.loads((bundle_dir / "manifest.json").read_text())
    bundle_frames = manifest["constants"]["frame_names"]
    # Extract into temp in-memory ModelProto and verify parity on a synthetic test card.
    full_model = onnx.load(str(embed_path))
    inferred = onnx.shape_inference.infer_shapes(full_model)
    sub_model = onnx.utils.Extractor(inferred).extract_model(["/Div_5_output_0"], ["embeddings"])

    providers = ["CUDAExecutionProvider", "CPUExecutionProvider"]
    full_sess = ort.InferenceSession(str(embed_path), providers=["CPUExecutionProvider"])
    sub_bytes = sub_model.SerializeToString()
    try:
        sub_sess = ort.InferenceSession(sub_bytes, providers=[p for p in providers if p in ort.get_available_providers()])
    except Exception:
        sub_sess = ort.InferenceSession(sub_bytes, providers=["CPUExecutionProvider"])

    # Synthetic parity check matching warp_fixture.py scene across all three frame boxes.
    h_s, w_s = 350, 250
    yy, xx = np.mgrid[0:h_s, 0:w_s].astype(np.int64)
    rgba = np.empty((h_s, w_s, 4), dtype=np.uint8)
    rgba[..., 0] = (3 * xx + 2 * yy) % 256
    rgba[..., 1] = ((xx * yy) >> 4) % 256
    rgba[..., 2] = np.mod(200 - 2 * xx + 3 * yy, 256)
    rgba[..., 3] = 255
    quad = np.array([[0.0, 0.0], [float(w_s), 0.0], [float(w_s), float(h_s)], [0.0, float(h_s)]], dtype=np.float32)
    full_out = full_sess.run(["embeddings"], {"scene": rgba, "quad": quad})[0]

    batch = np.zeros((BATCH_SIZE, 3, DIM, DIM), dtype=np.float32)
    checked: list[tuple[int, str, int]] = []
    for pos, fname in enumerate(FRAME_NAMES):
        if fname in bundle_frames:
            fi = bundle_frames.index(fname)
            bx = CUT_BOXES[fname]
            x0, y0, x1, y1 = round(bx[0] * w_s), round(bx[1] * h_s), round(bx[2] * w_s), round(bx[3] * h_s)
            crop = cv2.resize(rgba[y0:y1, x0:x1, :3], (DIM, DIM), interpolation=cv2.INTER_AREA).astype(np.float32) / 255.0
            batch[pos] = ((crop - np.array(MEAN, np.float32)) / np.array(STD, np.float32)).transpose(2, 0, 1)
            checked.append((pos, fname, fi))
    sub_out = sub_sess.run(["embeddings"], {"/Div_5_output_0": batch})[0]
    min_cos = 1.0
    for pos, fname, fi in checked:
        fv = full_out[fi] / np.maximum(np.linalg.norm(full_out[fi]), 1e-12)
        sv = sub_out[pos] / np.maximum(np.linalg.norm(sub_out[pos]), 1e-12)
        cos = float(np.dot(fv, sv))
        min_cos = min(min_cos, cos)
        if cos < 0.999:
            raise RuntimeError(f"Sliced embedder parity failed on frame {fname}: cosine={cos:.6f} < 0.999")
    print(f"Verified sliced embedder parity across {len(checked)} frames (min cosine={min_cos:.6f}, providers={sub_sess.get_providers()})", flush=True)
    return sub_sess


def retry_ready(tries: int, failed_at: str | None, now_dt: datetime) -> bool:
    if tries <= 0 or not failed_at:
        return True
    try:
        prev = datetime.fromisoformat(failed_at.replace("Z", "+00:00"))
    except ValueError:
        return True
    wait_hours = min(7 * 24, 1 << max(0, tries - 1))
    return now_dt >= prev + timedelta(hours=wait_hours)


def cmd_embed(args: argparse.Namespace) -> None:
    import numpy as np

    work_dir = Path(args.work_dir)
    bundle_dir = Path(args.bundle_dir)
    model_id = bundle_model_id(bundle_dir)
    conn = open_work_db(work_dir)
    conn.execute("INSERT OR REPLACE INTO meta (k, v) VALUES ('active_model_id', ?)", (model_id,))
    conn.commit()
    sess = load_sub_embedder(bundle_dir)
    http = PoliteHttp(pause_s=args.pause_ms / 1000.0)

    now_dt = datetime.now(timezone.utc)
    rows = conn.execute(
        """
        SELECT drive_id, frame, priority, tries, failed_at
        FROM images
        WHERE (vec IS NULL OR model_id IS NULL OR model_id <> ?) AND priority <= ? AND tries < ?
        ORDER BY priority ASC, rank_in_card ASC, drive_id ASC
        """,
        (model_id, args.max_priority, MAX_TRIES),
    ).fetchall()
    pending = [(did, frame) for (did, frame, _prio, tries, fat) in rows if retry_ready(tries, fat, now_dt)]
    if args.limit is not None:
        pending = pending[: args.limit]
    print(f"Embedding {len(pending)} pending MPC images (model_id={model_id}, max_priority={args.max_priority}, pause={args.pause_ms}ms) ...", flush=True)

    embedded = 0
    failed = 0
    streak = 0
    batch_items: list[tuple[str, str, Any]] = []
    dirty_updates = 0
    started = time.monotonic()

    def flush_batch() -> None:
        nonlocal embedded, dirty_updates
        if not batch_items:
            return
        tensors = np.zeros((BATCH_SIZE, 3, DIM, DIM), dtype=np.float32)
        for i, (_d, _f, arr) in enumerate(batch_items):
            tensors[i] = arr
        vecs = sess.run(["embeddings"], {"/Div_5_output_0": tensors})[0]
        at = utc_now()
        for i, (did, frame, _arr) in enumerate(batch_items):
            v = vecs[i].astype(np.float32)
            v /= max(float(np.linalg.norm(v)), 1e-12)
            blob = v.astype("<f2").tobytes()
            conn.execute(
                "UPDATE images SET vec = ?, model_id = ?, error = NULL, failed_at = NULL, updated_at = ? WHERE drive_id = ? AND frame = ?",
                (blob, model_id, at, did, frame),
            )
            embedded += 1
            dirty_updates += 1
        batch_items.clear()
        if dirty_updates >= 100:
            conn.commit()
            dirty_updates = 0
            elapsed = max(1e-3, time.monotonic() - started)
            rate = embedded / elapsed
            left = max(0, len(pending) - embedded - failed)
            eta_min = left / max(rate, 1e-6) / 60.0
            print(f"[embed] embedded={embedded} failed={failed} remaining={left} rate={rate:.2f}/s eta={eta_min:.1f}m", flush=True)

    for did, frame in pending:
        url = f"https://{IMAGE_HOST}/{did}-small-google_drive"
        raw: bytes | None = None
        while True:
            try:
                raw = http.request_bytes(url, max_bytes=MAX_IMAGE_BYTES)
                streak = 0
                break
            except ServiceUnavailable as e:
                streak += 1
                if streak >= MAX_CONSECUTIVE_ERRORS:
                    print(f"Stopping early after {streak} consecutive upstream errors ({e}).", flush=True)
                    flush_batch()
                    conn.commit()
                    conn.close()
                    return
                delay = retry_backoff_seconds(streak, e.retry_after)
                print(f"[backoff] {did} -> {e}; sleeping {delay:.1f}s", file=sys.stderr, flush=True)
                time.sleep(delay)
            except ContentMissing as e:
                conn.execute(
                    "UPDATE images SET tries = tries + 1, error = ?, failed_at = ? WHERE drive_id = ? AND frame = ? AND vec IS NULL",
                    (str(e)[:200], utc_now(), did, frame),
                )
                failed += 1
                dirty_updates += 1
                raw = None
                break

        if raw is None:
            continue

        try:
            tensor = crop_and_normalise_art(raw, frame)
        except ContentMissing as e:
            conn.execute(
                "UPDATE images SET tries = tries + 1, error = ?, failed_at = ? WHERE drive_id = ? AND frame = ? AND vec IS NULL",
                (str(e)[:200], utc_now(), did, frame),
            )
            failed += 1
            dirty_updates += 1
            if dirty_updates >= 100:
                conn.commit()
                dirty_updates = 0
            continue

        batch_items.append((did, frame, tensor))
        if len(batch_items) >= BATCH_SIZE:
            flush_batch()

    flush_batch()
    conn.commit()
    conn.close()
    print(f"Embed complete: embedded={embedded}, failed={failed}.", flush=True)


def dedup_against_scryfall(vecs_f32, scry_f32, threshold: float = 0.90):
    """Return boolean mask of MPC rows whose max cosine against same-frame Scryfall rows is < threshold."""
    import numpy as np

    if len(vecs_f32) == 0 or len(scry_f32) == 0:
        return np.ones(len(vecs_f32), dtype=bool)
    max_sims = max_sim_chunked(vecs_f32, scry_f32)
    return max_sims < threshold


def max_sim_chunked(queries_f32, base_f32, chunk: int = 2048):
    """Return max cosine similarity per query row against base rows (uses CUDA torch if available)."""
    import numpy as np

    try:
        import torch

        if torch.cuda.is_available():
            dev = "cuda"
            b = torch.from_numpy(base_f32.astype(np.float32, copy=False)).to(dev)
            out = np.empty(len(queries_f32), dtype=np.float32)
            for s in range(0, len(queries_f32), chunk):
                q = torch.from_numpy(queries_f32[s : s + chunk].astype(np.float32, copy=False)).to(dev)
                out[s : s + len(q)] = (q @ b.T).max(dim=1).values.cpu().numpy()
            return out
    except ImportError:
        pass

    out = np.empty(len(queries_f32), dtype=np.float32)
    b_t = base_f32.T
    for s in range(0, len(queries_f32), chunk):
        out[s : s + chunk] = (queries_f32[s : s + chunk] @ b_t).max(axis=1)
    return out


def dedup_intra_card(vecs_f32, card_keys: list[tuple[Any, ...]], threshold: float = 0.93) -> list[int]:
    """Greedy clustering within each card_key group; keeps one representative row per distinct art."""
    import numpy as np

    by_group: dict[tuple[Any, ...], list[int]] = {}
    for idx, key in enumerate(card_keys):
        by_group.setdefault(key, []).append(idx)

    kept: list[int] = []
    for _key, indices in by_group.items():
        if len(indices) == 1:
            kept.append(indices[0])
            continue
        group_vecs = vecs_f32[indices]
        selected_pos: list[int] = []
        for pos in range(len(indices)):
            if not selected_pos:
                selected_pos.append(pos)
                continue
            sims = group_vecs[selected_pos] @ group_vecs[pos]
            if float(sims.max()) < threshold:
                selected_pos.append(pos)
        for pos in selected_pos:
            kept.append(indices[pos])
    kept.sort()
    return kept


def compute_hub_penalties(
    G,
    card_ids: list[int] | None = None,
    k: int = HUB_K,
    weight: float = 0.35,
    clip_range: tuple[float, float] = (0.0, 0.15),
):
    """Non-negative CSLS hubness penalties excluding same-card rows, bounded to clip_range."""
    import numpy as np

    n = len(G)
    if n <= 1:
        return np.zeros(n, dtype=np.float32)
    cids = np.asarray(card_ids, dtype=np.int64) if card_ids is not None else None
    if cids is not None and len(np.unique(cids)) <= 1:
        return np.zeros(n, dtype=np.float32)

    kk = min(k, n - 1)
    r = np.zeros(n, dtype=np.float32)
    chunk = 1024

    used_torch = False
    try:
        import torch

        if torch.cuda.is_available():
            dev = "cuda"
            gt = torch.from_numpy(G.astype(np.float32, copy=False)).to(dev)
            ct = torch.from_numpy(cids).to(dev) if cids is not None else None
            for s in range(0, n, chunk):
                end = min(s + chunk, n)
                sims = gt[s:end] @ gt.T
                if ct is not None:
                    sims[ct[s:end].unsqueeze(1) == ct.unsqueeze(0)] = -2.0
                else:
                    idx = torch.arange(s, end, device=dev)
                    sims[torch.arange(len(idx), device=dev), idx] = -2.0
                vals = sims.topk(kk, dim=1).values
                valid = vals > -1.5
                counts = valid.sum(dim=1).clamp(min=1)
                sums = vals.masked_fill(~valid, 0.0).sum(dim=1)
                means = (sums / counts.float()).masked_fill(valid.sum(dim=1) == 0, 0.0)
                r[s:end] = means.cpu().numpy()
            used_torch = True
    except ImportError:
        pass

    if not used_torch:
        gt_t = G.T
        for s in range(0, n, chunk):
            end = min(s + chunk, n)
            sims = G[s:end] @ gt_t
            if cids is not None:
                sims[cids[s:end, None] == cids[None, :]] = -2.0
            else:
                rows_idx = np.arange(end - s)
                sims[rows_idx, np.arange(s, end)] = -2.0
            part = np.partition(sims, -kk, axis=1)[:, -kk:]
            valid = part > -1.5
            vcount = valid.sum(axis=1)
            sums = np.where(valid, part, 0.0).sum(axis=1)
            r[s:end] = np.where(vcount > 0, sums / np.maximum(vcount, 1), 0.0)

    med = float(np.median(r))
    pen = weight * (r - med)
    return np.clip(pen, clip_range[0], clip_range[1]).astype(np.float32)


def spherical_kmeans(X, k: int, iters: int = 15, seed: int = 20261216):
    """Spherical k-means clustering on unit-normalised rows. Returns (centroids [k, dim], assign [N])."""
    import numpy as np

    n, dim = X.shape
    if n == 0:
        return np.zeros((1, dim), dtype=np.float32), np.zeros(0, dtype=np.int64)
    k = max(1, min(k, n))
    rng = np.random.default_rng(seed)
    init_idx = rng.choice(n, size=k, replace=False)
    centroids = X[init_idx].astype(np.float32, copy=True)
    centroids /= np.maximum(np.linalg.norm(centroids, axis=1, keepdims=True), 1e-12)

    assign = np.zeros(n, dtype=np.int64)
    for _ in range(iters):
        for s in range(0, n, 4096):
            sims = X[s : s + 4096] @ centroids.T
            assign[s : s + 4096] = sims.argmax(axis=1)
        new_c = np.zeros((k, dim), dtype=np.float32)
        np.add.at(new_c, assign, X)
        counts = np.bincount(assign, minlength=k)
        empty = np.where(counts == 0)[0]
        for ci in empty:
            new_c[ci] = X[rng.integers(0, n)]
        norms = np.linalg.norm(new_c, axis=1, keepdims=True)
        centroids = new_c / np.maximum(norms, 1e-12)

    for s in range(0, n, 4096):
        assign[s : s + 4096] = (X[s : s + 4096] @ centroids.T).argmax(axis=1)
    return centroids.astype(np.float32), assign


def quantise_int8(G):
    """Symmetric per-row int8 quantisation matching gallery.py."""
    import numpy as np

    scale = np.maximum(np.abs(G).max(axis=1), 1e-8) / 127.0
    q = np.clip(np.rint(G / scale[:, None]), -127, 127).astype(np.int8)
    return q, scale.astype(np.float32)


@dataclasses.dataclass
class IvfBlockData:
    frame: int
    centroids_bytes: bytes
    offsets_bytes: bytes
    card_idx_bytes: bytes
    scale_bytes: bytes
    penalty_bytes: bytes
    q_bytes: bytes
    k: int
    rows: int


def write_ympc_bytes(
    *,
    model: str,
    dim: int,
    frame_names: list[str],
    n_probe: int,
    cards: list[list[str]],
    blocks: list[IvfBlockData],
) -> bytes:
    """Serialize a version-1 .ympc binary file matching web/src/scanner/mpcGallery.ts & server/src/scan_mpc.rs."""
    total_rows = sum(b.rows for b in blocks)
    header = {
        "version": 1,
        "model": model,
        "dim": dim,
        "count": total_rows,
        "frame_names": frame_names,
        "n_probe": n_probe,
        "cards": cards,
        "ivf": [{"frame": b.frame, "k": b.k, "rows": b.rows} for b in blocks],
    }
    head_bytes = json.dumps(header, separators=(",", ":")).encode("utf-8")
    chunks: list[bytes] = [b"YMPC", struct.pack("<I", len(head_bytes)), head_bytes]
    pad = (-(8 + len(head_bytes))) % 4
    if pad:
        chunks.append(b"\0" * pad)

    for b in blocks:
        chunks.extend([b.centroids_bytes, b.offsets_bytes, b.card_idx_bytes, b.scale_bytes, b.penalty_bytes, b.q_bytes])
        block_len = (
            len(b.centroids_bytes)
            + len(b.offsets_bytes)
            + len(b.card_idx_bytes)
            + len(b.scale_bytes)
            + len(b.penalty_bytes)
            + len(b.q_bytes)
        )
        bpad = (-block_len) % 4
        if bpad:
            chunks.append(b"\0" * bpad)
    return b"".join(chunks)


def build_ympc_from_frames(
    *,
    model: str,
    cards: list[list[str]],
    frame_vectors: dict[str, tuple[Any, list[int]]],
    scryfall_by_frame: dict[str, Any] | None = None,
    scryfall_dedup_floor: float = 0.90,
    intra_card_dedup_floor: float = 0.93,
    max_per_card: int = 12,
    max_bytes: int = 32_000_000,
) -> tuple[bytes, dict[str, int]]:
    """Run Stage 1 + Stage 2 dedup, per-card & byte caps, same-card-exclusive CSLS penalties, and sqrt(n) spherical IVF."""
    import numpy as np

    stats = {"input_rows": 0, "dropped_scryfall": 0, "dropped_intra": 0, "dropped_cap": 0, "output_rows": 0, "cards": 0}
    deduped_by_frame: dict[int, tuple[Any, list[int]]] = {}

    for fname in FRAME_NAMES:
        if fname not in frame_vectors:
            continue
        vecs, cids = frame_vectors[fname]
        if len(cids) == 0:
            continue
        G = np.asarray(vecs, dtype=np.float32)
        G /= np.maximum(np.linalg.norm(G, axis=1, keepdims=True), 1e-12)
        stats["input_rows"] += len(cids)

        if scryfall_by_frame and fname in scryfall_by_frame and len(scryfall_by_frame[fname]) > 0:
            keep_mask = dedup_against_scryfall(G, scryfall_by_frame[fname], threshold=scryfall_dedup_floor)
            stats["dropped_scryfall"] += int((~keep_mask).sum())
            G = G[keep_mask]
            cids = [cid for cid, keep in zip(cids, keep_mask) if keep]

        if len(cids) == 0:
            continue

        keep_indices = dedup_intra_card(G, [(cid,) for cid in cids], threshold=intra_card_dedup_floor)
        stats["dropped_intra"] += len(cids) - len(keep_indices)
        G = G[keep_indices]
        cids = [cids[i] for i in keep_indices]
        if len(cids) == 0:
            continue

        deduped_by_frame[FRAME_TO_IDX[fname]] = (G, cids)

    # Enforce per-card diversity cap across frames (round-robin across frames so each card
    # preserves modern/old/extended variety while bounding gallery size).
    if max_per_card > 0 and deduped_by_frame:
        by_cid_slots: dict[int, list[list[tuple[int, int]]]] = {}
        for f_idx in sorted(deduped_by_frame):
            _G, cids = deduped_by_frame[f_idx]
            frame_lists: dict[int, list[tuple[int, int]]] = {}
            for row_pos, cid in enumerate(cids):
                frame_lists.setdefault(cid, []).append((f_idx, row_pos))
            for cid, lst in frame_lists.items():
                by_cid_slots.setdefault(cid, []).append(lst)

        keep_mask_by_frame: dict[int, set[int]] = {f_idx: set() for f_idx in deduped_by_frame}
        for cid, lists in by_cid_slots.items():
            picked = 0
            pos_in_list = 0
            while picked < max_per_card:
                progressed = False
                for lst in lists:
                    if pos_in_list < len(lst) and picked < max_per_card:
                        f_idx, r_pos = lst[pos_in_list]
                        keep_mask_by_frame[f_idx].add(r_pos)
                        picked += 1
                        progressed = True
                if not progressed:
                    break
                pos_in_list += 1
            total_for_card = sum(len(lst) for lst in lists)
            stats["dropped_cap"] += total_for_card - picked

        filtered: dict[int, tuple[Any, list[int]]] = {}
        for f_idx, (G, cids) in deduped_by_frame.items():
            kpos = sorted(keep_mask_by_frame[f_idx])
            if kpos:
                filtered[f_idx] = (G[kpos], [cids[i] for i in kpos])
        deduped_by_frame = filtered

    if not deduped_by_frame:
        raise RuntimeError("No vectors remained after deduplication; cannot write empty .ympc")

    def pack(frame_map: dict[int, tuple[Any, list[int]]]) -> tuple[bytes, int, int]:
        ref_ids = sorted({cid for _G, cids in frame_map.values() for cid in cids})
        remap = {old_id: new_idx for new_idx, old_id in enumerate(ref_ids)}
        compact_cards = [cards[old_id] for old_id in ref_ids]

        blocks: list[IvfBlockData] = []
        max_k = 1
        out_rows = 0
        for frame_idx in sorted(frame_map):
            G, old_cids = frame_map[frame_idx]
            pen = compute_hub_penalties(G, card_ids=old_cids)
            n = len(old_cids)
            k = min(2048, max(1, int(round(math.sqrt(n) * 2)))) if n >= 64 else max(1, min(n, 8))
            max_k = max(max_k, k)
            centroids, assign = spherical_kmeans(G, k)

            order = np.argsort(assign, kind="stable")
            G_ord = G[order]
            pen_ord = pen[order]
            cids_ord = np.array([remap[old_cids[i]] for i in order], dtype="<u4")
            assign_ord = assign[order]

            counts = np.bincount(assign_ord, minlength=k)
            offsets = np.zeros(k + 1, dtype="<u4")
            offsets[1:] = np.cumsum(counts, dtype="<u4")
            q_ord, scale_ord = quantise_int8(G_ord)

            blocks.append(
                IvfBlockData(
                    frame=frame_idx,
                    centroids_bytes=centroids.astype("<f4").tobytes(),
                    offsets_bytes=offsets.tobytes(),
                    card_idx_bytes=cids_ord.tobytes(),
                    scale_bytes=scale_ord.astype("<f4").tobytes(),
                    penalty_bytes=pen_ord.astype("<f4").tobytes(),
                    q_bytes=q_ord.tobytes(),
                    k=k,
                    rows=n,
                )
            )
            out_rows += n

        n_probe = min(16, max(1, max_k))
        data_bytes = write_ympc_bytes(
            model=model,
            dim=DIM,
            frame_names=FRAME_NAMES,
            n_probe=n_probe,
            cards=compact_cards,
            blocks=blocks,
        )
        return data_bytes, out_rows, len(compact_cards)

    blob, out_rows, out_cards = pack(deduped_by_frame)
    # Trim lower-priority cards / excess rows deterministically until under max_bytes.
    for ratio in (0.90, 0.80, 0.65):
        if len(blob) <= max_bytes:
            break
        target_rows = max(1, int(out_rows * (max_bytes * ratio) / len(blob)))
        # Order rows by (card_id ASC [priority order], occurrence_rank ASC, frame_idx ASC)
        seen_per_card: dict[int, int] = {}
        all_rows: list[tuple[int, int, int, int]] = []
        for f_idx in sorted(deduped_by_frame):
            _G, cids = deduped_by_frame[f_idx]
            for r_pos, cid in enumerate(cids):
                occ = seen_per_card.get(cid, 0)
                seen_per_card[cid] = occ + 1
                all_rows.append((cid, occ, f_idx, r_pos))
        all_rows.sort()
        kept_rows = all_rows[:target_rows]
        stats["dropped_cap"] += len(all_rows) - len(kept_rows)
        by_f: dict[int, list[int]] = {}
        for _cid, _occ, f_idx, r_pos in kept_rows:
            by_f.setdefault(f_idx, []).append(r_pos)
        trimmed: dict[int, tuple[Any, list[int]]] = {}
        for f_idx, pos_list in by_f.items():
            pos_list.sort()
            G_f, cids_f = deduped_by_frame[f_idx]
            trimmed[f_idx] = (G_f[pos_list], [cids_f[i] for i in pos_list])
        deduped_by_frame = trimmed
        blob, out_rows, out_cards = pack(deduped_by_frame)

    if len(blob) > max_bytes:
        raise RuntimeError(f"Exported .ympc ({len(blob)} bytes) exceeds max_bytes={max_bytes}")
    stats["output_rows"] = out_rows
    stats["cards"] = out_cards
    return blob, stats


def load_scryfall_gallery(bundle_dir: Path):
    """Return (model_version, dict[frame_name -> unit_f32_matrix], raw_f32_matrix, raw_frames_idx, raw_penalties, card_names, manifest)
    combining `search.onnx` and any active server supplement so MPC dedup & validation match the full genuine index."""
    import numpy as np
    import onnx
    from onnx import numpy_helper

    manifest = json.loads((bundle_dir / "manifest.json").read_text())
    version = manifest["version"]
    bundle_frames = manifest["constants"]["frame_names"]
    model = onnx.load(str(bundle_dir / "search.onnx"))
    inits = {t.name: numpy_helper.to_array(t) for t in model.graph.initializer}
    G = inits["gallery"].astype(np.float32)
    G /= np.maximum(np.linalg.norm(G, axis=1, keepdims=True), 1e-12)
    frames = inits["frames"].astype(np.int64).reshape(-1)
    penalties = inits["penalties"].astype(np.float32).reshape(-1) if "penalties" in inits else np.zeros(len(G), dtype=np.float32)
    card_names = load_scryfall_card_names(bundle_dir, len(G))

    cur_ptr = bundle_dir / "supplement.current"
    if cur_ptr.exists():
        cur_name = cur_ptr.read_text().strip()
        supp_doc = None
        for cand in (bundle_dir / cur_name, bundle_dir / f"{cur_name}.gz"):
            if cand.exists():
                opener = gzip.open if cand.name.endswith(".gz") else open
                with opener(cand, "rt", encoding="utf-8") as f:
                    supp_doc = json.load(f)
                break
        if supp_doc and supp_doc.get("rows") and supp_doc.get("vectors"):
            raw_vecs = base64.b64decode(supp_doc["vectors"])
            s_rows = supp_doc["rows"]
            s_vecs = np.frombuffer(raw_vecs, dtype="<f2").astype(np.float32).reshape(len(s_rows), DIM).copy()
            s_vecs /= np.maximum(np.linalg.norm(s_vecs, axis=1, keepdims=True), 1e-12)
            s_frames = np.asarray(supp_doc["frames"], dtype=np.int64).reshape(-1)
            s_penalties = (
                np.asarray(supp_doc["penalties"], dtype=np.float32).reshape(-1)
                if "penalties" in supp_doc
                else np.zeros(len(s_rows), dtype=np.float32)
            )
            name_idx = supp_doc["columns"].index("name")
            s_names = [str(r[name_idx]) for r in s_rows]
            G = np.vstack([G, s_vecs])
            frames = np.concatenate([frames, s_frames])
            penalties = np.concatenate([penalties, s_penalties])
            card_names.extend(s_names)

    by_frame: dict[str, Any] = {}
    for fname in FRAME_NAMES:
        if fname in bundle_frames:
            fi = bundle_frames.index(fname)
            mask = frames == fi
            if mask.any():
                by_frame[fname] = G[mask]
    return f"{version}/embed", by_frame, G, frames, penalties, card_names, manifest


def cmd_export(args: argparse.Namespace) -> None:
    import numpy as np

    work_dir = Path(args.work_dir)
    bundle_dir = Path(args.bundle_dir)
    out_dir = Path(args.out_dir) if args.out_dir else work_dir
    out_dir.mkdir(parents=True, exist_ok=True)
    if args.publish and not args.validate_db:
        raise SystemExit("--publish requires --validate-db so validation runs before updating mpc-gallery.current")

    model_version, scry_by_frame, _G, _frames, _penalties, _scry_names, _manifest = load_scryfall_gallery(bundle_dir)
    model_id = bundle_model_id(bundle_dir)
    conn = open_work_db(work_dir)
    mismatched = conn.execute(
        "SELECT COUNT(*) FROM images WHERE vec IS NOT NULL AND (model_id IS NULL OR model_id <> ?)",
        (model_id,),
    ).fetchone()[0]
    if mismatched:
        print(f"[export] skipping {mismatched} vectors whose model_id does not match {model_id}", flush=True)
    card_rows = conn.execute(
        "SELECT canonical_name, scryfall_id, set_code, collector_number FROM cards ORDER BY priority ASC, canonical_name ASC"
    ).fetchall()
    cards = [[r[0], r[1], r[2], r[3]] for r in card_rows]
    card_to_id = {r[0]: idx for idx, r in enumerate(card_rows)}

    frame_vectors: dict[str, tuple[Any, list[int]]] = {}
    for fname in FRAME_NAMES:
        rows = conn.execute(
            """
            SELECT canonical_name, vec
            FROM images
            WHERE frame = ? AND vec IS NOT NULL AND model_id = ?
            ORDER BY priority ASC, rank_in_card ASC, drive_id ASC
            """,
            (fname, model_id),
        ).fetchall()
        vecs = []
        cids = []
        for cname, blob in rows:
            cid = card_to_id.get(cname)
            if cid is None or blob is None or len(blob) != DIM * 2:
                continue
            v = np.frombuffer(blob, dtype="<f2").astype(np.float32)
            if not np.all(np.isfinite(v)):
                continue
            vecs.append(v)
            cids.append(cid)
        if vecs:
            frame_vectors[fname] = (np.vstack(vecs), cids)
    conn.close()
    if not frame_vectors:
        raise SystemExit(f"Export failed: no embedded vectors match model_id={model_id}")

    data, stats = build_ympc_from_frames(
        model=model_version,
        cards=cards,
        frame_vectors=frame_vectors,
        scryfall_by_frame=scry_by_frame,
        max_per_card=args.max_per_card,
        max_bytes=args.max_bytes,
    )
    digest16 = hashlib.sha256(data).hexdigest()[:16]
    fname = f"mpc-gallery-{digest16}.ympc"
    out_path = out_dir / fname
    tmp_path = out_dir / f".{fname}.tmp"
    tmp_path.write_bytes(data)
    os.replace(tmp_path, out_path)

    gz_data = gzip.compress(data, compresslevel=9)
    gz_path = out_dir / f"{fname}.gz"
    tmp_gz = out_dir / f".{fname}.gz.tmp"
    tmp_gz.write_bytes(gz_data)
    os.replace(tmp_gz, gz_path)

    print(
        f"Exported {fname}: {stats['output_rows']} rows across {stats['cards']} cards "
        f"(input={stats['input_rows']}, dropped_scryfall={stats['dropped_scryfall']}, "
        f"dropped_intra={stats['dropped_intra']}, dropped_cap={stats['dropped_cap']}), "
        f"raw={len(data) / 1e6:.2f} MB, gz={len(gz_data) / 1e6:.2f} MB",
        flush=True,
    )

    if args.publish:
        validate_ympc(
            ympc_path=out_path,
            bundle_dir=bundle_dir,
            db_path=Path(args.validate_db),
            samples_dir=Path(args.samples_dir) if args.samples_dir else None,
            max_samples=args.max_samples,
            query_model=args.query_model,
        )
        # Preserve current + 1 previous .ympc/.ympc.gz so in-flight phones finish downloads cleanly.
        cur_file = bundle_dir / "mpc-gallery.current"
        prev_name = cur_file.read_text().strip() if cur_file.exists() else None
        dst_ympc = bundle_dir / fname
        dst_gz = bundle_dir / f"{fname}.gz"
        if dst_ympc.resolve() != out_path.resolve():
            t1 = bundle_dir / f".{fname}.tmp"
            t1.write_bytes(data)
            os.replace(t1, dst_ympc)
            t2 = bundle_dir / f".{fname}.gz.tmp"
            t2.write_bytes(gz_data)
            os.replace(t2, dst_gz)

        cur_tmp = bundle_dir / ".mpc-gallery.current.tmp"
        cur_tmp.write_text(f"{fname}\n")
        os.replace(cur_tmp, cur_file)

        keep = {fname, f"{fname}.gz"}
        if prev_name:
            keep.add(prev_name)
            keep.add(f"{prev_name}.gz")
        for existing in bundle_dir.iterdir():
            if existing.name.startswith("mpc-gallery-") and (existing.name.endswith(".ympc") or existing.name.endswith(".ympc.gz")):
                if existing.name not in keep:
                    existing.unlink()
        print(f"Atomically published {fname} -> {cur_file}", flush=True)


def read_ympc(blob: bytes, expected_model: str | None = None, expected_dim: int | None = None):
    """Parse and strictly validate a .ympc gallery buffer (matching scan_mpc.rs and mpcGallery.ts)."""
    import numpy as np

    if not isinstance(blob, (bytes, bytearray, memoryview)) or len(blob) < 8 or len(blob) > MAX_GALLERY_BYTES or bytes(blob[:4]) != b"YMPC":
        raise ValueError("Not a valid YMPC file")
    head_len = struct.unpack("<I", blob[4:8])[0]
    if head_len < 2 or head_len > MAX_GALLERY_HEADER_BYTES or 8 + head_len > len(blob):
        raise ValueError("Invalid YMPC header length")
    head = json.loads(bytes(blob[8 : 8 + head_len]).decode("utf-8"))
    if not isinstance(head, dict):
        raise ValueError("Invalid YMPC header object")
    if head.get("version") != 1:
        raise ValueError("Unsupported YMPC version")
    model = head.get("model")
    if not isinstance(model, str) or not model or (expected_model is not None and model != expected_model):
        raise ValueError("Invalid YMPC model")
    dim = head.get("dim")
    if not isinstance(dim, int) or isinstance(dim, bool) or dim <= 0 or dim > MAX_GALLERY_DIM:
        raise ValueError("Invalid YMPC dim")
    if expected_dim is not None and dim != expected_dim:
        raise ValueError("Unexpected YMPC dim")
    count = head.get("count")
    if not isinstance(count, int) or isinstance(count, bool) or count <= 0:
        raise ValueError("Invalid YMPC count")
    n_probe = head.get("n_probe")
    if not isinstance(n_probe, int) or isinstance(n_probe, bool) or n_probe <= 0 or n_probe > MAX_GALLERY_N_PROBE:
        raise ValueError("Invalid YMPC n_probe")
    frame_names = head.get("frame_names")
    if (
        not isinstance(frame_names, list)
        or not (1 <= len(frame_names) <= MAX_GALLERY_FRAMES)
        or not all(isinstance(f, str) and f.strip() for f in frame_names)
    ):
        raise ValueError("Invalid YMPC frame_names")
    cards = head.get("cards")
    if not isinstance(cards, list) or len(cards) == 0:
        raise ValueError("Invalid YMPC cards list")
    for c in cards:
        if not isinstance(c, list) or len(c) < 4 or not isinstance(c[0], str) or not c[0].strip() or not isinstance(c[1], str) or not c[1].strip():
            raise ValueError("Invalid YMPC card metadata entry")
    ivf = head.get("ivf")
    if not isinstance(ivf, list) or not (1 <= len(ivf) <= len(frame_names)):
        raise ValueError("Invalid YMPC ivf block list")

    p = 8 + head_len + ((-(8 + head_len)) % 4)
    if p > len(blob):
        raise ValueError("YMPC header padding out of bounds")

    seen_frames: set[int] = set()
    total_rows = 0
    blocks = []
    for b in ivf:
        if not isinstance(b, dict):
            raise ValueError("Invalid YMPC block entry")
        frame = b.get("frame")
        k = b.get("k")
        rows = b.get("rows")
        if (
            not isinstance(frame, int)
            or isinstance(frame, bool)
            or not (0 <= frame < len(frame_names))
            or frame in seen_frames
            or not isinstance(k, int)
            or isinstance(k, bool)
            or not (1 <= k <= MAX_GALLERY_K)
            or not isinstance(rows, int)
            or isinstance(rows, bool)
            or rows <= 0
        ):
            raise ValueError("Invalid YMPC block frame, k, or rows")
        seen_frames.add(frame)

        need = k * dim * 4 + (k + 1) * 4 + rows * 12 + rows * dim
        if p + need > len(blob):
            raise ValueError("Truncated YMPC block payload")

        centroids = np.frombuffer(blob, "<f4", k * dim, p).reshape(k, dim).copy()
        p += k * dim * 4
        offsets = np.frombuffer(blob, "<u4", k + 1, p).copy()
        p += (k + 1) * 4
        card_idx = np.frombuffer(blob, "<u4", rows, p).copy()
        p += rows * 4
        scale = np.frombuffer(blob, "<f4", rows, p).copy()
        p += rows * 4
        penalty = np.frombuffer(blob, "<f4", rows, p).copy()
        p += rows * 4
        q = np.frombuffer(blob, np.int8, rows * dim, p).reshape(rows, dim).copy()
        p += rows * dim
        p += (-p) % 4
        if p > len(blob):
            raise ValueError("YMPC block padding out of bounds")

        if int(offsets[0]) != 0 or int(offsets[-1]) != rows or not bool(np.all(offsets[:-1] <= offsets[1:])):
            raise ValueError("Invalid YMPC IVF offsets")
        if not bool(np.all(np.isfinite(centroids))):
            raise ValueError("Non-finite YMPC centroids")
        c_norms = np.linalg.norm(centroids, axis=1)
        if not bool(np.all((c_norms >= 0.90) & (c_norms <= 1.10))):
            raise ValueError("YMPC centroid norm out of bounds")
        if not bool(np.all(card_idx < len(cards))):
            raise ValueError("YMPC card_idx out of bounds")
        if not bool(np.all(np.isfinite(scale))) or not bool(np.all((scale >= 0.0) & (scale <= MAX_GALLERY_SCALE))):
            raise ValueError("YMPC scale out of bounds")
        if not bool(np.all(np.isfinite(penalty))) or not bool(np.all((penalty >= MIN_GALLERY_PENALTY) & (penalty <= MAX_GALLERY_PENALTY))):
            raise ValueError("YMPC penalty out of bounds")
        recon = q.astype(np.float32) * scale[:, None]
        row_norms_sq = np.sum(recon * recon, axis=1)
        if not bool(np.all(np.isfinite(row_norms_sq))) or not bool(np.all((row_norms_sq >= 0.75) & (row_norms_sq <= 1.25))):
            raise ValueError("YMPC quantized row norm out of bounds")

        blocks.append(
            {
                "frame": frame,
                "k": k,
                "rows": rows,
                "centroids": centroids,
                "offsets": offsets,
                "card_idx": card_idx,
                "scale": scale,
                "penalty": penalty,
                "q": q,
            }
        )
        total_rows += rows

    if total_rows != count or p != len(blob):
        raise ValueError("YMPC row count or total length mismatch")
    return head, blocks


def search_ympc_python(ympc: tuple[dict[str, Any], list[dict[str, Any]]], embeddings, bundle_frame_names: list[str], top_k: int = 5):
    """Exact mirror of web/src/scanner/mpcGallery.ts::searchMpcGallery."""
    import numpy as np

    head, blocks = ympc
    n_probe = int(head["n_probe"])
    cards = head["cards"]
    frame_names = head["frame_names"]
    best_by_card: dict[int, float] = {}

    for b in blocks:
        if b["rows"] == 0:
            continue
        fname = frame_names[b["frame"]]
        if fname not in bundle_frame_names:
            continue
        fi = bundle_frame_names.index(fname)
        e = embeddings[fi].astype(np.float32)
        norm = float(np.linalg.norm(e))
        if not np.isfinite(norm) or norm < 0.5:
            continue
        e = e / norm

        probe = min(n_probe, b["k"])
        csims = b["centroids"] @ e
        top_clusters = np.argsort(-csims)[:probe]
        for c in top_clusters:
            s, end = int(b["offsets"][c]), int(b["offsets"][c + 1])
            if end <= s:
                continue
            dots = b["q"][s:end].astype(np.float32) @ e
            scores = dots * b["scale"][s:end] - b["penalty"][s:end]
            for cid, sc in zip(b["card_idx"][s:end], scores):
                cid_i = int(cid)
                sc_f = float(sc)
                if cid_i not in best_by_card or sc_f > best_by_card[cid_i]:
                    best_by_card[cid_i] = sc_f

    ranked = sorted(best_by_card.items(), key=lambda x: -x[1])[:top_k]
    return [{"name": cards[cid][0], "id": cards[cid][1], "score": sc} for cid, sc in ranked]


def same_card_name(a: str, b: str, alias_map: dict[str, str]) -> bool:
    def norm(x: str) -> str:
        k = " ".join(re.sub(r"[^a-z0-9/ ]+", " ", x.lower()).split())
        return alias_map.get(k, k)

    na, nb = norm(a), norm(b)
    if na == nb:
        return True
    fa = {p.strip() for p in na.split("//")}
    fb = {p.strip() for p in nb.split("//")}
    return bool(fa & fb)


def _card_faces(name: str) -> list[str]:
    return [p.strip().lower() for p in name.split("//") if p.strip()]


def _same_card_runtime(art_name: str, title: str) -> bool:
    a = art_name.strip().lower()
    t = title.strip().lower()
    if a == t:
        return True
    a_faces = _card_faces(art_name)
    t_faces = _card_faces(title)
    return t in a_faces or any(f in a_faces for f in t_faces)


def primary_settles_and_best(ranked_primary: list[tuple[str, float]]) -> tuple[bool, float, float]:
    """Mirror web/src/scanner/recognizer.ts:673 (`settles(out)`): score >= 0.70 and distinct-card lead >= 0.10."""
    if not ranked_primary:
        return False, -1.0, -1.0
    top_name, best = ranked_primary[0]
    lowest = min(s for _n, s in ranked_primary)
    rival = lowest
    for name, score in ranked_primary:
        if not _same_card_runtime(name, top_name) and score > rival:
            rival = score
    lead = best - rival
    return (best >= PRIMARY_FLOOR and lead >= PRIMARY_LEAD_MARGIN), best, lead


def load_scryfall_card_names(bundle_dir: Path, expected_count: int) -> list[str]:
    for fname in ("arts.slim.json.gz", "arts.slim.json"):
        p = bundle_dir / fname
        if not p.exists():
            continue
        opener = gzip.open if fname.endswith(".gz") else open
        with opener(p, "rt", encoding="utf-8") as f:
            doc = json.load(f)
        cols = doc["columns"]
        name_idx = cols.index("name")
        names = [str(r[name_idx]) for r in doc["rows"]]
        if len(names) != expected_count:
            raise ValueError(f"{fname} row count ({len(names)}) != search.onnx count ({expected_count})")
        return names
    raise FileNotFoundError(f"Neither arts.slim.json.gz nor arts.slim.json exists in {bundle_dir}")


def fetch_shared_scan_samples(db: sqlite3.Connection, max_samples: int) -> list[sqlite3.Row]:
    """Only select scan samples explicitly opted in with shared = 1 before LIMIT."""
    return db.execute(
        """
        SELECT id, owner_id, label_name, label_scryfall_id, quad, image
        FROM scan_samples
        WHERE shared = 1
          AND kind IN ('added', 'corrected')
          AND label_name IS NOT NULL
          AND quad IS NOT NULL
        ORDER BY created_at DESC
        LIMIT ?
        """,
        (max_samples,),
    ).fetchall()


def validate_ympc(
    *,
    ympc_path: Path,
    bundle_dir: Path,
    db_path: Path,
    samples_dir: Path | None = None,
    max_samples: int = 300,
    query_model: str | None = None,
) -> dict[str, Any]:
    import cv2
    import numpy as np
    import onnxruntime as ort

    ympc_bytes = ympc_path.read_bytes()
    if ympc_path.name.startswith("mpc-gallery-"):
        expected_name = f"mpc-gallery-{hashlib.sha256(ympc_bytes).hexdigest()[:16]}.ympc"
        if ympc_path.name != expected_name:
            raise ValueError(f"YMPC filename digest mismatch: expected {expected_name}, got {ympc_path.name}")

    mv, _scry_by_frame, scry_g, scry_frames, scry_penalties, scry_names, manifest = load_scryfall_gallery(bundle_dir)
    ympc = read_ympc(ympc_bytes, expected_model=mv, expected_dim=DIM)
    bundle_frame_names = manifest["constants"]["frame_names"]

    candidates = [query_model] if query_model else ["query-a9545c3fbf02.onnx", "query-a8bd75db96d5.onnx", "embed.onnx"]
    qm_path = next((bundle_dir / name for name in candidates if name and (bundle_dir / name).exists()), None)
    if qm_path is None:
        raise FileNotFoundError(f"No query/embed ONNX model found in {bundle_dir} among {candidates}")
    embed_sess = ort.InferenceSession(str(qm_path), providers=["CPUExecutionProvider"])
    input_names = {inp.name for inp in embed_sess.get_inputs()}

    db = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=30.0)
    db.row_factory = sqlite3.Row
    alias_map: dict[str, str] = {}
    for row in db.execute(
        """
        SELECT p.printed_name AS alias, c.name AS canonical
        FROM printings p JOIN cards c ON c.oracle_id = p.oracle_id
        WHERE p.lang = 'en' AND p.printed_name IS NOT NULL AND p.printed_name <> ''
        """
    ):
        ak = " ".join(re.sub(r"[^a-z0-9/ ]+", " ", row["alias"].lower()).split())
        ck = " ".join(re.sub(r"[^a-z0-9/ ]+", " ", row["canonical"].lower()).split())
        alias_map[ak] = ck

    samples = fetch_shared_scan_samples(db, max_samples)
    db.close()

    total = 0
    settled_primary = 0
    unsettled = 0
    global_hits = 0
    global_correct = 0
    wrong_over_068: list[str] = []
    wrong_winning: list[str] = []
    cuts_arr = np.arange(len(bundle_frame_names), dtype=np.int64)

    for row in samples:
        try:
            quad = np.array(json.loads(row["quad"]), dtype=np.float32)
        except Exception:
            continue
        if quad.shape != (4, 2):
            continue

        img_bytes: bytes | None = row["image"]
        if img_bytes is None and samples_dir is not None:
            p = samples_dir / row["owner_id"] / row["id"] / "photo.jpg"
            if p.exists():
                img_bytes = p.read_bytes()
        if not img_bytes:
            continue

        bgr = cv2.imdecode(np.frombuffer(img_bytes, dtype=np.uint8), cv2.IMREAD_COLOR)
        if bgr is None:
            continue
        rgba = np.empty((bgr.shape[0], bgr.shape[1], 4), dtype=np.uint8)
        rgba[..., :3] = bgr[:, :, ::-1]
        rgba[..., 3] = 255

        feeds: dict[str, Any] = {"scene": rgba, "quad": quad}
        if "cuts" in input_names:
            feeds["cuts"] = cuts_arr
        emb = embed_sess.run(["embeddings"], feeds)[0]
        total += 1

        # Score against Scryfall gallery + supplement rows and keep top 5 rows matching runtime settles().
        top_by_row: dict[int, float] = {}
        for fi in range(emb.shape[0]):
            norm = float(np.linalg.norm(emb[fi]))
            if norm < 0.5:
                continue
            row_idxs = np.flatnonzero(scry_frames == fi)
            if len(row_idxs) == 0:
                continue
            sims = scry_g[row_idxs] @ (emb[fi] / norm) - scry_penalties[row_idxs]
            k_pick = min(5, len(sims))
            top_rel = np.argpartition(sims, -k_pick)[-k_pick:]
            for r_pos in top_rel:
                r_idx = int(row_idxs[int(r_pos)])
                s_val = float(sims[int(r_pos)])
                if s_val > top_by_row.get(r_idx, -999.0):
                    top_by_row[r_idx] = s_val

        ranked_rows = sorted(top_by_row.items(), key=lambda x: -x[1])[:5]
        ranked_primary = [(scry_names[idx], score) for idx, score in ranked_rows]
        settles, best_primary, _lead = primary_settles_and_best(ranked_primary)
        if settles:
            settled_primary += 1
            continue

        unsettled += 1
        hits = [h for h in search_ympc_python(ympc, emb, bundle_frame_names, top_k=5) if h["score"] >= GLOBAL_FLOOR]
        if not hits:
            continue
        global_hits += 1
        top = hits[0]
        if same_card_name(top["name"], row["label_name"], alias_map):
            global_correct += 1
        else:
            msg = f"{row['label_name']} -> {top['name']} ({top['score']:.3f} vs scry={best_primary:.3f})"
            wrong_over_068.append(msg)
            # Fail on any wrong global match >= GLOBAL_FLOOR (0.68) that would beat primary or cross 0.78.
            if top["score"] >= best_primary or top["score"] >= 0.78:
                wrong_winning.append(msg)

    print(
        f"Validated {total} real scan photos (query={qm_path.name}): primary_settled={settled_primary}, "
        f"unsettled={unsettled}, global_hits(>={GLOBAL_FLOOR})={global_hits}, "
        f"global_correct={global_correct}, wrong_over_{GLOBAL_FLOOR}={len(wrong_over_068)}, "
        f"wrong_winning={len(wrong_winning)}",
        flush=True,
    )
    for w in wrong_over_068[:10]:
        print(f"  [wrong] {w}", flush=True)
    if total == 0:
        raise SystemExit("Validation failed: 0 usable shared scan photos were evaluated")
    if wrong_winning:
        raise SystemExit(f"Validation failed: {len(wrong_winning)} winning wrong global matches >= {GLOBAL_FLOOR}")
    return {
        "query_model": qm_path.name,
        "total": total,
        "primary_settled": settled_primary,
        "unsettled": unsettled,
        "global_hits": global_hits,
        "global_correct": global_correct,
        "wrong_over_068": len(wrong_over_068),
        "wrong_winning": len(wrong_winning),
    }


def cmd_validate(args: argparse.Namespace) -> None:
    validate_ympc(
        ympc_path=Path(args.ympc),
        bundle_dir=Path(args.bundle_dir),
        db_path=Path(args.db),
        samples_dir=Path(args.samples_dir) if args.samples_dir else None,
        max_samples=args.max_samples,
        query_model=args.query_model,
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Build and validate global MPC Fill .ympc gallery")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_disc = sub.add_parser("discover", help="Discover MPC Fill card metadata into SQLite")
    p_disc.add_argument("--db", required=True, help="Path to Yama SQLite database (opened read-only)")
    p_disc.add_argument("--work-dir", required=True, help="Working directory for mpc_work.sqlite")
    p_disc.add_argument("--pause-ms", type=float, default=180.0)
    p_disc.add_argument("--staples", type=int, default=2500)
    p_disc.add_argument("--popular", type=int, default=7500)
    p_disc.add_argument("--per-card", type=int, default=400)
    p_disc.add_argument("--max-priority", type=int, default=2)
    p_disc.add_argument("--max-cards", type=int, default=None)

    p_emb = sub.add_parser("embed", help="Embed discovered MPC Fill images politely into SQLite")
    p_emb.add_argument("--work-dir", required=True)
    p_emb.add_argument("--bundle-dir", required=True)
    p_emb.add_argument("--max-priority", type=int, default=1)
    p_emb.add_argument("--limit", type=int, default=None)
    p_emb.add_argument("--pause-ms", type=float, default=180.0)

    p_exp = sub.add_parser("export", help="Export deduplicated int8+IVF .ympc gallery")
    p_exp.add_argument("--work-dir", required=True)
    p_exp.add_argument("--bundle-dir", required=True)
    p_exp.add_argument("--out-dir", default=None)
    p_exp.add_argument("--max-per-card", type=int, default=12)
    p_exp.add_argument("--max-bytes", type=int, default=32_000_000)
    p_exp.add_argument("--validate-db", default=None)
    p_exp.add_argument("--samples-dir", default=None)
    p_exp.add_argument("--max-samples", type=int, default=300)
    p_exp.add_argument("--query-model", default=None)
    p_exp.add_argument("--publish", action="store_true")

    p_val = sub.add_parser("validate", help="Validate .ympc against real shared scan photos")
    p_val.add_argument("--ympc", required=True)
    p_val.add_argument("--bundle-dir", required=True)
    p_val.add_argument("--db", required=True)
    p_val.add_argument("--samples-dir", default=None)
    p_val.add_argument("--max-samples", type=int, default=300)
    p_val.add_argument("--query-model", default=None)

    args = parser.parse_args(argv)
    if args.cmd == "discover":
        cmd_discover(args)
    elif args.cmd == "embed":
        cmd_embed(args)
    elif args.cmd == "export":
        cmd_export(args)
    elif args.cmd == "validate":
        cmd_validate(args)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
