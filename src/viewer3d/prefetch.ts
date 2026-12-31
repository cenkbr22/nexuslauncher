import { api } from "../api";

const prefetchedKeys = new Set<string>();
const pendingTimers = new Map<string, number>();

let cachedBaseUrl: string | null = null;
let cachedAtMs = 0;

async function resolveReadyBaseUrl(): Promise<string | null> {
  const now = Date.now();
  if (cachedBaseUrl && now - cachedAtMs < 15_000) {
    return cachedBaseUrl;
  }
  try {
    const st = await api.getViewer3DStatus();
    if (st.installed && !st.update_available && st.ready && st.base_url) {
      cachedBaseUrl = st.base_url.replace(/\/+$/, "");
      cachedAtMs = now;
      return cachedBaseUrl;
    }
    cachedBaseUrl = null;
    cachedAtMs = now;
  } catch {
    cachedBaseUrl = null;
  }
  return null;
}

/**
 * Silently warms Nexus3DExporter's RAM + disk manifest cache and any missing
 * on-demand chunks for a cosmetic when the user selects or hovers it.
 */
export function prefetchCosmetic3D(
  id: string | null | undefined,
  type: "outfit" | "emote" | "shoe" | "pickaxe" = "outfit",
  delayMs = 150
): void {
  const cleanId = id?.trim();
  if (!cleanId) return;
  const key = `${type}|${cleanId.toLowerCase()}`;
  if (prefetchedKeys.has(key) || pendingTimers.has(key)) return;

  const timer = window.setTimeout(async () => {
    pendingTimers.delete(key);
    if (prefetchedKeys.has(key)) return;
    const baseUrl = await resolveReadyBaseUrl();
    if (!baseUrl) return;
    prefetchedKeys.add(key);
    try {
      const url = `${baseUrl}/export-cosmetic?id=${encodeURIComponent(
        cleanId
      )}&type=${encodeURIComponent(type)}`;
      const res = await fetch(url);
      if (!res.ok) {
        prefetchedKeys.delete(key);
        return;
      }
      // Drain body so exporter finishes serialization cleanly
      await res.arrayBuffer();
    } catch {
      prefetchedKeys.delete(key);
      cachedBaseUrl = null;
    }
  }, delayMs);

  pendingTimers.set(key, timer);
}
