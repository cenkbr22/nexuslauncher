import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronRight,
  Clock,
  Gift,
  Info,
  LayoutGrid,
  Loader2,
  Plus,
  RefreshCw,
  Settings,
  Users,
  Wallet,
  X,
} from "lucide-react";
import { listen } from "@tauri-apps/api/event";
import { api } from "../api";
import { AccountAvatar } from "../components/AccountAvatar";
import { AddAccountModal } from "../components/AddAccountModal";
import { AddTwitchAccountModal } from "../components/AddTwitchAccountModal";
import { SocialPanel } from "../components/SocialPanel";
import { AccountsPage } from "../pages/AccountsPage";
import { DailyQuestsPage } from "../pages/DailyQuestsPage";
import { DropsPage } from "../pages/DropsPage";
import { FortniteHubPage } from "../pages/FortniteHubPage";
import { LockerPage } from "../pages/LockerPage";
import { SettingsPage } from "../pages/SettingsPage";
import { ShopPage } from "../pages/ShopPage";
import { StwAlertsPage } from "../pages/StwAlertsPage";
import type {
  AccountRewardsEntry,
  AccountSummary,
  EpicFreeGame,
  FortnitePresenceEntry,
  FortniteServerStatus,
  LauncherSettings,
  LibraryGame,
  TwitchAccountSummary,
  TwitchDropClaimedEvent,
  TwitchDropsDashboardState,
  UiTheme,
} from "../types";
import { errorMessage, toCachedImageUrl } from "../utils";

type MobileTab =
  | "home"
  | "locker"
  | "shop"
  | "social"
  | "fortnite"
  | "daily"
  | "stw"
  | "free"
  | "library"
  | "drops"
  | "accounts"
  | "settings";

interface ToastItem {
  id: number;
  type: "success" | "error" | "info";
  title: string;
  desc?: string;
}

const DEFAULT_SETTINGS: LauncherSettings = {
  default_install_dir: "",
  custom_fortnite_path: null,
  default_fortnite_args: "",
  max_download_workers: 12,
  speed_limit_mbps: 0,
  auto_update_all_games: false,
  auto_update_fortnite: false,
  minimize_on_launch: false,
  sync_egl_installed_dat: false,
  enable_eglv2_install_api: false,
  close_to_tray: false,
  start_with_windows: false,
  ui_theme: "cinematic",
  twitch_drop_windows_notifications: false,
  twitch_drop_notify_only_in_background: false,
  epic_presence_custom_enabled: false,
  epic_presence_custom_text: "Nexus Launcher",
};

const EMPTY_DROPS: TwitchDropsDashboardState = {
  accounts: [],
  runtimes: {},
};

const TAB_TITLES: Record<MobileTab, string> = {
  home: "Nexus Launcher",
  locker: "Dolap",
  shop: "İçerik Mağazası",
  social: "Sosyal & Sohbet",
  fortnite: "Fortnite Merkezi",
  daily: "Günlük Görevler",
  stw: "Harita Uyarıları",
  free: "Ücretsiz Oyunlar",
  library: "Kütüphane",
  drops: "Twitch Drops",
  accounts: "Hesaplar",
  settings: "Ayarlar",
};

