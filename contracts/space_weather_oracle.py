# { "Depends": "py-genlayer:1jb45aa8ynh2a9c9xn3b7qqh8sm5q93hwfp7jqmwsfhh8jpz09h6" }

from genlayer import *
from datetime import datetime, timezone
import hashlib
import json
import re
import typing

NOAA_KP_URL = "https://services.swpc.noaa.gov/products/noaa-planetary-k-index.json"
NOAA_FLARES_URL = "https://services.swpc.noaa.gov/json/goes/primary/xray-flares-latest.json"
KP_CADENCE_SECONDS = 3 * 3600  # NOAA SWPC Planetary K-Index is published on 3-hour UTC synoptic slots


def canonical_json(data: typing.Any) -> str:
    return json.dumps(data, sort_keys=True, separators=(",", ":"), ensure_ascii=True)


def sha256_hex(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def parse_fixed_int(raw_val: typing.Any, decimals: int) -> int:
    text = str(raw_val).strip()
    m = re.match(r"^([+-]?)(\d+)(?:\.(\d+))?$", text)
    if not m:
        raise ValueError(f"Invalid decimal: {raw_val}")
    sign = -1 if m.group(1) == "-" else 1
    whole = int(m.group(2))
    frac = m.group(3) or ""
    scale = 10 ** decimals
    if len(frac) > decimals:
        frac_int = int(frac[:decimals]) + (1 if int(frac[decimals]) >= 5 else 0)
    else:
        frac_int = int(frac.ljust(decimals, "0"))
    return sign * (whole * scale + frac_int)


def validate_iso_ts(ts: str) -> str:
    cleaned = ts.strip()
    if not re.match(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$", cleaned):
        raise ValueError(f"Timestamp must be YYYY-MM-DDTHH:MM:SS (UTC): {ts}")
    datetime.strptime(cleaned, "%Y-%m-%dT%H:%M:%S")
    return cleaned


def parse_iso_utc_epoch(ts: str) -> int:
    cleaned = validate_iso_ts(ts)
    dt = datetime.strptime(cleaned, "%Y-%m-%dT%H:%M:%S").replace(tzinfo=timezone.utc)
    return int(dt.timestamp())


def parse_chain_datetime_epoch(raw_dt: str) -> int:
    s = str(raw_dt or "").strip()
    if not s:
        raise ValueError("Missing trusted chain timestamp in gl.message_raw['datetime']")
    if s.endswith("Z") or s.endswith("z"):
        s = s[:-1] + "+00:00"
    dt = datetime.fromisoformat(s)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    else:
        dt = dt.astimezone(timezone.utc)
    return int(dt.timestamp())


def expected_kp_slots(start_epoch: int, end_epoch: int) -> list:
    """Return every 3-hour UTC synoptic Kp timestamp epoch inside [start_epoch, end_epoch]."""
    if end_epoch < start_epoch:
        return []
    first_slot = ((start_epoch + KP_CADENCE_SECONDS - 1) // KP_CADENCE_SECONDS) * KP_CADENCE_SECONDS
    last_slot = (end_epoch // KP_CADENCE_SECONDS) * KP_CADENCE_SECONDS
    if first_slot > last_slot:
        return []
    return list(range(first_slot, last_slot + 1, KP_CADENCE_SECONDS))


def parse_noaa_kp_window(raw_json: str, start_epoch: int, end_epoch: int) -> dict:
    """
    Parse NOAA SWPC Planetary K-Index JSON (supports both object-array and legacy header-row array)
    with strict row-level integrity, synoptic slot coverage, and publication-completeness tracking.

    - Never silently discards malformed rows: any unparseable, missing-field, out-of-range, or
      conflicting-duplicate row increments `malformed_rows`.
    - Tracks `feed_min_epoch` / `feed_max_epoch` across the feed and computes exact coverage against
      `expected_kp_slots(start_epoch, end_epoch)` so incomplete or corrupted interval data cannot
      finalize `QUIET_NO_STORM`.
    """
    expected_slots = expected_kp_slots(start_epoch, end_epoch)
    base_err = {
        "ok": False,
        "samples": [],
        "expected_slots": expected_slots,
        "covered_slots": [],
        "missing_slots": expected_slots,
        "malformed_rows": 0,
        "feed_min_epoch": None,
        "feed_max_epoch": None,
    }
    try:
        rows = json.loads(raw_json)
    except Exception:
        return {**base_err, "error": "noaa_kp_malformed_json"}
    if not isinstance(rows, list):
        return {**base_err, "error": "noaa_kp_unexpected_type"}
    if not rows:
        return {**base_err, "error": "noaa_kp_empty_feed"}

    samples_by_slot = {}
    malformed_rows = 0
    feed_min_epoch = None
    feed_max_epoch = None
    data_rows = 0

    for row in rows:
        if isinstance(row, list) and len(row) >= 2 and str(row[0]).strip().lower() == "time_tag":
            continue
        data_rows += 1
        ts_str = ""
        kp_raw = None
        if isinstance(row, dict):
            raw_t = row.get("time_tag")
            ts_str = str(raw_t).strip() if raw_t is not None else ""
            kp_raw = row.get("Kp", row.get("kp"))
        elif isinstance(row, list) and len(row) >= 2:
            raw_t = row[0]
            ts_str = str(raw_t).strip().replace(" ", "T")[:19] if raw_t is not None else ""
            kp_raw = row[1]
        else:
            malformed_rows += 1
            continue

        if not ts_str or kp_raw is None or isinstance(kp_raw, bool):
            malformed_rows += 1
            continue
        try:
            ep = parse_chain_datetime_epoch(ts_str)
            kp_e2 = parse_fixed_int(kp_raw, 2)
        except Exception:
            malformed_rows += 1
            continue
        if kp_e2 < 0 or kp_e2 > 900:
            malformed_rows += 1
            continue

        if feed_min_epoch is None or ep < feed_min_epoch:
            feed_min_epoch = ep
        if feed_max_epoch is None or ep > feed_max_epoch:
            feed_max_epoch = ep

        if start_epoch <= ep <= end_epoch:
            existing = samples_by_slot.get(ep)
            if existing is not None and existing["kp_e2"] != kp_e2:
                malformed_rows += 1
                continue
            samples_by_slot[ep] = {"epoch": ep, "time_tag": ts_str[:19], "kp_e2": kp_e2}

    if data_rows == 0:
        return {**base_err, "error": "noaa_kp_empty_feed"}

    covered_slots = [slot for slot in expected_slots if slot in samples_by_slot]
    missing_slots = [slot for slot in expected_slots if slot not in samples_by_slot]
    samples = [samples_by_slot[slot] for slot in sorted(samples_by_slot.keys())]

    return {
        "ok": True,
        "error": "",
        "samples": samples,
        "expected_slots": expected_slots,
        "covered_slots": covered_slots,
        "missing_slots": missing_slots,
        "malformed_rows": malformed_rows,
        "feed_min_epoch": feed_min_epoch,
        "feed_max_epoch": feed_max_epoch,
    }


def evaluate_kp_window_outcome(parsed: dict, end_epoch: int, strike: int, flare_class: str) -> dict:
    """
    Determine oracle settlement status with explicit coverage and publication-completeness checks:
    - Unparseable payload or malformed rows -> NOAA_UNAVAILABLE (never QUIET_NO_STORM).
    - Zero samples and window older than feed buffer -> WINDOW_OUT_OF_RANGE.
    - Missing synoptic slots while feed has not yet published through last expected slot ->
      PENDING (leaves window open for retry once NOAA publishes the remaining intervals).
    - Missing synoptic slots after feed has published past last expected slot ->
      NOAA_UNAVAILABLE (permanent interval gap; never QUIET_NO_STORM).
    - 100% synoptic coverage, zero malformed rows, and publication complete ->
      STORM_TRIGGERED if peak_kp >= strike else QUIET_NO_STORM.
    """
    expected_slots = parsed.get("expected_slots", [])
    covered_slots = parsed.get("covered_slots", [])
    missing_slots = parsed.get("missing_slots", [])
    malformed_rows = int(parsed.get("malformed_rows", 0))
    feed_min = parsed.get("feed_min_epoch")
    feed_max = parsed.get("feed_max_epoch")
    samples = parsed.get("samples", [])

    meta = {
        "expected_sample_count": len(expected_slots),
        "covered_sample_count": len(covered_slots),
        "malformed_row_count": malformed_rows,
        "feed_max_epoch": int(feed_max) if feed_max is not None else 0,
        "flare_class": flare_class,
    }

    if not parsed.get("ok"):
        return {
            **meta,
            "status": "NOAA_UNAVAILABLE",
            "reason": str(parsed.get("error") or "noaa_kp_parse_error"),
            "peak_kp_e2": 0,
            "sample_count": 0,
        }

    if not expected_slots:
        return {
            **meta,
            "status": "NOAA_UNAVAILABLE",
            "reason": "no_expected_synoptic_slots",
            "peak_kp_e2": 0,
            "sample_count": 0,
        }

    if malformed_rows > 0:
        return {
            **meta,
            "status": "NOAA_UNAVAILABLE",
            "reason": f"malformed_kp_rows_{malformed_rows}",
            "peak_kp_e2": 0,
            "sample_count": len(samples),
        }

    last_expected_slot = expected_slots[-1]

    if not samples and feed_min is not None and end_epoch < feed_min:
        return {
            **meta,
            "status": "WINDOW_OUT_OF_RANGE",
            "reason": "zero_kp_samples_window_aged_out",
            "peak_kp_e2": 0,
            "sample_count": 0,
        }

    if feed_max is None or feed_max < last_expected_slot:
        return {
            **meta,
            "status": "PENDING",
            "reason": f"publication_incomplete_{len(covered_slots)}_of_{len(expected_slots)}_slots",
            "peak_kp_e2": max((s["kp_e2"] for s in samples), default=0),
            "sample_count": len(samples),
        }

    if missing_slots:
        return {
            **meta,
            "status": "NOAA_UNAVAILABLE",
            "reason": f"incomplete_window_coverage_{len(covered_slots)}_of_{len(expected_slots)}_slots",
            "peak_kp_e2": 0,
            "sample_count": len(samples),
        }

    peak_kp = max(s["kp_e2"] for s in samples)
    triggered = peak_kp >= strike
    return {
        **meta,
        "status": "STORM_TRIGGERED" if triggered else "QUIET_NO_STORM",
        "reason": f"peak_kp_e2_{peak_kp}_{'ge' if triggered else 'lt'}_strike_{strike}",
        "peak_kp_e2": peak_kp,
        "sample_count": len(samples),
    }


def parse_noaa_latest_flare_class(raw_json: str) -> str:
    """Best-effort parse of GOES X-ray latest flare class (e.g. 'B6.1', 'M2.3', 'X1.5')."""
    try:
        rows = json.loads(raw_json)
        if isinstance(rows, list) and rows and isinstance(rows[0], dict):
            return str(rows[0].get("max_class") or rows[0].get("current_class") or "")[:16]
    except Exception:
        pass
    return ""


class SpaceWeatherOracle(gl.Contract):
    """
    NOAA SWPC Planetary K-Index & GOES X-Ray Space Weather Oracle Primitive for GenLayer.

    - Independent validators fetch live NOAA SWPC planetary K-index and GOES X-ray flare feeds
      under gl.eq_principle.strict_eq (zero LLM nondeterminism, pure integer Kp_e2 scaling).
    - Strictly enforces trusted chain time (gl.message_raw['datetime'] > end_epoch) before sealing
      any storm window, preventing premature settlement of future/unfinished windows.
    - Defined 3-hour synoptic coverage & publication-completeness check:
        * Unpublished tail slots (feed_max_epoch < last_expected_slot) -> stays PENDING (retryable).
        * Malformed rows or missing interior/published slots -> NOAA_UNAVAILABLE (no-fault refund;
          never finalizes QUIET_NO_STORM from partial or corrupted data).
        * Aged-out window older than NOAA's 7-day rolling buffer -> WINDOW_OUT_OF_RANGE.
    """

    owner: Address
    window_counter: u256
    windows: TreeMap[str, str]
    window_ids: DynArray[str]

    def __init__(self):
        self.owner = gl.message.sender_address
        self.window_counter = u256(0)

    @gl.public.write
    def register_storm_window(
        self,
        label: str,
        start_utc: str,
        end_utc: str,
        kp_strike_e2: int,
    ) -> str:
        clean_label = label.strip()
        if not clean_label or len(clean_label) > 100:
            raise ValueError("label must be 1-100 characters")
        s_ts = validate_iso_ts(start_utc)
        e_ts = validate_iso_ts(end_utc)
        s_ep = parse_iso_utc_epoch(s_ts)
        e_ep = parse_iso_utc_epoch(e_ts)
        if e_ep <= s_ep:
            raise ValueError("end_utc must be strictly after start_utc")
        slots = expected_kp_slots(s_ep, e_ep)
        if not slots:
            raise ValueError(
                "Window must span at least one 3-hour UTC NOAA Kp synoptic slot (00:00/03:00/.../21:00)"
            )
        if kp_strike_e2 < 100 or kp_strike_e2 > 900:
            raise ValueError("kp_strike_e2 must be 100..900 (Kp 1.00 .. Kp 9.00)")

        self.window_counter = u256(int(self.window_counter) + 1)
        wid = f"SWW-{int(self.window_counter):04d}"

        rec = {
            "window_id": wid,
            "creator": str(gl.message.sender_address),
            "label": clean_label,
            "start_utc": s_ts,
            "end_utc": e_ts,
            "start_epoch": s_ep,
            "end_epoch": e_ep,
            "kp_strike_e2": int(kp_strike_e2),
            "status": "PENDING",
            "peak_kp_e2": 0,
            "sample_count": 0,
            "expected_sample_count": len(slots),
            "covered_sample_count": 0,
            "malformed_row_count": 0,
            "feed_max_epoch": 0,
            "flare_class": "",
            "reason": "",
            "reading_digest": "",
        }
        self.windows[wid] = canonical_json(rec)
        self.window_ids.append(wid)
        return wid

    @gl.public.write
    def seal_storm_window(self, window_id: str) -> str:
        """Seal storm window strictly after end_utc with full 3-hour NOAA Kp coverage verification."""
        raw = self.windows.get(window_id, "")
        if not raw:
            raise ValueError(f"Storm window not found: {window_id}")
        rec = json.loads(raw)
        if rec["status"] != "PENDING":
            raise ValueError(f"Storm window {window_id} already sealed ({rec['status']})")

        chain_dt = str(gl.message_raw["datetime"])
        now_epoch = parse_chain_datetime_epoch(chain_dt)
        end_epoch = int(rec["end_epoch"])
        if now_epoch <= end_epoch:
            raise ValueError(
                f"Cannot seal window {window_id} before end_utc ({rec['end_utc']}) passes "
                f"(chain_epoch={now_epoch}, end_epoch={end_epoch})"
            )

        s_ep = int(rec["start_epoch"])
        strike = int(rec["kp_strike_e2"])
        expected_count = len(expected_kp_slots(s_ep, end_epoch))

        def fetch_noaa() -> str:
            try:
                k_resp = gl.nondet.web.get(NOAA_KP_URL)
                k_st = getattr(k_resp, "status", getattr(k_resp, "status_code", 0))
                if k_st != 200:
                    return canonical_json({
                        "status": "NOAA_UNAVAILABLE",
                        "reason": f"noaa_kp_http_{k_st}",
                        "peak_kp_e2": 0,
                        "sample_count": 0,
                        "expected_sample_count": expected_count,
                        "covered_sample_count": 0,
                        "malformed_row_count": 0,
                        "feed_max_epoch": 0,
                        "flare_class": "",
                    })
                k_body = k_resp.body.decode("utf-8", errors="replace") if isinstance(k_resp.body, (bytes, bytearray)) else str(k_resp.body)
                parsed = parse_noaa_kp_window(k_body, s_ep, end_epoch)

                flare_class = ""
                try:
                    f_resp = gl.nondet.web.get(NOAA_FLARES_URL)
                    f_st = getattr(f_resp, "status", getattr(f_resp, "status_code", 0))
                    if f_st == 200:
                        f_body = f_resp.body.decode("utf-8", errors="replace") if isinstance(f_resp.body, (bytes, bytearray)) else str(f_resp.body)
                        flare_class = parse_noaa_latest_flare_class(f_body)
                except Exception:
                    flare_class = ""

                outcome = evaluate_kp_window_outcome(parsed, end_epoch, strike, flare_class)
                return canonical_json(outcome)
            except Exception as exc:
                return canonical_json({
                    "status": "NOAA_UNAVAILABLE",
                    "reason": f"oracle_error:{type(exc).__name__}",
                    "peak_kp_e2": 0,
                    "sample_count": 0,
                    "expected_sample_count": expected_count,
                    "covered_sample_count": 0,
                    "malformed_row_count": 0,
                    "feed_max_epoch": 0,
                    "flare_class": "",
                })

        agreed = json.loads(gl.eq_principle.strict_eq(fetch_noaa))
        rec.update(agreed)
        if rec["status"] == "PENDING":
            # Publication is not yet complete through the final expected slot; keep PENDING for retry.
            rec["last_checked_at_utc"] = chain_dt
            rec["last_checked_by"] = str(gl.message.sender_address)
        else:
            rec["sealed_by"] = str(gl.message.sender_address)
            rec["sealed_at_utc"] = chain_dt
            rec["reading_digest"] = sha256_hex(canonical_json(rec))
        self.windows[window_id] = canonical_json(rec)
        return rec["status"]

    @gl.public.view
    def get_window_json(self, window_id: str) -> str:
        return self.windows.get(window_id, "")

    @gl.public.view
    def get_window(self, window_id: str) -> typing.Any:
        raw = self.windows.get(window_id, "")
        return json.loads(raw) if raw else {}

    @gl.public.view
    def list_windows(self) -> typing.Any:
        out = []
        for wid in self.window_ids:
            raw = self.windows.get(wid, "")
            if raw:
                out.append(json.loads(raw))
        return out
