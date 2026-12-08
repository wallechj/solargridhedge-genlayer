from contextlib import contextmanager
import importlib.util
import json
import sys
import types
from pathlib import Path


@contextmanager
def raises(expected_exc):
    try:
        yield
    except expected_exc:
        return
    raise AssertionError(f"Expected {expected_exc.__name__} to be raised")


COMPLETE_STORM_KP = json.dumps([
    {"time_tag": "2026-12-06T00:00:00", "Kp": 2.33},
    {"time_tag": "2026-12-06T03:00:00", "Kp": 6.67},
    {"time_tag": "2026-12-06T06:00:00", "Kp": 3.00},
])

COMPLETE_QUIET_KP = json.dumps([
    {"time_tag": "2026-12-06T00:00:00", "Kp": 2.33},
    {"time_tag": "2026-12-06T03:00:00", "Kp": 3.67},
    {"time_tag": "2026-12-06T06:00:00", "Kp": 2.67},
])


def load_solar_env(
    kp_resp=(200, COMPLETE_STORM_KP),
    flare_resp=(200, '[{"max_class":"M3.2","current_class":"C1.4"}]'),
    chain_datetime="2026-12-05T23:00:00Z",
):
    genlayer_mod = types.ModuleType("genlayer")

    class _MockContract:
        pass

    class _MockTreeMap(dict):
        def __class_getitem__(cls, item):
            return cls

    class _MockDynArray(list):
        def __class_getitem__(cls, item):
            return cls

    class _MockAddress(str):
        pass

    class _MockU256(int):
        pass

    class _MockResponse:
        def __init__(self, status, body_str):
            self.status = status
            self.body = body_str.encode("utf-8")

    state = {
        "sender": "0x1111111111111111111111111111111111111111",
        "kp_resp": kp_resp,
        "flare_resp": flare_resp,
        "contracts": {},
        "transfers": [],
        "datetime": chain_datetime,
    }

    def mock_get(url):
        if "planetary-k-index" in url:
            return _MockResponse(*state["kp_resp"])
        return _MockResponse(*state["flare_resp"])

    class _ContractProxy:
        def __init__(self, addr):
            self.addr = str(addr)

        def view(self):
            return state["contracts"][self.addr]

        def emit_transfer(self, value, on="finalized"):
            state["transfers"].append((self.addr, int(value), on))

    class _PublicNs:
        def __init__(self):
            self.view = lambda fn: fn

        @property
        def write(self):
            def _dec(fn):
                return fn
            _dec.payable = lambda fn: fn
            return _dec

    gl_ns = types.SimpleNamespace()
    gl_ns.Contract = _MockContract
    gl_ns.public = _PublicNs()
    gl_ns.message = types.SimpleNamespace(sender_address=_MockAddress(state["sender"]), value=_MockU256(0))
    gl_ns.message_raw = {"datetime": state["datetime"]}
    gl_ns.nondet = types.SimpleNamespace(web=types.SimpleNamespace(get=mock_get))
    gl_ns.eq_principle = types.SimpleNamespace(strict_eq=lambda fn: fn())
    gl_ns.get_contract_at = lambda addr: _ContractProxy(addr)
    gl_ns.evm = types.SimpleNamespace(contract_interface=lambda cls: (lambda addr: _ContractProxy(addr)))

    genlayer_mod.gl = gl_ns
    genlayer_mod.TreeMap = _MockTreeMap
    genlayer_mod.DynArray = _MockDynArray
    genlayer_mod.Address = _MockAddress
    genlayer_mod.u256 = _MockU256
    sys.modules["genlayer"] = genlayer_mod

    root = Path(__file__).resolve().parents[1] / "contracts"
    so = importlib.util.spec_from_file_location("space_weather_oracle_mod", root / "space_weather_oracle.py")
    o_mod = importlib.util.module_from_spec(so)
    so.loader.exec_module(o_mod)

    sv = importlib.util.spec_from_file_location("solar_grid_vault_mod", root / "solar_grid_vault.py")
    v_mod = importlib.util.module_from_spec(sv)
    sv.loader.exec_module(v_mod)

    oracle = o_mod.SpaceWeatherOracle()
    oracle.windows = {}
    oracle.window_ids = []
    o_addr = "0x00000000000000000000000000000000000000E1"
    state["contracts"][o_addr] = oracle

    vault = v_mod.SolarGridVault(o_addr)
    vault.lp_shares = {}
    vault.covers = {}
    vault.cover_ids = []
    vault.withdrawable = {}

    def set_caller(addr, value_wei=0):
        gl_ns.message.sender_address = _MockAddress(addr)
        gl_ns.message.value = _MockU256(value_wei)

    def set_chain_time(dt_str):
        state["datetime"] = dt_str
        gl_ns.message_raw["datetime"] = dt_str

    return o_mod, v_mod, oracle, vault, state, set_caller, set_chain_time


