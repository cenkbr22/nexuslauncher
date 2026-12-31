import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  ChevronDown,
  Plus,
  Check,
  Gamepad2,
  Sparkles,
  LayoutPanelLeft,
  Square,
  Radio,
  Loader2,
  ArrowRight,
} from "lucide-react";
import { useState, useRef, useEffect } from "react";
import { api } from "../api";
import type {
  AccountSummary,
  FortnitePresenceEntry,
  FortniteServerStatus,
  RunningGameInfo,
  UiTheme,
} from "../types";
import { errorMessage } from "../utils";
import { AccountAvatar } from "./AccountAvatar";
import { FortnitePlatformIcon, PRESENCE_PLATFORMS } from "./CustomStatusPanel";

const QUICK_STATUS_PRESETS = ["Nexus Launcher", "AFK", "1v1 Gel", "Lobi Bekliyor"];

interface TitleBarProps {
  uiTheme: UiTheme;
  isCinematicHome?: boolean;
  accounts: AccountSummary[];
  activeAccount: AccountSummary | null;
  runningGames: RunningGameInfo[];
  serverStatus: FortniteServerStatus | null;
  customStatuses: FortnitePresenceEntry[];
  onCustomStatusesChange: (next: FortnitePresenceEntry[]) => void;
  onOpenCustomStatusTab: () => void;
  onNotify: (
    type: "success" | "error" | "info",
    title: string,
    desc?: string
  ) => void;
  onToggleTheme: () => void;
  onRefreshServerStatus: () => void;
  onSwitchAccount: (accountId: string) => void;
  onOpenAddAccount: () => void;
  onStopGame?: (appName: string) => void;
}

