import { useEffect, useMemo, useState } from "react";
import {
  Radio,
  Loader2,
  Square,
  RefreshCw,
  PauseCircle,
  AlertCircle,
  Check,
  ShieldCheck,
} from "lucide-react";
import { api } from "../api";
import { AccountAvatar } from "./AccountAvatar";
import type { AccountSummary, FortnitePresenceEntry } from "../types";
import { errorMessage } from "../utils";

export const PRESENCE_PLATFORMS: Array<{
  id: string;
  label: string;
  shortLabel: string;
}> = [
  { id: "WIN", label: "PC (Windows)", shortLabel: "PC" },
  { id: "PS5", label: "PlayStation 5", shortLabel: "PS5" },
  { id: "PSN", label: "PlayStation 4", shortLabel: "PS4" },
  { id: "XSX", label: "Xbox Series X|S", shortLabel: "Xbox X|S" },
  { id: "XBL", label: "Xbox One", shortLabel: "Xbox" },
  { id: "SWT", label: "Nintendo Switch", shortLabel: "Switch" },
  { id: "AND", label: "Android", shortLabel: "Android" },
  { id: "IOS", label: "iOS", shortLabel: "iOS" },
];

export function FortnitePlatformIcon({
  platform,
  className = "w-4 h-4",
}: {
  platform: string;
  className?: string;
}) {
  const code = (platform || "WIN").toUpperCase();
  // Exact Fortnite friends-list PC tower + monitor icon
  if (code === "WIN" || code === "MAC") {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="currentColor"
        className={className}
        aria-hidden="true"
      >
        {/* Tower on left */}
        <path d="M2.5 4.2C2.5 3.54 3.04 3 3.7 3h3.6c.66 0 1.2.54 1.2 1.2v15.6c0 .66-.54 1.2-1.2 1.2H3.7c-.66 0-1.2-.54-1.2-1.2V4.2zm1.8 2.1v1.4h2.4V6.3H4.3zm0 2.7v1.1h2.4V9H4.3zm1.2 7.2a1 1 0 1 0 0 2 1 1 0 0 0 0-2z" />
        {/* Monitor on right */}
        <path d="M10.2 6.8c0-.72.58-1.3 1.3-1.3h8.7c.72 0 1.3.58 1.3 1.3v8.4c0 .72-.58 1.3-1.3 1.3h-3.4v2h1.9c.44 0 .8.36.8.8s-.36.8-.8.8h-5.6c-.44 0-.8-.36-.8-.8s.36-.8.8-.8h1.9v-2h-3.5c-.72 0-1.3-.58-1.3-1.3V6.8zm1.9.6v7.2h7.5V7.4h-7.5z" />
      </svg>
    );
  }
  if (code === "PS5" || code === "PSN") {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="currentColor"
        className={className}
        aria-hidden="true"
      >
        <path d="M9.6 4.2v14.5l2.8 1V8.6c0-.8.3-1.2.9-1 .7.2 1 .8 1 1.7v4.3c1.8.9 3.3.2 3.3-2.2 0-2.3-1.1-3.6-3.7-4.6L9.6 4.2zm-1.1 10.6-4.4 1.6c-.9.3-1.3.9-1.1 1.6.2.8 1.1 1.2 2.4.9l3.1-1.1v-3zm6.6 1.2c-.8-.3-1.6-.4-2.5-.3v2.5l1.2.4c1.2.4 2.4.5 3.6.1l2.8-1c.8-.3 1.1-.8.9-1.4-.2-.7-1.1-1-2.5-.6l-3.5 1.2v-.9z" />
      </svg>
    );
  }
  if (code === "XSX" || code === "XBL") {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="currentColor"
        className={className}
        aria-hidden="true"
      >
        <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm0 2c1.45 0 2.81.39 3.98 1.07-1.26.47-2.66 1.38-3.98 2.58-1.32-1.2-2.72-2.11-3.98-2.58A7.96 7.96 0 0 1 12 4zm-6.1 2.75c1.55.83 3.24 2.26 4.69 4.02-1.76 2.13-3.17 4.46-3.74 6.13A7.95 7.95 0 0 1 4 12c0-2.01.74-3.85 1.9-5.25zm12.2 0A7.95 7.95 0 0 1 20 12c0 1.88-.65 3.61-1.74 4.98-.57-1.67-1.99-4.01-3.75-6.16 1.44-1.78 3.04-3.22 4.59-4.07zM12 12.1c1.75 1.86 3.31 4.19 4.08 6.14A7.96 7.96 0 0 1 12 20c-1.48 0-2.86-.4-4.05-1.1.76-1.96 2.31-4.94 4.05-6.8z" />
      </svg>
    );
  }
  if (code === "SWT") {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="currentColor"
        className={className}
        aria-hidden="true"
      >
        <path d="M10.5 3.5H7.2A3.7 3.7 0 0 0 3.5 7.2v9.6a3.7 3.7 0 0 0 3.7 3.7h3.3V3.5zm-1.9 15.1H7.2a1.8 1.8 0 0 1-1.8-1.8V7.2a1.8 1.8 0 0 1 1.8-1.8h1.4v13.2zM7.1 8.1a1.3 1.3 0 1 0 0 2.6 1.3 1.3 0 0 0 0-2.6zM16.8 3.5h-3.3v17h3.3a3.7 3.7 0 0 0 3.7-3.7V7.2a3.7 3.7 0 0 0-3.7-3.7zm-.2 11.4a1.4 1.4 0 1 1 0-2.8 1.4 1.4 0 0 1 0 2.8z" />
      </svg>
    );
  }
  // Mobile (Android / iOS)
  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      className={className}
      aria-hidden="true"
    >
      <path d="M8 2.5h8A2.5 2.5 0 0 1 18.5 5v14a2.5 2.5 0 0 1-2.5 2.5H8A2.5 2.5 0 0 1 5.5 19V5A2.5 2.5 0 0 1 8 2.5zm0 2A.5.5 0 0 0 7.5 5v12.5h9V5a.5.5 0 0 0-.5-.5H8zm4 15.5a1 1 0 1 0 0-2 1 1 0 0 0 0 2z" />
    </svg>
  );
}