LP1 = "0x1111111111111111111111111111111111111111"
HEDGER = "0x2222222222222222222222222222222222222222"


def test_past_and_ongoing_cover_purchases_rejected_by_chain_time():
    """Regression: buy_cover must reject past, boundary-start, and ongoing observation windows."""
    _, _, oracle, vault, _, set_caller, set_time = load_solar_env(
        kp_resp=(200, COMPLETE_QUIET_KP),
        chain_datetime="2026-12-05T23:59:59Z",
    )
    set_caller(LP1, 3 * 10**18)
    vault.deposit_liquidity()

    # Window [2026-12-06T00:00:00, 2026-12-06T06:00:00]
    w1 = oracle.register_storm_window("G3 Power-Grid Hedge", "2026-12-06T00:00:00", "2026-12-06T06:00:00", 700)
    prem = vault.quote_premium_wei(10**18, 700)

    # 1. Exact start boundary (now == start_epoch) -> REJECTED
    set_time("2026-12-06T00:00:00Z")
    set_caller(HEDGER, prem)
    with raises(ValueError):
        vault.buy_cover(w1, 10**18)

    # 2. Ongoing window (start_epoch < now < end_epoch) -> REJECTED
    set_time("2026-12-06T03:00:00Z")
    set_caller(HEDGER, prem)
    with raises(ValueError):
        vault.buy_cover(w1, 10**18)

    # 3. Past window (now > end_epoch, even while still PENDING) -> REJECTED
    set_time("2026-12-06T09:00:00Z")
    set_caller(HEDGER, prem)
    with raises(ValueError):
        vault.buy_cover(w1, 10**18)

    # Pool accounting remains untouched and balanced
    assert vault.get_pool_metrics()["total_reserved_cover_wei"] == 0
    assert vault.get_accounting_invariant()["invariant_balanced"] is True

    # 4. Strictly before start_epoch (now < start_epoch) -> ACCEPTED
    set_time("2026-12-05T23:59:59Z")
    set_caller(HEDGER, prem)
    c1 = vault.buy_cover(w1, 10**18)
    assert vault.get_cover(c1)["status"] == "ACTIVE"
    assert vault.get_cover(c1)["purchased_at_utc"] == "2026-12-05T23:59:59Z"


def test_partial_quiet_unpublished_tail_stays_pending_then_settles_when_complete():
    """Regression: incomplete tail publication cannot finalize QUIET_NO_STORM; stays PENDING until published."""
    partial_unpublished_tail = json.dumps([
        {"time_tag": "2026-12-06T00:00:00", "Kp": 2.33},
        {"time_tag": "2026-12-06T03:00:00", "Kp": 2.67},
        # 2026-12-06T06:00:00 not yet published by NOAA (feed_max < 06:00:00)
    ])
    _, _, oracle, vault, state, set_caller, set_time = load_solar_env(
        kp_resp=(200, partial_unpublished_tail),
        chain_datetime="2026-12-05T22:00:00Z",
    )
    set_caller(LP1, 2 * 10**18)
    s1 = vault.deposit_liquidity()

    w1 = oracle.register_storm_window("G4 Quiet Window", "2026-12-06T00:00:00", "2026-12-06T06:00:00", 750)
    prem = vault.quote_premium_wei(10**18, 750)
    set_caller(HEDGER, prem)
    c1 = vault.buy_cover(w1, 10**18)

    # Advance past end_utc while NOAA feed is still missing the final 06:00 slot
    set_time("2026-12-06T06:05:00Z")
    status = oracle.seal_storm_window(w1)
    assert status == "PENDING"
    win = oracle.get_window(w1)
    assert win["status"] == "PENDING"
    assert win["expected_sample_count"] == 3
    assert win["covered_sample_count"] == 2
    assert "publication_incomplete_2_of_3_slots" in win["reason"]

    # Vault must refuse to settle while oracle window remains PENDING
    with raises(ValueError):
        vault.settle_cover(c1)

    # Once NOAA publishes the final 06:00 quiet slot, sealing succeeds and settles QUIET_NO_STORM
    state["kp_resp"] = (200, COMPLETE_QUIET_KP)
    set_time("2026-12-06T06:30:00Z")
    assert oracle.seal_storm_window(w1) == "QUIET_NO_STORM"
    assert vault.settle_cover(c1) == "EXPIRED_NO_STORM"
    assert vault.get_pool_metrics()["share_price_e6"] > 1_000_000

    set_caller(LP1)
    payout = vault.redeem_shares(s1)
    assert payout == 2 * 10**18 + prem
    assert vault.withdraw() == payout
    assert vault.get_accounting_invariant()["invariant_balanced"] is True


