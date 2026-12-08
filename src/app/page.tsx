"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  Wallet,
  RefreshCw,
  ExternalLink,
  CheckCircle2,
  AlertTriangle,
  ArrowUpRight,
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

const ORACLE_ADDRESS = "0x5492eDAcEBD69E616f7A0c2993dbf04020929A11" as const;
const VAULT_ADDRESS = "0xd698672327c7c21afF246e535B1a0D62a342902B" as const;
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

interface NoaaSample {
  time_tag: string;
  kp: number;
  a_running: number;
}

interface NoaaPreview {
  samples: NoaaSample[];
  peakKp: number;
  latestKp: number;
  latestFlare: { current_class: string; max_class: string; time_tag: string; satellite: number } | null;
}

type WorkbenchTab = "cover" | "lp" | "window";
type LedgerTab = "windows" | "covers";

function classifyKp(kp: number): string {
  if (kp >= 8) return "G4 Severe storm";
  if (kp >= 7) return "G3 Strong storm";
  if (kp >= 6) return "G2 Moderate storm";
  if (kp >= 5) return "G1 Minor storm";
  if (kp >= 4) return "Active magnetosphere";
  if (kp >= 3) return "Unsettled";
  return "Quiet magnetosphere";
}

function formatStatusLabel(status: string): string {
  switch (status) {
    case "STORM_TRIGGERED":
      return "Storm triggered";
    case "QUIET_NO_STORM":
      return "Quiet (no storm)";
    case "PENDING":
      return "Pending seal";
    case "PAID_OUT":
      return "Paid out";
    case "EXPIRED_NO_STORM":
      return "Expired quiet";
    case "ACTIVE":
      return "Active cover";
    default:
      return status.replace(/_/g, " ").toLowerCase().replace(/^\w/, (c) => c.toUpperCase());
  }
}