export function TitleBar({
  uiTheme,
  accounts,
  activeAccount,
  runningGames,
  serverStatus,
  customStatuses,
  onCustomStatusesChange,
  onOpenCustomStatusTab,
  onNotify,
  onToggleTheme,
  onRefreshServerStatus,
  onSwitchAccount,
  onOpenAddAccount,
  onStopGame,
}: TitleBarProps) {
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const [statusPopoverOpen, setStatusPopoverOpen] = useState(false);
  const statusPopoverRef = useRef<HTMLDivElement>(null);
  const [quickText, setQuickText] = useState("Nexus Launcher");
  const [quickAvail, setQuickAvail] = useState<"online" | "away">("online");
  const [quickPlatform, setQuickPlatform] = useState<string>("WIN");
  const [quickBusy, setQuickBusy] = useState(false);

  const activeAccountStatus = activeAccount
    ? customStatuses.find((s) => s.account_id === activeAccount.account_id) ?? null
    : null;
  const liveStatuses = customStatuses.filter(
    (s) => s.state === "active" || s.state === "paused_for_game"
  );

  useEffect(() => {
    if (activeAccountStatus?.status_text) {
      setQuickText(activeAccountStatus.status_text);
      setQuickAvail(activeAccountStatus.availability === "away" ? "away" : "online");
      setQuickPlatform(activeAccountStatus.platform || "WIN");
    }
  }, [activeAccountStatus?.account_id, activeAccountStatus?.status_text, activeAccountStatus?.platform]);

  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (
        dropdownRef.current &&
        !dropdownRef.current.contains(e.target as Node)
      ) {
        setDropdownOpen(false);
      }
      if (
        statusPopoverRef.current &&
        !statusPopoverRef.current.contains(e.target as Node)
      ) {
        setStatusPopoverOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setDropdownOpen(false);
        setStatusPopoverOpen(false);
      }
    };
    document.addEventListener("mousedown", onClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onClick);
      document.removeEventListener("keydown", onKey);
    };
  }, []);

  const handleQuickApplyStatus = async () => {
    if (!activeAccount || !quickText.trim()) return;
    setQuickBusy(true);
    try {
      const res = await api.setFortniteCustomStatus({
        accountId: activeAccount.account_id,
        statusText: quickText.trim(),
        availability: quickAvail,
        platform: quickPlatform,
        autoPauseOnGame: true,
      });
      const list = await api.getFortniteCustomStatuses();
      onCustomStatusesChange(list);
      onNotify("success", "Fortnite özel durumu aktif", `${res.display_name}: ${res.status_text}`);
    } catch (err) {
      onNotify("error", "Özel durum ayarlanamadı", errorMessage(err));
    } finally {
      setQuickBusy(false);
    }
  };

  const handleQuickStopStatus = async (accountId: string, name?: string) => {
    setQuickBusy(true);
    try {
      const list = await api.clearFortniteCustomStatus(accountId);
      onCustomStatusesChange(list);
      onNotify("info", "Özel durum kapatıldı", name);
    } catch (err) {
      onNotify("error", "Durum kapatılamadı", errorMessage(err));
    } finally {
      setQuickBusy(false);
    }
  };

  const appWindow = getCurrentWindow();

  const statusPillAndPopover = activeAccount ? (
    <div className="relative" ref={statusPopoverRef}>
      <button
        type="button"
        onClick={() => {
          setDropdownOpen(false);
          setStatusPopoverOpen((v) => !v);
        }}
        title="Fortnite İçi Özel Durum Ayarla"
        className={`h-7 px-2.5 rounded-[7px] border text-[11.5px] font-medium flex items-center gap-1.5 transition-colors cursor-pointer ${
          liveStatuses.length > 0
            ? "bg-emerald-500/12 border-emerald-500/30 text-emerald-200 hover:bg-emerald-500/18"
            : "bg-[#13141b] border-white/[0.08] text-[#9a9ca8] hover:text-white hover:border-white/[0.16]"
        }`}
      >
        {liveStatuses.length > 0 ? (
          <span
            className={`w-1.5 h-1.5 rounded-full shrink-0 ${
              liveStatuses[0].state === "paused_for_game"
                ? "bg-[#f59e0b]"
                : liveStatuses[0].availability === "away"
                ? "bg-[#f59e0b]"
                : "bg-[#22c55e] animate-pulse"
            }`}
          />
        ) : (
          <Radio className="w-3.5 h-3.5 text-[#8d90a0]" />
        )}
        <span className="max-w-[130px] truncate">
          {liveStatuses.length > 1
            ? `${liveStatuses.length} Özel Durum`
            : liveStatuses.length === 1
            ? liveStatuses[0].status_text
            : "Özel Durum"}
        </span>
      </button>

      {statusPopoverOpen && (
        <div className="absolute right-0 mt-1.5 w-[300px] rounded-[11px] bg-[#13141b] border border-white/[0.12] shadow-2xl shadow-black/80 p-3.5 z-50 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[#f4f4f6]">
              <Radio className="w-3.5 h-3.5 text-[#22c55e]" />
              <span>Fortnite Özel Durum</span>
            </div>
            <span className="text-[10.5px] text-[#787b8a] truncate max-w-[120px]">
              {activeAccount.display_name}
            </span>
          </div>

          <input
            type="text"
            maxLength={128}
            value={quickText}
            onChange={(e) => setQuickText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !quickBusy) handleQuickApplyStatus();
            }}
            placeholder="Arkadaş listesinde görünecek durum..."
            className="w-full h-8.5 px-2.5 rounded-[7px] bg-[#0c0d12] border border-white/[0.09] text-[12px] text-[#f4f4f6] placeholder:text-[#585c6c] focus:outline-none focus:border-white/[0.24]"
          />

          <div className="flex flex-wrap gap-1">
            {QUICK_STATUS_PRESETS.map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => setQuickText(p)}
                className={`px-2 py-0.5 rounded-[5px] text-[10.5px] border transition-colors cursor-pointer ${
                  quickText === p
                    ? "bg-white/[0.11] border-white/[0.22] text-white"
                    : "bg-[#0d0e13] border-white/[0.06] text-[#8d90a0] hover:text-white"
                }`}
              >
                {p}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1.5">
            <select
              value={quickPlatform}
              onChange={(e) => setQuickPlatform(e.target.value)}
              title="Görünen platform"
              className="h-8 px-2 rounded-[7px] bg-[#0d0e13] border border-white/[0.08] text-[11px] font-medium text-[#d4d6e0] focus:outline-none focus:border-white/[0.2] cursor-pointer"
            >
              {PRESENCE_PLATFORMS.map((p) => (
                <option key={p.id} value={p.id} className="bg-[#13141b]">
                  {p.shortLabel}
                </option>
              ))}
            </select>

            <button
              type="button"
              onClick={() =>
                setQuickAvail((v) => (v === "online" ? "away" : "online"))
              }
              title="Çevrimiçi / Dışarıda değiştir"
              className="h-8 px-2 rounded-[7px] bg-[#0d0e13] border border-white/[0.08] text-[11px] font-medium text-[#d4d6e0] inline-flex items-center gap-1.5 hover:border-white/[0.18] cursor-pointer shrink-0"
            >
              <span
                className={`w-1.5 h-1.5 rounded-full ${
                  quickAvail === "away" ? "bg-[#f5a623]" : "bg-[#63f55b]"
                }`}
              />
              {quickAvail === "away" ? "Dışarıda" : "Çevrimiçi"}
            </button>

            <button
              type="button"
              onClick={handleQuickApplyStatus}
              disabled={quickBusy || !quickText.trim()}
              className="flex-1 h-8 px-2.5 rounded-[7px] bg-[#f4f4f6] hover:bg-white text-[#0b0c10] text-[11.5px] font-semibold inline-flex items-center justify-center gap-1.5 disabled:opacity-40 cursor-pointer"
            >
              {quickBusy ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Radio className="w-3 h-3" />
              )}
              {activeAccountStatus?.state === "active" ? "Güncelle" : "Başlat"}
            </button>
          </div>

          {customStatuses.length > 0 && (
            <div className="pt-2 border-t border-white/[0.06] space-y-1.5">
              {customStatuses.map((st) => (
                <div
                  key={st.account_id}
                  className="flex items-center justify-between gap-2 px-2 py-1.5 rounded-[6px] bg-[#0c0d12] border border-white/[0.05]"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1 text-[11px] font-medium text-[#e4e6ef]">
                      <span className="truncate">{st.display_name}</span>
                      <FortnitePlatformIcon
                        platform={st.platform || "WIN"}
                        className="w-3 h-3 text-[#9ca0b0] shrink-0"
                      />
                    </div>
                    <div className="text-[10.5px] text-[#7b849e] truncate">
                      {st.status_text}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      handleQuickStopStatus(st.account_id, st.display_name)
                    }
                    disabled={quickBusy}
                    title="Durumu kapat"
                    className="w-6 h-6 rounded-[5px] hover:bg-[#ef4444]/20 text-[#8d90a0] hover:text-[#fca5a5] flex items-center justify-center shrink-0 cursor-pointer"
                  >
                    <Square className="w-2.5 h-2.5 fill-current" />
                  </button>
                </div>
              ))}
            </div>
          )}

          <button
            type="button"
            onClick={() => {
              setStatusPopoverOpen(false);
              onOpenCustomStatusTab();
            }}
            className="w-full pt-2 border-t border-white/[0.06] flex items-center justify-between text-[11px] font-medium text-[#8d90a0] hover:text-white transition-colors cursor-pointer"
          >
            <span>Tüm Hesaplar &amp; Detaylı Panel</span>
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
    </div>
  ) : null;

  const accountDropdown = dropdownOpen ? (
    <div className="absolute right-0 mt-1.5 w-64 rounded-[10px] bg-[#13141b] border border-white/[0.11] shadow-2xl shadow-black/80 py-1.5 z-50">
      <div className="px-3 py-1.5 text-[10.5px] font-semibold uppercase tracking-[0.06em] text-[#6d7080] flex items-center justify-between">
        <span>Hesaplar</span>
        <span className="tabular-nums">{accounts.length}</span>
      </div>
      <div className="max-h-64 overflow-y-auto px-1">
        {accounts.map((acc) => (
          <button
            key={acc.account_id}
            type="button"
            onClick={() => {
              setDropdownOpen(false);
              if (!acc.is_active) onSwitchAccount(acc.account_id);
            }}
            className={`w-full px-2 py-1.5 rounded-[7px] flex items-center gap-2.5 text-left transition-colors cursor-pointer ${
              acc.is_active
                ? "bg-white/[0.08] text-white"
                : "hover:bg-white/[0.05] text-[#c8cad6]"
            }`}
          >
            <AccountAvatar account={acc} size="sm" />
            <div className="min-w-0 flex-1">
              <div className="text-[12.5px] font-medium truncate">
                {acc.display_name}
              </div>
              <div className="text-[11px] text-[#6d7080] truncate">
                {acc.skin_name ||
                  (acc.session_valid ? "Hazır" : "Tekrar giriş gerekli")}
              </div>
            </div>
            {acc.is_active && (
              <Check className="w-3.5 h-3.5 text-[#f4f4f6] shrink-0" />
            )}
          </button>
        ))}
      </div>
      <div className="border-t border-white/[0.07] mt-1 pt-1 px-1">
        <button
          type="button"
          onClick={() => {
            setDropdownOpen(false);
            onOpenAddAccount();
          }}
          className="w-full px-2.5 py-1.5 rounded-[7px] flex items-center gap-2 text-[12.5px] font-medium text-[#e4e6ef] hover:bg-white/[0.06] transition-colors cursor-pointer"
        >
          <Plus className="w-3.5 h-3.5 text-[#8d90a0]" />
          Hesap Ekle
        </button>
      </div>
    </div>
  ) : null;

  const captionButtons = (
    <div className="flex items-center h-full">
      <button
        type="button"
        onClick={() => appWindow.minimize()}
        title="Küçült"
        className="w-[44px] h-full flex items-center justify-center text-[#8d90a0] hover:text-white hover:bg-white/[0.08] transition-colors cursor-pointer"
      >
        <svg width="10" height="10" viewBox="0 0 10 10">
          <path d="M0 5h10" stroke="currentColor" strokeWidth="1" />
        </svg>
      </button>
      <button
        type="button"
        onClick={() => appWindow.toggleMaximize()}
        title="Ekranı Kapla"
        className="w-[44px] h-full flex items-center justify-center text-[#8d90a0] hover:text-white hover:bg-white/[0.08] transition-colors cursor-pointer"
      >
        <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
          <rect
            x="0.5"
            y="0.5"
            width="9"
            height="9"
            stroke="currentColor"
            strokeWidth="1"
          />
        </svg>
      </button>
      <button
        type="button"
        onClick={() => appWindow.close()}
        title="Kapat"
        className="w-[44px] h-full flex items-center justify-center text-[#8d90a0] hover:text-white hover:bg-[#c42b1c] transition-colors cursor-pointer"
      >
        <svg width="10" height="10" viewBox="0 0 10 10">
          <path
            d="M1 1l8 8M9 1l-8 8"
            stroke="currentColor"
            strokeWidth="1.1"
          />
        </svg>
      </button>
    </div>
  );

  // ── DOCKED PRECISION TITLEBAR (Cinematic Mode — 46px, flush at x=64px) ─────
  if (uiTheme === "cinematic") {
    return (
      <header
        data-tauri-drag-region
        className="fixed left-[64px] right-0 top-0 h-[46px] flex items-center justify-between pl-5 select-none z-40 transition-colors bg-[#0d0e13] border-b border-white/[0.06]"
      >
        {/* Left: Crisp Server Status + Running Game Chip */}
        <div
          data-tauri-drag-region
          className="flex items-center gap-2 min-w-0"
        >
          {serverStatus && (
            <button
              type="button"
              onClick={onRefreshServerStatus}
              title={
                serverStatus.message
                  ? `Fortnite Sunucuları: ${serverStatus.message} (yenilemek için tıkla)`
                  : "Fortnite sunucu durumunu yenile"
              }
              className={`h-7 px-2.5 rounded-[7px] border text-[11.5px] font-medium flex items-center gap-1.5 transition-colors cursor-pointer ${
                serverStatus.status === "DOWN"
                  ? "bg-[#f59e0b]/12 border-[#f59e0b]/30 text-[#fcd34d] hover:bg-[#f59e0b]/18"
                  : serverStatus.status === "UP"
                  ? "bg-[#13141b] border-white/[0.08] text-[#b4b7c5] hover:text-white hover:border-white/[0.16]"
                  : "bg-[#13141b] border-white/[0.08] text-[#787b8a] hover:text-[#d4d6e0]"
              }`}
            >
              <span
                className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                  serverStatus.status === "UP"
                    ? "bg-[#22c55e]"
                    : serverStatus.status === "DOWN"
                    ? "bg-[#f59e0b] animate-pulse"
                    : "bg-[#5a5d6d]"
                }`}
              />
              <span>
                {serverStatus.status === "UP"
                  ? "Fortnite Çevrimiçi"
                  : serverStatus.status === "DOWN"
                  ? "Fortnite Bakımda"
                  : "Sunucu Bilinmiyor"}
              </span>
            </button>
          )}

          {runningGames.length > 0 && (
            <div className="h-7 pl-2.5 pr-1 rounded-[7px] bg-[#13141b] border border-white/[0.1] text-[#e4e6ef] text-[11.5px] flex items-center gap-2">
              <span className="w-1.5 h-1.5 rounded-full bg-[#22c55e] animate-pulse" />
              <Gamepad2 className="w-3.5 h-3.5 text-[#8d90a0]" />
              <span className="truncate max-w-[220px]">
                {runningGames[0].title}
                <span className="text-[#787b8a]">
                  {" "}
                  · {runningGames[0].display_name}
                </span>
              </span>
              {onStopGame && (
                <button
                  type="button"
                  onClick={() => onStopGame(runningGames[0].app_name)}
                  title={`${runningGames[0].title} oyununu durdur`}
                  className="w-5 h-5 rounded-[5px] hover:bg-[#ef4444]/20 text-[#8d90a0] hover:text-[#fca5a5] flex items-center justify-center transition-colors cursor-pointer"
                >
                  <Square className="w-2.5 h-2.5 fill-current" />
                </button>
              )}
            </div>
          )}
        </div>

        {/* Center drag handle */}
        <div data-tauri-drag-region className="flex-1 h-full" />

        {/* Right: Quick Custom Status + Theme Toggle + Account Switcher + Flush Native Caption Controls */}
        <div className="flex items-center gap-2 h-full">
          {statusPillAndPopover}
          <button
            type="button"
            onClick={onToggleTheme}
            title="Klasik geniş menüye geç"
            className="h-7 px-2.5 rounded-[7px] border text-[11.5px] font-medium flex items-center gap-1.5 transition-colors cursor-pointer bg-[#13141b] border-white/[0.08] text-[#9a9ca8] hover:text-white hover:border-white/[0.16]"
          >
            <LayoutPanelLeft className="w-3.5 h-3.5 text-[#8d90a0]" />
            <span className="hidden sm:inline">Klasik</span>
          </button>

          <div className="relative mr-1" ref={dropdownRef}>
            <button
              type="button"
              onClick={() => setDropdownOpen((v) => !v)}
              className="h-7 pl-1.5 pr-2.5 rounded-[7px] border flex items-center gap-2 transition-colors cursor-pointer bg-[#13141b] border-white/[0.08] hover:border-white/[0.18]"
            >
              {activeAccount ? (
                <>
                  <AccountAvatar account={activeAccount} size="xs" />
                  <span className="text-[12px] font-medium text-[#f4f4f6] max-w-[140px] truncate">
                    {activeAccount.display_name}
                  </span>
                  <ChevronDown className="w-3.5 h-3.5 text-[#787b8a]" />
                </>
              ) : (
                <>
                  <Plus className="w-3.5 h-3.5 text-[#9a9ca8] ml-0.5" />
                  <span className="text-[12px] font-medium text-[#e4e6ef]">
                    Giriş Yap
                  </span>
                </>
              )}
            </button>
            {accountDropdown}
          </div>

          {captionButtons}
        </div>
      </header>
    );
  }

  // ── CLASSIC TITLEBAR (42px, unified obsidian surface) ──────────────────────
  return (
    <header
      data-tauri-drag-region
      className="h-[42px] shrink-0 bg-[#0d0e13] border-b border-white/[0.065] flex items-center justify-between pl-4 select-none z-40"
    >
      {/* Brand mark */}
      <div
        data-tauri-drag-region
        className="flex items-center gap-2.5 pointer-events-none"
      >
        <img
          src="/logo.png"
          alt="Nexus"
          className="w-[20px] h-[20px] rounded-[5px] object-cover shrink-0 ring-1 ring-white/[0.12]"
        />
        <span className="text-[13px] font-semibold tracking-[-0.015em] text-[#f4f4f6]">
          Nexus Launcher
        </span>
      </div>

      {/* Center: live Fortnite server status + running process */}
      <div
        data-tauri-drag-region
        className="flex-1 flex items-center justify-center gap-2"
      >
        {serverStatus && (
          <button
            type="button"
            onClick={onRefreshServerStatus}
            title={
              serverStatus.message
                ? `Fortnite Sunucuları: ${serverStatus.message} (yenilemek için tıkla)`
                : "Fortnite sunucu durumunu yenile"
            }
            className={`flex items-center gap-1.5 h-7 px-2.5 rounded-[7px] border text-[11.5px] font-medium transition-colors cursor-pointer ${
              serverStatus.status === "DOWN"
                ? "bg-[#f59e0b]/12 border-[#f59e0b]/30 text-[#fcd34d] hover:bg-[#f59e0b]/18"
                : serverStatus.status === "UP"
                ? "bg-[#13141b] border-white/[0.08] text-[#b4b7c5] hover:text-white hover:border-white/[0.16]"
                : "bg-[#13141b] border-white/[0.08] text-[#787b8a] hover:text-[#d4d6e0]"
            }`}
          >
            <span
              className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                serverStatus.status === "UP"
                  ? "bg-[#22c55e]"
                  : serverStatus.status === "DOWN"
                  ? "bg-[#f59e0b] animate-pulse"
                  : "bg-[#5a5d6d]"
              }`}
            />
            <span>
              {serverStatus.status === "UP"
                ? "Fortnite Çevrimiçi"
                : serverStatus.status === "DOWN"
                ? "Fortnite Bakımda"
                : "Sunucu Bilinmiyor"}
            </span>
          </button>
        )}

        {runningGames.length > 0 && (
          <div className="flex items-center gap-2 h-7 pl-2.5 pr-1 rounded-[7px] bg-[#13141b] border border-white/[0.09] text-[#e4e6ef] text-[11.5px]">
            <span className="w-1.5 h-1.5 rounded-full bg-[#22c55e]" />
            <Gamepad2 className="w-3.5 h-3.5 text-[#8d90a0]" />
            <span>
              {runningGames[0].title}
              <span className="text-[#787b8a]">
                {" "}
                · {runningGames[0].display_name}
              </span>
            </span>
            {onStopGame && (
              <button
                type="button"
                onClick={() => onStopGame(runningGames[0].app_name)}
                title={`${runningGames[0].title} oyununu durdur`}
                className="w-5 h-5 rounded-[5px] hover:bg-[#ef4444]/20 text-[#8d90a0] hover:text-[#fca5a5] flex items-center justify-center transition-colors cursor-pointer"
              >
                <Square className="w-2.5 h-2.5 fill-current" />
              </button>
            )}
          </div>
        )}
      </div>

      {/* Right: Quick Custom Status + Theme Toggle + Account Switcher + Native Windows 11 Caption Controls */}
      <div className="flex items-center h-full">
        {statusPillAndPopover && <div className="mr-1.5">{statusPillAndPopover}</div>}
        <button
          type="button"
          onClick={onToggleTheme}
          title="Kompakt sinematik arayüze geç"
          className="h-7 px-2.5 mr-1.5 rounded-[7px] bg-[#13141b] border border-white/[0.08] hover:border-white/[0.16] text-[#9a9ca8] hover:text-white flex items-center gap-1.5 text-[11.5px] font-medium transition-colors cursor-pointer"
        >
          <Sparkles className="w-3.5 h-3.5 text-[#8d90a0]" />
          <span className="hidden lg:inline">Sinematik</span>
        </button>

        <div className="relative mr-2" ref={dropdownRef}>
          <button
            type="button"
            onClick={() => setDropdownOpen((v) => !v)}
            className="h-7 px-2 rounded-[7px] hover:bg-white/[0.06] flex items-center gap-2 transition-colors cursor-pointer"
          >
            {activeAccount ? (
              <>
                <AccountAvatar account={activeAccount} size="xs" />
                <span className="text-[12px] font-medium text-[#e4e6ef] max-w-[140px] truncate">
                  {activeAccount.display_name}
                </span>
                <ChevronDown className="w-3.5 h-3.5 text-[#787b8a]" />
              </>
            ) : (
              <>
                <Plus className="w-3.5 h-3.5 text-[#8d90a0]" />
                <span className="text-[12px] font-medium text-[#d4d6e0]">
                  Giriş Yap
                </span>
              </>
            )}
          </button>

          {accountDropdown}
        </div>

        {captionButtons}
      </div>
    </header>
  );
}