def test_partial_quiet_interior_gap_returns_unavailable_never_quiet():
    """Regression: missing interior synoptic slot after publication must return NOAA_UNAVAILABLE, never QUIET_NO_STORM."""
    interior_gap_kp = json.dumps([
        {"time_tag": "2026-12-06T00:00:00", "Kp": 1.67},
        # 2026-12-06T03:00:00 missing even though 06:00 and 09:00 are published!
        {"time_tag": "2026-12-06T06:00:00", "Kp": 2.00},
        {"time_tag": "2026-12-06T09:00:00", "Kp": 1.33},
    ])
    _, _, oracle, vault, _, set_caller, set_time = load_solar_env(
        kp_resp=(200, interior_gap_kp),
        chain_datetime="2026-12-05T20:00:00Z",
    )
    set_caller(LP1, 2 * 10**18)
    vault.deposit_liquidity()

    w1 = oracle.register_storm_window("G3 Interior Gap", "2026-12-06T00:00:00", "2026-12-06T06:00:00", 700)
    prem = vault.quote_premium_wei(10**18, 700)
    set_caller(HEDGER, prem)
    c1 = vault.buy_cover(w1, 10**18)

    set_time("2026-12-06T10:00:00Z")
    assert oracle.seal_storm_window(w1) == "NOAA_UNAVAILABLE"
    win = oracle.get_window(w1)
    assert win["status"] == "NOAA_UNAVAILABLE"
    assert "incomplete_window_coverage_2_of_3_slots" in win["reason"]

    assert vault.settle_cover(c1) == "VOIDED_NO_FAULT"
    assert vault.get_withdrawable(HEDGER) == prem
    assert vault.get_accounting_invariant()["invariant_balanced"] is True


def test_malformed_quiet_rows_cannot_finalize_quiet_no_storm():
    """Regression: malformed/corrupted rows alongside surviving quiet samples must return NOAA_UNAVAILABLE."""
    malformed_quiet_kp = json.dumps([
        {"time_tag": "2026-12-06T00:00:00", "Kp": 2.00},
        {"time_tag": "2026-12-06T03:00:00", "Kp": "CORRUPT_VALUE"},
        {"time_tag": "2026-12-06T06:00:00", "Kp": 1.67},
    ])
    _, _, oracle, vault, _, set_caller, set_time = load_solar_env(
        kp_resp=(200, malformed_quiet_kp),
        chain_datetime="2026-12-05T20:00:00Z",
    )
    set_caller(LP1, 2 * 10**18)
    vault.deposit_liquidity()

    w1 = oracle.register_storm_window("Malformed Quiet Feed", "2026-12-06T00:00:00", "2026-12-06T06:00:00", 700)
    prem = vault.quote_premium_wei(5 * 10**17, 700)
    set_caller(HEDGER, prem)
    c1 = vault.buy_cover(w1, 5 * 10**17)

    set_time("2026-12-06T08:00:00Z")
    assert oracle.seal_storm_window(w1) == "NOAA_UNAVAILABLE"
    win = oracle.get_window(w1)
    assert win["status"] == "NOAA_UNAVAILABLE"
    assert win["malformed_row_count"] == 1
    assert "malformed_kp_rows_1" in win["reason"]

    assert vault.settle_cover(c1) == "VOIDED_NO_FAULT"
    assert vault.get_withdrawable(HEDGER) == prem
    assert vault.get_accounting_invariant()["invariant_balanced"] is True


def test_complete_quiet_window_lp_yield_and_solvency_lock():
    """Complete pre-purchased quiet window settles QUIET_NO_STORM -> EXPIRED_NO_STORM and accrues LP yield."""
    _, _, oracle, vault, _, set_caller, set_time = load_solar_env(
        kp_resp=(200, COMPLETE_QUIET_KP),
        chain_datetime="2026-12-05T22:00:00Z",
    )

    set_caller(LP1, 2 * 10**18)
    s1 = vault.deposit_liquidity()
    assert s1 == 2 * 10**18

    w1 = oracle.register_storm_window("G4 Severe Storm Hedge", "2026-12-06T00:00:00", "2026-12-06T06:00:00", 750)
    prem = vault.quote_premium_wei(10**18, 750)
    assert prem > 0

    set_caller(HEDGER, prem)
    c1 = vault.buy_cover(w1, 10**18)

    # LP cannot withdraw more than free liquidity (2.0 - 1.0 = 1.0 GEN) while cover is ACTIVE
    set_caller(LP1)
    with raises(ValueError):
        vault.redeem_shares(15 * 10**17)

    # Advance past end_utc and seal complete quiet window
    set_time("2026-12-06T07:00:00Z")
    assert oracle.seal_storm_window(w1) == "QUIET_NO_STORM"
    assert vault.settle_cover(c1) == "EXPIRED_NO_STORM"
    metrics = vault.get_pool_metrics()
    assert metrics["share_price_e6"] > 1_000_000
    assert metrics["total_reserved_cover_wei"] == 0

    set_caller(LP1)
    payout = vault.redeem_shares(s1)
    assert payout == 2 * 10**18 + prem
    assert vault.withdraw() == payout
    with raises(ValueError):
        vault.withdraw()
    inv = vault.get_accounting_invariant()
    assert inv["invariant_balanced"] is True
    assert inv["total_locked_wei"] == 0 and inv["total_withdrawable_wei"] == 0