function statusCellClasses(status: string): string {
  if (status === "STORM_TRIGGERED" || status === "PAID_OUT") {
    return "bg-[var(--storm-bg)] text-[var(--storm-fg)]";
  }
  if (status === "QUIET_NO_STORM" || status === "EXPIRED_NO_STORM") {
    return "bg-[var(--quiet-bg)] text-[var(--quiet-fg)]";
  }
  return "bg-[var(--pending-bg)] text-[var(--pending-fg)]";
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
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);

  const [workbenchTab, setWorkbenchTab] = useState<WorkbenchTab>("cover");
  const [ledgerTab, setLedgerTab] = useState<LedgerTab>("windows");

  // Forms
  const [depositGen, setDepositGen] = useState("1.0");
  const [redeemSharesStr, setRedeemSharesStr] = useState("500000000000000000");
  const [winLabel, setWinLabel] = useState("LEO Satellite Drag Hedge (Kp >= 5.0)");
  const [winStart, setWinStart] = useState("2026-12-05T00:00:00");
  const [winEnd, setWinEnd] = useState("2026-12-05T18:00:00");
  const [winStrike, setWinStrike] = useState("500");
  const [coverWindowId, setCoverWindowId] = useState("SWW-0002");
  const [coverAmountGen, setCoverAmountGen] = useState("0.5");
  const [quotedPremWei, setQuotedPremWei] = useState<string>("0");

  const [txState, setTxState] = useState<TxLifecycleState>({ stage: "idle", action: "", message: "" });

  useEffect(() => {
    const lpRole = createTempRole("lp", "LP provider", "solargridhedge");
    const hedgerRole = createTempRole("hedger", "Grid hedger", "solargridhedge");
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
    readContractView<string | number>("studionet", VAULT_ADDRESS, "quote_premium_wei", [covWei, strike])
      .then((q) => setQuotedPremWei(String(q ?? 0)))
      .catch(() => {});
  }, [coverWindowId, coverAmountGen, windows, winStrike]);

  const handleConnectWallet = async () => {
    try {
      const walletRole = await connectInjectedWallet();
      setRoles((prev) => [walletRole, ...prev.filter((r) => r.mode !== "wallet")]);
      setActiveRoleIdx(0);
    } catch (err) {
      setTxState({ stage: "error", action: "Connect wallet", message: formatError(err) });
    }
  };

  const handleFaucet = async () => {
    if (!activeSigner) return;
    try {
      setTxState({ stage: "preparing", action: "Faucet", message: "Requesting 25 Test GEN on StudioNet..." });
      const bal = await fundStudioAccount(activeSigner.address, 25);
      setBalanceWei(bal);
      setTxState({ stage: "finalized", action: "Faucet", message: `Funded signer balance to ${formatGen(bal)}` });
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

  const inspectedSample = useMemo(() => {
    if (!noaa || noaa.samples.length === 0) return null;
    if (hoveredIdx !== null && noaa.samples[hoveredIdx]) return noaa.samples[hoveredIdx];
    return noaa.samples[noaa.samples.length - 1];
  }, [noaa, hoveredIdx]);

  const utilizationPct = metrics ? Math.min(100, metrics.utilization_bps / 100) : 0;
  const hasWithdrawable = BigInt(withdrawableWei || "0") > 0n;

  // Curve point for the live utilization SVG (base 500 bps + utilization slope)
  const curveDotX = 28 + (utilizationPct / 100) * 260;
  const curveDotY = 104 - (utilizationPct / 100) * 68 - Math.pow(utilizationPct / 100, 2) * 16;

  return (
    <div className="min-h-screen bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      {/* Single-line sticky navigation bar */}
      <header className="sticky top-0 z-30 border-b border-[var(--border-hairline)] bg-[var(--bg-canvas)]/95 backdrop-blur-sm">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-4 px-4 py-3.5 sm:px-6">
          <div className="flex items-center gap-3 min-w-0">
            <img src="/logo.svg" alt="SolarGridHedge logo" className="h-8 w-8 shrink-0" />
            <a
              href="#top"
              className="font-display text-[20px] font-bold tracking-[-0.03em] text-[var(--text-primary)] whitespace-nowrap"
            >
              SolarGridHedge
            </a>
            <nav aria-label="Primary sections" className="hidden md:flex items-center gap-5 pl-4 text-[13px] font-medium text-[var(--text-muted)]">
              <a href="#telemetry" className="ui-transition hover:text-[var(--text-primary)]">
                NOAA telemetry
              </a>
              <a href="#workbench" className="ui-transition hover:text-[var(--text-primary)]">
                Vault desk
              </a>
              <a href="#ledger" className="ui-transition hover:text-[var(--text-primary)]">
                Windows &amp; covers
              </a>
            </nav>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <div
              role="tablist"
              aria-label="Active signer role"
              className="hidden sm:inline-flex items-center rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-0.5"
            >
              {roles.map((r, i) => (
                <button
                  key={r.id}
                  role="tab"
                  aria-selected={i === activeRoleIdx}
                  onClick={() => setActiveRoleIdx(i)}
                  className={`ui-transition rounded-md px-2.5 py-1 text-[13px] font-medium cursor-pointer ${
                    i === activeRoleIdx
                      ? "bg-[var(--bg-subtle)] text-[var(--accent)]"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {r.label}
                </button>
              ))}
            </div>

            <button
              onClick={handleConnectWallet}
              className="ui-transition inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3 py-1.5 text-[13px] font-medium text-[var(--text-primary)] hover:border-[var(--border-strong)] cursor-pointer"
            >
              <Wallet className="h-3.5 w-3.5 text-[var(--accent)]" />
              <span className="hidden sm:inline">MetaMask</span>
            </button>

            <button
              onClick={handleFaucet}
              className="ui-transition rounded-lg bg-[var(--accent)] px-3 py-1.5 text-[13px] font-semibold text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] cursor-pointer whitespace-nowrap"
            >
              +25 GEN
            </button>

            <button
              onClick={refreshAll}
              aria-label="Refresh vault state"
              className="ui-transition rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-1.5 text-[var(--text-muted)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
            </button>
          </div>
        </div>
      </header>

      <main id="top" className="mx-auto max-w-6xl px-4 py-8 sm:px-6 sm:py-10 space-y-10">
        {/* Compact mobile signer selector */}
        <div className="sm:hidden">
          <label className="block text-[13px] font-medium text-[var(--text-muted)] mb-1.5">
            Active signer role
          </label>
          <select
            value={activeRoleIdx}
            onChange={(e) => setActiveRoleIdx(Number(e.target.value))}
            className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3 py-2 text-[15px] text-[var(--text-primary)]"
          >
            {roles.map((r, i) => (
              <option key={r.id} value={i}>
                {r.label} ({r.address.slice(0, 8)}...)
              </option>
            ))}
          </select>
        </div>

        {/* Direct observatory masthead + live vault metrics */}
        <section className="space-y-6 border-b border-[var(--border-hairline)] pb-8">
          <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
            <div className="max-w-2xl space-y-2.5">
              <h1 className="font-display text-[clamp(2rem,3.6vw,3rem)] font-bold leading-[1.04] tracking-[-0.035em] text-[var(--text-primary)]">
                Hedge solar storms with live NOAA consensus
              </h1>
              <p className="text-[15px] text-[var(--text-muted)] max-w-[60ch]">
                Pool native GEN into an ERC-4626 reserve vault, price geomagnetic cover along a live utilization curve, and settle payouts from NOAA planetary K-index and GOES X-ray feeds.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-[13px] text-[var(--text-muted)]">
              <a
                href={`${EXPLORER}/address/${ORACLE_ADDRESS}`}
                target="_blank"
                rel="noreferrer"
                className="ui-transition inline-flex items-center gap-1 text-[var(--text-primary)] hover:text-[var(--accent)]"
              >
                Oracle {ORACLE_ADDRESS.slice(0, 8)}...{ORACLE_ADDRESS.slice(-4)}
                <ArrowUpRight className="h-3.5 w-3.5" />
              </a>
              <a
                href={`${EXPLORER}/address/${VAULT_ADDRESS}`}
                target="_blank"
                rel="noreferrer"
                className="ui-transition inline-flex items-center gap-1 text-[var(--text-primary)] hover:text-[var(--accent)]"
              >
                Vault {VAULT_ADDRESS.slice(0, 8)}...{VAULT_ADDRESS.slice(-4)}
                <ArrowUpRight className="h-3.5 w-3.5" />
              </a>
            </div>
          </div>

          <div className="grid grid-cols-1 divide-y divide-[var(--border-hairline)] border-y border-[var(--border-hairline)] bg-[var(--bg-surface)] sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4 lg:divide-x">
            <div className="p-4">
              <div className="text-[13px] text-[var(--text-muted)]">Shared LP capital</div>
              <div className="mt-1 text-[15px] font-semibold text-[var(--text-primary)]">
                {metrics ? formatGen(metrics.total_lp_capital_wei) : "Loading..."}
              </div>
              <div className="mt-0.5 text-[13px] text-[var(--accent)]">
                Free {metrics ? formatGen(metrics.free_liquidity_wei) : "..."} · Util {utilizationPct.toFixed(1)}%
              </div>
            </div>

            <div className="p-4">
              <div className="text-[13px] text-[var(--text-muted)]">LP share price (GEN / share)</div>
              <div className="mt-1 text-[15px] font-semibold text-[var(--quiet-fg)]">
                {metrics ? (metrics.share_price_e6 / 1_000_000).toFixed(6) : "1.000000"}
              </div>
              <div className="mt-0.5 text-[13px] text-[var(--text-muted)]">
                Your shares {formatGen(lpShares).replace(" GEN", "")}
              </div>
            </div>

            <div className="p-4 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-[13px] text-[var(--text-muted)]">Pull-payment balance</div>
                <div className="mt-1 text-[15px] font-semibold text-[var(--text-primary)]">
                  {formatGen(withdrawableWei)}
                </div>
                <div className="mt-0.5 text-[13px] text-[var(--text-muted)]">
                  Wallet {formatGen(balanceWei)}
                </div>
              </div>
              <button
                onClick={() => runWrite(VAULT_ADDRESS, "withdraw", [], "Withdraw GEN")}
                disabled={!hasWithdrawable}
                className="ui-transition shrink-0 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-3 py-1.5 text-[13px] font-medium text-[var(--text-primary)] hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
              >
                Withdraw
              </button>
            </div>

            <div className="p-4">
              <div className="text-[13px] text-[var(--text-muted)]">Solvency &amp; conservation</div>
              <div className="mt-1 text-[15px] font-semibold text-[var(--quiet-fg)]">
                {invariant?.invariant_balanced ? "Balanced (0 dust)" : "Verifying vault..."}
              </div>
              <div className="mt-0.5 text-[13px] text-[var(--text-muted)]">
                {invariant
                  ? `${invariant.cover_count} ${invariant.cover_count === 1 ? "policy" : "policies"} issued`
                  : "StudioNet chain 61999"}
              </div>
            </div>
          </div>
        </section>

        {/* Live transaction status */}
        {txState.stage !== "idle" && (
          <div
            role="status"
            className={`flex flex-wrap items-center justify-between gap-3 border-l-4 px-4 py-3 text-[15px] ${
              txState.stage === "error"
                ? "border-[var(--storm-fg)] bg-[var(--storm-bg)] text-[var(--storm-fg)]"
                : txState.stage === "finalized"
                ? "border-[var(--quiet-fg)] bg-[var(--quiet-bg)] text-[var(--quiet-fg)]"
                : "border-[var(--accent)] bg-[var(--pending-bg)] text-[var(--pending-fg)]"
            }`}
          >
            <div className="flex items-center gap-2.5 min-w-0">
              {txState.stage === "error" ? (
                <AlertTriangle className="h-4 w-4 shrink-0" />
              ) : (
                <CheckCircle2 className="h-4 w-4 shrink-0" />
              )}
              <span className="break-words">
                <strong className="font-semibold mr-1.5">{txState.action}:</strong>
                {txState.message}
              </span>
            </div>
            {txState.hash && (
              <a
                href={`${EXPLORER}/tx/${txState.hash}`}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-[13px] font-semibold underline underline-offset-2 shrink-0"
              >
                Inspect transaction <ExternalLink className="h-3.5 w-3.5" />
              </a>
            )}
          </div>
        )}

        {/* Section 1: Interactive NOAA SWPC Observatory Feed */}
        <section id="telemetry" className="space-y-5">
          <div className="flex flex-col gap-3 md:flex-row md:items-end md:justify-between">
            <div className="space-y-1">
              <h2 className="font-display text-[22px] font-semibold tracking-[-0.02em] text-[var(--text-primary)]">
                NOAA SWPC planetary K-index telemetry
              </h2>
              <p className="text-[15px] text-[var(--text-muted)]">
                Inspect each 3-hour geomagnetic reading against the G1 minor storm threshold (Kp 5.0).
              </p>
            </div>

            {noaa && (
              <div className="flex flex-wrap items-center gap-x-6 gap-y-1 text-[13px] text-[var(--text-muted)]">
                <span>
                  Latest Kp <strong className="text-[var(--accent)] font-semibold">{noaa.latestKp.toFixed(2)}</strong>
                </span>
                <span>
                  72h peak <strong className="text-[var(--text-primary)] font-semibold">{noaa.peakKp.toFixed(2)}</strong>
                </span>
                {noaa.latestFlare && (
                  <span>
                    GOES-{noaa.latestFlare.satellite} X-ray{" "}
                    <strong className="text-[var(--quiet-fg)] font-semibold">
                      {noaa.latestFlare.max_class || noaa.latestFlare.current_class}
                    </strong>
                  </span>
                )}
              </div>
            )}
          </div>

          <div className="border border-[var(--border-hairline)] bg-[var(--bg-surface)]">
            {/* Active hovered / latest reading telemetry header */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)]/70 px-5 py-3 text-[13px]">
              {inspectedSample ? (
                <>
                  <div className="text-[var(--text-muted)]">
                    Reading window{" "}
                    <strong className="text-[var(--text-primary)] font-semibold">
                      {inspectedSample.time_tag} UTC
                    </strong>
                  </div>
                  <div className="flex flex-wrap items-center gap-5">
                    <span>
                      Kp{" "}
                      <strong
                        className={`font-semibold ${
                          inspectedSample.kp >= 5
                            ? "text-[var(--storm-fg)]"
                            : inspectedSample.kp >= 4
                            ? "text-[var(--accent)]"
                            : "text-[var(--quiet-fg)]"
                        }`}
                      >
                        {inspectedSample.kp.toFixed(2)}
                      </strong>
                    </span>
                    <span className="text-[var(--text-primary)]">{classifyKp(inspectedSample.kp)}</span>
                  </div>
                </>
              ) : (
                <span className="text-[var(--text-muted)]">Fetching NOAA SWPC planetary K-index feed...</span>
              )}
            </div>

            {/* Interactive bar chart with horizontal G1 Kp 5.0 strike line */}
            <div className="relative px-5 pt-6 pb-5">
              {noaa && noaa.samples.length > 0 ? (
                <div className="relative flex gap-3">
                  {/* Y-axis scale */}
                  <div className="flex flex-col justify-between h-44 text-[13px] text-[var(--text-muted)] pr-1 select-none">
                    <span>9</span>
                    <span className="text-[var(--accent)] font-medium">5</span>
                    <span>0</span>
                  </div>

                  {/* Chart stage */}
                  <div className="relative flex-1 h-44 border-l border-b border-[var(--border-hairline)]">
                    {/* G1 Storm Strike line at Kp = 5.0 (5/9 = 55.5% from bottom) */}
                    <div
                      className="pointer-events-none absolute inset-x-0 border-t border-dashed border-[var(--accent)]/80"
                      style={{ bottom: `${(5 / 9) * 100}%` }}
                    >
                      <span className="absolute right-2 -top-6 text-[13px] font-medium text-[var(--accent)]">
                        G1 storm strike (Kp 5.0)
                      </span>
                    </div>

                    <div
                      className="grid h-full items-end gap-1 px-2"
                      style={{ gridTemplateColumns: `repeat(${noaa.samples.length}, minmax(0, 1fr))` }}
                      onMouseLeave={() => setHoveredIdx(null)}
                    >
                      {noaa.samples.map((s, idx) => {
                        const pct = Math.max(6, Math.min(100, (s.kp / 9) * 100));
                        const isSelected = hoveredIdx === idx;
                        const fillClass =
                          s.kp >= 5
                            ? "bg-[#ef4444]"
                            : s.kp >= 4
                            ? "bg-[#f59e0b]"
                            : "bg-[#14b8a6]";
                        return (
                          <button
                            key={s.time_tag}
                            type="button"
                            onMouseEnter={() => setHoveredIdx(idx)}
                            onFocus={() => setHoveredIdx(idx)}
                            aria-label={`${s.time_tag} UTC, Kp ${s.kp.toFixed(2)}`}
                            className="flex h-full items-end justify-center cursor-pointer focus:outline-none"
                          >
                            <span
                              style={{ height: `${pct}%` }}
                              className={`bar-transition w-full rounded-t-[2px] ${fillClass} ${
                                isSelected ? "opacity-100" : "opacity-80 hover:opacity-100"
                              }`}
                            />
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>
              ) : (
                <div className="h-44 flex items-center justify-center text-[15px] text-[var(--text-muted)]">
                  Connecting to services.swpc.noaa.gov...
                </div>
              )}
            </div>
          </div>
        </section>

        {/* Section 2: Segmented Vault Desk */}
        <section id="workbench" className="space-y-5">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
            <div className="space-y-1">
              <h2 className="font-display text-[22px] font-semibold tracking-[-0.02em] text-[var(--text-primary)]">
                {workbenchTab === "cover"
                  ? "Hedge geomagnetic storm risk"
                  : workbenchTab === "lp"
                  ? "Provide shared reserve liquidity"
                  : "Register a NOAA storm window"}
              </h2>
              <p className="text-[15px] text-[var(--text-muted)]">
                {workbenchTab === "cover"
                  ? "Quote and purchase parametric storm cover priced dynamically from live vault utilization."
                  : workbenchTab === "lp"
                  ? "Deposit native GEN to mint pro-rata vault shares and earn premiums from quiet windows."
                  : "Define a UTC observation window and Kp strike threshold on SpaceWeatherOracle."}
              </p>
            </div>

            <div
              role="tablist"
              aria-label="Vault desk mode"
              className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-0.5 self-start sm:self-auto"
            >
              {[
                { id: "cover" as const, label: "Buy cover" },
                { id: "lp" as const, label: "LP liquidity" },
                { id: "window" as const, label: "New window" },
              ].map((t) => (
                <button
                  key={t.id}
                  role="tab"
                  aria-selected={workbenchTab === t.id}
                  onClick={() => setWorkbenchTab(t.id)}
                  className={`ui-transition rounded-md px-3.5 py-1.5 text-[13px] font-medium cursor-pointer ${
                    workbenchTab === t.id
                      ? "bg-[var(--bg-subtle)] text-[var(--accent)]"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </div>

          {workbenchTab === "cover" && (
            <div className="grid grid-cols-1 border border-[var(--border-hairline)] bg-[var(--bg-surface)] lg:grid-cols-12">
              <div className="p-6 lg:col-span-7 space-y-5">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <label className="space-y-1.5">
                    <span className="block text-[13px] font-medium text-[var(--text-muted)]">Oracle window ID</span>
                    <input
                      value={coverWindowId}
                      onChange={(e) => setCoverWindowId(e.target.value)}
                      className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 text-[15px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                    />
                  </label>

                  <label className="space-y-1.5">
                    <span className="block text-[13px] font-medium text-[var(--text-muted)]">
                      Coverage payout (GEN)
                    </span>
                    <input
                      value={coverAmountGen}
                      onChange={(e) => setCoverAmountGen(e.target.value)}
                      className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 text-[15px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                    />
                  </label>
                </div>

                {/* Live dynamic utilization pricing curve */}
                <div className="border-t border-[var(--border-hairline)] pt-4 space-y-2">
                  <div className="flex items-center justify-between text-[13px]">
                    <span className="text-[var(--text-muted)]">Utilization pricing curve</span>
                    <span className="text-[var(--accent)] font-medium">
                      Current pool utilization {utilizationPct.toFixed(1)}%
                    </span>
                  </div>
                  <svg
                    viewBox="0 0 320 128"
                    className="w-full h-28"
                    role="img"
                    aria-label="Dynamic utilization pricing curve"
                  >
                    <line x1="28" y1="108" x2="296" y2="108" stroke="#1d3852" strokeWidth="1.5" />
                    <line x1="28" y1="16" x2="28" y2="108" stroke="#1d3852" strokeWidth="1.5" />
                    <path
                      d="M 28 104 Q 170 76 288 20"
                      fill="none"
                      stroke="#2dd4bf"
                      strokeWidth="2.5"
                      strokeLinecap="round"
                    />
                    <line
                      x1={curveDotX}
                      y1={curveDotY}
                      x2={curveDotX}
                      y2="108"
                      stroke="#f59e0b"
                      strokeWidth="1.2"
                      strokeDasharray="3 3"
                    />
                    <circle cx={curveDotX} cy={curveDotY} r="5.5" fill="#f59e0b" stroke="#06131f" strokeWidth="2" />
                    <text x="28" y="123" fill="#98b0c7" fontSize="11">0% util</text>
                    <text x="252" y="123" fill="#98b0c7" fontSize="11">100% util</text>
                  </svg>
                </div>
              </div>

              <div className="border-t border-[var(--border-hairline)] bg-[var(--bg-subtle)]/50 p-6 lg:col-span-5 lg:border-t-0 lg:border-l flex flex-col justify-between gap-6">
                <div className="space-y-4">
                  <h3 className="text-[15px] font-semibold text-[var(--text-primary)]">Policy quote summary</h3>
                  <dl className="space-y-2.5 text-[15px]">
                    <div className="flex items-center justify-between">
                      <dt className="text-[var(--text-muted)]">Target window</dt>
                      <dd className="font-semibold text-[var(--text-primary)]">{coverWindowId}</dd>
                    </div>
                    <div className="flex items-center justify-between">
                      <dt className="text-[var(--text-muted)]">Coverage amount</dt>
                      <dd className="font-semibold text-[var(--text-primary)]">{coverAmountGen} GEN</dd>
                    </div>
                    <div className="flex items-center justify-between border-t border-[var(--border-hairline)] pt-2.5">
                      <dt className="text-[var(--text-muted)]">Dynamic premium quote</dt>
                      <dd className="font-semibold text-[var(--accent)]">{formatGen(quotedPremWei)}</dd>
                    </div>
                  </dl>
                  <p className="text-[13px] text-[var(--text-muted)]">
                    Trusted chain time blocks sealing before window end. If NOAA feeds are unavailable or out of rolling range, settle refunds 100% of the premium.
                  </p>
                </div>

                <button
                  onClick={() => {
                    const covWei = parseGenToWei(coverAmountGen);
                    const premWei = BigInt(quotedPremWei || "1");
                    runWrite(
                      VAULT_ADDRESS,
                      "buy_cover",
                      [coverWindowId, covWei],
                      `Buy ${coverAmountGen} GEN cover`,
                      premWei
                    );
                  }}
                  className="ui-transition w-full rounded-lg bg-[var(--accent)] px-4 py-2.5 text-[15px] font-semibold text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] cursor-pointer"
                >
                  Buy storm cover ({formatGen(quotedPremWei)})
                </button>
              </div>
            </div>
          )}

          {workbenchTab === "lp" && (
            <div className="grid grid-cols-1 border border-[var(--border-hairline)] bg-[var(--bg-surface)] lg:grid-cols-12">
              <div className="p-6 lg:col-span-6 space-y-4">
                <h3 className="text-[15px] font-semibold text-[var(--text-primary)]">Deposit GEN into reserve</h3>
                <label className="block space-y-1.5">
                  <span className="block text-[13px] font-medium text-[var(--text-muted)]">Deposit amount (GEN)</span>
                  <input
                    value={depositGen}
                    onChange={(e) => setDepositGen(e.target.value)}
                    className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 text-[15px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                    placeholder="1.0"
                  />
                </label>
                <p className="text-[13px] text-[var(--text-muted)]">
                  Shares mint at the live share price ({metrics ? (metrics.share_price_e6 / 1_000_000).toFixed(6) : "1.000000"} GEN/share) and appreciate automatically as quiet windows settle.
                </p>
                <button
                  onClick={() =>
                    runWrite(
                      VAULT_ADDRESS,
                      "deposit_liquidity",
                      [],
                      `Deposit ${depositGen} GEN LP`,
                      parseGenToWei(depositGen)
                    )
                  }
                  className="ui-transition w-full rounded-lg bg-[var(--accent)] px-4 py-2.5 text-[15px] font-semibold text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] cursor-pointer"
                >
                  Deposit {depositGen} GEN liquidity
                </button>
              </div>

              <div className="border-t border-[var(--border-hairline)] bg-[var(--bg-subtle)]/50 p-6 lg:col-span-6 lg:border-t-0 lg:border-l space-y-4">
                <h3 className="text-[15px] font-semibold text-[var(--text-primary)]">Redeem vault shares</h3>
                <label className="block space-y-1.5">
                  <span className="block text-[13px] font-medium text-[var(--text-muted)]">
                    Share units (wei scale, held {lpShares})
                  </span>
                  <input
                    value={redeemSharesStr}
                    onChange={(e) => setRedeemSharesStr(e.target.value)}
                    className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 text-[15px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                    placeholder="500000000000000000"
                  />
                </label>
                <p className="text-[13px] text-[var(--text-muted)]">
                  Redemptions respect the active solvency lock so capital backing open storm policies can never be withdrawn prematurely.
                </p>
                <button
                  onClick={() =>
                    runWrite(VAULT_ADDRESS, "redeem_shares", [BigInt(redeemSharesStr || "0")], "Redeem LP shares")
                  }
                  className="ui-transition w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-4 py-2.5 text-[15px] font-semibold text-[var(--text-primary)] hover:border-[var(--accent)] hover:text-[var(--accent)] cursor-pointer"
                >
                  Redeem shares to pull balance
                </button>
              </div>
            </div>
          )}

          {workbenchTab === "window" && (
            <div className="grid grid-cols-1 border border-[var(--border-hairline)] bg-[var(--bg-surface)] lg:grid-cols-12">
              <div className="p-6 lg:col-span-8 grid grid-cols-1 sm:grid-cols-2 gap-4">
                <label className="space-y-1.5 sm:col-span-2">
                  <span className="block text-[13px] font-medium text-[var(--text-muted)]">Window label</span>
                  <input
                    value={winLabel}
                    onChange={(e) => setWinLabel(e.target.value)}
                    className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 text-[15px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  />
                </label>
                <label className="space-y-1.5">
                  <span className="block text-[13px] font-medium text-[var(--text-muted)]">Start UTC (ISO)</span>
                  <input
                    value={winStart}
                    onChange={(e) => setWinStart(e.target.value)}
                    className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 text-[15px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  />
                </label>
                <label className="space-y-1.5">
                  <span className="block text-[13px] font-medium text-[var(--text-muted)]">End UTC (ISO)</span>
                  <input
                    value={winEnd}
                    onChange={(e) => setWinEnd(e.target.value)}
                    className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 text-[15px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  />
                </label>
                <label className="space-y-1.5 sm:col-span-2">
                  <span className="block text-[13px] font-medium text-[var(--text-muted)]">
                    Kp strike threshold (scaled x100, e.g. 500 = Kp 5.00 G1 storm)
                  </span>
                  <input
                    value={winStrike}
                    onChange={(e) => setWinStrike(e.target.value)}
                    className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 text-[15px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  />
                </label>
              </div>

              <div className="border-t border-[var(--border-hairline)] bg-[var(--bg-subtle)]/50 p-6 lg:col-span-4 lg:border-t-0 lg:border-l flex flex-col justify-between gap-5">
                <p className="text-[13px] text-[var(--text-muted)]">
                  Once registered, anyone can purchase parametric cover against this window. After end UTC passes, validators seal the peak NOAA Kp reading under strict_eq consensus.
                </p>
                <button
                  onClick={() =>
                    runWrite(
                      ORACLE_ADDRESS,
                      "register_storm_window",
                      [winLabel, winStart, winEnd, Number(winStrike)],
                      "Register storm window"
                    )
                  }
                  className="ui-transition w-full rounded-lg bg-[var(--accent)] px-4 py-2.5 text-[15px] font-semibold text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] cursor-pointer"
                >
                  Register storm window
                </button>
              </div>
            </div>
          )}
        </section>

        {/* Section 3: Tabular Ledgers */}
        <section id="ledger" className="space-y-5">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
            <div className="space-y-1">
              <h2 className="font-display text-[22px] font-semibold tracking-[-0.02em] text-[var(--text-primary)]">
                Oracle windows and parametric policies
              </h2>
              <p className="text-[15px] text-[var(--text-muted)]">
                Live state fetched directly from SpaceWeatherOracle and SolarGridVault on StudioNet.
              </p>
            </div>

            <div
              role="tablist"
              aria-label="Ledger view"
              className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-0.5 self-start sm:self-auto"
            >
              <button
                role="tab"
                aria-selected={ledgerTab === "windows"}
                onClick={() => setLedgerTab("windows")}
                className={`ui-transition rounded-md px-3.5 py-1.5 text-[13px] font-medium cursor-pointer ${
                  ledgerTab === "windows"
                    ? "bg-[var(--bg-subtle)] text-[var(--accent)]"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                Storm windows ({windows.length})
              </button>
              <button
                role="tab"
                aria-selected={ledgerTab === "covers"}
                onClick={() => setLedgerTab("covers")}
                className={`ui-transition rounded-md px-3.5 py-1.5 text-[13px] font-medium cursor-pointer ${
                  ledgerTab === "covers"
                    ? "bg-[var(--bg-subtle)] text-[var(--accent)]"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                Parametric covers ({covers.length})
              </button>
            </div>
          </div>

          <div className="overflow-x-auto border border-[var(--border-hairline)] bg-[var(--bg-surface)]">
            {ledgerTab === "windows" ? (
              <table className="w-full min-w-[740px] border-collapse text-left">
                <thead>
                  <tr className="border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)]/70 text-[13px] font-medium text-[var(--text-muted)]">
                    <th className="px-4 py-3">Window</th>
                    <th className="px-4 py-3">UTC observation span</th>
                    <th className="px-4 py-3">Strike &amp; peak Kp</th>
                    <th className="px-4 py-3">Status</th>
                    <th className="px-4 py-3 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-hairline)] text-[15px]">
                  {windows.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="px-4 py-8 text-center text-[var(--text-muted)]">
                        {loading ? "Loading oracle windows..." : "No storm windows registered yet."}
                      </td>
                    </tr>
                  ) : (
                    windows.map((w) => (
                      <tr key={w.window_id} className="ui-transition hover:bg-[var(--bg-subtle)]/40">
                        <td className="px-4 py-3.5 align-top">
                          <div className="font-semibold text-[var(--text-primary)]">{w.window_id}</div>
                          <div className="text-[13px] text-[var(--text-muted)]">{w.label}</div>
                        </td>
                        <td className="px-4 py-3.5 align-top text-[13px] text-[var(--text-muted)]">
                          <div>{w.start_utc}</div>
                          <div>to {w.end_utc} UTC</div>
                        </td>
                        <td className="px-4 py-3.5 align-top">
                          <div className="font-semibold text-[var(--text-primary)]">
                            Strike Kp &ge; {(w.kp_strike_e2 / 100).toFixed(2)}
                          </div>
                          <div className="text-[13px] text-[var(--text-muted)]">
                            {w.status !== "PENDING"
                              ? `Peak Kp ${(w.peak_kp_e2 / 100).toFixed(2)} (${w.sample_count} samples)${
                                  w.flare_class ? ` · Flare ${w.flare_class}` : ""
                                }`
                              : "Awaiting post-window seal"}
                          </div>
                        </td>
                        <td className="px-4 py-3.5 align-top">
                          <span
                            className={`inline-block whitespace-nowrap rounded px-2 py-0.5 text-[13px] font-medium ${statusCellClasses(
                              w.status
                            )}`}
                          >
                            {formatStatusLabel(w.status)}
                          </span>
                        </td>
                        <td className="px-4 py-3.5 align-top text-right text-[13px] font-medium whitespace-nowrap">
                          {w.status === "PENDING" ? (
                            <div className="inline-flex items-center gap-3 whitespace-nowrap">
                              <button
                                onClick={() => {
                                  setCoverWindowId(w.window_id);
                                  setWorkbenchTab("cover");
                                }}
                                className="ui-transition text-[var(--accent)] hover:underline cursor-pointer whitespace-nowrap"
                              >
                                Buy cover
                              </button>
                              <button
                                onClick={() =>
                                  runWrite(ORACLE_ADDRESS, "seal_storm_window", [w.window_id], `Seal ${w.window_id}`)
                                }
                                className="ui-transition text-[var(--quiet-fg)] hover:underline cursor-pointer whitespace-nowrap"
                              >
                                Seal (NOAA)
                              </button>
                            </div>
                          ) : (
                            <span className="text-[var(--text-muted)]">Finalized</span>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            ) : (
              <table className="w-full min-w-[740px] border-collapse text-left">
                <thead>
                  <tr className="border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)]/70 text-[13px] font-medium text-[var(--text-muted)]">
                    <th className="px-4 py-3">Policy</th>
                    <th className="px-4 py-3">Window &amp; strike</th>
                    <th className="px-4 py-3">Cover &amp; premium</th>
                    <th className="px-4 py-3">Status</th>
                    <th className="px-4 py-3 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-hairline)] text-[15px]">
                  {covers.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="px-4 py-8 text-center text-[var(--text-muted)]">
                        {loading ? "Loading vault covers..." : "No storm cover policies issued yet."}
                      </td>
                    </tr>
                  ) : (
                    covers.map((c) => (
                      <tr key={c.cover_id} className="ui-transition hover:bg-[var(--bg-subtle)]/40">
                        <td className="px-4 py-3.5 align-top">
                          <div className="font-semibold text-[var(--text-primary)]">{c.cover_id}</div>
                          <div className="text-[13px] text-[var(--text-muted)]">
                            {c.hedger.slice(0, 10)}...{c.hedger.slice(-4)}
                          </div>
                        </td>
                        <td className="px-4 py-3.5 align-top">
                          <div className="text-[var(--text-primary)]">{c.window_id}</div>
                          <div className="text-[13px] text-[var(--text-muted)]">
                            Strike Kp {(c.kp_strike_e2 / 100).toFixed(2)}
                          </div>
                        </td>
                        <td className="px-4 py-3.5 align-top">
                          <div className="font-semibold text-[var(--text-primary)]">{formatGen(c.cover_wei)}</div>
                          <div className="text-[13px] text-[var(--accent)]">
                            Premium {formatGen(c.premium_wei)}
                          </div>
                        </td>
                        <td className="px-4 py-3.5 align-top">
                          <span
                            className={`inline-block rounded px-2 py-0.5 text-[13px] font-medium ${statusCellClasses(
                              c.status
                            )}`}
                          >
                            {formatStatusLabel(c.status)}
                          </span>
                        </td>
                        <td className="px-4 py-3.5 align-top text-right text-[13px] font-medium">
                          {c.status === "ACTIVE" ? (
                            <button
                              onClick={() =>
                                runWrite(VAULT_ADDRESS, "settle_cover", [c.cover_id], `Settle ${c.cover_id}`)
                              }
                              className="ui-transition text-[var(--accent)] hover:underline cursor-pointer"
                            >
                              Settle cover
                            </button>
                          ) : (
                            <span className="text-[var(--text-muted)]">
                              {c.hedger_payout_wei && BigInt(c.hedger_payout_wei) > 0n
                                ? formatGen(c.hedger_payout_wei)
                                : "LP earned premium"}
                            </span>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            )}
          </div>
        </section>
      </main>

      <footer className="border-t border-[var(--border-hairline)] bg-[var(--bg-surface)] mt-12">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-4 px-4 py-5 text-[13px] text-[var(--text-muted)] sm:px-6">
          <span>SolarGridHedge on GenLayer StudioNet (Chain ID 61999)</span>
          <div className="flex items-center gap-5">
            <a
              href="https://github.com/wallechj/solargridhedge-genlayer"
              target="_blank"
              rel="noreferrer"
              className="ui-transition hover:text-[var(--text-primary)]"
            >
              Source repository
            </a>
            <a
              href={`${EXPLORER}/address/${VAULT_ADDRESS}`}
              target="_blank"
              rel="noreferrer"
              className="ui-transition hover:text-[var(--text-primary)]"
            >
              Vault explorer
            </a>
          </div>
        </div>
      </footer>
    </div>
  );
}
