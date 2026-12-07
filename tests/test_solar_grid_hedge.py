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


def load_solar_env(
    kp_resp=(200, '[{"time_tag":"2026-12-06T00:00:00","Kp":2.33},{"time_tag":"2026-12-06T03:00:00","Kp":6.67}]'),
    flare_resp=(200, '[{"max_class":"M3.2","current_class":"C1.4"}]'),
    chain_datetime="2026-12-07T02:00:00Z",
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


def test_lp_share_accrual_on_quiet_window_and_solvency_lock():
    _, _, oracle, vault, state, set_caller, _ = load_solar_env(chain_datetime="2026-12-07T02:00:00Z")

    # LP deposits 2.0 GEN -> 2.0e18 shares at 1.000000 share price
    set_caller(LP1, 2 * 10**18)
    s1 = vault.deposit_liquidity()
    assert s1 == 2 * 10**18

    # Quiet window: strike Kp 7.50 (peak in mock is 6.67 -> QUIET_NO_STORM)
    w1 = oracle.register_storm_window("G4 Severe Storm Hedge", "2026-12-06T00:00:00", "2026-12-06T06:00:00", 750)
    prem = vault.quote_premium_wei(10**18, 750)
    assert prem > 0

    set_caller(HEDGER, prem)
    c1 = vault.buy_cover(w1, 10**18)

    # LP cannot withdraw more than free liquidity (2.0 - 1.0 = 1.0 GEN) while cover is ACTIVE
    set_caller(LP1)
    with raises(ValueError):
        vault.redeem_shares(15 * 10**17)

    # Seal window -> QUIET_NO_STORM -> premium accrues to LP share price (> 1.000000!)
    assert oracle.seal_storm_window(w1) == "QUIET_NO_STORM"
    assert vault.settle_cover(c1) == "EXPIRED_NO_STORM"
    metrics = vault.get_pool_metrics()
    assert metrics["share_price_e6"] > 1_000_000
    assert metrics["total_reserved_cover_wei"] == 0

    # LP redeems all shares -> gets 2.0 GEN + full premium!
    set_caller(LP1)
    payout = vault.redeem_shares(s1)
    assert payout == 2 * 10**18 + prem
    assert vault.withdraw() == payout
    with raises(ValueError):
        vault.withdraw()
    inv = vault.get_accounting_invariant()
    assert inv["invariant_balanced"] is True
    assert inv["total_locked_wei"] == 0 and inv["total_withdrawable_wei"] == 0


def test_storm_trigger_pays_hedger_and_early_seal_rejected_by_chain_time():
    _, _, oracle, vault, _, set_caller, set_time = load_solar_env(chain_datetime="2026-12-06T03:00:00Z")

    set_caller(LP1, 2 * 10**18)
    vault.deposit_liquidity()

    # Window ending at 06:00:00Z -> early seal at 03:00:00Z rejected
    w1 = oracle.register_storm_window("G2 Storm", "2026-12-06T00:00:00", "2026-12-06T06:00:00", 600)
    prem = vault.quote_premium_wei(10**18, 600)
    set_caller(HEDGER, prem)
    c1 = vault.buy_cover(w1, 10**18)

    with raises(ValueError):
        oracle.seal_storm_window(w1)

    # Advance past end_utc -> peak Kp 6.67 >= 6.00 -> STORM_TRIGGERED -> hedger paid 1.0 GEN
    set_time("2026-12-06T06:00:01Z")
    assert oracle.seal_storm_window(w1) == "STORM_TRIGGERED"
    assert vault.settle_cover(c1) == "PAID_OUT"
    assert vault.get_withdrawable(HEDGER) == 10**18
    assert vault.get_pool_metrics()["total_lp_capital_wei"] == 10**18 + prem
    assert vault.get_accounting_invariant()["invariant_balanced"] is True


def test_malformed_noaa_payload_and_out_of_range_window_refund_premium():
    # Malformed HTTP-200 -> NOAA_UNAVAILABLE -> full premium refund
    _, _, oracle, vault, _, set_caller, _ = load_solar_env(kp_resp=(200, "<html>err</html>"))
    set_caller(LP1, 2 * 10**18)
    vault.deposit_liquidity()
    w1 = oracle.register_storm_window("Bad Payload", "2026-12-06T00:00:00", "2026-12-06T06:00:00", 500)
    prem = vault.quote_premium_wei(5 * 10**17, 500)
    set_caller(HEDGER, prem)
    c1 = vault.buy_cover(w1, 5 * 10**17)

    assert oracle.seal_storm_window(w1) == "NOAA_UNAVAILABLE"
    assert vault.settle_cover(c1) == "VOIDED_NO_FAULT"
    assert vault.get_withdrawable(HEDGER) == prem
    assert vault.get_pool_metrics()["total_reserved_cover_wei"] == 0
    assert vault.get_accounting_invariant()["invariant_balanced"] is True


if __name__ == "__main__":
    passed = 0
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            fn()
            print(f"PASS {name}")
            passed += 1
    print(f"\nAll {passed} SolarGridHedge tests passed.")