const STATUS_PRESETS = [
  "Nexus Launcher",
  "AFK",
  "1v1 Gel",
  "Lobi Bekliyor",
  "Yayın / Video",
  "Turnuva Antrenmanı",
];

interface CustomStatusPanelProps {
  accounts: AccountSummary[];
  selectedAccountId: string;
  onSelectAccount?: (accountId: string) => void;
  statuses: FortnitePresenceEntry[];
  onStatusesChange: (next: FortnitePresenceEntry[]) => void;
  onNotify: (
    type: "success" | "error" | "info",
    title: string,
    desc?: string
  ) => void;
}

export function CustomStatusPanel({
  accounts,
  selectedAccountId,
  onSelectAccount,
  statuses,
  onStatusesChange,
  onNotify,
}: CustomStatusPanelProps) {
  const targetAccount = useMemo(
    () =>
      accounts.find((a) => a.account_id === selectedAccountId) ??
      accounts[0] ??
      null,
    [accounts, selectedAccountId]
  );

  const activeEntryForSelected = useMemo(
    () =>
      targetAccount
        ? statuses.find((s) => s.account_id === targetAccount.account_id) ??
          null
        : null,
    [statuses, targetAccount]
  );

  const [statusText, setStatusText] = useState(
    activeEntryForSelected?.status_text || "Nexus Launcher"
  );
  const [availability, setAvailability] = useState<"online" | "away">(
    activeEntryForSelected?.availability === "away" ? "away" : "online"
  );
  const [platform, setPlatform] = useState<string>(
    activeEntryForSelected?.platform || "WIN"
  );
  const [autoPause, setAutoPause] = useState<boolean>(
    activeEntryForSelected?.auto_pause_on_game ?? true
  );
  const [submitting, setSubmitting] = useState(false);
  const [stoppingId, setStoppingId] = useState<string | null>(null);

  useEffect(() => {
    if (activeEntryForSelected) {
      setStatusText(activeEntryForSelected.status_text);
      setAvailability(
        activeEntryForSelected.availability === "away" ? "away" : "online"
      );
      setPlatform(activeEntryForSelected.platform || "WIN");
      setAutoPause(activeEntryForSelected.auto_pause_on_game);
    }
  }, [activeEntryForSelected?.account_id]);

  const refreshStatuses = async () => {
    try {
      const list = await api.getFortniteCustomStatuses();
      onStatusesChange(list);
    } catch {
      // ignore
    }
  };

  const handleApply = async () => {
    if (!targetAccount) return;
    const clean = statusText.trim();
    if (!clean) {
      onNotify("error", "Durum metni boş olamaz");
      return;
    }
    setSubmitting(true);
    try {
      const updated = await api.setFortniteCustomStatus({
        accountId: targetAccount.account_id,
        statusText: clean,
        availability,
        platform,
        autoPauseOnGame: autoPause,
      });
      const list = await api.getFortniteCustomStatuses();
      onStatusesChange(list);
      onNotify(
        "success",
        activeEntryForSelected?.state === "active"
          ? "Fortnite durumu güncellendi"
          : "Fortnite özel durumu aktif",
        `${updated.display_name}: ${updated.status_text}`
      );
    } catch (err) {
      onNotify("error", "Durum ayarlanamadı", errorMessage(err));
      await refreshStatuses();
    } finally {
      setSubmitting(false);
    }
  };

  const handleStop = async (accountId: string, displayName?: string) => {
    setStoppingId(accountId);
    try {
      const list = await api.clearFortniteCustomStatus(accountId);
      onStatusesChange(list);
      onNotify("info", "Özel durum kapatıldı", displayName);
    } catch (err) {
      onNotify("error", "Durum kapatılamadı", errorMessage(err));
    } finally {
      setStoppingId(null);
    }
  };

  const handleStopAll = async () => {
    setStoppingId("__all__");
    try {
      await api.clearAllFortniteCustomStatuses();
      onStatusesChange([]);
      onNotify("info", "Tüm özel durumlar kapatıldı");
    } catch (err) {
      onNotify("error", "Durumlar kapatılamadı", errorMessage(err));
    } finally {
      setStoppingId(null);
    }
  };

  const isSelectedLive = activeEntryForSelected?.state === "active";

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
      {/* Left: Composer + 1:1 Fortnite In-Game Friend-List Preview */}
      <div className="lg:col-span-7 space-y-4">
        <div className="rounded-[12px] bg-[#13141b] border border-white/[0.065] p-5 space-y-5">
          <div className="flex items-start justify-between gap-3">
            <div>
              <div className="flex items-center gap-2">
                <Radio className="w-4 h-4 text-[#63f55b]" />
                <h3 className="text-[14px] font-semibold text-[#f4f4f6]">
                  Fortnite İçi Özel Durum
                </h3>
              </div>
              <p className="text-[12px] text-[#787b8a] mt-1 leading-relaxed">
                Oyun açık değilken bile Fortnite arkadaş listende istediğin özel
                durum yazısını ve platform simgesini gösterir.
              </p>
            </div>
            {isSelectedLive && (
              <span className="shrink-0 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[6px] bg-emerald-500/12 border border-emerald-500/25 text-emerald-300 text-[11px] font-semibold">
                <span className="w-1.5 h-1.5 rounded-full bg-[#63f55b] animate-pulse" />
                Yayında
              </span>
            )}
          </div>

          {/* 1:1 Authentic Fortnite In-Game Friends List Row Preview */}
          {targetAccount && (
            <div className="space-y-1.5">
              <div className="text-[10px] font-semibold uppercase tracking-[0.07em] text-[#606474]">
                Oyun İçi Önizleme
              </div>
              <div
                className="rounded-[10px] px-4 py-3 flex items-center gap-3.5 border border-white/[0.06] select-none shadow-[inset_0_1px_0_rgba(255,255,255,0.04)]"
                style={{
                  background:
                    "linear-gradient(90deg, #121a30 0%, #10172b 55%, #0e1526 100%)",
                }}
              >
                {/* Circular Skin Avatar + Fortnite Lime/Amber Presence Dot */}
                <div className="relative w-[46px] h-[46px] shrink-0">
                  <div
                    className="w-full h-full rounded-full overflow-hidden flex items-center justify-center"
                    style={{
                      background: targetAccount.rarity_color
                        ? `radial-gradient(circle at 50% 30%, ${targetAccount.rarity_color}, #4a340b 100%)`
                        : "radial-gradient(circle at 50% 30%, #d4961a 0%, #7d5209 100%)",
                    }}
                  >
                    {targetAccount.avatar_url ? (
                      <img
                        src={targetAccount.avatar_url}
                        alt={targetAccount.display_name}
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      <span className="text-[16px] font-extrabold text-white">
                        {targetAccount.display_name.slice(0, 1).toUpperCase()}
                      </span>
                    )}
                  </div>
                  <span
                    className="absolute -bottom-[1px] -right-[1px] w-[14px] h-[14px] rounded-full border-[2.5px] border-[#11192e]"
                    style={{
                      backgroundColor:
                        availability === "away" ? "#f5a623" : "#63f55b",
                    }}
                  />
                </div>

                {/* Display Name + Platform Icon + Muted Slate Status Text */}
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="text-[16px] font-extrabold tracking-[-0.015em] text-white truncate leading-tight">
                      {targetAccount.display_name}
                    </span>
                    <FortnitePlatformIcon
                      platform={platform}
                      className="w-[15px] h-[15px] text-white/95 shrink-0 translate-y-[0.5px]"
                    />
                  </div>
                  <div className="text-[13px] font-medium text-[#7b849e] truncate leading-snug mt-[1px]">
                    {statusText.trim() || "Durum metni yaz..."}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Status Text Input */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <label className="text-[12px] font-medium text-[#c8cad6]">
                Durum Metni
              </label>
              <span className="text-[11px] tabular-nums text-[#656878]">
                {statusText.length} / 128
              </span>
            </div>
            <input
              type="text"
              maxLength={128}
              value={statusText}
              onChange={(e) => setStatusText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !submitting) handleApply();
              }}
              placeholder="Örn: AFK · 1v1 Gel"
              className="w-full h-9.5 px-3.5 rounded-[8px] bg-[#0e0f15] border border-white/[0.09] text-[13px] text-[#f4f4f6] placeholder:text-[#555868] focus:outline-none focus:border-white/[0.26]"
            />

            {/* Quick Presets */}
            <div className="flex flex-wrap gap-1.5 pt-1">
              {STATUS_PRESETS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => setStatusText(preset)}
                  className={`h-6.5 px-2.5 rounded-[6px] border text-[11px] font-medium transition-colors cursor-pointer ${
                    statusText === preset
                      ? "bg-white/[0.11] border-white/[0.22] text-white"
                      : "bg-[#0e0f15] border-white/[0.06] text-[#8d90a0] hover:text-white hover:border-white/[0.14]"
                  }`}
                >
                  {preset}
                </button>
              ))}
            </div>
          </div>

          {/* Platform Selector */}
          <div className="space-y-1.5">
            <div className="text-[11.5px] font-medium text-[#8d90a0]">
              Görünen Platform
            </div>
            <div className="grid grid-cols-4 gap-1.5">
              {PRESENCE_PLATFORMS.map((p) => {
                const selected = platform.toUpperCase() === p.id;
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => setPlatform(p.id)}
                    title={p.label}
                    className={`h-8 px-2 rounded-[7px] border text-[11.5px] font-medium inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
                      selected
                        ? "bg-white/[0.11] border-white/[0.24] text-white"
                        : "bg-[#0d0e13] border-white/[0.06] text-[#8d90a0] hover:text-white hover:border-white/[0.15]"
                    }`}
                  >
                    <FortnitePlatformIcon
                      platform={p.id}
                      className="w-3.5 h-3.5 shrink-0"
                    />
                    <span className="truncate">{p.shortLabel}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Availability + Auto-Pause Row */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-0.5">
            <div className="space-y-1.5">
              <div className="text-[11.5px] font-medium text-[#8d90a0]">
                Görünürlük
              </div>
              <div className="grid grid-cols-2 gap-1.5 p-1 rounded-[8px] bg-[#0d0e13] border border-white/[0.06]">
                <button
                  type="button"
                  onClick={() => setAvailability("online")}
                  className={`h-7.5 rounded-[6px] text-[12px] font-medium flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
                    availability === "online"
                      ? "bg-white/[0.1] text-white"
                      : "text-[#787b8a] hover:text-[#d4d6e0]"
                  }`}
                >
                  <span className="w-2 h-2 rounded-full bg-[#63f55b]" />
                  Çevrimiçi
                </button>
                <button
                  type="button"
                  onClick={() => setAvailability("away")}
                  className={`h-7.5 rounded-[6px] text-[12px] font-medium flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
                    availability === "away"
                      ? "bg-white/[0.1] text-white"
                      : "text-[#787b8a] hover:text-[#d4d6e0]"
                  }`}
                >
                  <span className="w-2 h-2 rounded-full bg-[#f5a623]" />
                  Dışarıda
                </button>
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="text-[11.5px] font-medium text-[#8d90a0]">
                Akıllı Oyun Koruması
              </div>
              <button
                type="button"
                onClick={() => setAutoPause((v) => !v)}
                className={`w-full h-[38px] px-3 rounded-[8px] border text-[12px] font-medium flex items-center justify-between transition-colors cursor-pointer ${
                  autoPause
                    ? "bg-emerald-500/8 border-emerald-500/25 text-[#d4f7df]"
                    : "bg-[#0d0e13] border-white/[0.07] text-[#8d90a0]"
                }`}
              >
                <span className="inline-flex items-center gap-1.5 truncate">
                  <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">Oyuna girince duraklat</span>
                </span>
                <span
                  className={`w-4 h-4 rounded flex items-center justify-center shrink-0 ${
                    autoPause
                      ? "bg-emerald-500 text-[#07150c]"
                      : "bg-white/[0.08] text-transparent"
                  }`}
                >
                  <Check className="w-3 h-3" />
                </span>
              </button>
            </div>
          </div>

          {/* Action Buttons */}
          <div className="flex flex-wrap items-center gap-2.5 pt-1">
            <button
              type="button"
              onClick={handleApply}
              disabled={submitting || !targetAccount || !statusText.trim()}
              className="h-9.5 px-4 rounded-[8px] bg-[#f4f4f6] hover:bg-white text-[#0b0c10] text-[12.5px] font-semibold inline-flex items-center gap-2 transition-colors disabled:opacity-40 cursor-pointer"
            >
              {submitting ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Radio className="w-3.5 h-3.5" />
              )}
              {isSelectedLive ? "Anlık Güncelle" : "Durumu Başlat"}
            </button>

            {activeEntryForSelected && targetAccount && (
              <button
                type="button"
                onClick={() =>
                  handleStop(
                    targetAccount.account_id,
                    targetAccount.display_name
                  )
                }
                disabled={stoppingId === targetAccount.account_id}
                className="h-9.5 px-3.5 rounded-[8px] bg-[#ef4444]/12 hover:bg-[#ef4444]/20 border border-[#ef4444]/28 text-[#fca5a5] text-[12.5px] font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer"
              >
                {stoppingId === targetAccount.account_id ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Square className="w-3 h-3 fill-current" />
                )}
                Durumu Kapat
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Right: All Active Account Broadcasts */}
      <div className="lg:col-span-5">
        <div className="rounded-[12px] bg-[#13141b] border border-white/[0.065] p-5 h-full flex flex-col">
          <div className="flex items-center justify-between gap-2 pb-3.5 border-b border-white/[0.06]">
            <div>
              <h4 className="text-[13px] font-semibold text-[#f4f4f6]">
                Aktif Durumlar
              </h4>
              <p className="text-[11.5px] text-[#787b8a] mt-0.5">
                Aynı anda birden fazla hesapta çalıştırabilirsin
              </p>
            </div>
            <div className="flex items-center gap-1.5">
              {statuses.length > 1 && (
                <button
                  type="button"
                  onClick={handleStopAll}
                  disabled={stoppingId === "__all__"}
                  className="h-7 px-2.5 rounded-[6px] bg-[#ef4444]/12 hover:bg-[#ef4444]/20 border border-[#ef4444]/25 text-[#fca5a5] text-[11px] font-medium cursor-pointer"
                >
                  Tümünü Durdur
                </button>
              )}
              <button
                type="button"
                onClick={refreshStatuses}
                title="Durumları yenile"
                className="w-7 h-7 rounded-[6px] bg-white/[0.04] hover:bg-white/[0.09] text-[#8d90a0] hover:text-white flex items-center justify-center transition-colors cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          {statuses.length === 0 ? (
            <div className="flex-1 flex flex-col items-center justify-center py-10 text-center">
              <div className="w-10 h-10 rounded-[10px] bg-white/[0.04] border border-white/[0.06] flex items-center justify-center mb-3">
                <Radio className="w-4 h-4 text-[#606474]" />
              </div>
              <div className="text-[12.5px] font-medium text-[#b4b7c5]">
                Aktif özel durum yok
              </div>
              <p className="text-[11.5px] text-[#6d7080] mt-1 max-w-[240px]">
                Soldan bir durum metni ve platform seçip başlattığında burada
                canlı olarak görünür.
              </p>
            </div>
          ) : (
            <div className="mt-3 space-y-2">
              {statuses.map((entry) => {
                const acc = accounts.find(
                  (a) => a.account_id === entry.account_id
                );
                const isPaused = entry.state === "paused_for_game";
                const isErr = entry.state === "error";
                const isActive = entry.state === "active";
                return (
                  <div
                    key={entry.account_id}
                    onClick={() => onSelectAccount?.(entry.account_id)}
                    className={`p-3 rounded-[9px] border transition-colors cursor-pointer ${
                      entry.account_id === targetAccount?.account_id
                        ? "bg-white/[0.05] border-white/[0.14]"
                        : "bg-[#0e0f15] border-white/[0.06] hover:border-white/[0.12]"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2.5">
                      <div className="flex items-center gap-2.5 min-w-0">
                        {acc ? (
                          <AccountAvatar account={acc} size="sm" />
                        ) : (
                          <div className="w-7 h-7 rounded-[6px] bg-[#1f212d] flex items-center justify-center text-[11px] font-semibold text-[#c8cad6] shrink-0">
                            {entry.display_name.slice(0, 1).toUpperCase()}
                          </div>
                        )}
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="text-[12.5px] font-semibold text-[#f4f4f6] truncate">
                              {entry.display_name}
                            </span>
                            <FortnitePlatformIcon
                              platform={entry.platform || "WIN"}
                              className="w-3.5 h-3.5 text-[#c8cad6] shrink-0"
                            />
                            {isActive && (
                              <span
                                className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                                  entry.availability === "away"
                                    ? "bg-[#f5a623]"
                                    : "bg-[#63f55b] animate-pulse"
                                }`}
                              />
                            )}
                            {isPaused && (
                              <span className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-amber-500/12 text-amber-300">
                                <PauseCircle className="w-2.5 h-2.5" />
                                Oyunda duraklatıldı
                              </span>
                            )}
                            {isErr && (
                              <span className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-red-500/12 text-red-300">
                                <AlertCircle className="w-2.5 h-2.5" />
                                Hata
                              </span>
                            )}
                          </div>
                          <div className="text-[11.5px] text-[#7b849e] truncate mt-0.5">
                            {entry.status_text}
                          </div>
                          {entry.last_error && (
                            <div className="text-[10.5px] text-red-300/90 truncate mt-0.5">
                              {entry.last_error}
                            </div>
                          )}
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleStop(entry.account_id, entry.display_name);
                        }}
                        disabled={stoppingId === entry.account_id}
                        title="Özel durumu kapat"
                        className="w-7 h-7 rounded-[6px] bg-white/[0.04] hover:bg-[#ef4444]/20 text-[#8d90a0] hover:text-[#fca5a5] flex items-center justify-center shrink-0 transition-colors cursor-pointer"
                      >
                        {stoppingId === entry.account_id ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Square className="w-2.5 h-2.5 fill-current" />
                        )}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
