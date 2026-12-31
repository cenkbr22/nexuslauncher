import { convertFileSrc } from "@tauri-apps/api/core";

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(idx >= 3 ? 2 : idx >= 2 ? 1 : 0)} ${units[idx]}`;
}

export function formatSpeed(bps: number): string {
  if (!bps || bps <= 0) return "0 MB/s";
  const mbps = bps / (1024 * 1024);
  if (mbps >= 1) return `${mbps.toFixed(1)} MB/s`;
  const kbps = bps / 1024;
  return `${kbps.toFixed(0)} KB/s`;
}

export function formatDuration(seconds: number | null): string {
  if (seconds === null || seconds < 0 || !Number.isFinite(seconds)) {
    return "--:--";
  }
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  if (h > 0) {
    return `${h}sa ${m}dk`;
  }
  if (m > 0) {
    return `${m}dk ${s}sn`;
  }
  return `${s}sn`;
}

export function formatCountdown(seconds: number): string {
  const clamped = Math.max(0, Math.floor(seconds));
  const m = Math.floor(clamped / 60);
  const s = clamped % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function errorMessage(err: unknown): string {
  if (typeof err === "string") return err;
  if (err && typeof err === "object" && "message" in err) {
    return String((err as { message: unknown }).message);
  }
  return "Beklenmeyen bir hata oluştu.";
}

export interface FortniteInstalledAddon {
  id: string;
  tag: string;
  shortLabel: string;
  fullLabel: string;
  removable: boolean;
}

export function getFortniteInstalledAddons(
  installTags: string[] | undefined
): FortniteInstalledAddon[] {
  if (!installTags || installTags.length === 0) return [];
  const tagSet = new Set(installTags);
  const addons: FortniteInstalledAddon[] = [];
  if (tagSet.has("GFP_SaveTheWorldRoot")) {
    addons.push({
      id: "stw",
      tag: "GFP_SaveTheWorldRoot",
      shortLabel: "STW",
      fullLabel: "Dünyayı Kurtar",
      removable: true,
    });
  }
  if (tagSet.has("GFP_JunoRoot")) {
    addons.push({
      id: "lego",
      tag: "GFP_JunoRoot",
      shortLabel: "LEGO",
      fullLabel: "LEGO Fortnite",
      removable: true,
    });
  }
  if (tagSet.has("FortniteBRHigh")) {
    addons.push({
      id: "high",
      tag: "FortniteBRHigh",
      shortLabel: "Yüksek Kalite",
      fullLabel: "Yüksek Kalite Dokular",
      removable: false,
    });
  }
  if (tagSet.has("FortniteBREpic")) {
    addons.push({
      id: "epic",
      tag: "FortniteBREpic",
      shortLabel: "Epic Kalite",
      fullLabel: "Epic Kalite Dokular",
      removable: false,
    });
  }
  return addons;
}

function parseVersionParts(raw: string | null | undefined): {
  short: string;
  detailed: string;
} | null {
  if (!raw || !raw.trim()) return null;
  const s = raw.trim();
  const relMatch = s.match(/Release-([0-9]+(?:\.[0-9]+)*)/i);
  const clMatch = s.match(/CL-([0-9]+)/i);
  if (relMatch) {
    const short = `v${relMatch[1]}`;
    const detailed = clMatch ? `v${relMatch[1]} (${clMatch[1]})` : short;
    return { short, detailed };
  }
  const trimmed = s.replace(/-Windows$/i, "").replace(/^\+\+/, "");
  const short = trimmed.length > 18 ? trimmed.slice(0, 18) : trimmed;
  return { short, detailed: trimmed };
}

const CACHED_IMAGE_HOSTS = [
  "fortnite-api.com",
  "cdn2.unrealengine.com",
  "media.fortniteapi.io",
  "fortnite.gg",
  "bot.withsay.com",
  "epicgames.com",
];

/**
 * Routes trusted HTTPS Fortnite/Epic artwork URLs through the native Rust 3-tier
 * `shopimg://` cache protocol (L1 RAM -> L2 SSD -> L3 singleflight HTTP/2).
 * Falls back cleanly to the original URL outside Tauri or for non-allowlisted URLs.
 */
export function toCachedImageUrl(rawUrl: string | null | undefined): string {
  if (!rawUrl || !rawUrl.startsWith("https://")) return rawUrl ?? "";
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) {
    return rawUrl;
  }
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    const allowed = CACHED_IMAGE_HOSTS.some(
      (h) => host === h || host.endsWith(`.${h}`)
    );
    if (!allowed) return rawUrl;

    const bytes = new TextEncoder().encode(rawUrl);
    let bin = "";
    for (let i = 0; i < bytes.length; i++) {
      bin += String.fromCharCode(bytes[i]);
    }
    const b64 = btoa(bin)
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    return convertFileSrc(b64, "shopimg");
  } catch {
    return rawUrl;
  }
}

export function formatBuildVersionPair(
  installedRaw: string | null | undefined,
  remoteRaw: string | null | undefined
): { installed: string | null; remote: string | null } {
  const inst = parseVersionParts(installedRaw);
  const rem = parseVersionParts(remoteRaw);
  if (!inst && !rem) return { installed: null, remote: null };
  if (inst && rem && inst.short === rem.short && inst.detailed !== rem.detailed) {
    return { installed: inst.detailed, remote: rem.detailed };
  }
  return {
    installed: inst?.short ?? null,
    remote: rem?.short ?? null,
  };
}

export function sanitizeInstallFolderName(
  title: string,
  fallback: string
): string {
  const cleaned = title
    .replace(/[®™©]/g, "")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/g, "");
  return cleaned.length > 0 ? cleaned : fallback;
}

export function formatPlaytime(seconds: number | null | undefined): string {
  if (!seconds || seconds <= 0) return "";
  if (seconds < 60) return "< 1 dk";
  const totalMins = Math.floor(seconds / 60);
  if (totalMins < 60) return `${totalMins} dk`;
  const hours = Math.floor(seconds / 3600);
  const remMins = Math.floor((seconds % 3600) / 60);
  const hoursStr = hours.toLocaleString("tr-TR");
  return remMins > 0 ? `${hoursStr} sa ${remMins} dk` : `${hoursStr} sa`;
}

export function formatFreeGameTime(
  isoDate: string | null | undefined,
  mode: "ends" | "starts"
): string {
  if (!isoDate) return "";
  const ts = new Date(isoDate).getTime();
  if (Number.isNaN(ts)) return "";
  const diffMs = ts - Date.now();
  if (diffMs <= 0) {
    return mode === "ends" ? "Sona eriyor" : "Açılıyor";
  }
  const totalMins = Math.floor(diffMs / 60_000);
  const days = Math.floor(totalMins / (60 * 24));
  const hours = Math.floor((totalMins % (60 * 24)) / 60);
  const mins = totalMins % 60;
  if (days >= 1) {
    return mode === "ends"
      ? `${days} gün ${hours} sa kaldı`
      : `${days} gün ${hours} sa sonra`;
  }
  if (hours >= 1) {
    return mode === "ends"
      ? `${hours} sa ${mins} dk kaldı`
      : `${hours} sa ${mins} dk sonra`;
  }
  return mode === "ends" ? `${mins} dk kaldı` : `${mins} dk sonra`;
}
