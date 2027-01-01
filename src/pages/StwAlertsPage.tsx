import { useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw, Loader2, Clock, CheckCircle2 } from "lucide-react";
import { api } from "../api";
import { AccountAvatar } from "../components/AccountAvatar";
import type { AccountSummary, StwAlertsOverview } from "../types";
import { errorMessage } from "../utils";

export const STW_ALERTS_ICON_URL = "https://bot.withsay.com/assets/stw.png";
const STW_BG_IMAGE_URL = "https://bot.withsay.com/assets/stw_stw.png";
const STW_PL_ICON_URL = "https://bot.withsay.com/assets/pl1.png";
const STW_VBUCKS_ICON_URL = "https://bot.withsay.com/assets/vbucks.png";
const STW_EMPTY_IMAGE_URL = "https://bot.withsay.com/assets/husky1.webp";
const STW_TICKET_FALLBACK_ICON = "https://bot.withsay.com/bilet.png";
const STW_LIGHTNING_ICON =
  "https://fortnite-api.com/images/cosmetics/br/bid_138_celestial/icon.png";

const MISSION_ICONS: Record<string, string> = {
  "2. Kategori Fırtınayla Savaş":
    "https://bot.withsay.com/assets/category21.png",
  "Verileri Al": "https://bot.withsay.com/assets/rtd1.png",
  "Fırtınayla Savaş": "https://bot.withsay.com/assets/fts1.png",
  "Sığınağı Tahliye Et": "https://bot.withsay.com/assets/ets1.png",
  "Yıldırım Hızıyla": "https://bot.withsay.com/assets/light1.png",
  "3. Kategori Fırtınayla Savaş":
    "https://bot.withsay.com/assets/category31.png",
  "4. Kategori Fırtınayla Savaş":
    "https://bot.withsay.com/assets/category41.png",
  "Sığınağı Onar": "https://bot.withsay.com/assets/rps1.png",
};

function getRegionVisual(theater: string): {
  skull: string;
  glow: string;
  accent: string;
} {
  const low = theater.toLowerCase();
  if (low.includes("stonewood") || low.includes("taşlıorman")) {
    return {
      skull: "https://bot.withsay.com/assets/skull_easy.png",
      glow: "drop-shadow(0 0 8px rgba(57, 255, 20, 0.75))",
      accent: "text-[#4ade80]",
    };
  }
  if (low.includes("plankerton") || low.includes("kalaslıevler")) {
    return {
      skull: "https://bot.withsay.com/assets/skull_mid.png",
      glow: "drop-shadow(0 0 8px rgba(250, 204, 21, 0.75))",
      accent: "text-[#facc15]",
    };
  }
  if (low.includes("canny") || low.includes("tekinli")) {
    return {
      skull: "https://bot.withsay.com/assets/skull_midp.png",
      glow: "drop-shadow(0 0 8px rgba(244, 63, 94, 0.75))",
      accent: "text-[#fb7185]",
    };
  }
  if (low.includes("twine") || low.includes("dikiz")) {
    return {
      skull: "https://bot.withsay.com/assets/skull_hard.png",
      glow: "drop-shadow(0 0 8px rgba(249, 115, 22, 0.8))",
      accent: "text-[#fb923c]",
    };
  }
  return {
    skull: "https://bot.withsay.com/assets/skull_easy.png",
    glow: "drop-shadow(0 0 6px rgba(57, 255, 20, 0.6))",
    accent: "text-[#4ade80]",
  };
}

