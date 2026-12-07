"use client";

import React, { useCallback, useEffect, useState } from "react";
import {
  Sun,
  ShieldCheck,
  Wallet,
  RefreshCw,
  ExternalLink,
  CheckCircle2,
  AlertTriangle,
  Sparkles,
  Activity,
  ArrowUpRight,
  Layers,
} from "lucide-react";
import {
  connectInjectedWallet,
  createTempRole,
  formatError,
  formatGen,
  fundStudioAccount,
  getNativeBalanceWei,
  parseGenToWei,
  readContractView,
  RoleSigner,
  TxLifecycleState,
  writeWithSigner,
} from "@/lib/genlayer";

const ORACLE_ADDRESS = "0x5045a7C32Fd5b17c092804C9bc0ca259ADEcD5c4" as const;
const VAULT_ADDRESS = "0xfb963994D9f4C2DC7a24c82DE2d11c231f24910F" as const;
const EXPLORER = "https://explorer-studio.genlayer.com";

interface PoolMetrics {
  total_lp_capital_wei: string | number;
  total_shares: string | number;
  total_reserved_cover_wei: string | number;
  free_liquidity_wei: string | number;
  share_price_e6: number;
  utilization_bps: number;
}

interface AccountingInvariant {
  cover_count: number;
  total_deposited_wei: string | number;
  total_withdrawn_wei: string | number;
  total_locked_wei: string | number;
  total_withdrawable_wei: string | number;
  invariant_balanced: boolean;
}

interface StormWindow {
  window_id: string;
  label: string;
  start_utc: string;
  end_utc: string;
  kp_strike_e2: number;
  status: string;
  peak_kp_e2: number;
  sample_count: number;
  flare_class: string;
  reason: string;
}

interface CoverRecord {
  cover_id: string;
  window_id: string;
  label: string;
  kp_strike_e2: number;
  hedger: string;
  cover_wei: string | number;
  premium_wei: string | number;
  status: string;
  hedger_payout_wei: string | number;
  oracle_status: string;
  peak_kp_e2?: number;
}

interface NoaaPreview {
  samples: Array<{ time_tag: string; kp: number; a_running: number }>;
  peakKp: number;
  latestKp: number;
  latestFlare: { current_class: string; max_class: string; time_tag: string; satellite: number } | null;
}

