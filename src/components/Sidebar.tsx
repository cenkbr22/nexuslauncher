import {
  Home,
  LayoutGrid,
  Shirt,
  ShoppingBag,
  Award,
  Bell,
  Users,
  Download,
  Settings,
  ArrowUpRight,
  ArrowDownCircle,
  Gift,
  Plus,
} from "lucide-react";
import type {
  AccountSummary,
  AppUpdateInfo,
  DownloadProgressEvent,
  NavTab,
  UiTheme,
} from "../types";
import { formatSpeed } from "../utils";
import { AccountAvatar } from "./AccountAvatar";

interface SidebarProps {
  uiTheme: UiTheme;
  isCinematicHome?: boolean;
  activeTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  accountsCount: number;
  activeDropWatchersCount: number;
  activeAccount: AccountSummary | null;
  downloadProgress: DownloadProgressEvent | null;
  updatesCount: number;
  appUpdate: AppUpdateInfo | null;
  appUpdateInstalling: boolean;
  onOpenAppUpdate: () => void;
  onQuickWebLogin: (account: AccountSummary) => void;
  onOpenAddAccount: () => void;
}

/** Crisp optically-centered 18x18 geometric Fortnite emblem matching Lucide stroke rhythm */
function FortniteEmblem({ className = "w-[18px] h-[18px]" }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <path
        d="M7.5 3.5h9.5l-.7 4.2h-4.7v3.2h4.1l-.65 3.9h-3.45v5.7l-4.1.6V3.5Z"
        fill="currentColor"
      />
    </svg>
  );
}

interface NavItemDef {
  id: NavTab;
  label: string;
  tooltipDetail?: string;
  icon?: typeof Home;
  isFortniteMark?: boolean;
  badge?: number | string;
  badgeTone?: "neutral" | "amber" | "emerald" | "sky";
  pulse?: boolean;
}

interface NavGroupDef {
  title: string;
  items: NavItemDef[];
}