function getTimeUntilUtcMidnight(): string {
  const now = new Date();
  const next = new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate() + 1,
      0,
      0,
      0
    )
  );
  const diffSec = Math.max(0, Math.floor((next.getTime() - now.getTime()) / 1000));
  const h = Math.floor(diffSec / 3600);
  const m = Math.floor((diffSec % 3600) / 60);
  const s = diffSec % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(
    s
  ).padStart(2, "0")}`;
}

interface StwAlertsPageProps {
  accounts: AccountSummary[];
  activeAccount: AccountSummary | null;
  onNotify: (
    type: "success" | "error" | "info",
    title: string,
    desc?: string
  ) => void;
}

export function StwAlertsPage({
  accounts,
  activeAccount,
  onNotify,
}: StwAlertsPageProps) {
  const [selectedAccountId, setSelectedAccountId] = useState<string>(
    activeAccount?.account_id ?? accounts[0]?.account_id ?? ""
  );
  const [data, setData] = useState<StwAlertsOverview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [countdown, setCountdown] = useState<string>(() =>
    getTimeUntilUtcMidnight()
  );

  useEffect(() => {
    const t = window.setInterval(() => {
      setCountdown(getTimeUntilUtcMidnight());
    }, 1000);
    return () => window.clearInterval(t);
  }, []);

  const prevActiveAccountIdRef = useRef<string | null>(
    activeAccount?.account_id ?? null
  );

  useEffect(() => {
    const nextActiveId = activeAccount?.account_id ?? null;
    if (nextActiveId && nextActiveId !== prevActiveAccountIdRef.current) {
      prevActiveAccountIdRef.current = nextActiveId;
      setSelectedAccountId(nextActiveId);
      return;
    }
    if (!selectedAccountId && nextActiveId) {
      setSelectedAccountId(nextActiveId);
    } else if (
      selectedAccountId &&
      accounts.length > 0 &&
      !accounts.some((a) => a.account_id === selectedAccountId)
    ) {
      setSelectedAccountId(nextActiveId ?? accounts[0].account_id);
    }
  }, [accounts, activeAccount, selectedAccountId]);

  const loadAlerts = useCallback(
    async (accId?: string) => {
      setLoading(true);
      setError(null);
      try {
        const res = await api.getStwMissionAlerts(accId || undefined);
        setData(res);
      } catch (err) {
        const msg = errorMessage(err);
        setError(msg);
        onNotify("error", "Harita uyarıları yüklenemedi", msg);
      } finally {
        setLoading(false);
      }
    },
    [onNotify]
  );

  useEffect(() => {
    loadAlerts(selectedAccountId || undefined);
  }, [selectedAccountId, loadAlerts]);

  const selectedAccObj =
    accounts.find((a) => a.account_id === selectedAccountId) ?? activeAccount;

  const completedCount = data
    ? data.missions.filter((m) => m.is_completed).length
    : 0;

  return (
    <div className="p-4 md:p-7 space-y-5 md:space-y-6 max-w-[1320px] mx-auto">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-white/[0.07]">
        <div>
          <h1 className="text-[22px] font-semibold tracking-tight text-[#f4f4f6] flex items-center gap-2.5">
            <img
              src={STW_ALERTS_ICON_URL}
              alt="Harita Uyarıları"
              className="w-7 h-7 object-contain shrink-0"
            />
            <span>Harita Uyarıları</span>
          </h1>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px] text-[#8a8a98] mt-1">
            <span>Bugünün V-Papel veren Dünyayı Kurtar görevleri.</span>
            <span className="text-white/20">·</span>
            <span className="inline-flex items-center gap-1 text-[#b4b4c0] tabular-nums">
              <Clock className="w-3.5 h-3.5 text-[#7d7d8a]" />
              Sıfırlanma: {countdown}
            </span>
            {data && (
              <>
                <span className="text-white/20">·</span>
                <span className="inline-flex items-center gap-1.5 text-[11.5px] text-[#2ecc71]">
                  <span className="w-1.5 h-1.5 rounded-full bg-[#2ecc71]" />
                  {data.source === "epic_live"
                    ? "Epic Canlı Veri"
                    : "Nexus API"}
                </span>
              </>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2">
          {accounts.length > 1 && (
            <div className="flex items-center gap-1.5 bg-[#13141b] border border-white/[0.08] rounded-[7px] px-2 h-8.5">
              {selectedAccObj && (
                <AccountAvatar account={selectedAccObj} size="xs" />
              )}
              <select
                value={selectedAccountId}
                onChange={(e) => setSelectedAccountId(e.target.value)}
                title="Tamamlanan görev kontrolü için hesap seçin"
                className="bg-transparent text-[12px] text-[#e4e6ef] font-medium focus:outline-none pr-1 cursor-pointer"
              >
                {accounts.map((acc) => (
                  <option
                    key={acc.account_id}
                    value={acc.account_id}
                    className="bg-[#13141b] text-[#f4f4f6]"
                  >
                    {acc.display_name}
                  </option>
                ))}
              </select>
            </div>
          )}

          <button
            onClick={() => loadAlerts(selectedAccountId || undefined)}
            disabled={loading}
            className="h-8.5 px-3 rounded-[7px] bg-[#13141b] hover:bg-[#1b1d28] border border-white/[0.08] text-[12px] text-[#e4e6ef] font-medium flex items-center gap-1.5 transition-colors disabled:opacity-45 cursor-pointer"
          >
            <RefreshCw
              className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`}
            />
            Yenile
          </button>
        </div>
      </div>

      {/* Loading */}
      {loading && !data ? (
        <div className="rounded-[10px] bg-[#16161b] border border-white/[0.07] py-16 flex flex-col items-center justify-center gap-3">
          <Loader2 className="w-6 h-6 text-[#0078f2] animate-spin" />
          <p className="text-[13px] text-[#9b9ba8]">STW haritası taranıyor...</p>
        </div>
      ) : error && !data ? (
        <div className="rounded-[10px] bg-[#16161b] border border-[#e5484d]/30 p-8 text-center space-y-3">
          <p className="text-[13.5px] text-[#e5484d] font-medium">{error}</p>
          <button
            onClick={() => loadAlerts(selectedAccountId || undefined)}
            className="h-8 px-4 rounded-[6px] bg-white/[0.08] hover:bg-white/[0.13] text-[12.5px] text-white font-medium"
          >
            Tekrar Dene
          </button>
        </div>
      ) : data && data.missions.length > 0 ? (
        <>
          {/* Total V-Bucks Summary Banner */}
          <div className="rounded-[10px] bg-[#13141b] border border-white/[0.08] px-5 py-4 flex flex-wrap items-center justify-between gap-4">
            <div>
              <h2 className="text-[15px] font-semibold text-[#f4f4f6]">
                Bugünün Toplam V-Papel Ödülü
              </h2>
              <p className="text-[12px] text-[#8d90a0] mt-0.5">
                Haritada {data.missions.length} V-Papel görevi mevcut
                {data.checked_account_name && completedCount > 0 && (
                  <span className="text-[#86efac] font-medium">
                    {" "}
                    · {data.checked_account_name}: {completedCount}/
                    {data.missions.length} tamamlandı
                  </span>
                )}
              </p>
            </div>
            <div className="flex items-center gap-2.5 bg-[#0e0f14] border border-white/[0.08] rounded-[8px] px-4 py-2">
              <img
                src={STW_VBUCKS_ICON_URL}
                alt="V-Papel"
                className="w-6.5 h-6.5 object-contain"
              />
              <span className="text-[24px] font-semibold text-white tabular-nums leading-none">
                {data.total_vbucks.toLocaleString("tr-TR")}
              </span>
            </div>
          </div>

          {/* Alerts Cards Grid */}
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {data.missions.map((m, idx) => {
              const missionIcon =
                MISSION_ICONS[m.mission_name] || STW_BG_IMAGE_URL;
              const region = getRegionVisual(m.theater);
              const extraRewards = m.rewards.filter((r) => !r.is_vbuck);

              return (
                <article
                  key={`${m.alert_guid}_${idx}`}
                  className={`rounded-[10px] bg-[#13141b] border overflow-hidden flex flex-col transition-colors ${
                    m.is_completed
                      ? "border-[#22c55e]/30"
                      : "border-white/[0.075] hover:border-white/[0.16]"
                  }`}
                >
                  {/* Card Visual Header */}
                  <div
                    className="relative h-32 bg-cover bg-center"
                    style={{ backgroundImage: `url('${STW_BG_IMAGE_URL}')` }}
                  >
                    <div className="absolute inset-0 bg-gradient-to-b from-black/25 via-[#13141b]/55 to-[#13141b]" />

                    {/* Top-left Power Level Badge */}
                    <div className="absolute top-3 left-3 px-2.5 py-1 rounded-[6px] bg-[#0c0d11]/88 border border-white/[0.12] flex items-center gap-1.5 text-[12.5px] font-bold text-[#7dd3fc] tabular-nums">
                      <img
                        src={STW_PL_ICON_URL}
                        alt="PL"
                        className="w-4 h-4 object-contain"
                      />
                      <span>{m.power_level}</span>
                    </div>

                    {/* Top-right V-Bucks + Completed Badges */}
                    <div className="absolute top-3 right-3 flex items-center gap-1.5">
                      {m.is_completed && (
                        <span className="px-2 py-1 rounded-[6px] bg-[#0c0d11]/90 border border-[#22c55e]/35 text-[#86efac] text-[11px] font-semibold inline-flex items-center gap-1">
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          Tamamlandı
                        </span>
                      )}
                      {m.vbucks > 0 && (
                        <div className="px-2.5 py-1 rounded-[6px] bg-[#f59e0b] text-[#0b0c10] text-[13px] font-bold flex items-center gap-1.5 tabular-nums">
                          <img
                            src={STW_VBUCKS_ICON_URL}
                            alt="V-Papel"
                            className="w-4 h-4 object-contain"
                          />
                          <span>{m.vbucks}</span>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Card Body */}
                  <div className="px-4 pb-4 -mt-5 relative z-10 flex-1 flex flex-col gap-3">
                    {/* Mission Title + Official Mission Icon */}
                    <div className="flex items-center gap-2.5">
                      <img
                        src={missionIcon}
                        alt={m.mission_name}
                        onError={(e) => {
                          (e.currentTarget as HTMLImageElement).src =
                            STW_BG_IMAGE_URL;
                        }}
                        className="w-8 h-8 object-contain shrink-0 drop-shadow-[0_2px_6px_rgba(0,0,0,0.75)]"
                      />
                      <h3 className="text-[15.5px] font-bold text-white tracking-tight leading-snug">
                        {m.mission_name}
                      </h3>
                    </div>

                    {/* Region Skull Pin & Zone Theme */}
                    <div className="rounded-[7px] bg-[#101014]/90 border border-white/[0.06] px-3 py-2 flex items-center gap-3">
                      <img
                        src={region.skull}
                        alt={m.theater}
                        className="w-8 h-8 object-contain shrink-0"
                        style={{ filter: region.glow }}
                      />
                      <div className="min-w-0 leading-tight">
                        <div
                          className={`text-[13px] font-semibold truncate ${region.accent}`}
                        >
                          {m.theater}
                        </div>
                        {m.zone_theme && m.zone_theme !== "Bilinmiyor" && (
                          <div className="text-[11.5px] text-[#9b9ba8] truncate mt-0.5">
                            {m.zone_theme}
                          </div>
                        )}
                      </div>
                    </div>

                    {/* Extra Rewards */}
                    {extraRewards.length > 0 && (
                      <div className="space-y-1.5">
                        {extraRewards.map((r, ridx) => {
                          const iconSrc = r.name.includes("Yıldırım")
                            ? STW_LIGHTNING_ICON
                            : STW_TICKET_FALLBACK_ICON;
                          return (
                            <div
                              key={`${r.name}_${ridx}`}
                              className="rounded-[6px] bg-[#1c1c23] border border-white/[0.06] px-2.5 py-1.5 flex items-center gap-2 text-[12px] text-[#d4d4dc]"
                            >
                              <img
                                src={iconSrc}
                                alt={r.name}
                                onError={(e) => {
                                  (
                                    e.currentTarget as HTMLImageElement
                                  ).style.display = "none";
                                }}
                                className="w-4 h-4 object-contain shrink-0"
                              />
                              <span className="truncate">
                                <strong className="text-white tabular-nums">
                                  {r.quantity.toLocaleString("tr-TR")}x
                                </strong>{" "}
                                {r.name}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        </>
      ) : (
        /* Empty State — Exact site illustration */
        <div className="rounded-[10px] bg-[#13141b] border border-white/[0.07] py-12 px-6 text-center flex flex-col items-center">
          <img
            src={STW_EMPTY_IMAGE_URL}
            alt="Bugün V-Papel görevi yok"
            className="w-52 h-52 rounded-[8px] object-cover mb-4"
          />
          <h2 className="text-[16px] font-semibold text-[#f4f4f6]">
            Bugün haritada V-Papel görevi bulunmuyor.
          </h2>
          <p className="text-[12.5px] text-[#8a8a98] mt-1">
            Harita uyarıları her gün saat 03:00&apos;te (UTC 00:00) otomatik
            yenilenir. Sonraki sıfırlanmaya:{" "}
            <strong className="text-[#d4d4dc] font-mono tabular-nums">
              {countdown}
            </strong>
          </p>
        </div>
      )}
    </div>
  );
}
