# { "Depends": "py-genlayer:1jb45aa8ynh2a9c9xn3b7qqh8sm5q93hwfp7jqmwsfhh8jpz09h6" }

from genlayer import *
from datetime import datetime, timezone
import hashlib
import json
import re
import typing

NOAA_KP_URL = "https://services.swpc.noaa.gov/products/noaa-planetary-k-index.json"
NOAA_FLARES_URL = "https://services.swpc.noaa.gov/json/goes/primary/xray-flares-latest.json"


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


def parse_noaa_kp_window(raw_json: str, start_epoch: int, end_epoch: int) -> dict:
    """
    Parse NOAA SWPC Planetary K-Index JSON (supports both object-array and legacy header-row array).
    Returns ok=False on malformed payloads; filters strictly to [start_epoch, end_epoch].
    """
    try:
        rows = json.loads(raw_json)
    except Exception:
        return {"ok": False, "error": "noaa_kp_malformed_json", "samples": []}
    if not isinstance(rows, list):
        return {"ok": False, "error": "noaa_kp_unexpected_type", "samples": []}

    samples = []
    for row in rows:
        ts_str = ""
        kp_raw = None
        if isinstance(row, dict):
            ts_str = str(row.get("time_tag", "")).strip()
            kp_raw = row.get("Kp", row.get("kp"))
        elif isinstance(row, list) and len(row) >= 2:
            if str(row[0]).strip().lower() == "time_tag":
                continue
            ts_str = str(row[0]).strip().replace(" ", "T")[:19]
            kp_raw = row[1]
        else:
            continue

        if not ts_str or kp_raw is None:
            continue
        try:
            # Handle YYYY-MM-DDTHH:MM:SS or with Z
            ep = parse_chain_datetime_epoch(ts_str)
            kp_e2 = parse_fixed_int(kp_raw, 2)
        except Exception:
            continue
        if start_epoch <= ep <= end_epoch:
            samples.append({"epoch": ep, "time_tag": ts_str[:19], "kp_e2": kp_e2})

    return {"ok": True, "error": "", "samples": samples}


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
    - Fail-safe sealing: HTTP errors / malformed HTTP-200 -> NOAA_UNAVAILABLE; zero samples inside
      NOAA's 7-day rolling window -> WINDOW_OUT_OF_RANGE (triggers full no-fault premium refund).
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
            "flare_class": "",
            "reason": "",
            "reading_digest": "",
        }
        self.windows[wid] = canonical_json(rec)
        self.window_ids.append(wid)
        return wid

    @gl.public.write
    def seal_storm_window(self, window_id: str) -> str:
        """Seal storm window strictly after end_utc using NOAA SWPC Kp-index & GOES feeds."""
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
                        "flare_class": "",
                    })
                k_body = k_resp.body.decode("utf-8", errors="replace") if isinstance(k_resp.body, (bytes, bytearray)) else str(k_resp.body)
                parsed = parse_noaa_kp_window(k_body, s_ep, end_epoch)
                if not parsed["ok"]:
                    return canonical_json({
                        "status": "NOAA_UNAVAILABLE",
                        "reason": parsed["error"],
                        "peak_kp_e2": 0,
                        "sample_count": 0,
                        "flare_class": "",
                    })

                flare_class = ""
                try:
                    f_resp = gl.nondet.web.get(NOAA_FLARES_URL)
                    f_st = getattr(f_resp, "status", getattr(f_resp, "status_code", 0))
                    if f_st == 200:
                        f_body = f_resp.body.decode("utf-8", errors="replace") if isinstance(f_resp.body, (bytes, bytearray)) else str(f_resp.body)
                        flare_class = parse_noaa_latest_flare_class(f_body)
                except Exception:
                    flare_class = ""

                samples = parsed["samples"]
                if not samples:
                    return canonical_json({
                        "status": "WINDOW_OUT_OF_RANGE",
                        "reason": "zero_kp_samples_in_window",
                        "peak_kp_e2": 0,
                        "sample_count": 0,
                        "flare_class": flare_class,
                    })

                peak_kp = max(s["kp_e2"] for s in samples)
                triggered = peak_kp >= strike
                return canonical_json({
                    "status": "STORM_TRIGGERED" if triggered else "QUIET_NO_STORM",
                    "reason": f"peak_kp_e2_{peak_kp}_{'ge' if triggered else 'lt'}_strike_{strike}",
                    "peak_kp_e2": peak_kp,
                    "sample_count": len(samples),
                    "flare_class": flare_class,
                })
            except Exception as exc:
                return canonical_json({
                    "status": "NOAA_UNAVAILABLE",
                    "reason": f"oracle_error:{type(exc).__name__}",
                    "peak_kp_e2": 0,
                    "sample_count": 0,
                    "flare_class": "",
                })

        agreed = json.loads(gl.eq_principle.strict_eq(fetch_noaa))
        rec.update(agreed)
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
