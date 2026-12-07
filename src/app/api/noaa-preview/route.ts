import { NextResponse } from "next/server";

export async function GET() {
  try {
    const [kpRes, flareRes] = await Promise.all([
      fetch("https://services.swpc.noaa.gov/products/noaa-planetary-k-index.json", { next: { revalidate: 60 } }),
      fetch("https://services.swpc.noaa.gov/json/goes/primary/xray-flares-latest.json", { next: { revalidate: 60 } }),
    ]);
    const kpRaw = kpRes.ok ? await kpRes.json() : [];
    const flareRaw = flareRes.ok ? await flareRes.json() : [];
    const samples = Array.isArray(kpRaw)
      ? kpRaw.slice(-24).map((r: { time_tag?: string; Kp?: number; a_running?: number }) => ({
          time_tag: String(r.time_tag || "").slice(0, 16),
          kp: Number(r.Kp ?? 0),
          a_running: Number(r.a_running ?? 0),
        }))
      : [];
    const latestFlare = Array.isArray(flareRaw) && flareRaw[0] ? flareRaw[0] : null;
    const peakKp = samples.length ? Math.max(...samples.map((s) => s.kp)) : 0;
    const latestKp = samples.length ? samples[samples.length - 1].kp : 0;
    return NextResponse.json({
      samples,
      peakKp,
      latestKp,
      latestFlare: latestFlare
        ? {
            current_class: latestFlare.current_class,
            max_class: latestFlare.max_class,
            time_tag: latestFlare.time_tag,
            satellite: latestFlare.satellite,
          }
        : null,
    });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "NOAA fetch failed" }, { status: 500 });
  }
}