export function Sidebar({
  uiTheme,
  isCinematicHome = false,
  activeTab,
  onSelectTab,
  accountsCount,
  activeDropWatchersCount,
  activeAccount,
  downloadProgress,
  updatesCount,
  appUpdate,
  appUpdateInstalling,
  onOpenAppUpdate,
  onQuickWebLogin,
  onOpenAddAccount,
}: SidebarProps) {
  const isDownloading = Boolean(
    downloadProgress &&
      ["analyzing", "staging", "downloading", "cleaning", "paused"].includes(
        downloadProgress.phase
      )
  );

  const dlPercent =
    downloadProgress && downloadProgress.total_download_bytes > 0
      ? Math.min(
          100,
          Math.round(
            (downloadProgress.downloaded_bytes /
              downloadProgress.total_download_bytes) *
              100
          )
        )
      : downloadProgress && downloadProgress.total_write_bytes > 0
      ? Math.min(
          100,
          Math.round(
            (downloadProgress.written_bytes /
              downloadProgress.total_write_bytes) *
              100
          )
        )
      : 0;

  const navGroups: NavGroupDef[] = [
    {
      title: "Genel",
      items: [
        { id: "home", label: "Ana Sayfa", icon: Home },
        {
          id: "library",
          label: "Kütüphane",
          tooltipDetail:
            updatesCount > 0 ? `${updatesCount} güncelleme` : undefined,
          icon: LayoutGrid,
          badge: updatesCount > 0 ? updatesCount : undefined,
          badgeTone: updatesCount > 0 ? "amber" : undefined,
        },
      ],
    },
    {
      title: "Fortnite",
      items: [
        { id: "fortnite", label: "Fortnite", isFortniteMark: true },
        { id: "locker", label: "Dolap", icon: Shirt },
        { id: "shop", label: "Mağaza", icon: ShoppingBag },
        { id: "daily-quests", label: "Günlük Görevler", icon: Award },
        { id: "stw-alerts", label: "Harita Uyarıları", icon: Bell },
      ],
    },
    {
      title: "Sistem",
      items: [
        {
          id: "drops",
          label: "NexusDROP",
          tooltipDetail:
            activeDropWatchersCount > 0
              ? `${activeDropWatchersCount} aktif`
              : undefined,
          icon: Gift,
          badge:
            activeDropWatchersCount > 0 ? activeDropWatchersCount : undefined,
          badgeTone: activeDropWatchersCount > 0 ? "emerald" : undefined,
          pulse: activeDropWatchersCount > 0,
        },
        {
          id: "accounts",
          label: "Hesaplar",
          tooltipDetail: accountsCount > 0 ? `${accountsCount} hesap` : undefined,
          icon: Users,
          badge: accountsCount > 0 ? accountsCount : undefined,
          badgeTone: "neutral",
        },
        {
          id: "downloads",
          label: "İndirmeler",
          tooltipDetail: isDownloading ? `%${dlPercent}` : undefined,
          icon: Download,
          badge: isDownloading ? `${dlPercent}%` : undefined,
          badgeTone: isDownloading ? "sky" : undefined,
          pulse: Boolean(isDownloading && !downloadProgress?.is_paused),
        },
      ],
    },
  ];

  // ── DOCKED ARCHITECTURAL ICON RAIL (64px) — Cinematic Theme ────────────────
  if (uiTheme === "cinematic") {
    return (
      <aside className="fixed left-0 top-0 bottom-0 w-[64px] z-40 bg-[#0d0e13] border-r border-white/[0.065] flex flex-col items-center select-none">
        {/* Top Brand Anchor (exact 46px height aligned with TitleBar) */}
        <div
          className={`w-full h-[46px] shrink-0 flex items-center justify-center ${
            isCinematicHome ? "" : "border-b border-white/[0.06]"
          }`}
        >
          <button
            type="button"
            onClick={() => onSelectTab("home")}
            title="Nexus Launcher — Ana Sayfa"
            className="w-8 h-8 rounded-[8px] overflow-hidden ring-1 ring-white/[0.12] hover:ring-white/[0.28] transition-all cursor-pointer"
          >
            <img
              src="/logo.png"
              alt="Nexus"
              className="w-full h-full object-cover"
            />
          </button>
        </div>

        {/* Middle Grouped Navigation Rail */}
        <nav className="flex-1 w-full flex flex-col items-center py-2.5 gap-0.5">
          {navGroups.map((group, gIdx) => (
            <div
              key={group.title}
              className="w-full flex flex-col items-center gap-0.5"
            >
              {gIdx > 0 && (
                <div className="w-5 h-px bg-white/[0.08] my-1.5 shrink-0" />
              )}

              {group.items.map((item) => {
                const Icon = item.icon;
                const active = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onSelectTab(item.id)}
                    className={`group relative w-full h-9 flex items-center justify-center transition-colors cursor-pointer ${
                      active ? "text-white" : "text-[#7c8092] hover:text-[#e4e6ef]"
                    }`}
                  >
                    {/* Crisp Left Active Indicator Bar */}
                    {active && (
                      <span className="absolute left-0 top-2 bottom-2 w-[2.5px] rounded-r-full bg-[#f4f4f6]" />
                    )}

                    {/* Inner Icon Tile */}
                    <span
                      className={`relative w-9 h-8 rounded-[8px] flex items-center justify-center transition-colors ${
                        active
                          ? "bg-white/[0.095]"
                          : "group-hover:bg-white/[0.05]"
                      }`}
                    >
                      {item.isFortniteMark ? (
                        <FortniteEmblem className="w-[18px] h-[18px]" />
                      ) : Icon ? (
                        <Icon
                          className={`w-[18px] h-[18px] stroke-[1.75] ${
                            item.pulse
                              ? item.badgeTone === "emerald"
                                ? "text-[#86efac]"
                                : "text-[#7dd3fc] animate-pulse"
                              : ""
                          }`}
                        />
                      ) : null}

                      {/* Surgically Embedded Micro-Badge */}
                      {item.badge !== undefined && (
                        <span
                          className={`absolute -top-1 -right-1 min-w-[15px] h-[15px] px-1 rounded-full text-[9px] font-bold flex items-center justify-center tabular-nums ring-2 ring-[#0d0e13] ${
                            item.badgeTone === "amber"
                              ? "bg-[#f59e0b] text-[#0b0c10]"
                              : item.badgeTone === "emerald"
                              ? "bg-[#22c55e] text-[#0b0c10]"
                              : item.badgeTone === "sky"
                              ? "bg-[#38bdf8] text-[#0b0c10]"
                              : "bg-[#242736] text-[#d4d6e0]"
                          }`}
                        >
                          {item.badge}
                        </span>
                      )}
                    </span>

                    {/* Clean Obsidian Tooltip */}
                    <span className="pointer-events-none opacity-0 group-hover:opacity-100 translate-x-1 group-hover:translate-x-0 transition-all duration-150 absolute left-[calc(100%+8px)] top-1/2 -translate-y-1/2 px-2.5 py-1.5 rounded-[7px] bg-[#161822] border border-white/[0.12] text-[12px] font-medium text-[#f4f4f6] whitespace-nowrap shadow-xl shadow-black/70 z-50 flex items-center gap-1.5">
                      <span>{item.label}</span>
                      {item.tooltipDetail && (
                        <span className="text-[11px] text-[#8d90a0] tabular-nums">
                          · {item.tooltipDetail}
                        </span>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          ))}
        </nav>

        {/* Bottom Utility Stack: Update + Settings + Active Account Avatar */}
        <div className="w-full py-2.5 border-t border-white/[0.06] flex flex-col items-center gap-1.5 shrink-0">
          {appUpdate?.update_available && appUpdate.latest_version && (
            <button
              type="button"
              onClick={onOpenAppUpdate}
              className="group relative w-full h-9 flex items-center justify-center cursor-pointer"
            >
              <span className="relative w-9 h-8 rounded-[8px] bg-[#f59e0b]/14 hover:bg-[#f59e0b]/22 border border-[#f59e0b]/35 text-[#fcd34d] flex items-center justify-center transition-colors">
                <ArrowDownCircle
                  className={`w-[18px] h-[18px] stroke-[1.9] ${
                    appUpdateInstalling ? "animate-bounce" : ""
                  }`}
                />
                <span className="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full bg-[#f59e0b] ring-2 ring-[#0d0e13]" />
              </span>
              <span className="pointer-events-none opacity-0 group-hover:opacity-100 translate-x-1 group-hover:translate-x-0 transition-all duration-150 absolute left-[calc(100%+8px)] top-1/2 -translate-y-1/2 px-2.5 py-1.5 rounded-[7px] bg-[#1b170e] border border-[#f59e0b]/35 text-[12px] font-medium text-[#fde68a] whitespace-nowrap shadow-xl shadow-black/70 z-50">
                {appUpdateInstalling
                  ? "Güncelleme İndiriliyor..."
                  : `Güncelleme Mevcut (v${appUpdate.latest_version})`}
              </span>
            </button>
          )}

          <button
            type="button"
            onClick={() => onSelectTab("settings")}
            className={`group relative w-full h-9 flex items-center justify-center transition-colors cursor-pointer ${
              activeTab === "settings"
                ? "text-white"
                : "text-[#7c8092] hover:text-[#e4e6ef]"
            }`}
          >
            {activeTab === "settings" && (
              <span className="absolute left-0 top-2 bottom-2 w-[2.5px] rounded-r-full bg-[#f4f4f6]" />
            )}
            <span
              className={`w-9 h-8 rounded-[8px] flex items-center justify-center transition-colors ${
                activeTab === "settings"
                  ? "bg-white/[0.095]"
                  : "group-hover:bg-white/[0.05]"
              }`}
            >
              <Settings className="w-[18px] h-[18px] stroke-[1.75]" />
            </span>
            <span className="pointer-events-none opacity-0 group-hover:opacity-100 translate-x-1 group-hover:translate-x-0 transition-all duration-150 absolute left-[calc(100%+8px)] top-1/2 -translate-y-1/2 px-2.5 py-1.5 rounded-[7px] bg-[#161822] border border-white/[0.12] text-[12px] font-medium text-[#f4f4f6] whitespace-nowrap shadow-xl shadow-black/70 z-50">
              Ayarlar
            </span>
          </button>

          {/* Compact Active Account Shortcut */}
          {activeAccount ? (
            <button
              type="button"
              onClick={() => onSelectTab("accounts")}
              className="group relative w-full h-9 flex items-center justify-center cursor-pointer mt-0.5"
            >
              <div className="relative">
                <AccountAvatar account={activeAccount} size="sm" />
                <span
                  className={`absolute -bottom-0.5 -right-0.5 w-2 h-2 rounded-full ring-2 ring-[#0d0e13] ${
                    activeAccount.session_valid
                      ? "bg-[#22c55e]"
                      : "bg-[#ef4444]"
                  }`}
                />
              </div>
              <span className="pointer-events-none opacity-0 group-hover:opacity-100 translate-x-1 group-hover:translate-x-0 transition-all duration-150 absolute left-[calc(100%+8px)] top-1/2 -translate-y-1/2 px-2.5 py-1.5 rounded-[7px] bg-[#161822] border border-white/[0.12] text-[12px] font-medium text-[#f4f4f6] whitespace-nowrap shadow-xl shadow-black/70 z-50">
                {activeAccount.display_name}
              </span>
            </button>
          ) : (
            <button
              type="button"
              onClick={onOpenAddAccount}
              title="Epic Hesabı Bağla"
              className="w-8 h-8 rounded-[8px] bg-white/[0.07] hover:bg-[#f4f4f6] text-[#d4d6e0] hover:text-[#0b0c10] flex items-center justify-center transition-colors cursor-pointer mt-0.5"
            >
              <Plus className="w-4 h-4" />
            </button>
          )}
        </div>
      </aside>
    );
  }

  // ── CLASSIC EXPANDED OBSIDIAN SIDEBAR (224px) ──────────────────────────────
  return (
    <aside className="w-[224px] shrink-0 bg-[#0d0e13] border-r border-white/[0.065] flex flex-col min-h-0 select-none">
      {/* Grouped Scrollable Nav */}
      <nav className="flex-1 overflow-y-auto py-3 px-2.5 space-y-4">
        {navGroups.map((group) => (
          <div key={group.title} className="space-y-0.5">
            <div className="px-2.5 pb-1 text-[10px] font-semibold uppercase tracking-[0.08em] text-[#5c6070]">
              {group.title}
            </div>
            {group.items.map((item) => {
              const Icon = item.icon;
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onSelectTab(item.id)}
                  className={`relative w-full h-8.5 px-2.5 rounded-[7px] flex items-center justify-between text-[13px] font-medium transition-colors cursor-pointer ${
                    active
                      ? "bg-white/[0.085] text-[#ffffff]"
                      : "text-[#8e91a0] hover:text-[#e4e6ef] hover:bg-white/[0.04]"
                  }`}
                >
                  {active && (
                    <span className="absolute left-0 top-2 bottom-2 w-[2.5px] rounded-r-full bg-[#f4f4f6]" />
                  )}
                  <span className="flex items-center gap-2.5 min-w-0">
                    {item.isFortniteMark ? (
                      <FortniteEmblem
                        className={`w-[16px] h-[16px] shrink-0 ${
                          active ? "text-white" : "text-[#787b8a]"
                        }`}
                      />
                    ) : Icon ? (
                      <Icon
                        className={`w-[16px] h-[16px] stroke-[1.8] shrink-0 ${
                          item.pulse
                            ? item.badgeTone === "emerald"
                              ? "text-[#86efac]"
                              : "text-[#7dd3fc] animate-pulse"
                            : active
                            ? "text-white"
                            : "text-[#787b8a]"
                        }`}
                      />
                    ) : null}
                    <span className="truncate">{item.label}</span>
                  </span>
                  {item.badge !== undefined && (
                    <span
                      className={`text-[10.5px] tabular-nums font-semibold px-1.5 py-0.5 rounded-[5px] ${
                        item.badgeTone === "amber"
                          ? "bg-[#f59e0b]/15 text-[#fcd34d]"
                          : item.badgeTone === "emerald"
                          ? "bg-[#22c55e]/15 text-[#86efac]"
                          : item.badgeTone === "sky"
                          ? "bg-[#38bdf8]/15 text-[#7dd3fc]"
                          : "bg-white/[0.06] text-[#8d90a0]"
                      }`}
                    >
                      {item.badge}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        ))}
      </nav>

      {/* Bottom Utility Section */}
      <div className="shrink-0 p-2.5 border-t border-white/[0.06] space-y-2">
        {/* Compact active download progress pill */}
        {isDownloading && downloadProgress && (
          <button
            type="button"
            onClick={() => onSelectTab("downloads")}
            className="w-full p-2.5 rounded-[8px] bg-[#13141b] hover:bg-[#191b24] border border-white/[0.07] text-left transition-colors cursor-pointer"
          >
            <div className="flex items-center justify-between text-[12px] font-medium text-[#f4f4f6]">
              <span className="truncate">{downloadProgress.title}</span>
              <span className="tabular-nums text-[#8d90a0] ml-2">
                {dlPercent}%
              </span>
            </div>
            <div className="w-full h-[3px] bg-white/[0.08] rounded-full overflow-hidden mt-2">
              <div
                className="h-full bg-[#38bdf8] transition-all duration-300"
                style={{ width: `${dlPercent}%` }}
              />
            </div>
            <div className="mt-1.5 text-[11px] text-[#6d7080] tabular-nums">
              {downloadProgress.is_paused
                ? "Duraklatıldı"
                : formatSpeed(downloadProgress.download_speed_bps)}
            </div>
          </button>
        )}

        {/* Update Available Strip */}
        {appUpdate?.update_available && appUpdate.latest_version && (
          <button
            type="button"
            onClick={onOpenAppUpdate}
            className="w-full h-8.5 px-2.5 rounded-[7px] bg-[#f59e0b]/12 hover:bg-[#f59e0b]/20 border border-[#f59e0b]/35 text-[#fcd34d] text-[12px] font-semibold flex items-center justify-between gap-2 transition-colors cursor-pointer"
          >
            <span className="flex items-center gap-2 min-w-0">
              <ArrowDownCircle
                className={`w-4 h-4 shrink-0 ${
                  appUpdateInstalling ? "animate-bounce" : ""
                }`}
              />
              <span className="truncate">
                {appUpdateInstalling ? "Güncelleniyor..." : "Güncelleme Var"}
              </span>
            </span>
            <span className="text-[10.5px] font-mono px-1.5 py-0.5 rounded bg-[#f59e0b]/20 text-[#fde68a] shrink-0">
              v{appUpdate.latest_version}
            </span>
          </button>
        )}

        {/* Settings */}
        <button
          type="button"
          onClick={() => onSelectTab("settings")}
          className={`relative w-full h-8.5 px-2.5 rounded-[7px] flex items-center gap-2.5 text-[13px] font-medium transition-colors cursor-pointer ${
            activeTab === "settings"
              ? "bg-white/[0.085] text-white"
              : "text-[#8e91a0] hover:text-[#e4e6ef] hover:bg-white/[0.04]"
          }`}
        >
          {activeTab === "settings" && (
            <span className="absolute left-0 top-2 bottom-2 w-[2.5px] rounded-r-full bg-[#f4f4f6]" />
          )}
          <Settings
            className={`w-[16px] h-[16px] stroke-[1.8] ${
              activeTab === "settings" ? "text-white" : "text-[#787b8a]"
            }`}
          />
          <span>Ayarlar</span>
        </button>

        {/* Active Account Footer */}
        <div className="pt-2 border-t border-white/[0.06]">
          {activeAccount ? (
            <div className="flex items-center justify-between gap-2 px-1 py-0.5">
              <button
                type="button"
                onClick={() => onSelectTab("accounts")}
                className="flex items-center gap-2.5 min-w-0 flex-1 text-left group cursor-pointer"
              >
                <AccountAvatar account={activeAccount} size="sm" />
                <div className="min-w-0">
                  <div className="text-[12.5px] font-medium text-[#e4e6ef] group-hover:text-white truncate">
                    {activeAccount.display_name}
                  </div>
                  <div className="flex items-center gap-1.5 text-[11px] text-[#6d7080]">
                    <span
                      className={`w-1.5 h-1.5 rounded-full ${
                        activeAccount.session_valid
                          ? "bg-[#22c55e]"
                          : "bg-[#ef4444]"
                      }`}
                    />
                    <span className="truncate">
                      {activeAccount.session_valid ? "Çevrimiçi" : "Yenile"}
                    </span>
                  </div>
                </div>
              </button>
              <button
                type="button"
                onClick={() => onQuickWebLogin(activeAccount)}
                title="epicgames.com'da oturum aç"
                className="w-7 h-7 rounded-[6px] flex items-center justify-center text-[#6d7080] hover:text-white hover:bg-white/[0.07] transition-colors shrink-0 cursor-pointer"
              >
                <ArrowUpRight className="w-4 h-4" />
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={onOpenAddAccount}
              className="w-full h-8.5 rounded-[7px] bg-[#f4f4f6] hover:bg-white text-[#0b0c10] text-[12px] font-semibold transition-colors cursor-pointer"
            >
              Epic Hesabı Bağla
            </button>
          )}
        </div>
      </div>
    </aside>
  );
}