def test_complete_storm_window_pays_hedger_and_early_seal_rejected():
    """Complete pre-purchased storm window rejects early seal, then settles STORM_TRIGGERED -> PAID_OUT."""
    _, _, oracle, vault, _, set_caller, set_time = load_solar_env(
        kp_resp=(200, COMPLETE_STORM_KP),
        chain_datetime="2026-12-05T22:00:00Z",
    )

    set_caller(LP1, 2 * 10**18)
    vault.deposit_liquidity()

    w1 = oracle.register_storm_window("G2 Storm", "2026-12-06T00:00:00", "2026-12-06T06:00:00", 600)
    prem = vault.quote_premium_wei(10**18, 600)
    set_caller(HEDGER, prem)
    c1 = vault.buy_cover(w1, 10**18)

    # Advance into ongoing window -> early seal rejected
    set_time("2026-12-06T03:00:00Z")
    with raises(ValueError):
        oracle.seal_storm_window(w1)

    # Advance past end_utc -> complete 3/3 slots with peak Kp 6.67 >= 6.00 -> STORM_TRIGGERED
    set_time("2026-12-06T06:00:01Z")
    assert oracle.seal_storm_window(w1) == "STORM_TRIGGERED"
    assert vault.settle_cover(c1) == "PAID_OUT"
    assert vault.get_withdrawable(HEDGER) == 10**18
    assert vault.get_pool_metrics()["total_lp_capital_wei"] == 10**18 + prem
    assert vault.get_accounting_invariant()["invariant_balanced"] is True


def test_malformed_http200_and_aged_out_window_refund_premium():
    """Malformed non-JSON HTTP-200 and aged-out 7-day buffer window both execute safe no-fault refund."""
    # Case A: Malformed HTML payload
    _, _, oracle, vault, _, set_caller, set_time = load_solar_env(
        kp_resp=(200, "<html>err</html>"),
        chain_datetime="2026-12-05T20:00:00Z",
    )
    set_caller(LP1, 2 * 10**18)
    vault.deposit_liquidity()
    w1 = oracle.register_storm_window("Bad Payload", "2026-12-06T00:00:00", "2026-12-06T06:00:00", 500)
    prem = vault.quote_premium_wei(5 * 10**17, 500)
    set_caller(HEDGER, prem)
    c1 = vault.buy_cover(w1, 5 * 10**17)

    set_time("2026-12-06T07:00:00Z")
    assert oracle.seal_storm_window(w1) == "NOAA_UNAVAILABLE"
    assert vault.settle_cover(c1) == "VOIDED_NO_FAULT"
    assert vault.get_withdrawable(HEDGER) == prem
    assert vault.get_accounting_invariant()["invariant_balanced"] is True

    # Case B: Aged-out window older than NOAA 7-day rolling feed -> WINDOW_OUT_OF_RANGE
    newer_feed = json.dumps([
        {"time_tag": "2026-12-10T00:00:00", "Kp": 2.00},
        {"time_tag": "2026-12-10T03:00:00", "Kp": 2.33},
    ])
    _, _, oracle2, vault2, _, set_caller2, set_time2 = load_solar_env(
        kp_resp=(200, newer_feed),
        chain_datetime="2026-12-01T20:00:00Z",
    )
    set_caller2(LP1, 2 * 10**18)
    vault2.deposit_liquidity()
    w2 = oracle2.register_storm_window("Aged Out", "2026-12-02T00:00:00", "2026-12-02T06:00:00", 500)
    prem2 = vault2.quote_premium_wei(5 * 10**17, 500)
    set_caller2(HEDGER, prem2)
    c2 = vault2.buy_cover(w2, 5 * 10**17)

    set_time2("2026-12-10T06:00:00Z")
    assert oracle2.seal_storm_window(w2) == "WINDOW_OUT_OF_RANGE"
    assert vault2.settle_cover(c2) == "VOIDED_NO_FAULT"
    assert vault2.get_withdrawable(HEDGER) == prem2
    assert vault2.get_accounting_invariant()["invariant_balanced"] is True


if __name__ == "__main__":
    passed = 0
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            fn()
            print(f"PASS {name}")
            passed += 1
    print(f"\nAll {passed} SolarGridHedge tests passed.")
