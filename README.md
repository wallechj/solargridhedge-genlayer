# SolarGridHedge — NOAA Space Weather Parametric LP Vault on GenLayer

**SolarGridHedge** is a dual-contract GenLayer DeFi/parametric hedging application (`SpaceWeatherOracle` + `SolarGridVault`) with a real-time Next.js frontend. It combines an **ERC-4626-style shared native `GEN` LP reserve pool**, **dynamic utilization-adjusted cover pricing**, and **live NOAA SWPC Planetary K-Index & GOES X-Ray Flare oracle consensus** under `gl.eq_principle.strict_eq`.

## Two-Contract Architecture

1. **`contracts/space_weather_oracle.py` (`SpaceWeatherOracle`)**:
   - Registers UTC storm windows (`SWW-0001`, ...) with integer-scaled geomagnetic `kp_strike_e2` (`100..900` = `Kp 1.00..9.00`).
   - **Trusted Chain-Time Guard**: Strictly enforces `gl.message_raw["datetime"] > end_epoch` before sealing any storm window.
   - Independent validators fetch **both** NOAA SWPC Planetary K-Index (`services.swpc.noaa.gov/products/noaa-planetary-k-index.json`) and GOES X-Ray Flare telemetry (`xray-flares-latest.json`) under `gl.eq_principle.strict_eq`, sealing `STORM_TRIGGERED`, `QUIET_NO_STORM`, `WINDOW_OUT_OF_RANGE`, or `NOAA_UNAVAILABLE`.
2. **`contracts/solar_grid_vault.py` (`SolarGridVault`)**:
   - **Shared LP Share Accounting**: LPs deposit native `GEN` (`deposit_liquidity`) to mint proportional shares and burn shares (`redeem_shares`) strictly up to `free_liquidity_wei = total_lp_capital_wei - total_reserved_cover_wei` (preventing LP bank-runs from impairing active cover solvency).
   - **Dynamic Utilization Pricing (`quote_premium_wei`)**: Prices storm covers from strike severity + linear pool utilization slope (`+1000 bps` at 100% utilization).
   - **Deterministic Settlement (`settle_cover`)**:
     - `STORM_TRIGGERED` -> pays 100% `cover_wei` to hedger via pull-payment while premium accrues to LP capital.
     - `QUIET_NO_STORM` -> releases reserved collateral and accrues 100% of premium into `total_lp_capital_wei`, increasing LP share price for all LPs.
     - `NOAA_UNAVAILABLE` / `WINDOW_OUT_OF_RANGE` -> safe no-fault unwind refunding 100% of premium to hedger.
   - Pull-payment withdrawals via `@gl.evm.contract_interface class _Wallet` (`emit_transfer`) and `get_accounting_invariant()`.

## Live Deployment (GenLayer StudioNet · Chain ID 61999)

- **Live Web App (Vercel)**: https://solargridhedge-genlayer.vercel.app/
- **SpaceWeatherOracle**: `0x5045a7C32Fd5b17c092804C9bc0ca259ADEcD5c4` ([Explorer](https://explorer-studio.genlayer.com/address/0x5045a7C32Fd5b17c092804C9bc0ca259ADEcD5c4))
- **SolarGridVault**: `0xfb963994D9f4C2DC7a24c82DE2d11c231f24910F` ([Explorer](https://explorer-studio.genlayer.com/address/0xfb963994D9f4C2DC7a24c82DE2d11c231f24910F))

### Verified Live StudioNet Runs (13/13 `MAJORITY_AGREE`)
- **LP Deposit & Cover Purchase**: LP deposited `3.0000 GEN` (`0xb732cb54...`); Hedger bought `1.0000 GEN` cover (`COV-0001`) at dynamic `583 bps` (`0.0583 GEN`, `0xfb6cd595...`); LP solvency guard blocked over-redemption (`0xc7e7a2a9...`, `ERROR`).
- **Live NOAA Settlement & LP Yield Accrual (`SWW-0001`)**: Sealed live against NOAA SWPC (`0x05612317...`, `QUIET_NO_STORM`) -> `settle_cover` (`0xfdae5690...`) increased LP share price from `1.000000` to `1.019433 GEN/share`; double settle reverted (`0x4ca8dfa6...`, `ERROR`); LP redeemed `1.0` share for `1.019433 GEN` (`0x24e3efa0...`, `0x27c0ddb8...`).
- **Early-Sealing Guard (`SWW-0002`, future 2099 window)**: Early seal strictly rejected via trusted chain time (`0xa2d621fb...`, `ERROR`); left `PENDING` for live interactive cover purchases.
- **Final Invariant**: `invariant_balanced: true` (`3.0583 GEN` deposited = `1.019433 GEN` withdrawn + `2.038867 GEN` LP capital locked).

## Local Tests & Frontend

```bash
python3 tests/test_solar_grid_hedge.py
npm install && npm run build
```

## License
MIT
