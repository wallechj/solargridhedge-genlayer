import type { Metadata } from "next";
import { Bricolage_Grotesque, Instrument_Sans } from "next/font/google";
import "./globals.css";

const bricolage = Bricolage_Grotesque({
  subsets: ["latin"],
  weight: ["500", "600", "700"],
  variable: "--font-display",
  display: "swap",
});

const instrumentSans = Instrument_Sans({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700"],
  variable: "--font-sans",
  display: "swap",
});

export const metadata: Metadata = {
  title: "SolarGridHedge | NOAA Space Weather Parametric Reserve on GenLayer",
  description:
    "Shared native GEN liquidity pool with dynamic utilization pricing and live NOAA SWPC planetary K-index and GOES X-ray geomagnetic storm settlement on GenLayer.",
  icons: { icon: "/logo.svg" },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${bricolage.variable} ${instrumentSans.variable}`}>
      <body className="min-h-screen antialiased selection:bg-[#f59e0b]/25 selection:text-[#fef3c7]">
        {children}
      </body>
    </html>
  );
}
