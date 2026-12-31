import { useEffect, useState } from "react";
import {
  Radio,
  RefreshCw,
  Check,
  Copy,
  Zap,
  AlertCircle,
  Loader2,
} from "lucide-react";
import type { AccountSummary, FortniteMatchInfo } from "../types";

interface LiveMatchCardProps {
  account: AccountSummary | null;
  matchInfo: FortniteMatchInfo | null;
  initialLoading: boolean;
  refreshing: boolean;
  error: string | null;
  autoRefresh: boolean;
  onToggleAutoRefresh: () => void;
  onRefreshNow: () => void;
}

function formatTimeShort(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString("tr-TR", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function LiveMatchCard({
  account,
  matchInfo,
  initialLoading,
  refreshing,
  error,
  autoRefresh,
  onToggleAutoRefresh,
  onRefreshNow,
}: LiveMatchCardProps) {
  const [copiedKey, setCopiedKey] = useState(false);
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
  }, [matchInfo?.image_url]);

  const handleCopyCode = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(true);
      window.setTimeout(() => setCopiedKey(false), 1500);
    } catch {
      // ignore clipboard errors
    }
  };

  const checkedTime = formatTimeShort(matchInfo?.checked_at);

  const Controls = (
    <div className="flex items-center gap-2 shrink-0">
      {checkedTime && (
        <span
          title="Son kontrol"
          className="hidden sm:inline text-[11px] font-mono text-[#606474] tabular-nums mr-0.5"
        >
          {checkedTime}
        </span>
      )}

      <button
        type="button"
        onClick={onToggleAutoRefresh}
        title={autoRefresh ? "Otomatik güncellemeyi kapat" : "Otomatik güncellemeyi aç"}
        className="h-7.5 px-2.5 rounded-[7px] bg-white/[0.04] hover:bg-white/[0.08] border border-white/[0.07] flex items-center gap-2 text-[11.5px] text-[#9a9ca8] hover:text-[#f4f4f6] transition-colors cursor-pointer"
      >
        <span className="tabular-nums">Oto · 5 sn</span>
        <span
          className={`w-6 h-3.5 rounded-full p-0.5 flex items-center transition-colors ${
            autoRefresh
              ? "bg-[#22c55e] justify-end"
              : "bg-white/[0.15] justify-start"
          }`}
        >
          <span className="w-2.5 h-2.5 rounded-full bg-white" />
        </span>
      </button>

      <button
        type="button"
        onClick={onRefreshNow}
        disabled={refreshing}
        title="Maç bilgisini şimdi güncelle"
        className="h-7.5 px-2.5 rounded-[7px] bg-white/[0.06] hover:bg-[#f4f4f6] text-[#d4d6e0] hover:text-[#0b0c10] border border-white/[0.08] hover:border-transparent text-[11.5px] font-medium flex items-center gap-1.5 transition-colors disabled:opacity-45 cursor-pointer"
      >
        <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? "animate-spin" : ""}`} />
        <span>Güncelle</span>
      </button>
    </div>
  );

  // ── 1. Initial Loading ─────────────────────────────────────────────────────
  if (initialLoading && !matchInfo) {
    return (
      <section className="rounded-[12px] bg-[#13141b] border border-white/[0.065] px-5 py-3.5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 text-[13px] text-[#8d90a0]">
          <Loader2 className="w-4 h-4 animate-spin text-[#9a9ca8]" />
          <span>Maç durumu kontrol ediliyor...</span>
        </div>
        {Controls}
      </section>
    );
  }

  // ── 2. Error (no cached snapshot) ──────────────────────────────────────────
  if (error && !matchInfo) {
    return (
      <section className="rounded-[12px] bg-[#13141b] border border-[#ef4444]/25 px-5 py-3.5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <AlertCircle className="w-4 h-4 text-[#fca5a5] shrink-0" />
          <span className="text-[13px] text-[#e4e6ef] truncate">
            Maç bilgisi alınamadı
          </span>
        </div>
        {Controls}
      </section>
    );
  }

  // ── 3. Lobby / Idle (Minimal Single-Row Bar) ───────────────────────────────
  if (!matchInfo || !matchInfo.in_match) {
    return (
      <section className="rounded-[12px] bg-[#13141b] border border-white/[0.065] px-5 py-3.5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <span className="w-2 h-2 rounded-full bg-[#5a5d6d] shrink-0" />
          <span className="text-[13px] font-medium text-[#e4e6ef]">
            Canlı Maç
          </span>
          <span className="text-white/15">·</span>
          <span className="text-[12.5px] text-[#787b8a] truncate">
            {matchInfo?.display_name ?? account?.display_name ?? "Oyuncu"} şu an lobide
          </span>
          {error && (
            <span title={error} className="text-[11px] text-[#fca5a5] ml-1">
              (bağlantı hatası)
            </span>
          )}
        </div>
        {Controls}
      </section>
    );
  }

  // ── 4. Active Live Match (Clean Artwork + Scannable Inline Metrics) ────────
  const isStarted = matchInfo.started;
  const copyTarget = matchInfo.link_code || matchInfo.playlist_id || "";
  const showImage = Boolean(matchInfo.image_url) && !imgFailed;

  const playersDisplay =
    matchInfo.total_players !== null
      ? matchInfo.max_players !== null &&
        matchInfo.max_players >= matchInfo.total_players
        ? `${matchInfo.total_players} / ${matchInfo.max_players}`
        : `${matchInfo.total_players}`
      : "—";

  return (
    <section className="rounded-[12px] bg-[#13141b] border border-white/[0.08] overflow-hidden">
      <div className="flex flex-col md:flex-row">
        {/* Clean 16:9 Artwork */}
        <div className="relative w-full md:w-[272px] lg:w-[310px] shrink-0 bg-[#0b0c10] border-b md:border-b-0 md:border-r border-white/[0.06] aspect-video md:aspect-auto md:min-h-[168px] overflow-hidden">
          {showImage ? (
            <img
              src={matchInfo.image_url!}
              alt={matchInfo.title ?? "Oyun Modu"}
              onError={() => setImgFailed(true)}
              className="w-full h-full object-cover"
            />
          ) : (
            <div className="w-full h-full flex items-center justify-center bg-[#0e1017] text-[#5c6070]">
              <Radio className="w-6 h-6" />
            </div>
          )}

          <div className="absolute top-3 left-3">
            <span
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[6px] text-[11px] font-semibold bg-[#0c0d11]/90 border ${
                isStarted
                  ? "border-[#22c55e]/35 text-[#86efac]"
                  : "border-[#f59e0b]/35 text-[#fcd34d]"
              }`}
            >
              <span
                className={`w-1.5 h-1.5 rounded-full animate-pulse ${
                  isStarted ? "bg-[#22c55e]" : "bg-[#f59e0b]"
                }`}
              />
              {isStarted ? "Maçta" : "Hazırlık"}
            </span>
          </div>
        </div>

        {/* Clean Airy Telemetry Side */}
        <div className="flex-1 p-5 flex flex-col justify-between gap-4 min-w-0">
          {/* Top Title + Controls */}
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-[19px] font-semibold tracking-[-0.02em] text-[#f4f4f6] leading-tight">
                  {matchInfo.title || matchInfo.playlist_id || "Aktif Maç"}
                </h2>
                {matchInfo.sub_title && (
                  <span className="px-2 py-0.5 rounded-[5px] bg-white/[0.06] text-[11.5px] font-medium text-[#c8cad6]">
                    {matchInfo.sub_title}
                  </span>
                )}
              </div>

              {matchInfo.is_stw &&
                (matchInfo.stw_theater_name || matchInfo.stw_mission_name) && (
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12.5px] text-[#9a9ca8]">
                    {matchInfo.stw_theater_name && (
                      <span className="text-[#e4e6ef] font-medium">
                        {matchInfo.stw_theater_name}
                      </span>
                    )}
                    {matchInfo.stw_zone_theme && (
                      <>
                        <span className="text-white/20">·</span>
                        <span>{matchInfo.stw_zone_theme}</span>
                      </>
                    )}
                    {matchInfo.stw_power_level && (
                      <>
                        <span className="text-white/20">·</span>
                        <span className="inline-flex items-center gap-0.5 text-[#fcd34d] font-semibold tabular-nums">
                          <Zap className="w-3.5 h-3.5" />
                          {matchInfo.stw_power_level}
                        </span>
                      </>
                    )}
                    {matchInfo.stw_mission_name && (
                      <>
                        <span className="text-white/20">·</span>
                        <span className="text-[#d4d6e0]">
                          {matchInfo.stw_mission_name}
                        </span>
                      </>
                    )}
                  </div>
                )}
            </div>

            {Controls}
          </div>

          {/* Clean 3-Metric Hairline Strip (zero nested card clutter) */}
          <div className="grid grid-cols-3 gap-4 pt-3.5 border-t border-white/[0.06]">
            <div className="min-w-0">
              <div className="text-[11px] text-[#6d7080]">Oyuncu</div>
              <div className="text-[14px] font-semibold text-[#f4f4f6] tabular-nums mt-0.5 truncate">
                {playersDisplay}
              </div>
            </div>

            <div className="min-w-0">
              <div className="text-[11px] text-[#6d7080]">Bölge</div>
              <div
                title={matchInfo.region_display ?? undefined}
                className="text-[14px] font-semibold text-[#f4f4f6] mt-0.5 truncate"
              >
                {matchInfo.region_display || "—"}
              </div>
            </div>

            <button
              type="button"
              onClick={() => copyTarget && handleCopyCode(copyTarget)}
              disabled={!copyTarget}
              title={copyTarget ? `Kopyala: ${copyTarget}` : undefined}
              className="group text-left min-w-0 cursor-pointer disabled:cursor-default"
            >
              <div className="flex items-center gap-1.5 text-[11px] text-[#6d7080]">
                <span>{matchInfo.link_code ? "Ada Kodu" : "Playlist"}</span>
                {copyTarget &&
                  (copiedKey ? (
                    <Check className="w-3 h-3 text-[#22c55e]" />
                  ) : (
                    <Copy className="w-3 h-3 opacity-0 group-hover:opacity-100 text-[#9a9ca8] transition-opacity" />
                  ))}
              </div>
              <div className="text-[13px] font-mono text-[#d4d6e0] group-hover:text-white mt-0.5 truncate transition-colors">
                {copiedKey ? "Kopyalandı" : copyTarget || "—"}
              </div>
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