export default function SolarGridHedgePage() {
  const [roles, setRoles] = useState<RoleSigner[]>([]);
  const [activeRoleIdx, setActiveRoleIdx] = useState(0);
  const [balanceWei, setBalanceWei] = useState<bigint>(0n);
  const [lpShares, setLpShares] = useState<string>("0");
  const [withdrawableWei, setWithdrawableWei] = useState<string>("0");

  const [metrics, setMetrics] = useState<PoolMetrics | null>(null);
  const [invariant, setInvariant] = useState<AccountingInvariant | null>(null);
  const [windows, setWindows] = useState<StormWindow[]>([]);
  const [covers, setCovers] = useState<CoverRecord[]>([]);
  const [noaa, setNoaa] = useState<NoaaPreview | null>(null);
  const [loading, setLoading] = useState(false);

  // Forms
  const [depositGen, setDepositGen] = useState("1.0");
  const [redeemSharesStr, setRedeemSharesStr] = useState("500000000000000000");
  const [winLabel, setWinLabel] = useState("LEO Satellite Drag Hedge (Kp>=5.0)");
  const [winStart, setWinStart] = useState("2026-12-05T00:00:00");
  const [winEnd, setWinEnd] = useState("2026-12-05T18:00:00");
  const [winStrike, setWinStrike] = useState("500");
  const [coverWindowId, setCoverWindowId] = useState("SWW-0002");
  const [coverAmountGen, setCoverAmountGen] = useState("0.5");
  const [quotedPremWei, setQuotedPremWei] = useState<string>("0");

  const [txState, setTxState] = useState<TxLifecycleState>({ stage: "idle", action: "", message: "" });

  useEffect(() => {
    const lpRole = createTempRole("lp", "LP Provider (Temp)", "solargridhedge");
    const hedgerRole = createTempRole("hedger", "Grid Hedger (Temp)", "solargridhedge");
    setRoles([lpRole, hedgerRole]);
  }, []);

  const activeSigner = roles[activeRoleIdx] || null;

  const refreshAll = useCallback(async () => {
    setLoading(true);
    try {
      const [m, inv, wList, cList] = await Promise.all([
        readContractView<PoolMetrics>("studionet", VAULT_ADDRESS, "get_pool_metrics"),
        readContractView<AccountingInvariant>("studionet", VAULT_ADDRESS, "get_accounting_invariant"),
        readContractView<StormWindow[]>("studionet", ORACLE_ADDRESS, "list_windows"),
        readContractView<CoverRecord[]>("studionet", VAULT_ADDRESS, "list_covers"),
      ]);
      setMetrics(m || null);
      setInvariant(inv || null);
      setWindows(Array.isArray(wList) ? [...wList].reverse() : []);
      setCovers(Array.isArray(cList) ? [...cList].reverse() : []);

      if (activeSigner) {
        const [bal, sh, wd] = await Promise.all([
          getNativeBalanceWei(activeSigner.address),
          readContractView<string | number>("studionet", VAULT_ADDRESS, "get_lp_shares", [activeSigner.address]),
          readContractView<string | number>("studionet", VAULT_ADDRESS, "get_withdrawable", [activeSigner.address]),
        ]);
        setBalanceWei(bal);
        setLpShares(String(sh ?? 0));
        setWithdrawableWei(String(wd ?? 0));
      }
    } catch (err) {
      console.error("Chain refresh error:", err);
    } finally {
      setLoading(false);
    }
  }, [activeSigner]);

  useEffect(() => {
    refreshAll();
  }, [refreshAll]);

  useEffect(() => {
    fetch("/api/noaa-preview")
      .then((r) => r.json())
      .then((j) => {
        if (!j.error) setNoaa(j);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    const targetWin = windows.find((w) => w.window_id === coverWindowId);
    const strike = targetWin?.kp_strike_e2 || Number(winStrike || 500);
    let covWei = 0n;
    try {
      covWei = parseGenToWei(coverAmountGen);
    } catch {
      return;
    }
    if (covWei <= 0n) return;
    readContractView<string | number>("studionet", VAULT_ADDRESS, "quote_premium_wei", [covWei.toString(), strike])
      .then((q) => setQuotedPremWei(String(q ?? 0)))
      .catch(() => {});
  }, [coverWindowId, coverAmountGen, windows, winStrike]);

  const handleConnectWallet = async () => {
    try {
      const walletRole = await connectInjectedWallet();
      setRoles((prev) => [walletRole, ...prev.filter((r) => r.mode !== "wallet")]);
      setActiveRoleIdx(0);
    } catch (err) {
      setTxState({ stage: "error", action: "Connect Wallet", message: formatError(err) });
    }
  };

  const handleFaucet = async () => {
    if (!activeSigner) return;
    try {
      setTxState({ stage: "preparing", action: "Faucet", message: "Requesting 25 Test GEN..." });
      const bal = await fundStudioAccount(activeSigner.address, 25);
      setBalanceWei(bal);
      setTxState({ stage: "finalized", action: "Faucet", message: `Funded! Balance: ${formatGen(bal)}` });
    } catch (err) {
      setTxState({ stage: "error", action: "Faucet", message: formatError(err) });
    }
  };

  const runWrite = async (
    contractAddress: `0x${string}`,
    functionName: string,
    args: unknown[],
    actionLabel: string,
    valueWei = 0n
  ) => {
    if (!activeSigner) return;
    try {
      await writeWithSigner({
        network: "studionet",
        contractAddress,
        signer: activeSigner,
        functionName,
        args,
        valueWei,
        actionLabel,
        onProgress: setTxState,
      });
      await refreshAll();
    } catch (err) {
      setTxState({ stage: "error", action: actionLabel, message: formatError(err) });
    }
  };

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <header className="border-b border-slate-800/80 bg-slate-950/90 backdrop-blur sticky top-0 z-20">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 py-4 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <img src="/logo.svg" alt="SolarGridHedge" className="w-10 h-10 rounded-xl shadow-lg shadow-amber-950/60" />
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-xl font-bold tracking-tight text-white">SolarGridHedge</h1>
                <span className="text-xs font-medium px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-300 border border-amber-500/30">
                  NOAA SWPC × GenLayer LP Vault
                </span>
              </div>
              <p className="text-xs text-slate-400">
                ERC-4626-Style Shared Reserve Pool · Dynamic Utilization Pricing · Live NOAA Kp & GOES X-Ray Oracle
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {roles.map((r, i) => (
              <button
                key={r.id}
                onClick={() => setActiveRoleIdx(i)}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium transition border ${
                  i === activeRoleIdx
                    ? "bg-amber-500/20 border-amber-400/60 text-amber-200"
                    : "bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200"
                }`}
              >
                {r.label}
              </button>
            ))}
            <button
              onClick={handleConnectWallet}
              className="px-3 py-1.5 rounded-lg text-xs font-medium bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-100 flex items-center gap-1.5"
            >
              <Wallet className="w-3.5 h-3.5 text-amber-400" /> MetaMask
            </button>
            <button
              onClick={handleFaucet}
              className="px-3 py-1.5 rounded-lg text-xs font-medium bg-amber-600 hover:bg-amber-500 text-white flex items-center gap-1"
            >
              <Sparkles className="w-3.5 h-3.5" /> +25 GEN
            </button>
            <button
              onClick={refreshAll}
              className="p-1.5 rounded-lg bg-slate-900 border border-slate-800 hover:border-slate-600 text-slate-300"
              title="Refresh"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? "animate-spin" : ""}`} />
            </button>
          </div>
        </div>
      </header>

      <main className="max-w-7xl mx-auto px-4 sm:px-6 py-8 space-y-8">
        {txState.stage !== "idle" && (
          <div
            className={`p-4 rounded-xl border flex flex-wrap items-center justify-between gap-3 text-sm ${
              txState.stage === "error"
                ? "bg-rose-950/40 border-rose-500/40 text-rose-200"
                : txState.stage === "finalized"
                ? "bg-emerald-950/40 border-emerald-500/40 text-emerald-200"
                : "bg-sky-950/40 border-sky-500/40 text-sky-200"
            }`}
          >
            <div className="flex items-center gap-2">
              {txState.stage === "error" ? <AlertTriangle className="w-4 h-4" /> : <CheckCircle2 className="w-4 h-4" />}
              <span>
                <strong className="mr-1.5">[{txState.action}]</strong>
                {txState.message}
              </span>
            </div>
            {txState.hash && (
              <a
                href={`${EXPLORER}/tx/${txState.hash}`}
                target="_blank"
                rel="noreferrer"
                className="text-xs underline flex items-center gap-1 hover:text-white"
              >
                View TX <ExternalLink className="w-3 h-3" />
              </a>
            )}
          </div>
        )}

        {/* Vault Metrics Bar */}
        <section className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="p-4 rounded-xl bg-slate-900/70 border border-slate-800">
            <div className="text-xs text-slate-400">Shared LP Capital / Free Liquidity</div>
            <div className="mt-1 text-lg font-bold text-white">
              {metrics ? formatGen(metrics.total_lp_capital_wei) : "—"}
            </div>
            <div className="mt-1 text-xs text-amber-300">
              Free: {metrics ? formatGen(metrics.free_liquidity_wei) : "—"} · Util:{" "}
              {metrics ? `${(metrics.utilization_bps / 100).toFixed(1)}%` : "—"}
            </div>
          </div>

          <div className="p-4 rounded-xl bg-slate-900/70 border border-slate-800">
            <div className="text-xs text-slate-400">LP Share Price (GEN / Share)</div>
            <div className="mt-1 text-lg font-bold text-emerald-300">
              {metrics ? (metrics.share_price_e6 / 1_000_000).toFixed(6) : "1.000000"}
            </div>
            <div className="mt-1 text-xs text-slate-400">Your Shares: {formatGen(lpShares).replace(" GEN", "")}</div>
          </div>

          <div className="p-4 rounded-xl bg-slate-900/70 border border-slate-800 flex items-center justify-between">
            <div>
              <div className="text-xs text-slate-400">Pull-Payment Withdrawable</div>
              <div className="mt-1 text-lg font-bold text-white">{formatGen(withdrawableWei)}</div>
              <div className="text-[11px] text-slate-400 mt-0.5">Wallet: {formatGen(balanceWei)}</div>
            </div>
            <button
              onClick={() => runWrite(VAULT_ADDRESS, "withdraw", [], "Withdraw GEN")}
              disabled={BigInt(withdrawableWei || "0") === 0n}
              className="px-3 py-2 rounded-lg text-xs font-semibold bg-amber-600 hover:bg-amber-500 disabled:opacity-40 text-white"
            >
              Withdraw
            </button>
          </div>

          <div className="p-4 rounded-xl bg-slate-900/70 border border-slate-800 space-y-1.5">
            <div className="text-xs text-slate-400 flex items-center gap-1">
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
              {invariant?.invariant_balanced ? "Wei Conservation Verified" : "StudioNet Contracts"}
            </div>
            <a
              href={`${EXPLORER}/address/${ORACLE_ADDRESS}`}
              target="_blank"
              rel="noreferrer"
              className="flex items-center justify-between text-xs text-amber-300 hover:underline font-mono"
            >
              <span>Oracle: {ORACLE_ADDRESS.slice(0, 10)}...</span>
              <ArrowUpRight className="w-3.5 h-3.5" />
            </a>
            <a
              href={`${EXPLORER}/address/${VAULT_ADDRESS}`}
              target="_blank"
              rel="noreferrer"
              className="flex items-center justify-between text-xs text-sky-300 hover:underline font-mono"
            >
              <span>Vault: {VAULT_ADDRESS.slice(0, 10)}...</span>
              <ArrowUpRight className="w-3.5 h-3.5" />
            </a>
          </div>
        </section>

        {/* Live NOAA SWPC Telemetry */}
        <section className="p-5 rounded-2xl bg-slate-900/60 border border-slate-800 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Activity className="w-5 h-5 text-amber-400" />
              <h2 className="text-base font-semibold text-white">Live NOAA SWPC Planetary K-Index & GOES X-Ray Feed</h2>
            </div>
            {noaa && (
              <div className="flex flex-wrap gap-3 text-xs">
                <span className="px-2.5 py-1 rounded-lg bg-slate-950 border border-slate-800">
                  Latest Kp: <strong className="text-amber-300">{noaa.latestKp.toFixed(2)}</strong>
                </span>
                <span className="px-2.5 py-1 rounded-lg bg-slate-950 border border-slate-800">
                  72h Peak Kp: <strong className="text-emerald-300">{noaa.peakKp.toFixed(2)}</strong>
                </span>
                {noaa.latestFlare && (
                  <span className="px-2.5 py-1 rounded-lg bg-slate-950 border border-slate-800">
                    GOES-{noaa.latestFlare.satellite} Flare:{" "}
                    <strong className="text-sky-300">{noaa.latestFlare.max_class || noaa.latestFlare.current_class}</strong>
                  </span>
                )}
              </div>
            )}
          </div>

          {noaa && noaa.samples.length > 0 && (
            <div className="grid grid-cols-12 sm:grid-cols-24 gap-1 items-end h-24 pt-2">
              {noaa.samples.map((s) => {
                const pct = Math.max(8, Math.min(100, (s.kp / 9) * 100));
                const color =
                  s.kp >= 5 ? "bg-rose-500" : s.kp >= 4 ? "bg-amber-400" : "bg-emerald-500/80";
                return (
                  <div key={s.time_tag} className="flex flex-col items-center h-full justify-end group relative">
                    <div
                      style={{ height: `${pct}%` }}
                      className={`w-full rounded-t ${color} transition-all`}
                      title={`${s.time_tag} UTC · Kp ${s.kp}`}
                    />
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Action Grid: LP Reserve vs Buy Cover */}
        <section className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {/* LP Reserve */}
          <div className="p-6 rounded-2xl bg-slate-900/70 border border-slate-800 space-y-5">
            <div className="flex items-center gap-2">
              <Layers className="w-5 h-5 text-emerald-400" />
              <h2 className="text-base font-semibold text-white">1. LP Reserve Pool (Earn Storm Premiums)</h2>
            </div>

            <div className="space-y-3 text-xs">
              <div className="flex gap-2">
                <input
                  value={depositGen}
                  onChange={(e) => setDepositGen(e.target.value)}
                  className="flex-1 px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 font-mono text-slate-100"
                  placeholder="Deposit GEN"
                />
                <button
                  onClick={() =>
                    runWrite(VAULT_ADDRESS, "deposit_liquidity", [], `Deposit ${depositGen} GEN LP`, parseGenToWei(depositGen))
                  }
                  className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 font-semibold text-white"
                >
                  Deposit GEN
                </button>
              </div>
              <div className="flex gap-2">
                <input
                  value={redeemSharesStr}
                  onChange={(e) => setRedeemSharesStr(e.target.value)}
                  className="flex-1 px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 font-mono text-slate-100"
                  placeholder="Shares (wei units)"
                />
                <button
                  onClick={() =>
                    runWrite(VAULT_ADDRESS, "redeem_shares", [BigInt(redeemSharesStr || "0")], "Redeem LP Shares")
                  }
                  className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 font-semibold text-white"
                >
                  Redeem Shares
                </button>
              </div>
            </div>

            <div className="pt-4 border-t border-slate-800 space-y-3">
              <div className="text-xs font-semibold text-slate-300">Register New NOAA Storm Window</div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
                <input
                  value={winLabel}
                  onChange={(e) => setWinLabel(e.target.value)}
                  className="sm:col-span-2 px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-slate-100"
                  placeholder="Window label"
                />
                <input
                  value={winStart}
                  onChange={(e) => setWinStart(e.target.value)}
                  className="px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 font-mono text-slate-100"
                  placeholder="Start UTC"
                />
                <input
                  value={winEnd}
                  onChange={(e) => setWinEnd(e.target.value)}
                  className="px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 font-mono text-slate-100"
                  placeholder="End UTC"
                />
                <input
                  value={winStrike}
                  onChange={(e) => setWinStrike(e.target.value)}
                  className="px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 font-mono text-slate-100"
                  placeholder="Kp strike e2 (500 = Kp 5.0)"
                />
                <button
                  onClick={() =>
                    runWrite(
                      ORACLE_ADDRESS,
                      "register_storm_window",
                      [winLabel, winStart, winEnd, Number(winStrike)],
                      "Register Storm Window"
                    )
                  }
                  className="py-2 rounded-lg bg-sky-600 hover:bg-sky-500 font-semibold text-white"
                >
                  Register Window
                </button>
              </div>
            </div>
          </div>

          {/* Buy Parametric Cover */}
          <div className="p-6 rounded-2xl bg-slate-900/70 border border-slate-800 space-y-4">
            <div className="flex items-center gap-2">
              <Sun className="w-5 h-5 text-amber-400" />
              <h2 className="text-base font-semibold text-white">2. Buy Utilization-Priced Geomagnetic Storm Cover</h2>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              <label className="space-y-1">
                <span className="text-slate-400">Oracle Window ID</span>
                <input
                  value={coverWindowId}
                  onChange={(e) => setCoverWindowId(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 font-mono text-slate-100"
                />
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">Coverage Amount (GEN)</span>
                <input
                  value={coverAmountGen}
                  onChange={(e) => setCoverAmountGen(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 font-mono text-slate-100"
                />
              </label>
            </div>

            <div className="p-4 rounded-xl bg-slate-950/70 border border-slate-800 text-xs flex items-center justify-between">
              <span className="text-slate-400">Dynamic Utilization Premium Quote:</span>
              <strong className="text-amber-300 font-mono text-sm">{formatGen(quotedPremWei)}</strong>
            </div>

            <button
              onClick={() => {
                const covWei = parseGenToWei(coverAmountGen);
                const premWei = BigInt(quotedPremWei || "1");
                runWrite(
                  VAULT_ADDRESS,
                  "buy_cover",
                  [coverWindowId, covWei],
                  `Buy ${coverAmountGen} GEN Cover`,
                  premWei
                );
              }}
              className="w-full py-2.5 rounded-xl bg-amber-600 hover:bg-amber-500 font-semibold text-sm text-white transition"
            >
              Buy Cover (Pay Dynamic Quote)
            </button>

            <div className="text-[11px] text-slate-400 leading-relaxed">
              Trusted chain time (<code className="text-slate-200">gl.message_raw[&quot;datetime&quot;]</code>) blocks
              early sealing before <code className="text-slate-200">end_utc</code>. If NOAA is unavailable or the
              window falls outside NOAA&apos;s rolling buffer, <code className="text-slate-200">settle_cover()</code>{" "}
              automatically refunds 100% of the premium.
            </div>
          </div>
        </section>

        {/* Windows & Covers */}
        <section className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <div className="p-5 rounded-2xl bg-slate-900/60 border border-slate-800 space-y-3">
            <h3 className="text-sm font-semibold text-white">SpaceWeatherOracle Windows ({windows.length})</h3>
            <div className="space-y-3">
              {windows.map((w) => (
                <div key={w.window_id} className="p-4 rounded-xl bg-slate-950/70 border border-slate-800 text-xs space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="font-mono font-bold text-white">{w.window_id} · {w.label}</span>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[11px] font-semibold ${
                        w.status === "STORM_TRIGGERED"
                          ? "bg-rose-500/20 text-rose-300"
                          : w.status === "QUIET_NO_STORM"
                          ? "bg-emerald-500/20 text-emerald-300"
                          : "bg-amber-500/20 text-amber-300"
                      }`}
                    >
                      {w.status}
                    </span>
                  </div>
                  <div className="text-slate-400 font-mono text-[11px]">
                    {w.start_utc} → {w.end_utc} UTC · Strike Kp ≥ {(w.kp_strike_e2 / 100).toFixed(2)}
                  </div>
                  {w.status !== "PENDING" ? (
                    <div className="text-slate-300">
                      Peak Kp: <strong>{(w.peak_kp_e2 / 100).toFixed(2)}</strong> ({w.sample_count} samples)
                      {w.flare_class && <> · GOES Flare: <strong className="text-amber-300">{w.flare_class}</strong></>}
                    </div>
                  ) : (
                    <button
                      onClick={() => runWrite(ORACLE_ADDRESS, "seal_storm_window", [w.window_id], `Seal ${w.window_id}`)}
                      className="mt-1 px-2.5 py-1 rounded bg-sky-600 hover:bg-sky-500 text-white text-[11px] font-medium"
                    >
                      Seal Window (Live NOAA)
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>

          <div className="p-5 rounded-2xl bg-slate-900/60 border border-slate-800 space-y-3">
            <h3 className="text-sm font-semibold text-white">Parametric Storm Covers ({covers.length})</h3>
            <div className="space-y-3">
              {covers.map((c) => (
                <div key={c.cover_id} className="p-4 rounded-xl bg-slate-950/70 border border-slate-800 text-xs space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="font-mono font-bold text-white">{c.cover_id} · {c.window_id}</span>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[11px] font-semibold ${
                        c.status === "PAID_OUT"
                          ? "bg-rose-500/20 text-rose-300"
                          : c.status === "EXPIRED_NO_STORM"
                          ? "bg-emerald-500/20 text-emerald-300"
                          : "bg-sky-500/20 text-sky-300"
                      }`}
                    >
                      {c.status}
                    </span>
                  </div>
                  <div className="text-slate-400 flex flex-wrap gap-3">
                    <span>Cover: <strong className="text-slate-200">{formatGen(c.cover_wei)}</strong></span>
                    <span>Premium: <strong className="text-amber-300">{formatGen(c.premium_wei)}</strong></span>
                    <span>Strike: <strong className="text-slate-200">Kp {(c.kp_strike_e2 / 100).toFixed(2)}</strong></span>
                  </div>
                  {c.status === "ACTIVE" && (
                    <button
                      onClick={() => runWrite(VAULT_ADDRESS, "settle_cover", [c.cover_id], `Settle ${c.cover_id}`)}
                      className="mt-1 px-2.5 py-1 rounded bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-medium"
                    >
                      Settle Cover
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        </section>
      </main>
    </div>
  );
}
