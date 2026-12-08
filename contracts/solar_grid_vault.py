# { "Depends": "py-genlayer:1jb45aa8ynh2a9c9xn3b7qqh8sm5q93hwfp7jqmwsfhh8jpz09h6" }

from genlayer import *
from datetime import datetime, timezone
import hashlib
import json
import typing


@gl.evm.contract_interface
class _Wallet:
    class View:
        pass

    class Write:
        pass


def canonical_json(data: typing.Any) -> str:
    return json.dumps(data, sort_keys=True, separators=(",", ":"), ensure_ascii=True)


def sha256_hex(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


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


def compute_dynamic_premium_bps(kp_strike_e2: int, reserved_wei: int, total_capital_wei: int) -> int:
    """
    Pure integer dynamic utilization-adjusted premium pricing (in basis points of cover):
    - Lower Kp strike (more likely storm) -> higher base rate:
        kp < 400 -> 1200 bps (12%)
        400 <= kp < 500 -> 800 bps (8%)
        500 <= kp < 700 -> 500 bps (5%)
        kp >= 700 -> 250 bps (2.5%)
    - Plus linear utilization premium: up to +1000 bps (+10%) at 100% pool utilization.
    """
    if kp_strike_e2 < 400:
        base_bps = 1200
    elif kp_strike_e2 < 500:
        base_bps = 800
    elif kp_strike_e2 < 700:
        base_bps = 500
    else:
        base_bps = 250

    util_bps = (reserved_wei * 1000) // total_capital_wei if total_capital_wei > 0 else 0
    return base_bps + util_bps


class SolarGridVault(gl.Contract):
    """
    ERC-4626-Style Shared LP Reserve Pool & Dynamic Utilization-Priced Space Weather Hedge Vault.

    - Liquidity Providers deposit native GEN into a shared reserve pool (deposit_liquidity) and
      receive proportional LP shares; LPs burn shares via redeem_shares() against free (unreserved)
      liquidity so active cover solvency is always 100% collateralized.
    - Satellite/GNSS/grid operators buy parametric geomagnetic storm covers (buy_cover) priced by
      a dynamic utilization curve (quote_premium_wei), strictly BEFORE the observation window begins
      using trusted chain time (gl.message_raw['datetime'] < start_epoch) so past and ongoing
      windows cannot be retroactively insured.
    - settle_cover() reads SpaceWeatherOracle synchronously:
        * STORM_TRIGGERED -> pays 100% cover_wei to hedger via pull-payment; premium accrues to LP
          capital while cover_wei is deducted from LP capital (net LP capital += premium - cover).
        * QUIET_NO_STORM -> releases reserved collateral and accrues 100% of premium_wei into
          total_lp_capital_wei, raising share value for all LPs.
        * NOAA_UNAVAILABLE / WINDOW_OUT_OF_RANGE -> safe no-fault unwind refunding 100% of
          premium_wei to hedger and releasing reserved collateral.
    - Strict pull-payment ledger via _Wallet.emit_transfer with exact wei conservation invariant.
    """

    owner: Address
    oracle: Address
    cover_counter: u256
    total_lp_capital_wei: u256
    total_shares: u256
    total_reserved_cover_wei: u256
    total_active_premiums_wei: u256
    total_deposited_wei: u256
    total_withdrawn_wei: u256
    total_withdrawable_wei: u256
    lp_shares: TreeMap[Address, u256]
    covers: TreeMap[str, str]
    cover_ids: DynArray[str]
    withdrawable: TreeMap[Address, u256]

    def __init__(self, oracle_address: str):
        self.owner = gl.message.sender_address
        self.oracle = Address(oracle_address)
        self.cover_counter = u256(0)
        self.total_lp_capital_wei = u256(0)
        self.total_shares = u256(0)
        self.total_reserved_cover_wei = u256(0)
        self.total_active_premiums_wei = u256(0)
        self.total_deposited_wei = u256(0)
        self.total_withdrawn_wei = u256(0)
        self.total_withdrawable_wei = u256(0)

    def _read_window(self, window_id: str) -> dict:
        raw = gl.get_contract_at(self.oracle).view().get_window_json(window_id)
        if not raw:
            raise ValueError(f"SpaceWeatherOracle window not found: {window_id}")
        return json.loads(raw)

    def _credit(self, recipient: Address, amount_wei: int) -> None:
        if amount_wei <= 0:
            return
        prev = int(self.withdrawable.get(recipient, u256(0)))
        self.withdrawable[recipient] = u256(prev + amount_wei)
        self.total_withdrawable_wei = u256(int(self.total_withdrawable_wei) + amount_wei)

    @gl.public.write.payable
    def deposit_liquidity(self) -> int:
        """LP deposits native GEN into the shared reserve pool and receives proportional LP shares."""
        amount_wei = int(gl.message.value)
        if amount_wei <= 0:
            raise ValueError("Must deposit strictly positive GEN liquidity")

        cap = int(self.total_lp_capital_wei)
        shares = int(self.total_shares)
        if shares == 0 or cap == 0:
            minted = amount_wei
        else:
            minted = (amount_wei * shares) // cap
            if minted <= 0:
                raise ValueError("Deposit too small to mint shares")

        caller = gl.message.sender_address
        prev_s = int(self.lp_shares.get(caller, u256(0)))
        self.lp_shares[caller] = u256(prev_s + minted)
        self.total_shares = u256(shares + minted)
        self.total_lp_capital_wei = u256(cap + amount_wei)
        self.total_deposited_wei = u256(int(self.total_deposited_wei) + amount_wei)
        return minted

    @gl.public.write
    def redeem_shares(self, shares_to_burn: int) -> int:
        """LP burns shares to credit pro-rata native GEN from free (unreserved) pool liquidity."""
        if shares_to_burn <= 0:
            raise ValueError("shares_to_burn must be strictly positive")
        caller = gl.message.sender_address
        held = int(self.lp_shares.get(caller, u256(0)))
        if shares_to_burn > held:
            raise ValueError(f"Insufficient LP shares: held={held}, requested={shares_to_burn}")

        cap = int(self.total_lp_capital_wei)
        tot_s = int(self.total_shares)
        reserved = int(self.total_reserved_cover_wei)
        free_liq = cap - reserved

        payout_wei = (shares_to_burn * cap) // tot_s
        if payout_wei <= 0:
            raise ValueError("Redemption amount rounds to zero")
        if payout_wei > free_liq:
            raise ValueError(
                f"Insufficient free liquidity for redemption (need={payout_wei}, free={free_liq}, reserved={reserved})"
            )

        self.lp_shares[caller] = u256(held - shares_to_burn)
        self.total_shares = u256(tot_s - shares_to_burn)
        self.total_lp_capital_wei = u256(cap - payout_wei)
        self._credit(caller, payout_wei)
        return payout_wei

    @gl.public.view
    def quote_premium_wei(self, cover_wei: int, kp_strike_e2: int) -> int:
        cap = int(self.total_lp_capital_wei)
        reserved = int(self.total_reserved_cover_wei)
        bps = compute_dynamic_premium_bps(kp_strike_e2, reserved + cover_wei, max(cap, 1))
        return max(1, (cover_wei * bps) // 10_000)

    @gl.public.write.payable
    def buy_cover(self, window_id: str, cover_wei: int) -> str:
        """
        Hedger buys parametric geomagnetic storm cover backed 100% by free LP reserve liquidity.
        Strictly requires trusted chain time to be strictly before the window's start_utc so past
        and ongoing observation windows cannot be purchased retroactively.
        """
        if cover_wei <= 0:
            raise ValueError("cover_wei must be strictly positive")
        win = self._read_window(window_id)
        if win.get("status") != "PENDING":
            raise ValueError(f"Window {window_id} is already sealed ({win.get('status')})")

        chain_dt = str(gl.message_raw["datetime"])
        now_epoch = parse_chain_datetime_epoch(chain_dt)
        start_epoch = int(win["start_epoch"])
        if now_epoch >= start_epoch:
            raise ValueError(
                f"Cannot buy cover for window {window_id} once observation window has begun "
                f"(chain_epoch={now_epoch}, start_epoch={start_epoch}, start_utc={win.get('start_utc')})"
            )

        cap = int(self.total_lp_capital_wei)
        reserved = int(self.total_reserved_cover_wei)
        free_liq = cap - reserved
        if cover_wei > free_liq:
            raise ValueError(f"Requested cover {cover_wei} exceeds free LP liquidity {free_liq}")

        strike = int(win["kp_strike_e2"])
        req_prem = self.quote_premium_wei(cover_wei, strike)
        sent_prem = int(gl.message.value)
        if sent_prem < req_prem:
            raise ValueError(f"Attached premium {sent_prem} below dynamic quote {req_prem}")

        self.cover_counter = u256(int(self.cover_counter) + 1)
        cid = f"COV-{int(self.cover_counter):04d}"

        cover = {
            "cover_id": cid,
            "window_id": window_id,
            "label": win["label"],
            "kp_strike_e2": strike,
            "hedger": str(gl.message.sender_address),
            "cover_wei": int(cover_wei),
            "premium_wei": sent_prem,
            "purchased_at_utc": chain_dt,
            "status": "ACTIVE",
            "hedger_payout_wei": 0,
            "oracle_status": "",
            "settlement_digest": "",
        }
        self.covers[cid] = canonical_json(cover)
        self.cover_ids.append(cid)

        self.total_reserved_cover_wei = u256(reserved + cover_wei)
        self.total_active_premiums_wei = u256(int(self.total_active_premiums_wei) + sent_prem)
        self.total_deposited_wei = u256(int(self.total_deposited_wei) + sent_prem)
        return cid

    @gl.public.write
    def settle_cover(self, cover_id: str) -> str:
        """Settle an ACTIVE storm cover from the finalized SpaceWeatherOracle reading."""
        raw = self.covers.get(cover_id, "")
        if not raw:
            raise ValueError(f"Cover not found: {cover_id}")
        cover = json.loads(raw)
        if cover["status"] != "ACTIVE":
            raise ValueError(f"Cover {cover_id} already settled ({cover['status']})")

        win = self._read_window(cover["window_id"])
        w_status = win.get("status", "PENDING")
        if w_status == "PENDING":
            raise ValueError(f"SpaceWeatherOracle window {cover['window_id']} is still PENDING")

        cov_wei = int(cover["cover_wei"])
        prem_wei = int(cover["premium_wei"])
        cap = int(self.total_lp_capital_wei)

        # Release reservation & active premium hold
        self.total_reserved_cover_wei = u256(int(self.total_reserved_cover_wei) - cov_wei)
        self.total_active_premiums_wei = u256(int(self.total_active_premiums_wei) - prem_wei)

        if w_status == "STORM_TRIGGERED":
            # Pay full cover to hedger; LP capital absorbs cover loss while keeping earned premium
            self.total_lp_capital_wei = u256(cap + prem_wei - cov_wei)
            self._credit(Address(cover["hedger"]), cov_wei)
            new_status = "PAID_OUT"
            hedger_pay = cov_wei
        elif w_status == "QUIET_NO_STORM":
            # Premium accrues directly to LP share pool value
            self.total_lp_capital_wei = u256(cap + prem_wei)
            new_status = "EXPIRED_NO_STORM"
            hedger_pay = 0
        else:
            # NOAA_UNAVAILABLE / WINDOW_OUT_OF_RANGE -> full no-fault premium refund to hedger
            self._credit(Address(cover["hedger"]), prem_wei)
            new_status = "VOIDED_NO_FAULT"
            hedger_pay = prem_wei

        cover["status"] = new_status
        cover["oracle_status"] = w_status
        cover["peak_kp_e2"] = int(win.get("peak_kp_e2", 0))
        cover["oracle_digest"] = win.get("reading_digest", "")
        cover["hedger_payout_wei"] = hedger_pay
        cover["settlement_digest"] = sha256_hex(canonical_json(cover))
        self.covers[cover_id] = canonical_json(cover)
        return new_status

    @gl.public.write
    def withdraw(self) -> int:
        caller = gl.message.sender_address
        amount_wei = int(self.withdrawable.get(caller, u256(0)))
        if amount_wei <= 0:
            raise ValueError("No withdrawable balance")
        self.withdrawable[caller] = u256(0)
        self.total_withdrawable_wei = u256(int(self.total_withdrawable_wei) - amount_wei)
        self.total_withdrawn_wei = u256(int(self.total_withdrawn_wei) + amount_wei)
        _Wallet(caller).emit_transfer(value=u256(amount_wei))
        return amount_wei

    @gl.public.view
    def get_cover(self, cover_id: str) -> typing.Any:
        raw = self.covers.get(cover_id, "")
        return json.loads(raw) if raw else {}

    @gl.public.view
    def list_covers(self) -> typing.Any:
        out = []
        for cid in self.cover_ids:
            raw = self.covers.get(cid, "")
            if raw:
                out.append(json.loads(raw))
        return out

    @gl.public.view
    def get_lp_shares(self, account: str) -> int:
        return int(self.lp_shares.get(Address(account), u256(0)))

    @gl.public.view
    def get_withdrawable(self, account: str) -> int:
        return int(self.withdrawable.get(Address(account), u256(0)))

    @gl.public.view
    def get_pool_metrics(self) -> typing.Any:
        cap = int(self.total_lp_capital_wei)
        shares = int(self.total_shares)
        reserved = int(self.total_reserved_cover_wei)
        share_price_e6 = (cap * 1_000_000) // shares if shares > 0 else 1_000_000
        util_bps = (reserved * 10_000) // cap if cap > 0 else 0
        return {
            "total_lp_capital_wei": cap,
            "total_shares": shares,
            "total_reserved_cover_wei": reserved,
            "free_liquidity_wei": cap - reserved,
            "share_price_e6": share_price_e6,
            "utilization_bps": util_bps,
        }

    @gl.public.view
    def get_accounting_invariant(self) -> typing.Any:
        deposited = int(self.total_deposited_wei)
        withdrawn = int(self.total_withdrawn_wei)
        locked = int(self.total_lp_capital_wei) + int(self.total_active_premiums_wei)
        pending = int(self.total_withdrawable_wei)
        return {
            "oracle": str(self.oracle),
            "cover_count": int(self.cover_counter),
            "total_deposited_wei": deposited,
            "total_withdrawn_wei": withdrawn,
            "total_locked_wei": locked,
            "total_withdrawable_wei": pending,
            "invariant_balanced": (deposited - withdrawn) == (locked + pending),
        }