function formatRewardAmount(amount: number, currency: string): string {
  const sym = currency === "TRY" ? "₺" : currency === "USD" ? "$" : currency === "EUR" ? "€" : `${currency} `;
  return `${sym}${amount.toLocaleString("tr-TR", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

/** Bespoke Nexus dark-obsidian emblems (unified solid-cut geometry, zero generic pastel boxes) */
function DailyQuestEmblem({ className = "w-6 h-6" }: { className?: string }) {
  // Fortnite V-Bucks / STW Daily Quest octagonal crest with crisp V cutout
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" className={className}>
      <path
        fill="currentColor"
        fillRule="evenodd"
        clipRule="evenodd"
        d="M8.1 2.2h7.8l5.9 5.9v7.8l-5.9 5.9H8.1l-5.9-5.9V8.1l5.9-5.9Zm-.85 5.1 3.72 9.95h2.06l3.72-9.95h-2.45L12 13.78 9.7 7.3H7.25Z"
      />
    </svg>
  );
}

function StormAlertEmblem({ className = "w-6 h-6" }: { className?: string }) {
  // STW Storm Shield hexagon with solid negative-space lightning cutout
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" className={className}>
      <path
        fill="currentColor"
        fillRule="evenodd"
        clipRule="evenodd"
        d="M12 1.8 20.8 6.9v10.2L12 22.2 3.2 17.1V6.9L12 1.8Zm1.65 3.65L7.1 13.1h4.25l-1.1 5.45 6.65-7.65h-4.25l1-5.45Z"
      />
    </svg>
  );
}

function FortniteMarkEmblem({ className = "w-6 h-6" }: { className?: string }) {
  // Authentic Fortnite heavy condensed 'F' mark (optically balanced to 24x24 grid)
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" className={className}>
      <path
        d="M5.4 2.5h12.2l-.92 5.1h-5.85v3.55h5.1l-.82 4.6h-4.28v5.55l-5.43.8V2.5Z"
        fill="currentColor"
      />
    </svg>
  );
}

function TwitchGlitchEmblem({ className = "w-6 h-6" }: { className?: string }) {
  // Authentic Twitch Glitch mark
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" className={className}>
      <path
        fill="currentColor"
        fillRule="evenodd"
        clipRule="evenodd"
        d="M5.2 2.2 2.5 5v13.6h4.6V22l3.4-3.4h2.8l6.7-6.7V2.2H5.2Zm12.8 8.9-3 3h-3.3l-2.6 2.6v-2.6H5.8V4h12.2v7.1Z"
      />
      <rect x="13.8" y="6.6" width="1.75" height="4.4" rx="0.35" fill="currentColor" />
      <rect x="9.6" y="6.6" width="1.75" height="4.4" rx="0.35" fill="currentColor" />
    </svg>
  );
}

export default function MobileApp() {
  const [activeTab, setActiveTab] = useState<MobileTab>("home");
  const [moreOpen, setMoreOpen] = useState(false);
  const [accountPickerOpen, setAccountPickerOpen] = useState(false);
  const [addAccountOpen, setAddAccountOpen] = useState(false);
  const [addTwitchAccountOpen, setAddTwitchAccountOpen] = useState(false);

  const [accounts, setAccounts] = useState<AccountSummary[]>([]);
  const [settings, setSettings] = useState<LauncherSettings>(DEFAULT_SETTINGS);
  const [library, setLibrary] = useState<LibraryGame[]>([]);
  const [libraryLoading, setLibraryLoading] = useState(false);
  const [freeGames, setFreeGames] = useState<EpicFreeGame[]>([]);
  const [freeGamesLoading, setFreeGamesLoading] = useState(false);
  const [claimingId, setClaimingId] = useState<string | null>(null);
  const [serverStatus, setServerStatus] = useState<FortniteServerStatus | null>(null);
  const [customStatuses, setCustomStatuses] = useState<FortnitePresenceEntry[]>([]);
  const [rewardsByAccount, setRewardsByAccount] = useState<Record<string, AccountRewardsEntry>>({});
  const [rewardsLoading, setRewardsLoading] = useState(false);
  const [dropsState, setDropsState] = useState<TwitchDropsDashboardState>(EMPTY_DROPS);
  const [appVersion, setAppVersion] = useState("1.0.75");
  const [focusedAccountId, setFocusedAccountId] = useState<string | null>(null);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastSeq = useRef(0);

  const activeAccount = useMemo(
    () => accounts.find((a) => a.is_active) ?? accounts[0] ?? null,
    [accounts]
  );

  const notify = useCallback(
    (type: "success" | "error" | "info", title: string, desc?: string) => {
      const id = ++toastSeq.current;
      setToasts((prev) => [...prev.slice(-2), { id, type, title, desc }]);
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, 4000);
    },
    []
  );

  const loadAccounts = useCallback(async () => {
    try {
      const list = await api.getAccounts();
      setAccounts(list);
      return list;
    } catch {
      return [];
    }
  }, []);

  const loadRewards = useCallback(async () => {
    setRewardsLoading(true);
    try {
      const list = await api.getAllAccountsRewards();
      const map: Record<string, AccountRewardsEntry> = {};
      for (const r of list) {
        map[r.account_id] = r;
      }
      setRewardsByAccount(map);
    } catch {
      // silent
    } finally {
      setRewardsLoading(false);
    }
  }, []);

  const loadFreeGames = useCallback(async (force = false) => {
    setFreeGamesLoading(true);
    try {
      const list = await api.getEpicFreeGames(force);
      setFreeGames(list);
      // Fire native mobile notification when a new free game rotates in
      try {
        const seenKey = "nexus_notified_free_games_v1";
        const seenRaw = localStorage.getItem(seenKey);
        const seen = new Set<string>(seenRaw ? JSON.parse(seenRaw) : []);
        const freeNow = list.filter((g) => g.status === "free_now");
        let changed = false;
        for (const g of freeNow) {
          if (!seen.has(g.id)) {
            seen.add(g.id);
            changed = true;
            if (seenRaw) {
              void api.sendMobileNotification({
                title: "🎁 Yeni Ücretsiz Oyun!",
                body: `${g.title} şu an Epic'te ücretsiz — tek tıkla ekle`,
                tab: "free",
                imageUrl: g.image_url,
              });
            }
          }
        }
        if (changed || !seenRaw) {
          localStorage.setItem(seenKey, JSON.stringify([...seen].slice(-40)));
        }
      } catch {
        // silent
      }
    } catch {
      // silent
    } finally {
      setFreeGamesLoading(false);
    }
  }, []);

  const loadLibrary = useCallback(async (accountId?: string, force = false) => {
    setLibraryLoading(true);
    try {
      const list = await api.getLibrary(accountId, force);
      setLibrary(list);
    } catch (e) {
      notify("error", "Kütüphane alınamadı", errorMessage(e));
    } finally {
      setLibraryLoading(false);
    }
  }, [notify]);

  const lastServerStatusRef = useRef<string | null>(null);
  const loadServerStatus = useCallback(async () => {
    try {
      const next = await api.getFortniteServerStatus();
      const prev = lastServerStatusRef.current;
      if (prev === "DOWN" && next?.status === "UP") {
        void api.sendMobileNotification({
          title: "Fortnite Sunucuları Açıldı!",
          body: "Bakım bitti, şu an çevrimiçi.",
          tab: "home",
        });
      }
      lastServerStatusRef.current = next?.status ?? null;
      setServerStatus(next);
    } catch {
      // silent
    }
  }, []);

  useEffect(() => {
    void (async () => {
      const [accs, sett, ver, statuses, drops] = await Promise.all([
        loadAccounts(),
        api.getSettings().catch(() => DEFAULT_SETTINGS),
        api.getAppVersion().catch(() => "1.0.75"),
        api.getFortniteCustomStatuses().catch(() => []),
        api.getTwitchDropsState().catch(() => EMPTY_DROPS),
      ]);
      setSettings(sett);
      setAppVersion(ver);
      setCustomStatuses(statuses);
      setDropsState(drops);
      void loadServerStatus();
      void loadFreeGames(false);
      if (accs.length > 0) {
        void loadRewards();
      }
    })();

    const srvTimer = window.setInterval(() => void loadServerStatus(), 60_000);
    const freeTimer = window.setInterval(() => void loadFreeGames(true), 10 * 60_000);
    let unlistenTab: (() => void) | null = null;
    let unlistenDrops: (() => void) | null = null;
    let unlistenDropClaimed: (() => void) | null = null;
    void listen<string>("mobile:open-tab", (ev) => {
      const t = ev.payload as MobileTab;
      if (t && t in TAB_TITLES) setActiveTab(t);
    }).then((fn) => {
      unlistenTab = fn;
    });
    void listen<TwitchDropsDashboardState>("twitch-drop-state", (ev) => {
      if (ev.payload) setDropsState(ev.payload);
    }).then((fn) => {
      unlistenDrops = fn;
    });
    void listen<TwitchDropClaimedEvent>("twitch-drop-claimed", (ev) => {
      const d = ev.payload;
      if (d) {
        notify(
          "success",
          `Twitch Drop Alındı: ${d.benefit_name}`,
          `${d.game_name} · ${d.display_name}`
        );
      }
    }).then((fn) => {
      unlistenDropClaimed = fn;
    });
    return () => {
      window.clearInterval(srvTimer);
      window.clearInterval(freeTimer);
      unlistenTab?.();
      unlistenDrops?.();
      unlistenDropClaimed?.();
    };
  }, [loadAccounts, loadFreeGames, loadRewards, loadServerStatus, notify]);

  // Always keep realtime Epic Connect DM socket synced with the active account
  // (on launch, after adding first account, and immediately after switching accounts)
  const activeAccountId = activeAccount?.account_id ?? null;
  useEffect(() => {
    if (!activeAccountId) {
      void api.socialConnectStop().catch(() => {});
      return;
    }
    void api.socialConnectStart(activeAccountId).catch(() => {});
  }, [activeAccountId]);

  useEffect(() => {
    if (activeTab === "library" && library.length === 0 && activeAccount) {
      void loadLibrary(activeAccount.account_id, false);
    }
  }, [activeTab, activeAccount, library.length, loadLibrary]);

  const handleSwitchAccount = async (accountId: string) => {
    try {
      await api.switchAccount(accountId);
      await loadAccounts();
      setAccountPickerOpen(false);
      notify("success", "Hesap değiştirildi");
    } catch (e) {
      notify("error", "Hesap değiştirilemedi", errorMessage(e));
    }
  };

  const handleQuickWebLogin = async (acc: AccountSummary) => {
    try {
      const url = await api.getStoreWebLoginUrl(acc.account_id);
      await api.openExternalUrl(url);
    } catch (e) {
      notify("error", "Tarayıcı açılamadı", errorMessage(e));
    }
  };

  const handleClaimFreeMobile = async (fg: EpicFreeGame, accountId?: string) => {
    if (fg.status !== "free_now") {
      if (fg.store_url) void api.openExternalUrl(fg.store_url);
      return;
    }
    const targetId = accountId ?? activeAccount?.account_id;
    if (!targetId) {
      notify("error", "Önce bir Epic hesabı bağlayın");
      return;
    }
    setClaimingId(`${fg.id}:single`);
    try {
      const res = await api.claimFreeGameQuick({
        offerId: fg.id,
        namespace: fg.namespace,
        accountId: targetId,
      });
      if (res.status === "claimed") {
        notify("success", `${fg.title} hesabına eklendi!`, res.display_name);
        return;
      }
      if (res.status === "already_owned") {
        notify("info", `${fg.title} zaten hesabında var`, res.display_name);
        return;
      }
      // Fallback only when Epic requires captcha / manual confirmation
      const url = await api.getFreeGamePurchaseUrl(fg.id, fg.namespace, targetId);
      await api.openExternalUrl(url);
      notify(
        "info",
        "Epic ek onay istedi — tarayıcıda açıldı",
        `${res.display_name} • ${res.message}`
      );
    } catch (e) {
      notify("error", "Ücretsiz oyun alınamadı", errorMessage(e));
    } finally {
      setClaimingId(null);
    }
  };

  const handleClaimFreeAllMobile = async (fg: EpicFreeGame) => {
    if (fg.status !== "free_now" || accounts.length === 0) return;
    setClaimingId(`${fg.id}:all`);
    let claimed = 0;
    let owned = 0;
    let fallback = 0;
    let failed = 0;
    try {
      for (const acc of accounts) {
        try {
          const res = await api.claimFreeGameQuick({
            offerId: fg.id,
            namespace: fg.namespace,
            accountId: acc.account_id,
          });
          if (res.status === "claimed") claimed++;
          else if (res.status === "already_owned") owned++;
          else fallback++;
        } catch {
          failed++;
        }
      }
      const parts: string[] = [];
      if (claimed > 0) parts.push(`${claimed} eklendi`);
      if (owned > 0) parts.push(`${owned} zaten vardı`);
      if (fallback > 0) parts.push(`${fallback} onay gerekli`);
      if (failed > 0) parts.push(`${failed} hata`);
      notify(
        claimed > 0 || (owned > 0 && fallback === 0 && failed === 0) ? "success" : "info",
        `${fg.title} — Toplu alım tamamlandı`,
        parts.join(" · ")
      );
    } finally {
      setClaimingId(null);
    }
  };

  const handleTwitchAccountAdded = async (acc: TwitchAccountSummary) => {
    try {
      const st = await api.getTwitchDropsState();
      setDropsState(st);
    } catch {
      // silent
    }
    notify(
      "success",
      `Twitch hesabı bağlandı: ${acc.display_name}`,
      `@${acc.login} drop toplamaya hazır.`
    );
  };

  const handleSelectUiTheme = async (ui_theme: UiTheme) => {
    const next = { ...settings, ui_theme };
    setSettings(next);
    try {
      await api.saveSettings(next);
    } catch {
      // silent
    }
  };

  const openTab = (tab: MobileTab) => {
    setActiveTab(tab);
    setMoreOpen(false);
    setAccountPickerOpen(false);
  };

  const isMoreActive = [
    "fortnite",
    "stw",
    "free",
    "library",
    "drops",
    "accounts",
    "settings",
  ].includes(activeTab);

  const serverOnline =
    serverStatus?.status === "UP"
      ? true
      : serverStatus?.status === "DOWN"
      ? false
      : null;

  return (
    <div
      className="h-[100dvh] w-full flex flex-col bg-[#0c0d11] text-[#f4f4f6] overflow-hidden select-none"
      style={
        {
          paddingTop: "env(safe-area-inset-top)",
          "--sidebar-offset": "0px",
          "--topbar-offset": "calc(52px + env(safe-area-inset-top, 0px))",
        } as React.CSSProperties
      }
    >
      {/* Compact Mobile Top Header */}
      <header className="relative z-30 h-[52px] shrink-0 px-3.5 border-b border-white/[0.08] bg-[#0d0e13] flex items-center justify-between gap-2.5">
        <div className="flex items-center gap-2.5 min-w-0">
          <img
            src="/logo.png"
            alt="Nexus Launcher"
            className="w-7 h-7 rounded-[7px] shrink-0"
          />
          <div className="min-w-0">
            <div className="text-[14.5px] font-bold tracking-[-0.01em] text-white truncate leading-tight">
              {TAB_TITLES[activeTab]}
            </div>
            {serverOnline !== null && (
              <div className="flex items-center gap-1.5 text-[10.5px] text-[#8d90a0] leading-tight">
                <span
                  className={`w-1.5 h-1.5 rounded-full ${
                    serverOnline ? "bg-[#22c55e]" : "bg-[#ef4444]"
                  }`}
                />
                <span>{serverOnline ? "Fortnite Çevrimiçi" : "Fortnite Çevrimdışı"}</span>
              </div>
            )}
          </div>
        </div>

        <button
          type="button"
          onClick={() =>
            activeAccount ? setAccountPickerOpen(true) : setAddAccountOpen(true)
          }
          className="h-9 max-w-[165px] pl-1.5 pr-2.5 rounded-full bg-white/[0.06] active:bg-white/[0.12] border border-white/[0.09] flex items-center gap-2 shrink-0"
        >
          {activeAccount ? (
            <>
              <AccountAvatar account={activeAccount} size="xs" />
              <span className="text-[12px] font-medium text-[#f1f3f8] truncate">
                {activeAccount.display_name}
              </span>
            </>
          ) : (
            <>
              <Plus className="w-4 h-4 text-[#58a6ff]" />
              <span className="text-[12px] font-medium text-[#58a6ff]">Giriş</span>
            </>
          )}
        </button>
      </header>

      {/* Main Scrollable Content */}
      <main className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden overscroll-y-contain relative">
        {activeTab === "home" && (
          <div className="p-4 space-y-5 pb-6">
            {/* Live Twitch Drops Active Pill (when mining in background) */}
            {(() => {
              const activeRt = Object.values(dropsState.runtimes).find(
                (rt) =>
                  rt.state === "watching" ||
                  rt.state === "starting" ||
                  rt.state === "switching"
              );
              if (!activeRt) return null;
              const nextDrop = activeRt.drops.find((d) => !d.claimed);
              return (
                <button
                  type="button"
                  onClick={() => openTab("drops")}
                  className="w-full rounded-[13px] bg-gradient-to-r from-[#9146ff]/18 via-[#171625] to-[#13151e] border border-[#9146ff]/35 p-3 text-left space-y-2 active:scale-[0.99] transition-transform"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="w-2 h-2 rounded-full bg-[#22c55e] animate-pulse shrink-0" />
                      <span className="text-[12.5px] font-bold text-white truncate">
                        {activeRt.active_game || "Twitch Drops Aktif"}
                      </span>
                    </div>
                    <span className="text-[11px] font-bold text-[#c4b5fd] tabular-nums shrink-0">
                      {nextDrop ? `%${nextDrop.percent}` : "Canlı"}
                    </span>
                  </div>
                  <div className="text-[11px] text-[#a7abbe] truncate">
                    {nextDrop
                      ? `${nextDrop.name} · ${nextDrop.current_minutes}/${nextDrop.required_minutes} dk`
                      : activeRt.status_message}
                  </div>
                  {nextDrop && (
                    <div className="h-1.5 rounded-full bg-white/[0.08] overflow-hidden">
                      <div
                        className="h-full rounded-full bg-gradient-to-r from-[#9146ff] to-[#38bdf8]"
                        style={{ width: `${Math.min(100, Math.max(4, nextDrop.percent))}%` }}
                      />
                    </div>
                  )}
                </button>
              );
            })()}

            {/* Accounts Card */}
            <section className="space-y-2.5">
              <div className="flex items-center justify-between">
                <h2 className="text-[13.5px] font-semibold text-[#f4f4f6]">
                  Hesaplar ({accounts.length})
                </h2>
                <div className="flex items-center gap-3">
                  {accounts.length > 0 && (
                    <button
                      type="button"
                      onClick={() => void loadRewards()}
                      disabled={rewardsLoading}
                      className="text-[#8d90a0] active:text-white"
                    >
                      <RefreshCw
                        className={`w-3.5 h-3.5 ${rewardsLoading ? "animate-spin" : ""}`}
                      />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setAddAccountOpen(true)}
                    className="text-[12.5px] font-semibold text-[#58a6ff] inline-flex items-center gap-1"
                  >
                    <Plus className="w-3.5 h-3.5" /> Ekle
                  </button>
                </div>
              </div>

              {accounts.length === 0 ? (
                <div className="rounded-[12px] bg-[#14151c] border border-white/[0.08] p-5 text-center space-y-3">
                  <p className="text-[13px] text-[#9b9ba8]">
                    Dolap, Mağaza, Sohbet ve Görevler için Epic hesabını bağla.
                  </p>
                  <button
                    type="button"
                    onClick={() => setAddAccountOpen(true)}
                    className="h-10 px-5 rounded-[8px] bg-[#0078f2] text-white text-[13px] font-semibold"
                  >
                    İlk Hesabı Bağla
                  </button>
                </div>
              ) : (
                <div className="space-y-2">
                  {accounts.map((acc) => {
                    const rw = rewardsByAccount[acc.account_id]?.rewards;
                    const hasRw = rw && !rw.error;
                    return (
                      <div
                        key={acc.account_id}
                        onClick={() => !acc.is_active && void handleSwitchAccount(acc.account_id)}
                        className={`rounded-[13px] p-3 border flex items-center justify-between gap-3 transition-all active:scale-[0.99] ${
                          acc.is_active
                            ? "bg-gradient-to-r from-[#171d2c] to-[#131520] border-[#38bdf8]/40 shadow-[0_4px_18px_rgba(56,189,248,0.08)]"
                            : "bg-[#13141b] border-white/[0.07]"
                        }`}
                      >
                        <div className="flex items-center gap-3 min-w-0 flex-1">
                          <AccountAvatar account={acc} size="md" />
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <span className="text-[13.5px] font-semibold text-white truncate">
                                {acc.display_name}
                              </span>
                              {acc.is_active && (
                                <Check className="w-3.5 h-3.5 text-[#38bdf8] shrink-0" />
                              )}
                            </div>
                            <div className="text-[11.5px] text-[#8d90a0] truncate">
                              {acc.skin_name || (acc.session_valid ? "Oturum aktif" : "Yenileme gerekli")}
                            </div>
                          </div>
                        </div>

                        {hasRw && (
                          <span className="px-2 py-1 rounded-[6px] bg-[#22c55e]/12 border border-[#22c55e]/30 text-[11px] font-semibold text-[#4ade80] tabular-nums whitespace-nowrap inline-flex items-center gap-1 shrink-0">
                            <Wallet className="w-3 h-3" />
                            {formatRewardAmount(rw.available, rw.currency)}
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Quick Shortcuts — Crafted Dark-Obsidian Bento Tiles (Native Nexus DNA) */}
            <section className="grid grid-cols-2 gap-2.5">
              {(() => {
                const activeWatchers = Object.values(dropsState.runtimes).filter(
                  (rt) =>
                    rt.state === "watching" ||
                    rt.state === "starting" ||
                    rt.state === "switching"
                ).length;
                return [
                  {
                    tab: "daily" as MobileTab,
                    label: "Günlük Görevler",
                    sub: "STW · V-Papel",
                    emblem: <DailyQuestEmblem className="w-[22px] h-[22px] text-[#f4f5f8]" />,
                    watermark: <DailyQuestEmblem className="w-16 h-16 text-white" />,
                    live: false,
                  },
                  {
                    tab: "stw" as MobileTab,
                    label: "Harita Uyarıları",
                    sub: "Canlı görev ödülleri",
                    emblem: <StormAlertEmblem className="w-[22px] h-[22px] text-[#f4f5f8]" />,
                    watermark: <StormAlertEmblem className="w-16 h-16 text-white" />,
                    live: false,
                  },
                  {
                    tab: "fortnite" as MobileTab,
                    label: "Fortnite Merkezi",
                    sub: "Profil · Ban · Durum",
                    emblem: <FortniteMarkEmblem className="w-[22px] h-[22px] text-[#ffffff]" />,
                    watermark: <FortniteMarkEmblem className="w-16 h-16 text-white" />,
                    live: false,
                  },
                  {
                    tab: "drops" as MobileTab,
                    label: "Twitch Drops",
                    sub: activeWatchers > 0 ? `${activeWatchers} hesap kasıyor` : "Arka plan madenci",
                    emblem: <TwitchGlitchEmblem className="w-[22px] h-[22px] text-[#f4f5f8]" />,
                    watermark: <TwitchGlitchEmblem className="w-16 h-16 text-white" />,
                    live: activeWatchers > 0,
                  },
                ].map((item) => (
                  <button
                    key={item.tab}
                    type="button"
                    onClick={() => openTab(item.tab)}
                    className="group relative overflow-hidden rounded-[15px] bg-[linear-gradient(160deg,#181b25_0%,#11131a_100%)] active:bg-[linear-gradient(160deg,#1f2330_0%,#161923_100%)] border border-white/[0.085] p-3.5 text-left transition-all active:scale-[0.985] shadow-[inset_0_1px_0_rgba(255,255,255,0.07),0_8px_20px_rgba(0,0,0,0.34)]"
                  >
                    <div className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-white/[0.16] to-transparent" />
                    <div className="pointer-events-none absolute -right-3 -bottom-3 opacity-[0.045] rotate-[-8deg]">
                      {item.watermark}
                    </div>
                    <div className="relative flex items-start justify-between mb-3.5">
                      <div className="shrink-0 opacity-95 drop-shadow-[0_2px_8px_rgba(0,0,0,0.55)]">
                        {item.emblem}
                      </div>
                      {item.live ? (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-[#22c55e]/14 border border-[#22c55e]/30 text-[9.5px] font-semibold text-[#86efac]">
                          <span className="w-1.5 h-1.5 rounded-full bg-[#22c55e] animate-pulse" />
                          Aktif
                        </span>
                      ) : (
                        <ArrowUpRight className="w-3.5 h-3.5 text-white/25 group-active:text-white/65 transition-colors" />
                      )}
                    </div>
                    <div className="relative text-[13px] font-semibold tracking-[-0.015em] text-[#f5f6fa] leading-tight truncate">
                      {item.label}
                    </div>
                    <div className="relative text-[10.5px] text-[#7b8096] leading-tight mt-1 truncate">
                      {item.sub}
                    </div>
                  </button>
                ));
              })()}
            </section>

            {/* Free Games */}
            {(freeGames.length > 0 || freeGamesLoading) && (
              <section className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <h2 className="text-[13.5px] font-semibold text-[#f4f4f6] inline-flex items-center gap-1.5">
                    <Gift className="w-4 h-4 text-[#4ade80]" />
                    Haftalık Ücretsiz Oyunlar
                  </h2>
                  <button
                    type="button"
                    onClick={() => void loadFreeGames(true)}
                    disabled={freeGamesLoading}
                    className="text-[#8d90a0]"
                  >
                    <RefreshCw
                      className={`w-3.5 h-3.5 ${freeGamesLoading ? "animate-spin" : ""}`}
                    />
                  </button>
                </div>
                <div className="space-y-2.5">
                  {freeGames.slice(0, 4).map((fg) => {
                    const isFree = fg.status === "free_now";
                    const busySingle = claimingId === `${fg.id}:single`;
                    const busyAll = claimingId === `${fg.id}:all`;
                    const busyAny = busySingle || busyAll;
                    return (
                      <div
                        key={fg.id}
                        className="rounded-[13px] bg-[#13151d] border border-white/[0.08] overflow-hidden flex shadow-[inset_0_1px_0_rgba(255,255,255,0.04)]"
                      >
                        <div className="w-28 shrink-0 bg-[#1a1c25] relative">
                          {fg.image_url ? (
                            <img
                              src={toCachedImageUrl(fg.image_url)}
                              alt={fg.title}
                              className="w-full h-full object-cover"
                            />
                          ) : (
                            <div className="w-full h-full flex items-center justify-center">
                              <Gift className="w-5 h-5 text-[#555562]" />
                            </div>
                          )}
                          <span
                            className={`absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded text-[9px] font-bold uppercase ${
                              isFree
                                ? "bg-[#2ecc71] text-[#08150f]"
                                : "bg-[#f0a500] text-[#141008]"
                            }`}
                          >
                            {isFree ? "Ücretsiz" : "Yakında"}
                          </span>
                        </div>
                        <div className="p-3 flex-1 min-w-0 flex flex-col justify-between gap-2">
                          <div className="min-w-0">
                            <div className="text-[13px] font-semibold text-white truncate">
                              {fg.title}
                            </div>
                            {fg.original_price && (
                              <div className="text-[11px] line-through text-[#6d7180] mt-0.5">
                                {fg.original_price}
                              </div>
                            )}
                          </div>
                          <div className="flex flex-col gap-1.5">
                            <button
                              type="button"
                              disabled={busyAny}
                              onClick={() => void handleClaimFreeMobile(fg)}
                              className={`w-full h-8 px-3 rounded-[8px] text-[11.5px] font-semibold inline-flex items-center justify-center gap-1.5 transition-colors disabled:opacity-55 ${
                                isFree
                                  ? "bg-[#f4f4f6] active:bg-white text-[#0b0c10]"
                                  : "bg-white/[0.08] active:bg-white/[0.14] text-[#e4e6ef]"
                              }`}
                            >
                              {busySingle ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              ) : (
                                <ArrowUpRight className="w-3.5 h-3.5" />
                              )}
                              {busySingle
                                ? "Alınıyor..."
                                : isFree
                                ? "Ücretsiz Al"
                                : "İncele"}
                            </button>
                            {isFree && accounts.length > 0 && (
                              <button
                                type="button"
                                disabled={busyAny}
                                onClick={() => void handleClaimFreeAllMobile(fg)}
                                className="w-full h-8 px-2.5 rounded-[8px] bg-white/[0.06] active:bg-white/[0.12] border border-white/[0.09] text-[#d6d9e6] text-[11px] font-semibold inline-flex items-center justify-center gap-1.5 transition-colors disabled:opacity-55"
                              >
                                {busyAll ? (
                                  <Loader2 className="w-3 h-3 animate-spin" />
                                ) : (
                                  <Users className="w-3 h-3 text-white/70" />
                                )}
                                {busyAll
                                  ? "Tümüne Alınıyor..."
                                  : `Tüm Hesaplara Al (${accounts.length})`}
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}
          </div>
        )}

        {activeTab === "locker" && (
          <LockerPage
            accounts={accounts}
            activeAccount={activeAccount}
            initialAccountId={focusedAccountId}
            onOpenAddAccount={() => setAddAccountOpen(true)}
            onNotify={notify}
          />
        )}

        {activeTab === "shop" && (
          <ShopPage
            accounts={accounts}
            activeAccount={activeAccount}
            initialAccountId={focusedAccountId}
            onOpenAddAccount={() => setAddAccountOpen(true)}
            onNotify={notify}
          />
        )}

        {activeTab === "social" && (
          <div className="h-full w-full [&>aside]:!w-full [&>aside]:!border-l-0 [&>div]:!w-full">
            <SocialPanel
              open={true}
              onOpen={() => {}}
              onClose={() => openTab("home")}
              activeAccount={activeAccount}
              customStatuses={customStatuses}
              onOpenCustomStatusTab={() => openTab("fortnite")}
              onNotify={notify}
            />
          </div>
        )}

        {activeTab === "fortnite" && (
          <FortniteHubPage
            accounts={accounts}
            activeAccount={activeAccount}
            initialAccountId={focusedAccountId}
            customStatuses={customStatuses}
            onCustomStatusesChange={setCustomStatuses}
            onOpenAddAccount={() => setAddAccountOpen(true)}
            onNotify={notify}
          />
        )}

        {activeTab === "daily" && (
          <DailyQuestsPage
            accounts={accounts}
            onOpenAddAccount={() => setAddAccountOpen(true)}
            onNotify={notify}
          />
        )}

        {activeTab === "stw" && (
          <StwAlertsPage
            accounts={accounts}
            activeAccount={activeAccount}
            onNotify={notify}
          />
        )}

        {activeTab === "free" && (
          <div className="p-4 space-y-3 pb-6">
            <div className="flex items-center justify-between">
              <div className="text-[13px] text-[#9b9ba8]">
                {freeGames.length} kampanya
              </div>
              <button
                type="button"
                onClick={() => void loadFreeGames(true)}
                className="h-8 px-3 rounded-[7px] bg-white/[0.07] text-[12px] font-medium inline-flex items-center gap-1.5"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${freeGamesLoading ? "animate-spin" : ""}`}
                />
                Yenile
              </button>
            </div>
            {freeGames.map((fg) => {
              const isFree = fg.status === "free_now";
              const busySingle = claimingId === `${fg.id}:single`;
              const busyAll = claimingId === `${fg.id}:all`;
              const busyAny = busySingle || busyAll;
              return (
                <div
                  key={fg.id}
                  className="rounded-[13px] bg-[#13151d] border border-white/[0.08] overflow-hidden"
                >
                  {fg.image_url && (
                    <img
                      src={toCachedImageUrl(fg.image_url)}
                      alt={fg.title}
                      className="w-full h-40 object-cover"
                    />
                  )}
                  <div className="p-3.5 space-y-3">
                    <div className="min-w-0">
                      <div className="text-[14.5px] font-semibold text-white truncate">
                        {fg.title}
                      </div>
                      <div className="text-[11.5px] text-[#8d90a0] flex items-center gap-2 mt-0.5">
                        {fg.original_price && (
                          <span className="line-through">{fg.original_price}</span>
                        )}
                        <span className={isFree ? "text-[#4ade80]" : "text-[#fbbf24]"}>
                          <Clock className="w-3 h-3 inline mr-1" />
                          {isFree ? "Şu An Ücretsiz" : "Yakında"}
                        </span>
                      </div>
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <button
                        type="button"
                        disabled={busyAny}
                        onClick={() => void handleClaimFreeMobile(fg)}
                        className={`w-full h-9 px-3.5 rounded-[8px] text-[12.5px] font-semibold inline-flex items-center justify-center gap-1.5 disabled:opacity-55 ${
                          isFree
                            ? "bg-[#f4f4f6] active:bg-white text-[#0b0c10]"
                            : "bg-white/[0.08] text-white"
                        }`}
                      >
                        {busySingle && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                        {busySingle ? "Alınıyor..." : isFree ? "Ücretsiz Al" : "İncele"}
                      </button>
                      {isFree && accounts.length > 0 && (
                        <button
                          type="button"
                          disabled={busyAny}
                          onClick={() => void handleClaimFreeAllMobile(fg)}
                          className="w-full h-9 px-3 rounded-[8px] bg-white/[0.06] active:bg-white/[0.12] border border-white/[0.09] text-[#d6d9e6] text-[12px] font-semibold inline-flex items-center justify-center gap-1.5 disabled:opacity-55"
                        >
                          {busyAll ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Users className="w-3.5 h-3.5 text-white/70" />
                          )}
                          {busyAll
                            ? "Tüm Hesaplara Alınıyor..."
                            : `Tüm Hesaplara Al (${accounts.length})`}
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {activeTab === "library" && (
          <div className="p-4 space-y-3 pb-6">
            <div className="flex items-center justify-between">
              <div className="text-[13px] text-[#9b9ba8]">
                {library.length} Epic oyunu (mobilde görüntüleme modu)
              </div>
              <button
                type="button"
                disabled={!activeAccount || libraryLoading}
                onClick={() =>
                  activeAccount && void loadLibrary(activeAccount.account_id, true)
                }
                className="h-8 px-3 rounded-[7px] bg-white/[0.07] text-[12px] font-medium inline-flex items-center gap-1.5"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${libraryLoading ? "animate-spin" : ""}`}
                />
                Yenile
              </button>
            </div>
            <div className="grid grid-cols-2 gap-3">
              {library.map((g) => (
                <div
                  key={g.app_name}
                  className="rounded-[10px] bg-[#14151c] border border-white/[0.08] overflow-hidden"
                >
                  <div className="aspect-[3/4] bg-[#1b1d26] relative">
                    {g.box_art_url && (
                      <img
                        src={g.box_art_url}
                        alt={g.title}
                        loading="lazy"
                        className="w-full h-full object-cover"
                      />
                    )}
                    {g.third_party_provider && (
                      <span className="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded bg-black/75 border border-white/[0.15] text-[9.5px] font-semibold uppercase text-white">
                        {g.third_party_provider}
                      </span>
                    )}
                  </div>
                  <div className="p-2">
                    <div className="text-[12px] font-semibold text-white truncate">
                      {g.title}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {activeTab === "drops" && (
          <DropsPage
            dropsState={dropsState}
            onStateChange={setDropsState}
            onOpenAddAccount={() => setAddTwitchAccountOpen(true)}
            onNotify={notify}
          />
        )}

        {activeTab === "accounts" && (
          <AccountsPage
            accounts={accounts}
            fortniteInstalled={false}
            onOpenAddAccount={() => setAddAccountOpen(true)}
            onSwitchAccount={(id) => void handleSwitchAccount(id)}
            onRefreshAll={async () => {
              await api.refreshAllAccounts();
              await loadAccounts();
            }}
            onRefreshOne={async (id) => {
              await api.refreshAccount(id);
              await loadAccounts();
            }}
            onRemoveAccount={async (id, revoke) => {
              await api.removeAccount(id, revoke);
              await loadAccounts();
            }}
            onQuickWebLogin={(acc) => void handleQuickWebLogin(acc)}
            onLaunchFortniteWith={async () => {
              notify("info", "Oyun başlatma yalnızca masaüstü sürümünde kullanılabilir.");
            }}
            onOpenLockerFor={(id) => {
              setFocusedAccountId(id);
              openTab("locker");
            }}
            onOpenFortniteFor={(id) => {
              setFocusedAccountId(id);
              openTab("fortnite");
            }}
            onNotify={notify}
          />
        )}

        {activeTab === "settings" && (
          <div className="space-y-3">
            <div className="px-4 pt-4">
              <button
                type="button"
                onClick={() => void api.openBatteryOptimizationSettings()}
                className="w-full rounded-[12px] bg-[#141926] border border-[#38bdf8]/30 px-4 py-3 text-left flex items-center justify-between gap-3 active:bg-[#1a2235]"
              >
                <div className="min-w-0">
                  <div className="text-[13px] font-semibold text-white">
                    Arka Plan / Pil Kısıtlamasını Kaldır
                  </div>
                  <div className="text-[11px] text-[#9fb3cc] mt-0.5">
                    Ekran kilitliyken Twitch Drops & DM bildirimlerinin kesilmemesi için önerilir
                  </div>
                </div>
                <ChevronRight className="w-4 h-4 text-[#38bdf8] shrink-0" />
              </button>
            </div>
            <SettingsPage
            settings={settings}
            appVersion={appVersion}
            appUpdate={null}
            onCheckAppUpdate={async () => {
              notify("info", "APK güncellemeleri GitHub Releases / manuel yükleme ile yapılır.");
            }}
            onOpenAppUpdate={() => {}}
            completedDownloadsCount={0}
            onClearCompletedDownloads={() => {}}
            onSyncEglNow={async () => {
              notify("info", "EGL senkronizasyonu yalnızca masaüstü sürümünde geçerlidir.");
            }}
            onSelectUiTheme={handleSelectUiTheme}
            onSave={async (next) => {
              await api.saveSettings(next);
              setSettings(next);
              notify("success", "Ayarlar kaydedildi");
            }}
          />
          </div>
        )}
      </main>

      {/* Toasts above Bottom Nav */}
      {toasts.length > 0 && (
        <div
          className="fixed inset-x-3 z-50 space-y-2 pointer-events-none"
          style={{ bottom: "calc(72px + env(safe-area-inset-bottom))" }}
        >
          {toasts.map((t) => (
            <div
              key={t.id}
              className={`pointer-events-auto rounded-[10px] px-3.5 py-2.5 border shadow-xl flex items-start gap-2.5 text-[12.5px] ${
                t.type === "error"
                  ? "bg-[#2a1216] border-[#ef4444]/40 text-[#fecaca]"
                  : t.type === "success"
                  ? "bg-[#102419] border-[#22c55e]/40 text-[#bbf7d0]"
                  : "bg-[#161923] border-white/[0.15] text-[#f1f3f8]"
              }`}
            >
              {t.type === "error" ? (
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              ) : t.type === "success" ? (
                <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
              ) : (
                <Info className="w-4 h-4 shrink-0 mt-0.5" />
              )}
              <div className="min-w-0">
                <div className="font-semibold">{t.title}</div>
                {t.desc && <div className="text-[11.5px] opacity-80">{t.desc}</div>}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Bottom Navigation Bar — Floating Glass Island + Fortnite-style Filled Vector Icons */}
      <div
        className="relative z-20 shrink-0 px-3 pt-2 bg-gradient-to-t from-[#0c0d11] via-[#0c0d11]/95 to-transparent"
        style={{ paddingBottom: "calc(10px + env(safe-area-inset-bottom))" }}
      >
        <nav className="mx-auto max-w-[440px] h-[64px] rounded-[22px] bg-[#12141c]/95 backdrop-blur-xl border border-white/[0.11] shadow-[0_12px_32px_rgba(0,0,0,0.55)] px-1 grid grid-cols-6 items-center">
          {(
            [
              { id: "home", label: "Ana" },
              { id: "daily", label: "Görevler" },
              { id: "locker", label: "Dolap" },
              { id: "shop", label: "Mağaza" },
              { id: "social", label: "Sosyal" },
              { id: "more", label: "Daha" },
            ] as const
          ).map((item) => {
            const active =
              item.id === "more"
                ? moreOpen || isMoreActive
                : activeTab === item.id;
            const iconColor = active ? "#38bdf8" : "#80889b";
            return (
              <button
                key={item.id}
                type="button"
                onClick={() =>
                  item.id === "more" ? setMoreOpen((v) => !v) : openTab(item.id)
                }
                className={`relative h-[52px] rounded-[14px] flex flex-col items-center justify-center gap-1 transition-all duration-150 ${
                  active
                    ? "bg-[#38bdf8]/12 text-[#38bdf8]"
                    : "text-[#80889b] active:bg-white/[0.06]"
                }`}
              >
                {active && (
                  <span
                    className="absolute bottom-0.5 w-5 h-[2.5px] rounded-full bg-[#38bdf8]"
                    style={{ boxShadow: "0 0 10px rgba(56,189,248,0.85)" }}
                  />
                )}
                {item.id === "home" && (
                  <svg
                    viewBox="0 0 24 24"
                    className="w-[20px] h-[20px]"
                    style={
                      active
                        ? { filter: "drop-shadow(0 0 6px rgba(56,189,248,0.55))" }
                        : undefined
                    }
                  >
                    <path
                      fill={iconColor}
                      d="M12 2.9 3.2 10.1a1 1 0 0 0 .63 1.77H5.5v8.13A1.5 1.5 0 0 0 7 21.5h3.1a.6.6 0 0 0 .6-.6v-4.4a1.3 1.3 0 0 1 2.6 0v4.4a.6.6 0 0 0 .6.6H17a1.5 1.5 0 0 0 1.5-1.5v-8.13h1.67a1 1 0 0 0 .63-1.77L12 2.9Z"
                    />
                  </svg>
                )}
                {item.id === "daily" && (
                  <svg
                    viewBox="0 0 24 24"
                    className="w-[20px] h-[20px]"
                    style={
                      active
                        ? { filter: "drop-shadow(0 0 6px rgba(56,189,248,0.55))" }
                        : undefined
                    }
                  >
                    <path
                      fill={iconColor}
                      fillRule="evenodd"
                      clipRule="evenodd"
                      d="M9 2.5a2 2 0 0 0-1.9 1.38H6A2.5 2.5 0 0 0 3.5 6.38V19A2.5 2.5 0 0 0 6 21.5h12a2.5 2.5 0 0 0 2.5-2.5V6.38A2.5 2.5 0 0 0 18 3.88h-1.1A2 2 0 0 0 15 2.5H9Zm0 2h6v1.2a.3.3 0 0 1-.3.3H9.3a.3.3 0 0 1-.3-.3V4.5Zm6.53 6.22a.9.9 0 0 0-1.28-1.27l-3.65 3.68-1.42-1.42a.9.9 0 1 0-1.27 1.28l2.06 2.05a.9.9 0 0 0 1.27 0l4.29-4.32Z"
                    />
                  </svg>
                )}
                {item.id === "locker" && (
                  <svg
                    viewBox="0 0 24 24"
                    className="w-[22px] h-[22px]"
                    style={
                      active
                        ? { filter: "drop-shadow(0 0 7px rgba(56,189,248,0.6))" }
                        : undefined
                    }
                  >
                    <path
                      fill="none"
                      stroke={iconColor}
                      strokeWidth="2.35"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      d="M9.6 6.4a2.45 2.45 0 1 1 4.1 1.8c-.7.63-1.7 1.15-1.7 2.2v.6"
                    />
                    <path
                      fill={active ? "rgba(56,189,248,0.22)" : "none"}
                      stroke={iconColor}
                      strokeWidth="2.25"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      d="M12 11 3.7 16.5c-.9.6-.47 2 .62 2h15.36c1.09 0 1.52-1.4.62-2L12 11Z"
                    />
                  </svg>
                )}
                {item.id === "shop" && (
                  <svg
                    viewBox="0 0 24 24"
                    className="w-[21px] h-[21px]"
                    style={
                      active
                        ? { filter: "drop-shadow(0 0 6px rgba(56,189,248,0.55))" }
                        : undefined
                    }
                  >
                    <path
                      fill={iconColor}
                      fillRule="evenodd"
                      clipRule="evenodd"
                      d="M8.5 7.5a3.5 3.5 0 1 1 7 0v.5h2.25a1.5 1.5 0 0 1 1.49 1.32l1.13 9.5A2.25 2.25 0 0 1 18.14 21.3H5.86a2.25 2.25 0 0 1-2.23-2.48l1.13-9.5A1.5 1.5 0 0 1 6.25 8H8.5v-.5Zm2 0v.5h3v-.5a1.5 1.5 0 0 0-3 0Zm-1.75 4.25a1 1 0 1 0 0 2 1 1 0 0 0 0-2Zm6.5 0a1 1 0 1 0 0 2 1 1 0 0 0 0-2Z"
                    />
                  </svg>
                )}
                {item.id === "social" && (
                  <svg
                    viewBox="0 0 24 24"
                    className="w-[22px] h-[22px]"
                    style={
                      active
                        ? { filter: "drop-shadow(0 0 6px rgba(56,189,248,0.55))" }
                        : undefined
                    }
                  >
                    <circle cx="9" cy="8.2" r="3.4" fill={iconColor} />
                    <path
                      fill={iconColor}
                      d="M2.8 18.6c0-3.15 2.75-5.35 6.2-5.35s6.2 2.2 6.2 5.35a1.4 1.4 0 0 1-1.4 1.4H4.2a1.4 1.4 0 0 1-1.4-1.4Z"
                    />
                    <circle cx="16.9" cy="9.2" r="2.6" fill={iconColor} opacity={active ? 0.92 : 0.78} />
                    <path
                      fill={iconColor}
                      opacity={active ? 0.92 : 0.78}
                      d="M15.9 13.75c2.7.15 5.1 1.75 5.1 4.45a1.2 1.2 0 0 1-1.2 1.2h-3.1a3.2 3.2 0 0 0 .25-1.25c0-1.75-.43-3.25-1.05-4.4Z"
                    />
                  </svg>
                )}
                {item.id === "more" && (
                  <svg
                    viewBox="0 0 24 24"
                    className="w-[20px] h-[20px]"
                    style={
                      active
                        ? { filter: "drop-shadow(0 0 6px rgba(56,189,248,0.55))" }
                        : undefined
                    }
                  >
                    <rect x="3.5" y="3.5" width="7.2" height="7.2" rx="2.1" fill={iconColor} />
                    <rect x="13.3" y="3.5" width="7.2" height="7.2" rx="2.1" fill={iconColor} />
                    <rect x="3.5" y="13.3" width="7.2" height="7.2" rx="2.1" fill={iconColor} />
                    <rect x="13.3" y="13.3" width="7.2" height="7.2" rx="2.1" fill={iconColor} />
                  </svg>
                )}
                <span className="text-[9.5px] sm:text-[10px] font-semibold tracking-tight leading-none whitespace-nowrap">
                  {item.label}
                </span>
              </button>
            );
          })}
        </nav>
      </div>

      {/* "Daha" Bottom Sheet */}
      {moreOpen && (
        <div
          className="fixed inset-0 z-40 bg-black/70 backdrop-blur-[2px] flex items-end"
          onClick={() => setMoreOpen(false)}
        >
          <div
            className="w-full rounded-t-[22px] bg-[#13151d] border-t border-white/[0.12] p-4 space-y-1.5 shadow-[0_-12px_40px_rgba(0,0,0,0.65)]"
            style={{ paddingBottom: "calc(18px + env(safe-area-inset-bottom))" }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="w-10 h-1 rounded-full bg-white/[0.18] mx-auto mb-2.5" />
            <div className="flex items-center justify-between pb-2.5 mb-1 border-b border-white/[0.08]">
              <span className="text-[14.5px] font-bold text-white">Diğer Özellikler</span>
              <button
                type="button"
                aria-label="Kapat"
                onClick={() => setMoreOpen(false)}
                className="w-8 h-8 rounded-full bg-white/[0.07] active:bg-white/[0.14] flex items-center justify-center"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            {[
              { id: "fortnite" as MobileTab, label: "Fortnite Merkezi", desc: "STW, Winterfest, Ban & Özel Durum", emblem: <FortniteMarkEmblem className="w-[18px] h-[18px]" /> },
              { id: "stw" as MobileTab, label: "STW Harita Uyarıları", desc: "Canlı V-Papel veren görevler", emblem: <StormAlertEmblem className="w-[18px] h-[18px]" /> },
              { id: "free" as MobileTab, label: "Ücretsiz Oyunlar", desc: "Tek tıkla veya tüm hesaplara ekle", emblem: <Gift className="w-[18px] h-[18px]" /> },
              { id: "library" as MobileTab, label: "Epic Kütüphane", desc: "Tüm oyunların 2D listesi", emblem: <LayoutGrid className="w-[18px] h-[18px]" /> },
              { id: "drops" as MobileTab, label: "Twitch Drops Miner", desc: "Ekran kilitliyken arka planda kas", emblem: <TwitchGlitchEmblem className="w-[18px] h-[18px]" /> },
              { id: "accounts" as MobileTab, label: "Hesap Yönetimi", desc: "Epic hesapları ve token araçları", emblem: <Users className="w-[18px] h-[18px]" /> },
              { id: "settings" as MobileTab, label: "Ayarlar & Pil", desc: "Bildirimler, arka plan & konsol", emblem: <Settings className="w-[18px] h-[18px]" /> },
            ].map((row) => (
              <button
                key={row.id}
                type="button"
                onClick={() => openTab(row.id)}
                className={`w-full py-2 px-2.5 rounded-[12px] active:bg-white/[0.08] flex items-center justify-between text-left transition-colors ${
                  activeTab === row.id ? "bg-white/[0.07]" : ""
                }`}
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div
                    className={`w-9 h-9 rounded-[10px] border flex items-center justify-center shrink-0 ${
                      activeTab === row.id
                        ? "bg-white/[0.12] border-white/[0.2] text-white"
                        : "bg-white/[0.04] border-white/[0.07] text-[#c8ccd9]"
                    }`}
                  >
                    {row.emblem}
                  </div>
                  <div className="min-w-0">
                    <div className="text-[13.5px] font-semibold text-[#f4f6fb] truncate">
                      {row.label}
                    </div>
                    <div className="text-[11px] text-[#7c8093] truncate">
                      {row.desc}
                    </div>
                  </div>
                </div>
                <ChevronRight className="w-4 h-4 text-[#6d7180] shrink-0" />
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Account Switcher Bottom Sheet */}
      {accountPickerOpen && (
        <div
          className="fixed inset-0 z-40 bg-black/65 flex items-end"
          onClick={() => setAccountPickerOpen(false)}
        >
          <div
            className="w-full rounded-t-[18px] bg-[#13151d] border-t border-white/[0.12] p-4 space-y-2 max-h-[70dvh] overflow-y-auto"
            style={{ paddingBottom: "calc(16px + env(safe-area-inset-bottom))" }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between pb-2 border-b border-white/[0.08]">
              <span className="text-[14px] font-bold text-white">Hesap Seç</span>
              <button
                type="button"
                onClick={() => {
                  setAccountPickerOpen(false);
                  setAddAccountOpen(true);
                }}
                className="text-[12.5px] font-semibold text-[#58a6ff] inline-flex items-center gap-1"
              >
                <Plus className="w-4 h-4" /> Yeni Ekle
              </button>
            </div>
            {accounts.map((acc) => (
              <button
                key={acc.account_id}
                type="button"
                onClick={() => void handleSwitchAccount(acc.account_id)}
                className={`w-full p-2.5 rounded-[10px] flex items-center justify-between ${
                  acc.is_active ? "bg-white/[0.08]" : "active:bg-white/[0.06]"
                }`}
              >
                <div className="flex items-center gap-3 min-w-0">
                  <AccountAvatar account={acc} size="sm" />
                  <span className="text-[13.5px] font-medium text-white truncate">
                    {acc.display_name}
                  </span>
                </div>
                {acc.is_active && <Check className="w-4 h-4 text-[#38bdf8]" />}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Add Account Modal */}
      <AddAccountModal
        open={addAccountOpen}
        onClose={() => setAddAccountOpen(false)}
        onAccountAdded={async () => {
          setAddAccountOpen(false);
          await loadAccounts();
          void loadRewards();
          notify("success", "Hesap eklendi");
        }}
      />

      {/* Add Twitch Account Modal */}
      <AddTwitchAccountModal
        open={addTwitchAccountOpen}
        onClose={() => setAddTwitchAccountOpen(false)}
        onAccountAdded={handleTwitchAccountAdded}
      />
    </div>
  );
}
