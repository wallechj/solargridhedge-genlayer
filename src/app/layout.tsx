import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "SolarGridHedge — NOAA Space Weather Parametric LP Vault on GenLayer",
  description:
    "Shared ERC-4626-style GEN liquidity pool with dynamic utilization pricing and live NOAA SWPC Kp-index / GOES X-ray geomagnetic storm settlement on GenLayer.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="dark">
      <body className="min-h-screen bg-slate-950 text-slate-100 antialiased selection:bg-amber-500/30">
        {children}
      </body>
    </html>
  );
}
