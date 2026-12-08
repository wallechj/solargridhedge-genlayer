# SolarGridHedge — NOAA Space Weather Parametric LP Vault on GenLayer

**SolarGridHedge** is a dual-contract GenLayer DeFi/parametric hedging application (`SpaceWeatherOracle` + `SolarGridVault`) with a real-time Next.js frontend. It combines an **ERC-4626-style shared native `GEN` LP reserve pool**, **dynamic utilization-adjusted cover pricing**, **trusted chain-time lifecycle enforcement**, and **live NOAA SWPC Planetary K-Index & GOES X-Ray Flare oracle consensus with synoptic interval coverage & publication-completeness verification** under `gl.eq_principle.strict_eq`.

## Two-Contract Architecture

1. **`contracts/space_weather_oracle.py` (`SpaceWeatherOracle`)**:
   - Registers UTC storm windows (`SWW-0001`, ...) spanning at least one 3-hour UTC NOAA Kp synoptic slot (`00:00/03:00/.../21:00`) with integer-scaled geomagnetic `kp_strike_e2` (`100..900` = `Kp 1.00..9.00`).
   - **Trusted Chain-Time Guard**: Strictly enforces `gl.message_raw["datetime"] > end_epoch` before sealing any storm window.
   - **Defined Coverage & Publication-Completeness Verification**:
     - Parses NOAA SWPC Planetary K-Index (`services.swpc.noaa.gov/products/noaa-planetary-k-index.json`) with strict row-level validation (never silently dropping malformed rows) and computes exact coverage against every expected 3-hour synoptic slot in `[start_epoch, end_epoch]`.
     - **Unpublished tail slots** (`feed_max_epoch < last_expected_slot`): leaves the window `PENDING` so callers can retry once NOAA finishes publishing the full interval (never prematurely finalizes `QUIET_NO_STORM`).
     - **Malformed rows or missing interior/published slots**: finalizes explicitly as `NOAA_UNAVAILABLE` (triggering full no-fault premium refund; surviving quiet rows can never finalize `QUIET_NO_STORM`).
     - **Aged-out window** older than NOAA's 7-day rolling buffer: finalizes as `WINDOW_OUT_OF_RANGE`.
     - **100% synoptic slot coverage, zero malformed rows, and publication complete**: finalizes `STORM_TRIGGERED` (`peak_kp_e2 >= kp_strike_e2`) or `QUIET_NO_STORM` (`peak_kp_e2 < kp_strike_e2`).
2. **`contracts/solar_grid_vault.py` (`SolarGridVault`)**:
   - **Trusted Chain-Time Purchase Lifecycle (`buy_cover`)**: Enforces `gl.message_raw["datetime"] < start_epoch` so parametric covers can **only** be purchased strictly before the observation window begins—rejecting past, start-boundary, and ongoing windows.
   - **Shared LP Share Accounting**: LPs deposit native `GEN` (`deposit_liquidity`) to mint proportional shares and burn shares (`redeem_shares`) strictly up to `free_liquidity_wei = total_lp_capital_wei - total_reserved_cover_wei`.
   - **Dynamic Utilization Pricing (`quote_premium_wei`)**: Prices storm covers from strike severity + linear pool utilization slope (`+1000 bps` at 100% utilization).
   - **Deterministic Settlement (`settle_cover`)**:
     - `STORM_TRIGGERED` -> pays 100% `cover_wei` to hedger via pull-payment while premium accrues to LP capital.
     - `QUIET_NO_STORM` -> releases reserved collateral and accrues 100% of premium into `total_lp_capital_wei`, increasing LP share price for all LPs.
     - `NOAA_UNAVAILABLE` / `WINDOW_OUT_OF_RANGE` -> safe no-fault unwind refunding 100% of premium to hedger.
     - `PENDING` -> reverts so unsettled or publication-incomplete windows cannot settle prematurely.
   - Pull-payment withdrawals via `@gl.evm.contract_interface class _Wallet` (`emit_transfer`) and `get_accounting_invariant()`.

## Live Deployment (GenLayer StudioNet · Chain ID 61999)

- **Live Web App (Vercel)**: https://solargridhedge-genlayer.vercel.app/
- **SpaceWeatherOracle**: `0x5492eDAcEBD69E616f7A0c2993dbf04020929A11` ([Explorer](https://explorer-studio.genlayer.com/address/0x5492eDAcEBD69E616f7A0c2993dbf04020929A11))
- **SolarGridVault**: `0xd698672327c7c21afF246e535B1a0D62a342902B` ([Explorer](https://explorer-studio.genlayer.com/address/0xd698672327c7c21afF246e535B1a0D62a342902B))

### Verified Live StudioNet Runs (15/15 `MAJORITY_AGREE`)
- **Contract Deployments & LP Pool**: Deployed `SpaceWeatherOracle` (`0x136e61c2...`) and `SolarGridVault` (`0x7931faa5...`); LP deposited `3.0000 GEN` (`0xe33436b2...`).
- **Past Window Purchase Rejection & Full-Coverage NOAA Sealing (`SWW-0001`, `2026-12-06T18:00:00` -> `2026-12-07T12:00:00`)**: `buy_cover` on past window strictly rejected via chain time (`0x255770ca...`, `ERROR`); live NOAA sealing verified `7/7` 3-hour synoptic slots with `0` malformed rows (`0xdbe73429...`, `QUIET_NO_STORM`).
- **Ongoing Window Guards (`SWW-0002`, `2026-12-08T00:00:00` -> `2026-12-08T12:00:00`)**: Both `buy_cover` (`0xaedecf42...`, `ERROR`) and premature `seal_storm_window` (`0x0c7449c1...`, `ERROR`) strictly rejected via trusted chain time.
- **Pre-Start Future Cover Lifecycle (`SWW-0003`, future `2099` window)**: Pre-start `buy_cover` (`COV-0001`, `1.0000 GEN` cover, `0x5bc8d67d...`) succeeded; LP solvency guard blocked over-redemption (`0xe61ae934...`, `ERROR`); premature `settle_cover` while `PENDING` reverted (`0x2d1ae573...`, `ERROR`); LP redeemed `1.0000 GEN` of free liquidity and withdrew (`0x58ed8bd0...`, `0xfbacf72b...`).
- **Final Invariant**: `invariant_balanced: true` (`3.0833 GEN` deposited = `1.0000 GEN` withdrawn + `2.0833 GEN` locked).

## Local Regression Tests & Frontend

```bash
python3 tests/test_solar_grid_hedge.py   # 7/7 regression tests passing
npm install && npm run build
```

## License
MIT
