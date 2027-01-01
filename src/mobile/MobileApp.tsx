import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronRight,
  Clock,
  Download,
  Gift,
  HardDrive,
  Info,
  LayoutGrid,
  Loader2,
  Monitor,
  Pause,
  Play,
  Plus,
  QrCode,
  Radio,
  RefreshCw,
  Search,
  Settings,
  Unlink,
  Users,
  Wifi,
  X,
} from "lucide-react";
import { listen } from "@tauri-apps/api/event";
import { api } from "../api";
import { AccountAvatar } from "../components/AccountAvatar";
import { AddAccountModal } from "../components/AddAccountModal";
import { AddTwitchAccountModal } from "../components/AddTwitchAccountModal";
import { RemotePcPairModal } from "../components/RemotePcPairModal";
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
  RemotePcGameState,
  RemotePcStateResponse,
  TwitchAccountSummary,
  TwitchDropClaimedEvent,
  TwitchDropsDashboardState,
  UiTheme,
} from "../types";
import {
  errorMessage,
  formatBytes,
  formatDuration,
  formatSpeed,
  toCachedImageUrl,
} from "../utils";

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

type MobileHomeLayout = "tactical" | "editorial";
const MOBILE_LAYOUT_KEY = "nexus_mobile_home_layout_v1";

function readSavedMobileLayout(): MobileHomeLayout {
  try {
    const v = localStorage.getItem(MOBILE_LAYOUT_KEY);
    if (v === "editorial" || v === "tactical") return v;
  } catch {
    // silent
  }
  return "tactical";
}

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
  social_dm_notifications: true,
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
  const [homeLayout, setHomeLayout] = useState<MobileHomeLayout>(readSavedMobileLayout);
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
  const [dailyQuestCount, setDailyQuestCount] = useState<number | null>(null);
  const [vbuckAlertStats, setVbuckAlertStats] = useState<{
    missions: number;
    totalVbucks: number;
  } | null>(null);
  const [dropsState, setDropsState] = useState<TwitchDropsDashboardState>(EMPTY_DROPS);
  const [appVersion, setAppVersion] = useState("1.0.77");
  const [focusedAccountId, setFocusedAccountId] = useState<string | null>(null);
  const [remotePc, setRemotePc] = useState<RemotePcStateResponse | null>(null);
  const [remoteLoading, setRemoteLoading] = useState(false);
  const [remoteCmdBusy, setRemoteCmdBusy] = useState<string | null>(null);
  const [pairModalOpen, setPairModalOpen] = useState(false);
  const [syncingPcAccounts, setSyncingPcAccounts] = useState(false);
  const [libSearch, setLibSearch] = useState("");
  const [libFilter, setLibFilter] = useState<"all" | "installed" | "updates">("all");
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastSeq = useRef(0);

  const selectMobileLayout = useCallback((layout: MobileHomeLayout) => {
    setHomeLayout(layout);
    try {
      localStorage.setItem(MOBILE_LAYOUT_KEY, layout);
    } catch {
      // silent
    }
  }, []);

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

  const libraryAccountIdRef = useRef<string | null>(null);
  const libraryReqSeqRef = useRef(0);
  const loadLibrary = useCallback(async (accountId?: string, force = false) => {
    const seq = ++libraryReqSeqRef.current;
    setLibraryLoading(true);
    try {
      const list = await api.getLibrary(accountId, force);
      if (seq !== libraryReqSeqRef.current) return;
      libraryAccountIdRef.current = accountId ?? null;
      setLibrary(list);
    } catch (e) {
      if (seq === libraryReqSeqRef.current) {
        notify("error", "Kütüphane alınamadı", errorMessage(e));
      }
    } finally {
      if (seq === libraryReqSeqRef.current) {
        setLibraryLoading(false);
      }
    }
  }, [notify]);

  const lastServerStatusRef = useRef<string | null>(null);
  const remoteFetchInFlightRef = useRef(false);
  const loadRemotePcState = useCallback(async (forceSync = false) => {
    if (remoteFetchInFlightRef.current && !forceSync) return null;
    remoteFetchInFlightRef.current = true;
    setRemoteLoading(true);
    try {
      const resp = await api.remoteFetchPcState(forceSync);
      setRemotePc(resp);
      return resp;
    } catch {
      return null;
    } finally {
      remoteFetchInFlightRef.current = false;
      setRemoteLoading(false);
    }
  }, []);

  const handleRemoteCommand = useCallback(
    async (
      busyKey: string,
      params: {
        action:
          | "sync"
          | "install_or_update"
          | "pause"
          | "resume"
          | "cancel"
          | "check_updates";
        appName?: string;
        namespace?: string;
        catalogItemId?: string;
        title?: string;
      }
    ) => {
      if (remoteCmdBusy) return;
      setRemoteCmdBusy(busyKey);
      try {
        const res = await api.remoteSendPcCommand(params);
        if (res.state) {
          setRemotePc((prev) =>
            prev
              ? {
                  ...prev,
                  online: true,
                  state: res.state,
                  error: null,
                }
              : prev
          );
        }
        notify(res.ok ? "success" : "error", res.message);
        if (!res.state) {
          void loadRemotePcState(false);
        }
        // Quick follow-up refresh so analyzing -> live MB/s transition appears immediately
        window.setTimeout(() => {
          void loadRemotePcState(false);
        }, 1200);
      } catch (e) {
        notify("error", "PC komutu gönderilemedi", errorMessage(e));
      } finally {
        setRemoteCmdBusy(null);
      }
    },
    [loadRemotePcState, notify, remoteCmdBusy]
  );

  const handleImportAccountsFromPc = useCallback(async () => {
    if (syncingPcAccounts) return;
    setSyncingPcAccounts(true);
    try {
      const res = await api.remoteImportAccountsFromPc();
      await loadAccounts();
      void loadRewards();
      api
        .getTwitchDropsState()
        .then(setDropsState)
        .catch(() => {});
      notify("success", "Hesaplar PC'den aktarıldı!", res.message);
    } catch (e) {
      notify("error", "Hesaplar aktarılamadı", errorMessage(e));
    } finally {
      setSyncingPcAccounts(false);
    }
  }, [loadAccounts, loadRewards, notify, syncingPcAccounts]);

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
        api.getAppVersion().catch(() => "1.0.77"),
        api.getFortniteCustomStatuses().catch(() => []),
        api.getTwitchDropsState().catch(() => EMPTY_DROPS),
      ]);
      setSettings(sett);
      setAppVersion(ver);
      setCustomStatuses(statuses);
      setDropsState(drops);
      void loadServerStatus();
      void loadFreeGames(false);
      void loadRemotePcState(false);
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
  }, [loadAccounts, loadFreeGames, loadRemotePcState, loadRewards, loadServerStatus, notify]);

  const remoteActiveDl = useMemo(() => {
    const dl = remotePc?.state?.active_download ?? null;
    if (!dl) return null;
    if (
      ![
        "analyzing",
        "staging",
        "downloading",
        "verifying",
        "cleaning",
        "paused",
      ].includes(dl.phase)
    ) {
      return null;
    }
    return dl;
  }, [remotePc?.state?.active_download]);

  const isRemoteDownloading = Boolean(remoteActiveDl);

  // Adaptive live telemetry polling for paired PC (stable boolean deps + instant refresh on Home/Library/Resume)
  useEffect(() => {
    if (!remotePc?.paired) return;
    if (activeTab === "home" || activeTab === "library") {
      void loadRemotePcState(false);
    }
    const intervalMs = isRemoteDownloading
      ? remotePc.transport === "lan"
        ? 1200
        : 2500
      : activeTab === "home" || activeTab === "library"
      ? remotePc.transport === "lan"
        ? 4000
        : 8000
      : 20_000;

    const timer = window.setInterval(() => {
      void loadRemotePcState(false);
    }, intervalMs);

    const handleResume = () => {
      if (document.visibilityState === "visible") {
        void loadRemotePcState(false);
      }
    };
    document.addEventListener("visibilitychange", handleResume);
    window.addEventListener("focus", handleResume);

    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", handleResume);
      window.removeEventListener("focus", handleResume);
    };
  }, [
    remotePc?.paired,
    remotePc?.transport,
    isRemoteDownloading,
    activeTab,
    loadRemotePcState,
  ]);

  const pcGamesByApp = useMemo(() => {
    const map = new Map<string, RemotePcGameState>();
    for (const g of remotePc?.state?.games ?? []) {
      map.set(g.app_name.toLowerCase(), g);
    }
    return map;
  }, [remotePc?.state?.games]);

  const pcPendingUpdates = useMemo(
    () => (remotePc?.state?.games ?? []).filter((g) => g.update_available),
    [remotePc?.state?.games]
  );

  const filteredMobileLibrary = useMemo(() => {
    const q = libSearch.trim().toLowerCase();
    return library.filter((g) => {
      if (q && !g.title.toLowerCase().includes(q) && !g.app_name.toLowerCase().includes(q)) {
        return false;
      }
      const pcG = pcGamesByApp.get(g.app_name.toLowerCase());
      if (libFilter === "installed") return Boolean(pcG?.is_installed);
      if (libFilter === "updates") return Boolean(pcG?.update_available);
      return true;
    });
  }, [library, libSearch, libFilter, pcGamesByApp]);

  const renderRemoteDownloadCard = (compact = false) => {
    if (!remotePc?.paired || !remoteActiveDl) return null;
    const dl = remoteActiveDl;
    const dlPct =
      dl.total_download_bytes > 0
        ? Math.min(100, (dl.downloaded_bytes / dl.total_download_bytes) * 100)
        : dl.total_write_bytes > 0
        ? Math.min(100, (dl.written_bytes / dl.total_write_bytes) * 100)
        : 0;
    const isPaused = dl.is_paused || dl.phase === "paused";
    const matchedPcGame = pcGamesByApp.get(dl.app_name.toLowerCase());
    const phaseLabel = isPaused
      ? "Duraklatıldı"
      : dl.phase === "verifying"
      ? "Doğrulanıyor"
      : dl.phase === "analyzing" || dl.phase === "staging"
      ? "Hazırlanıyor"
      : dl.phase === "cleaning"
      ? "Tamamlanıyor"
      : matchedPcGame?.is_installed
      ? "Güncelleniyor"
      : "İndiriliyor";
    const pcName =
      remotePc.state?.pc_name ?? remotePc.paired_pc?.pc_name ?? "PC";
    const transportBadge =
      remotePc.transport === "lan"
        ? "LAN"
        : remotePc.transport === "relay"
        ? "İnternet"
        : "Çevrimdışı";

    return (
      <section
        className={`rounded-[15px] bg-[#121520] border border-[#38bdf8]/28 ${
          compact ? "p-3.5" : "p-4"
        } space-y-2.5 shadow-[0_8px_24px_rgba(0,0,0,0.35)]`}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span
              className={`w-2 h-2 rounded-full shrink-0 ${
                isPaused ? "bg-[#f59e0b]" : "bg-[#38bdf8] animate-pulse"
              }`}
            />
            <span className="text-[11px] font-semibold uppercase tracking-[0.04em] text-[#7dd3fc] truncate">
              {pcName} · {phaseLabel}
            </span>
          </div>
          <span
            className={`px-2 py-0.5 rounded-[5px] text-[9.5px] font-bold shrink-0 ${
              remotePc.transport === "lan"
                ? "bg-[#22c55e]/15 text-[#86efac]"
                : "bg-[#38bdf8]/15 text-[#7dd3fc]"
            }`}
          >
            {transportBadge}
          </span>
        </div>

        <div className="flex items-baseline justify-between gap-2">
          <div className="text-[14.5px] font-bold text-white truncate">
            {dl.title}
          </div>
          <div className="text-[15px] font-bold text-[#38bdf8] tabular-nums shrink-0">
            %{dlPct.toFixed(1)}
          </div>
        </div>

        <div className="w-full h-[6px] rounded-full bg-white/[0.08] overflow-hidden">
          <div
            className="h-full rounded-full transition-all duration-300"
            style={{
              width: `${Math.max(dlPct, 1.5)}%`,
              background: isPaused ? "#f59e0b" : "#38bdf8",
            }}
          />
        </div>

        <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] tabular-nums">
          <div className="flex items-center gap-1.5 text-[#c8cede]">
            <Download className="w-3 h-3 text-[#38bdf8] shrink-0" />
            <span>{formatSpeed(isPaused ? 0 : dl.download_speed_bps)}</span>
          </div>
          <div className="flex items-center justify-end gap-1.5 text-[#c8cede]">
            <HardDrive className="w-3 h-3 text-[#f472b6] shrink-0" />
            <span>{formatSpeed(isPaused ? 0 : dl.disk_speed_bps)}</span>
          </div>
          <div className="text-[#8e95ab] truncate">
            {formatBytes(dl.downloaded_bytes)} / {formatBytes(dl.total_download_bytes)}
          </div>
          <div className="text-[#8e95ab] text-right truncate">
            {!isPaused && dl.eta_seconds !== null && dl.eta_seconds > 0
              ? `${formatDuration(dl.eta_seconds)} kaldı`
              : dl.total_files > 0
              ? `${dl.completed_files}/${dl.total_files} dosya`
              : ""}
          </div>
        </div>

        <div className="flex items-center gap-2 pt-1">
          {isPaused ? (
            <button
              type="button"
              disabled={remoteCmdBusy !== null}
              onClick={() =>
                void handleRemoteCommand("resume", { action: "resume" })
              }
              className="flex-1 h-8.5 rounded-[8px] bg-[#f4f5f8] active:bg-white disabled:opacity-50 text-[#0b0c10] text-[12px] font-semibold inline-flex items-center justify-center gap-1.5"
            >
              {remoteCmdBusy === "resume" ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Play className="w-3.5 h-3.5 fill-current" />
              )}
              Devam Et
            </button>
          ) : (
            <button
              type="button"
              disabled={remoteCmdBusy !== null}
              onClick={() =>
                void handleRemoteCommand("pause", { action: "pause" })
              }
              className="flex-1 h-8.5 rounded-[8px] bg-white/[0.08] active:bg-white/[0.15] disabled:opacity-50 text-white text-[12px] font-semibold inline-flex items-center justify-center gap-1.5"
            >
              {remoteCmdBusy === "pause" ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Pause className="w-3.5 h-3.5" />
              )}
              Duraklat
            </button>
          )}
          <button
            type="button"
            disabled={remoteCmdBusy !== null}
            onClick={() =>
              void handleRemoteCommand("cancel", { action: "cancel" })
            }
            className="h-8.5 px-3 rounded-[8px] bg-[#ef4444]/12 active:bg-[#ef4444]/25 border border-[#ef4444]/30 disabled:opacity-50 text-[#fca5a5] text-[12px] font-semibold inline-flex items-center justify-center gap-1"
          >
            {remoteCmdBusy === "cancel" ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <X className="w-3.5 h-3.5" />
            )}
            İptal
          </button>
        </div>
      </section>
    );
  };

  // Always keep realtime Epic Connect DM socket synced with the active account
  // (on launch, after adding first account, and immediately after switching accounts)
  const activeAccountId = activeAccount?.account_id ?? null;
  const hadMobileActiveAccRef = useRef(false);
  useEffect(() => {
    if (!activeAccountId) {
      setDailyQuestCount(null);
      setVbuckAlertStats(null);
      if (hadMobileActiveAccRef.current) {
        hadMobileActiveAccRef.current = false;
        void api.socialConnectStop().catch(() => {});
      }
      return;
    }
    hadMobileActiveAccRef.current = true;
    void api.socialConnectStart(activeAccountId).catch(() => {});
    // Silently hydrate live STW daily quest & V-Bucks map alert counters for the Home Bento cards
    let cancelled = false;
    void api
      .getStwDailyQuests(activeAccountId)
      .then((res) => {
        if (!cancelled && !res.error) {
          setDailyQuestCount(res.active_quests.length);
        }
      })
      .catch(() => {});
    void api
      .getStwMissionAlerts(activeAccountId)
      .then((res) => {
        if (!cancelled) {
          const vbMissions = res.missions.filter(
            (m) => m.vbucks > 0 || m.rewards.some((r) => r.is_vbuck)
          ).length;
          setVbuckAlertStats({
            missions: vbMissions,
            totalVbucks: res.total_vbucks,
          });
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [activeAccountId]);

  useEffect(() => {
    if (libraryAccountIdRef.current && libraryAccountIdRef.current !== activeAccountId) {
      libraryAccountIdRef.current = null;
      setLibrary([]);
    }
    if (activeTab === "library") {
      if (activeAccountId && libraryAccountIdRef.current !== activeAccountId) {
        void loadLibrary(activeAccountId, false);
      }
      if (remotePc?.paired) {
        void loadRemotePcState(false);
      }
    }
  }, [activeTab, activeAccountId, loadLibrary, remotePc?.paired, loadRemotePcState]);

  const handleSwitchAccount = async (accountId: string) => {
    try {
      await api.switchAccount(accountId);
      setFocusedAccountId(accountId);
      libraryAccountIdRef.current = null;
      setLibrary([]);
      await loadAccounts();
      setAccountPickerOpen(false);
      if (activeTab === "library") {
        void loadLibrary(accountId, false);
      }
      if (remotePc?.paired) {
        void loadRemotePcState(false);
      }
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

  const activeDropRuntime = useMemo(
    () =>
      Object.values(dropsState.runtimes).find(
        (rt) =>
          rt.state === "watching" ||
          rt.state === "starting" ||
          rt.state === "switching"
      ) ?? null,
    [dropsState.runtimes]
  );
  const activeDropWatchersCount = useMemo(
    () =>
      Object.values(dropsState.runtimes).filter(
        (rt) =>
          rt.state === "watching" ||
          rt.state === "starting" ||
          rt.state === "switching"
      ).length,
    [dropsState.runtimes]
  );
  const activeNextDrop = activeDropRuntime?.drops.find((d) => !d.claimed) ?? null;
  const activeReward = activeAccount
    ? rewardsByAccount[activeAccount.account_id]?.rewards
    : undefined;
  const hasActiveReward = !!(activeReward && !activeReward.error);
  const isTactical = homeLayout === "tactical";

  return (
    <div
      className={`nexus-mobile-root h-[100dvh] w-full flex flex-col text-[#f4f5f8] overflow-hidden select-none ${
        isTactical ? "bg-[#0b0c10]" : "bg-[#0c0d12]"
      }`}
      style={
        {
          paddingTop: "env(safe-area-inset-top)",
          "--sidebar-offset": "0px",
          "--topbar-offset": "calc(54px + env(safe-area-inset-top, 0px))",
        } as React.CSSProperties
      }
    >
      {/* Mobile Top Header — adapts to Concept B (Tactical Precision) or Concept C (Midnight Editorial) */}
      {isTactical ? (
        <header className="relative z-30 h-[54px] shrink-0 px-4 border-b border-white/[0.08] bg-[#0b0c10] flex items-center justify-between gap-2.5">
          <div className="flex items-center gap-2.5 min-w-0">
            <img
              src="/logo.png"
              alt="Nexus Launcher"
              className="w-7 h-7 rounded-[7px] shrink-0"
            />
            <div className="min-w-0">
              <div className="text-[15px] font-bold tracking-[0.04em] text-white truncate leading-none">
                {activeTab === "home" ? "NEXUS" : TAB_TITLES[activeTab]}
              </div>
              <div className="mt-1 inline-flex items-center gap-1.5 px-1.5 py-[1.5px] rounded-[5px] bg-white/[0.045] border border-white/[0.08] text-[9.5px] font-medium tracking-[0.04em] text-[#989eb3] leading-none">
                <span
                  className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                    serverOnline === false
                      ? "bg-[#ef4444]"
                      : serverOnline === true
                      ? "bg-[#22c55e]"
                      : "bg-[#64748b]"
                  }`}
                />
                <span>
                  {serverOnline === false
                    ? "ÇEVRİMDIŞI"
                    : serverOnline === true
                    ? "ÇEVRİMİÇİ"
                    : "BAĞLANIYOR"}
                </span>
                <span className="opacity-45">·</span>
                <span className="tabular-nums opacity-85">v{appVersion}</span>
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={() =>
              activeAccount ? setAccountPickerOpen(true) : setAddAccountOpen(true)
            }
            aria-label={activeAccount ? activeAccount.display_name : "Giriş"}
            className={
              activeAccount
                ? "relative w-9 h-9 rounded-full ring-1 ring-white/[0.16] active:scale-95 transition-transform flex items-center justify-center shrink-0 bg-[#151822]"
                : "h-8.5 px-3 rounded-[8px] bg-white/[0.06] active:bg-white/[0.12] border border-white/[0.1] flex items-center gap-1.5 shrink-0"
            }
          >
            {activeAccount ? (
              <AccountAvatar account={activeAccount} size="sm" />
            ) : (
              <>
                <Plus className="w-3.5 h-3.5 text-[#38bdf8]" />
                <span className="text-[11.5px] font-semibold text-[#f4f5f8]">Giriş</span>
              </>
            )}
          </button>
        </header>
      ) : (
        <header className="relative z-30 h-[54px] shrink-0 px-4 border-b border-white/[0.07] bg-[#0c0d12] flex items-center justify-between gap-2.5">
          <div className="flex items-center gap-2.5 min-w-0">
            <img
              src="/logo.png"
              alt="Nexus Launcher"
              className="w-7.5 h-7.5 rounded-[8px] shrink-0"
            />
            <div className="min-w-0">
              <div className="text-[15.5px] font-bold tracking-[0.01em] text-white truncate leading-tight">
                {activeTab === "home" ? "Nexus" : TAB_TITLES[activeTab]}
              </div>
              {serverOnline !== null && (
                <div className="flex items-center gap-1.5 text-[10.5px] text-[#8d92a6] leading-tight">
                  <span
                    className={`w-1.5 h-1.5 rounded-full ${
                      serverOnline ? "bg-[#22c55e]" : "bg-[#ef4444]"
                    }`}
                  />
                  <span>
                    {serverOnline ? "Fortnite Çevrimiçi" : "Fortnite Çevrimdışı"}
                  </span>
                </div>
              )}
            </div>
          </div>

          <button
            type="button"
            onClick={() => setAddAccountOpen(true)}
            aria-label="Hesap Ekle"
            className="w-9 h-9 rounded-full bg-white/[0.06] active:bg-white/[0.14] border border-white/[0.1] flex items-center justify-center text-[#f4f5f8] shrink-0"
          >
            <Plus className="w-4 h-4" />
          </button>
        </header>
      )}

      {/* Main Scrollable Content */}
      <main className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden overscroll-y-contain relative">
        {activeTab === "home" && isTactical && (
          /* ═══════════════════════════════════════════════════════════════
             CONCEPT B — TACTICAL PRECISION BENTO (DEFAULT)
             ═══════════════════════════════════════════════════════════════ */
          <div className="p-4 space-y-3.5 pb-6">
            {/* Live Twitch Drops Telemetry Bar */}
            {activeDropRuntime && (
              <button
                type="button"
                onClick={() => openTab("drops")}
                className="w-full rounded-[12px] bg-[#12141c] active:bg-[#171a24] border border-white/[0.09] px-3.5 py-2.5 text-left space-y-2 transition-colors"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <TwitchGlitchEmblem className="w-3.5 h-3.5 text-[#a6adc4] shrink-0" />
                    <span className="text-[12px] font-semibold text-[#f4f5f8] truncate">
                      Twitch Drops ·{" "}
                      <span className="text-[#38bdf8] tabular-nums">
                        {activeNextDrop ? `%${activeNextDrop.percent}` : "Canlı"}
                      </span>
                    </span>
                  </div>
                  <span className="text-[11px] font-medium text-[#8e94a8] tabular-nums shrink-0">
                    {activeNextDrop
                      ? `${activeNextDrop.current_minutes}/${activeNextDrop.required_minutes} dk`
                      : activeDropRuntime.active_game || "İzleniyor"}
                  </span>
                </div>
                <div className="h-[3px] rounded-full bg-white/[0.08] overflow-hidden">
                  <div
                    className="h-full rounded-full bg-gradient-to-r from-[#38bdf8] to-[#7dd3fc] transition-all duration-500"
                    style={{
                      width: `${Math.min(100, Math.max(6, activeNextDrop?.percent ?? 18))}%`,
                    }}
                  />
                </div>
              </button>
            )}

            {/* Asymmetric Precision Bento Grid */}
            <section className="grid grid-cols-2 gap-2.5">
              {/* Left Tall Card: Active Account Hardware Block */}
              <div className="row-span-2 rounded-[14px] bg-[#12141c] border border-white/[0.085] p-3.5 flex flex-col justify-between gap-3 relative overflow-hidden">
                {activeAccount ? (
                  <>
                    <div className="flex items-start justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => setAccountPickerOpen(true)}
                        className="shrink-0 active:scale-95 transition-transform"
                      >
                        <AccountAvatar account={activeAccount} size="md" />
                      </button>
                      <button
                        type="button"
                        onClick={() => void loadRewards()}
                        disabled={rewardsLoading}
                        aria-label="Bakiyeyi yenile"
                        className="w-7 h-7 rounded-[7px] bg-white/[0.04] active:bg-white/[0.1] border border-white/[0.07] flex items-center justify-center text-[#848a9e]"
                      >
                        <RefreshCw
                          className={`w-3 h-3 ${rewardsLoading ? "animate-spin" : ""}`}
                        />
                      </button>
                    </div>

                    <div className="space-y-1.5 min-w-0">
                      <div className="text-[14.5px] font-bold text-white truncate leading-tight">
                        {activeAccount.display_name}
                      </div>
                      <button
                        type="button"
                        onClick={() => setAccountPickerOpen(true)}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[6px] bg-white/[0.055] active:bg-white/[0.12] border border-white/[0.08] text-[10.5px] font-medium text-[#9ea4b8] max-w-full"
                      >
                        <span className="truncate">{accounts.length} bağlı hesap</span>
                        <ArrowRight className="w-2.5 h-2.5 shrink-0" />
                      </button>
                    </div>

                    {/* 1-tap mini avatar quick switcher when multiple accounts exist */}
                    {accounts.length > 1 && (
                      <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pt-0.5">
                        {accounts.slice(0, 5).map((acc) => (
                          <button
                            key={acc.account_id}
                            type="button"
                            onClick={() =>
                              !acc.is_active && void handleSwitchAccount(acc.account_id)
                            }
                            title={acc.display_name}
                            className={`rounded-full p-[1.5px] transition-all shrink-0 ${
                              acc.is_active
                                ? "ring-[1.5px] ring-[#38bdf8]"
                                : "opacity-60 active:opacity-100"
                            }`}
                          >
                            <AccountAvatar account={acc} size="xs" />
                          </button>
                        ))}
                      </div>
                    )}

                    <div className="pt-0.5">
                      {hasActiveReward && activeReward ? (
                        <div className="text-[19px] font-bold tracking-[-0.01em] text-white tabular-nums leading-none">
                          {formatRewardAmount(activeReward.available, activeReward.currency)}
                        </div>
                      ) : (
                        <div className="text-[11.5px] text-[#7c8296] truncate">
                          {activeAccount.skin_name || "Oturum aktif"}
                        </div>
                      )}
                    </div>
                  </>
                ) : (
                  <div className="h-full flex flex-col justify-between gap-3">
                    <div className="w-9 h-9 rounded-[10px] bg-white/[0.05] border border-white/[0.08] flex items-center justify-center text-[#9ea4b8]">
                      <Users className="w-4 h-4" />
                    </div>
                    <div className="space-y-1">
                      <div className="text-[13.5px] font-bold text-white leading-tight">
                        Hesap Bağla
                      </div>
                      <div className="text-[10.5px] text-[#7f859a] leading-snug">
                        Epic hesabını ekle, her şey senkronize olsun.
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setAddAccountOpen(true)}
                      className="w-full h-8.5 rounded-[8px] bg-[#f4f5f8] active:bg-white text-[#0b0c10] text-[11.5px] font-semibold"
                    >
                      + Giriş Yap
                    </button>
                    <button
                      type="button"
                      disabled={syncingPcAccounts}
                      onClick={() =>
                        remotePc?.paired
                          ? void handleImportAccountsFromPc()
                          : setPairModalOpen(true)
                      }
                      className="w-full h-8 rounded-[8px] bg-[#38bdf8]/14 active:bg-[#38bdf8]/24 border border-[#38bdf8]/35 text-[#7dd3fc] text-[11px] font-semibold inline-flex items-center justify-center gap-1"
                    >
                      {syncingPcAccounts ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <QrCode className="w-3 h-3" />
                      )}
                      {remotePc?.paired ? "PC'den Aktar" : "QR ile Aktar"}
                    </button>
                  </div>
                )}
              </div>

              {/* Top-Right Card: Günlük Görevler + Live Quest Count */}
              <button
                type="button"
                onClick={() => openTab("daily")}
                className="rounded-[14px] bg-[#12141c] active:bg-[#181b26] border border-white/[0.085] p-3.5 text-left flex items-center gap-3 transition-colors"
              >
                <DailyQuestEmblem className="w-[24px] h-[24px] text-[#f4f5f8] shrink-0" />
                <div className="min-w-0">
                  <div className="text-[11px] font-medium text-[#8b90a5] leading-tight truncate">
                    Günlük Görevler
                  </div>
                  <div className="text-[20px] font-bold text-white tabular-nums leading-tight mt-1">
                    {dailyQuestCount !== null ? dailyQuestCount : "—"}
                  </div>
                </div>
              </button>

              {/* Bottom-Right Card: Harita Uyarıları + Live V-Papel Badge */}
              <button
                type="button"
                onClick={() => openTab("stw")}
                className="rounded-[14px] bg-[#12141c] active:bg-[#181b26] border border-white/[0.085] p-3.5 text-left flex items-center gap-3 transition-colors"
              >
                <StormAlertEmblem className="w-[24px] h-[24px] text-[#f4f5f8] shrink-0" />
                <div className="min-w-0">
                  <div className="text-[11px] font-medium text-[#8b90a5] leading-tight truncate">
                    Harita Uyarıları
                  </div>
                  <div className="mt-1.5">
                    <span className="inline-flex items-center px-1.5 py-[2px] rounded-[5px] bg-[#38bdf8]/12 border border-[#38bdf8]/30 text-[10px] font-semibold text-[#7dd3fc] tabular-nums whitespace-nowrap">
                      {vbuckAlertStats
                        ? vbuckAlertStats.missions > 0
                          ? `${vbuckAlertStats.missions}× V-Papel`
                          : "Bugün 0 V-P"
                        : "Canlı STW"}
                    </span>
                  </div>
                </div>
              </button>

              {/* Bottom Row Left: Fortnite Merkezi */}
              <button
                type="button"
                onClick={() => openTab("fortnite")}
                className="rounded-[14px] bg-[#12141c] active:bg-[#181b26] border border-white/[0.085] p-3.5 text-left flex flex-col justify-between gap-3 transition-colors"
              >
                <div className="flex items-center justify-between">
                  <FortniteMarkEmblem className="w-[20px] h-[20px] text-white" />
                  <ArrowRight className="w-3.5 h-3.5 text-[#7c8296]" />
                </div>
                <div className="text-[12.5px] font-semibold text-[#f4f5f8] leading-tight truncate">
                  Fortnite Merkezi
                </div>
              </button>

              {/* Bottom Row Right: Twitch Drops */}
              <button
                type="button"
                onClick={() => openTab("drops")}
                className="rounded-[14px] bg-[#12141c] active:bg-[#181b26] border border-white/[0.085] p-3.5 text-left flex flex-col justify-between gap-3 transition-colors"
              >
                <div className="flex items-center justify-between">
                  <TwitchGlitchEmblem className="w-[20px] h-[20px] text-[#f4f5f8]" />
                  <span
                    className={`w-2 h-2 rounded-full ${
                      activeDropWatchersCount > 0
                        ? "bg-[#22c55e] shadow-[0_0_8px_rgba(34,197,94,0.9)] animate-pulse"
                        : "bg-white/[0.18]"
                    }`}
                  />
                </div>
                <div className="text-[12.5px] font-semibold text-[#f4f5f8] leading-tight truncate">
                  Twitch Drops
                </div>
              </button>
            </section>

            {/* Weekly Free Games — Tactical Architectural Ticket Cards */}
            {(freeGames.length > 0 || freeGamesLoading) && (
              <section className="space-y-2.5 pt-1">
                <div className="flex items-center justify-between">
                  <h2 className="text-[13.5px] font-semibold tracking-[0.01em] text-[#f4f5f8]">
                    Haftalık Ücretsiz Oyunlar
                  </h2>
                  <div className="flex items-center gap-2.5">
                    {freeGames.length > 0 && (
                      <span className="text-[10.5px] font-medium text-[#6f758a] tabular-nums tracking-[0.08em]">
                        01 / {String(Math.min(4, freeGames.length)).padStart(2, "0")}
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => void loadFreeGames(true)}
                      disabled={freeGamesLoading}
                      aria-label="Ücretsiz oyunları yenile"
                      className="text-[#7c8296] active:text-white"
                    >
                      <RefreshCw
                        className={`w-3.5 h-3.5 ${freeGamesLoading ? "animate-spin" : ""}`}
                      />
                    </button>
                  </div>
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
                        className="rounded-[14px] bg-[#12141c] border border-white/[0.085] p-3 flex gap-3 items-stretch"
                      >
                        <div className="w-[100px] shrink-0 rounded-[9px] bg-[#1a1d26] overflow-hidden relative">
                          {fg.image_url ? (
                            <img
                              src={toCachedImageUrl(fg.image_url)}
                              alt={fg.title}
                              className="w-full h-full object-cover"
                            />
                          ) : (
                            <div className="w-full h-full flex items-center justify-center">
                              <Gift className="w-5 h-5 text-[#555a6b]" />
                            </div>
                          )}
                          <span
                            className={`absolute top-1.5 left-1.5 px-1.5 py-[2px] rounded-[4px] text-[8.5px] font-bold uppercase tracking-[0.04em] ${
                              isFree
                                ? "bg-white text-[#0b0c10]"
                                : "bg-[#f59e0b] text-[#141008]"
                            }`}
                          >
                            {isFree ? "Ücretsiz" : "Yakında"}
                          </span>
                        </div>
                        <div className="flex-1 min-w-0 flex flex-col justify-between gap-2">
                          <div className="min-w-0">
                            <div className="text-[14px] font-bold text-white truncate leading-tight">
                              {fg.title}
                            </div>
                            {fg.original_price && (
                              <div className="text-[11px] line-through text-[#6d7386] mt-0.5 tabular-nums">
                                {fg.original_price}
                              </div>
                            )}
                          </div>
                          <div className="flex flex-col gap-1.5">
                            <button
                              type="button"
                              disabled={busyAny}
                              onClick={() => void handleClaimFreeMobile(fg)}
                              className={`w-full h-8.5 px-3 rounded-[8px] text-[11.5px] font-semibold inline-flex items-center justify-center gap-1.5 transition-colors disabled:opacity-55 ${
                                isFree
                                  ? "bg-[#f4f5f8] active:bg-white text-[#0b0c10]"
                                  : "bg-white/[0.08] active:bg-white/[0.14] text-[#e4e6ef]"
                              }`}
                            >
                              {busySingle && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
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
                                className="w-full h-8 px-2.5 rounded-[8px] bg-white/[0.03] active:bg-white/[0.1] border border-white/[0.11] text-[#d6dae8] text-[11px] font-semibold inline-flex items-center justify-center gap-1.5 transition-colors disabled:opacity-55"
                              >
                                {busyAll ? (
                                  <Loader2 className="w-3 h-3 animate-spin" />
                                ) : (
                                  <Users className="w-3 h-3 text-white/65" />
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

            {/* Live PC Download / Update Progress Card (only visible while actively downloading/updating) */}
            {renderRemoteDownloadCard(true)}
          </div>
        )}

        {activeTab === "home" && !isTactical && (
          /* ═══════════════════════════════════════════════════════════════
             CONCEPT C — MIDNIGHT EDITORIAL & THUMB-FIRST (SETTINGS OPTION)
             ═══════════════════════════════════════════════════════════════ */
          <div className="p-4 space-y-4 pb-6 bg-[radial-gradient(110%_40%_at_50%_0%,rgba(56,189,248,0.07),transparent_65%)]">
            {/* 1-Tap Circular Avatar Story Rail */}
            <section className="flex items-start gap-3.5 overflow-x-auto no-scrollbar py-0.5">
              {accounts.map((acc) => {
                const rw = rewardsByAccount[acc.account_id]?.rewards;
                const hasRw = rw && !rw.error;
                return (
                  <button
                    key={acc.account_id}
                    type="button"
                    onClick={() => !acc.is_active && void handleSwitchAccount(acc.account_id)}
                    className="flex flex-col items-center gap-1.5 shrink-0 w-[64px] active:scale-95 transition-transform"
                  >
                    <div
                      className={`p-[2.5px] rounded-full ${
                        acc.is_active
                          ? "ring-2 ring-[#38bdf8] shadow-[0_0_16px_rgba(56,189,248,0.38)]"
                          : "ring-1 ring-white/[0.15] opacity-85"
                      }`}
                    >
                      <AccountAvatar account={acc} size="md" />
                    </div>
                    <div className="text-[11px] font-semibold text-[#f1f3f8] truncate w-full text-center leading-tight">
                      {acc.display_name}
                    </div>
                    {hasRw && rw && (
                      <span
                        className={`text-[9.5px] font-semibold tabular-nums leading-none px-1.5 py-[2.5px] rounded-full ${
                          acc.is_active
                            ? "bg-[#22c55e]/15 text-[#4ade80]"
                            : "text-[#83899e]"
                        }`}
                      >
                        {formatRewardAmount(rw.available, rw.currency)}
                      </span>
                    )}
                  </button>
                );
              })}
              <button
                type="button"
                onClick={() => setAddAccountOpen(true)}
                className="flex flex-col items-center gap-1.5 shrink-0 w-[64px] active:scale-95 transition-transform"
              >
                <div className="w-[46px] h-[46px] rounded-full border border-dashed border-white/[0.22] bg-white/[0.03] flex items-center justify-center text-[#9ca2b8]">
                  <Plus className="w-5 h-5" />
                </div>
                <span className="text-[10.5px] font-medium text-[#83899e] leading-tight">
                  Ekle
                </span>
              </button>
            </section>

            {/* Single-Row 4-Column Sculpted Metallic Quick-Launch Dock */}
            <section className="grid grid-cols-4 gap-2">
              {[
                {
                  tab: "daily" as MobileTab,
                  label: "Görevler",
                  emblem: <DailyQuestEmblem className="w-[21px] h-[21px] text-[#f4f5f8]" />,
                  live: false,
                },
                {
                  tab: "stw" as MobileTab,
                  label: "Uyarılar",
                  emblem: <StormAlertEmblem className="w-[21px] h-[21px] text-[#f4f5f8]" />,
                  live: false,
                },
                {
                  tab: "fortnite" as MobileTab,
                  label: "Merkez",
                  emblem: <FortniteMarkEmblem className="w-[20px] h-[20px] text-white" />,
                  live: false,
                },
                {
                  tab: "drops" as MobileTab,
                  label: "Drops",
                  emblem: <TwitchGlitchEmblem className="w-[21px] h-[21px] text-[#f4f5f8]" />,
                  live: activeDropWatchersCount > 0,
                },
              ].map((item) => (
                <button
                  key={item.tab}
                  type="button"
                  onClick={() => openTab(item.tab)}
                  className="relative rounded-[14px] bg-[#141620] active:bg-[#1b1e2c] border border-white/[0.08] py-3 px-1 flex flex-col items-center justify-center gap-1.5 transition-all active:scale-[0.97]"
                >
                  {item.live && (
                    <span className="absolute top-2 right-2 w-1.5 h-1.5 rounded-full bg-[#22c55e] animate-pulse" />
                  )}
                  {item.emblem}
                  <span className="text-[10.5px] font-medium text-[#b9bfd3] truncate">
                    {item.label}
                  </span>
                </button>
              ))}
            </section>

            {/* Magazine-Style Featured Free Games */}
            {(freeGames.length > 0 || freeGamesLoading) && (
              <section className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <h2 className="text-[14px] font-semibold text-white">
                    Haftalık Ücretsiz Oyun
                  </h2>
                  <button
                    type="button"
                    onClick={() => void loadFreeGames(true)}
                    disabled={freeGamesLoading}
                    className="text-[#83899e] active:text-white"
                  >
                    <RefreshCw
                      className={`w-3.5 h-3.5 ${freeGamesLoading ? "animate-spin" : ""}`}
                    />
                  </button>
                </div>
                <div className="space-y-3">
                  {freeGames.slice(0, 4).map((fg) => {
                    const isFree = fg.status === "free_now";
                    const busySingle = claimingId === `${fg.id}:single`;
                    const busyAll = claimingId === `${fg.id}:all`;
                    const busyAny = busySingle || busyAll;
                    return (
                      <div
                        key={fg.id}
                        className="rounded-[16px] bg-[#13151e] border border-white/[0.09] overflow-hidden shadow-[0_12px_30px_rgba(0,0,0,0.4)]"
                      >
                        <div className="relative h-44 bg-[#1a1d27]">
                          {fg.image_url ? (
                            <img
                              src={toCachedImageUrl(fg.image_url)}
                              alt={fg.title}
                              className="w-full h-full object-cover"
                            />
                          ) : (
                            <div className="w-full h-full flex items-center justify-center">
                              <Gift className="w-8 h-8 text-[#555a6b]" />
                            </div>
                          )}
                          <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-[#13151e] via-[#13151e]/35 to-transparent" />
                          <div className="absolute inset-x-3.5 bottom-2.5">
                            <span
                              className={`inline-block px-2 py-0.5 rounded-[5px] text-[9.5px] font-bold uppercase tracking-[0.04em] ${
                                isFree
                                  ? "bg-[#22c55e]/20 border border-[#22c55e]/40 text-[#86efac]"
                                  : "bg-[#f59e0b]/20 border border-[#f59e0b]/40 text-[#fde68a]"
                              }`}
                            >
                              {isFree ? "Şu An Ücretsiz" : "Yakında"}
                            </span>
                            <div className="text-[18px] font-bold text-white leading-tight mt-1 truncate">
                              {fg.title}
                            </div>
                            {fg.original_price && (
                              <div className="text-[11.5px] text-[#989eb3] mt-0.5">
                                <span className="line-through tabular-nums">
                                  {fg.original_price}
                                </span>
                              </div>
                            )}
                          </div>
                        </div>
                        <div className="p-3.5 pt-2 flex flex-col gap-2">
                          <button
                            type="button"
                            disabled={busyAny}
                            onClick={() => void handleClaimFreeMobile(fg)}
                            className={`w-full h-9.5 rounded-[10px] text-[12.5px] font-semibold inline-flex items-center justify-center gap-1.5 disabled:opacity-55 ${
                              isFree
                                ? "bg-[#f4f5f8] active:bg-white text-[#0b0c10]"
                                : "bg-white/[0.08] text-white"
                            }`}
                          >
                            {busySingle && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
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
                              className="w-full h-9 rounded-[10px] bg-white/[0.05] active:bg-white/[0.11] border border-white/[0.1] text-[#d6dae8] text-[12px] font-semibold inline-flex items-center justify-center gap-1.5 disabled:opacity-55"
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
                    );
                  })}
                </div>
              </section>
            )}

            {/* Compact Canlı Özet Card */}
            <section className="rounded-[15px] bg-[#13151e] border border-white/[0.08] p-3.5 space-y-2.5">
              <div className="text-[13px] font-semibold text-white">Canlı Özet</div>
              <button
                type="button"
                onClick={() => openTab("stw")}
                className="w-full flex items-center justify-between gap-2 text-left active:opacity-80"
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <DailyQuestEmblem className="w-4 h-4 text-[#38bdf8] shrink-0" />
                  <span className="text-[12px] text-[#c8cede] truncate">
                    {vbuckAlertStats
                      ? `${vbuckAlertStats.missions} STW V-Papel Uyarısı${
                          vbuckAlertStats.totalVbucks > 0
                            ? ` (${vbuckAlertStats.totalVbucks} V-P)`
                            : ""
                        }`
                      : "STW V-Papel Uyarıları"}
                    {dailyQuestCount !== null ? ` · ${dailyQuestCount} Günlük Görev` : ""}
                  </span>
                </div>
                <ChevronRight className="w-3.5 h-3.5 text-[#6d7386] shrink-0" />
              </button>
              <button
                type="button"
                onClick={() => openTab("drops")}
                className="w-full flex items-center justify-between gap-2 text-left active:opacity-80"
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <span
                    className={`w-2.5 h-2.5 rounded-full ml-[3px] mr-[3px] shrink-0 ${
                      activeDropWatchersCount > 0
                        ? "bg-[#22c55e] animate-pulse"
                        : "bg-white/[0.2]"
                    }`}
                  />
                  <span className="text-[12px] text-[#c8cede] truncate">
                    {activeDropRuntime
                      ? `Twitch Drops · Aktif${
                          activeNextDrop ? ` (%${activeNextDrop.percent})` : ""
                        }`
                      : "Twitch Drops · Beklemede"}
                  </span>
                </div>
                <ChevronRight className="w-3.5 h-3.5 text-[#6d7386] shrink-0" />
              </button>
            </section>

            {/* Live PC Download / Update Progress Card (only visible while actively downloading/updating) */}
            {renderRemoteDownloadCard(true)}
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
              dmNotificationsEnabled={settings.social_dm_notifications ?? true}
              onToggleDmNotifications={async (enabled) => {
                const next = { ...settings, social_dm_notifications: enabled };
                setSettings(next);
                try {
                  const saved = await api.saveSettings(next);
                  setSettings(saved);
                  notify(
                    "info",
                    enabled
                      ? "Mesaj bildirimleri açıldı"
                      : "Mesaj bildirimleri kapatıldı"
                  );
                } catch (e) {
                  setSettings(settings);
                  notify("error", "Ayar kaydedilemedi", errorMessage(e));
                }
              }}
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
            {/* Remote PC Connection & Status Header */}
            {!remotePc?.paired ? (
              <div className="rounded-[14px] bg-[#131723] border border-[#38bdf8]/30 p-3.5 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[13.5px] font-bold text-white flex items-center gap-1.5">
                    <Monitor className="w-4 h-4 text-[#38bdf8] shrink-0" />
                    <span className="truncate">PC&apos;ni Eşle — Uzaktan İndir</span>
                  </div>
                  <div className="text-[11px] text-[#98a6c4] mt-0.5 leading-snug">
                    PC&apos;deki QR kodu okut; buradan tek tıkla oyun indir,
                    güncelle ve canlı hızı izle.
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setPairModalOpen(true)}
                  className="h-9 px-3 rounded-[9px] bg-[#f4f5f8] active:bg-white text-[#0b0c10] text-[12px] font-semibold inline-flex items-center gap-1.5 shrink-0"
                >
                  <QrCode className="w-3.5 h-3.5" />
                  Eşle
                </button>
              </div>
            ) : (
              <div className="rounded-[14px] bg-[#12151f] border border-white/[0.09] p-3 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span
                      className={`w-2 h-2 rounded-full shrink-0 ${
                        remotePc.online ? "bg-[#22c55e]" : "bg-[#ef4444]"
                      }`}
                    />
                    <span className="text-[13px] font-bold text-white truncate">
                      {remotePc.state?.pc_name ?? remotePc.paired_pc?.pc_name ?? "PC"}
                    </span>
                    <span
                      className={`px-1.5 py-[1px] rounded text-[9.5px] font-bold shrink-0 ${
                        remotePc.online
                          ? remotePc.transport === "lan"
                            ? "bg-[#22c55e]/15 text-[#86efac]"
                            : "bg-[#38bdf8]/15 text-[#7dd3fc]"
                          : "bg-white/[0.07] text-[#8d93a8]"
                      }`}
                    >
                      {remotePc.online
                        ? remotePc.transport === "lan"
                          ? "LAN"
                          : "İnternet"
                        : "Çevrimdışı"}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      disabled={remoteCmdBusy !== null || !remotePc.online}
                      onClick={() =>
                        void handleRemoteCommand("check_updates", {
                          action: "check_updates",
                        })
                      }
                      className="h-7 px-2.5 rounded-[7px] bg-white/[0.07] active:bg-white/[0.14] disabled:opacity-45 text-[11px] font-semibold text-[#d6dae8] inline-flex items-center gap-1"
                    >
                      <RefreshCw
                        className={`w-3 h-3 ${
                          remoteCmdBusy === "check_updates" ? "animate-spin" : ""
                        }`}
                      />
                      Güncelleme Tara
                    </button>
                    <button
                      type="button"
                      disabled={remoteLoading}
                      onClick={() => void loadRemotePcState(true)}
                      aria-label="PC durumunu yenile"
                      className="w-7 h-7 rounded-[7px] bg-white/[0.06] active:bg-white/[0.14] text-[#b4b9cb] flex items-center justify-center"
                    >
                      <RefreshCw
                        className={`w-3.5 h-3.5 ${remoteLoading ? "animate-spin" : ""}`}
                      />
                    </button>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[#8f96ad] tabular-nums">
                  {remotePc.state?.active_account_name && (
                    <span className="inline-flex items-center gap-1">
                      PC Hesap:{" "}
                      <strong className="text-[#e4e6ef]">
                        {remotePc.state.active_account_name}
                      </strong>
                      {activeAccount &&
                        remotePc.state.active_account_id ===
                          activeAccount.account_id && (
                          <span className="text-[#4ade80] font-semibold">
                            (Eşleşti)
                          </span>
                        )}
                    </span>
                  )}
                  {remotePc.state?.free_disk_bytes != null && (
                    <span>
                      Boş disk:{" "}
                      <strong className="text-[#d6dae8]">
                        {formatBytes(remotePc.state.free_disk_bytes)}
                      </strong>
                    </span>
                  )}
                </div>

                {!remotePc.online && remotePc.error && (
                  <div className="text-[11px] text-[#fca5a5] leading-snug">
                    {remotePc.error}
                  </div>
                )}
              </div>
            )}

            {/* Live Active PC Download / Update Progress */}
            {renderRemoteDownloadCard(false)}

            {/* Pending Updates Strip on PC */}
            {remotePc?.online && pcPendingUpdates.length > 0 && (
              <div className="rounded-[13px] bg-[#211a10] border border-[#f59e0b]/35 p-3 space-y-2">
                <div className="text-[12px] font-bold text-[#fcd34d] flex items-center gap-1.5">
                  <RefreshCw className="w-3.5 h-3.5" />
                  PC&apos;de Bekleyen Güncellemeler ({pcPendingUpdates.length})
                </div>
                <div className="space-y-1.5">
                  {pcPendingUpdates.map((upd) => {
                    const isDownloadingThis =
                      remoteActiveDl?.app_name.toLowerCase() ===
                      upd.app_name.toLowerCase();
                    return (
                      <div
                        key={upd.app_name}
                        className="flex items-center justify-between gap-2 rounded-[9px] bg-black/25 px-2.5 py-2"
                      >
                        <div className="min-w-0">
                          <div className="text-[12.5px] font-semibold text-white truncate">
                            {upd.title}
                          </div>
                          {upd.remote_version && (
                            <div className="text-[10px] font-mono text-[#d4b06a] truncate">
                              {upd.remote_version}
                            </div>
                          )}
                        </div>
                        <button
                          type="button"
                          disabled={
                            remoteCmdBusy !== null ||
                            isDownloadingThis ||
                            Boolean(remoteActiveDl)
                          }
                          onClick={() =>
                            void handleRemoteCommand(`upd:${upd.app_name}`, {
                              action: "install_or_update",
                              appName: upd.app_name,
                              namespace: upd.namespace,
                              catalogItemId: upd.catalog_item_id,
                              title: upd.title,
                            })
                          }
                          className="h-8 px-3 rounded-[7px] bg-[#f59e0b] active:bg-[#fbbf24] disabled:opacity-45 text-[#141008] text-[11.5px] font-bold inline-flex items-center gap-1 shrink-0"
                        >
                          {remoteCmdBusy === `upd:${upd.app_name}` ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : (
                            <Download className="w-3 h-3" />
                          )}
                          {isDownloadingThis ? "Güncelleniyor" : "Güncelle"}
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Search & Filter Controls */}
            <div className="space-y-2">
              <div className="flex items-center gap-2">
                <div className="relative flex-1 min-w-0">
                  <Search className="w-3.5 h-3.5 text-[#7a8096] absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={libSearch}
                    onChange={(e) => setLibSearch(e.target.value)}
                    placeholder="Kütüphanede oyun ara..."
                    className="w-full h-9 pl-8.5 pr-3 rounded-[9px] bg-[#13151e] border border-white/[0.08] focus:border-[#38bdf8]/50 outline-none text-[12.5px] text-white placeholder:text-[#686e82]"
                  />
                </div>
                <button
                  type="button"
                  disabled={!activeAccount || libraryLoading}
                  onClick={() =>
                    activeAccount && void loadLibrary(activeAccount.account_id, true)
                  }
                  className="h-9 px-3 rounded-[9px] bg-white/[0.07] active:bg-white/[0.14] text-[12px] font-medium inline-flex items-center gap-1.5 shrink-0"
                >
                  <RefreshCw
                    className={`w-3.5 h-3.5 ${libraryLoading ? "animate-spin" : ""}`}
                  />
                  Yenile
                </button>
              </div>

              {remotePc?.paired && (
                <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar">
                  {(
                    [
                      { id: "all", label: `Tümü (${library.length})` },
                      {
                        id: "installed",
                        label: `PC'de Kurulu (${remotePc.state?.games.length ?? 0})`,
                      },
                      {
                        id: "updates",
                        label: `Güncelleme (${pcPendingUpdates.length})`,
                      },
                    ] as const
                  ).map((f) => (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => setLibFilter(f.id)}
                      className={`h-7 px-2.5 rounded-[7px] text-[11px] font-semibold whitespace-nowrap border transition-colors ${
                        libFilter === f.id
                          ? "bg-[#38bdf8]/15 border-[#38bdf8]/40 text-[#7dd3fc]"
                          : "bg-[#13151e] border-white/[0.08] text-[#8d93a8]"
                      }`}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="grid grid-cols-2 gap-3">
              {filteredMobileLibrary.map((g) => {
                const pcG = pcGamesByApp.get(g.app_name.toLowerCase());
                const isDlThis =
                  remoteActiveDl?.app_name.toLowerCase() ===
                  g.app_name.toLowerCase();
                const thisPct =
                  isDlThis && remoteActiveDl
                    ? remoteActiveDl.total_download_bytes > 0
                      ? Math.min(
                          100,
                          (remoteActiveDl.downloaded_bytes /
                            remoteActiveDl.total_download_bytes) *
                            100
                        )
                      : 0
                    : 0;
                const busyKey = `dl:${g.app_name}`;
                const canTriggerRemote =
                  Boolean(remotePc?.paired && remotePc.online) &&
                  !remoteActiveDl &&
                  remoteCmdBusy === null;

                return (
                  <div
                    key={g.app_name}
                    className="rounded-[11px] bg-[#14151c] border border-white/[0.08] overflow-hidden flex flex-col"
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
                      {isDlThis ? (
                        <span className="absolute top-1.5 right-1.5 px-1.5 py-0.5 rounded bg-[#0b1724]/90 border border-[#38bdf8]/50 text-[9.5px] font-bold text-[#7dd3fc] tabular-nums">
                          %{Math.round(thisPct)}
                        </span>
                      ) : pcG?.is_running ? (
                        <span className="absolute top-1.5 right-1.5 px-1.5 py-0.5 rounded bg-[#0c2214]/90 border border-[#22c55e]/50 text-[9.5px] font-bold text-[#86efac]">
                          Çalışıyor
                        </span>
                      ) : pcG?.update_available ? (
                        <span className="absolute top-1.5 right-1.5 px-1.5 py-0.5 rounded bg-[#2a1c08]/90 border border-[#f59e0b]/60 text-[9.5px] font-bold text-[#fcd34d]">
                          Güncelleme
                        </span>
                      ) : pcG?.is_installed ? (
                        <span className="absolute top-1.5 right-1.5 px-1.5 py-0.5 rounded bg-black/75 border border-white/[0.16] text-[9.5px] font-semibold text-[#d6dae8]">
                          PC&apos;de Kurulu
                        </span>
                      ) : null}
                    </div>
                    <div className="p-2.5 flex-1 flex flex-col justify-between gap-2">
                      <div className="text-[12px] font-semibold text-white truncate">
                        {g.title}
                      </div>

                      {remotePc?.paired && (
                        <div>
                          {isDlThis && remoteActiveDl ? (
                            <div className="space-y-1.5">
                              <div className="w-full h-1.5 rounded-full bg-white/[0.1] overflow-hidden">
                                <div
                                  className="h-full rounded-full bg-[#38bdf8]"
                                  style={{ width: `${Math.max(thisPct, 3)}%` }}
                                />
                              </div>
                              <button
                                type="button"
                                disabled={remoteCmdBusy !== null}
                                onClick={() =>
                                  void handleRemoteCommand(
                                    remoteActiveDl.is_paused ? "resume" : "pause",
                                    {
                                      action: remoteActiveDl.is_paused
                                        ? "resume"
                                        : "pause",
                                    }
                                  )
                                }
                                className="w-full h-7.5 rounded-[7px] bg-[#38bdf8]/15 border border-[#38bdf8]/35 text-[#7dd3fc] text-[11px] font-semibold inline-flex items-center justify-center gap-1"
                              >
                                {remoteActiveDl.is_paused ? (
                                  <>
                                    <Play className="w-3 h-3 fill-current" />
                                    Devam Et
                                  </>
                                ) : (
                                  <>
                                    <Pause className="w-3 h-3" />
                                    Duraklat
                                  </>
                                )}
                              </button>
                            </div>
                          ) : pcG?.update_available ? (
                            <button
                              type="button"
                              disabled={!canTriggerRemote}
                              onClick={() =>
                                void handleRemoteCommand(busyKey, {
                                  action: "install_or_update",
                                  appName: g.app_name,
                                  namespace: g.namespace,
                                  catalogItemId: g.catalog_item_id,
                                  title: g.title,
                                })
                              }
                              className="w-full h-7.5 rounded-[7px] bg-[#f59e0b] active:bg-[#fbbf24] disabled:opacity-45 text-[#141008] text-[11px] font-bold inline-flex items-center justify-center gap-1"
                            >
                              {remoteCmdBusy === busyKey ? (
                                <Loader2 className="w-3 h-3 animate-spin" />
                              ) : (
                                <Download className="w-3 h-3" />
                              )}
                              PC&apos;de Güncelle
                            </button>
                          ) : pcG?.is_installed ? (
                            <div className="text-[10.5px] text-[#7f869c] tabular-nums truncate">
                              Hazır
                              {pcG.install_size > 0
                                ? ` · ${formatBytes(pcG.install_size)}`
                                : ""}
                            </div>
                          ) : (
                            <button
                              type="button"
                              disabled={!canTriggerRemote}
                              onClick={() =>
                                void handleRemoteCommand(busyKey, {
                                  action: "install_or_update",
                                  appName: g.app_name,
                                  namespace: g.namespace,
                                  catalogItemId: g.catalog_item_id,
                                  title: g.title,
                                })
                              }
                              className="w-full h-7.5 rounded-[7px] bg-white/[0.08] active:bg-white/[0.16] disabled:opacity-40 border border-white/[0.1] text-[#f4f5f8] text-[11px] font-semibold inline-flex items-center justify-center gap-1"
                            >
                              {remoteCmdBusy === busyKey ? (
                                <Loader2 className="w-3 h-3 animate-spin" />
                              ) : (
                                <Download className="w-3 h-3 text-[#7dd3fc]" />
                              )}
                              PC&apos;ye İndir
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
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
            {/* Mobile Home Layout Picker (Concept B default vs Concept C) */}
            <div className="px-4 pt-4 space-y-2">
              <div className="text-[12.5px] font-semibold text-white">
                Mobil Ana Sayfa Tasarımı
              </div>
              <div className="grid grid-cols-2 gap-2.5">
                {(
                  [
                    {
                      id: "tactical" as MobileHomeLayout,
                      name: "Tactical Bento",
                      badge: "Varsayılan",
                      desc: "Asimetrik Bento, canlı sayaçlar & ince alt bar",
                    },
                    {
                      id: "editorial" as MobileHomeLayout,
                      name: "Midnight Editorial",
                      badge: "Alternatif",
                      desc: "Yuvarlak avatar şeridi & büyük vitrin kartı",
                    },
                  ] as const
                ).map((opt) => {
                  const selected = homeLayout === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => {
                        selectMobileLayout(opt.id);
                        notify("success", `${opt.name} teması aktif edildi`);
                      }}
                      className={`rounded-[13px] p-3 text-left border transition-all active:scale-[0.98] ${
                        selected
                          ? "bg-[#151c29] border-[#38bdf8]/60 shadow-[0_0_0_1px_rgba(56,189,248,0.2)]"
                          : "bg-[#12141c] border-white/[0.08]"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="text-[12px] font-semibold text-white truncate">
                          {opt.name}
                        </span>
                        {selected && (
                          <Check className="w-3.5 h-3.5 text-[#38bdf8] shrink-0" />
                        )}
                      </div>
                      <div className="mt-1 inline-block px-1.5 py-[1px] rounded bg-white/[0.06] text-[9.5px] font-semibold text-[#98a0b8]">
                        {opt.badge}
                      </div>
                      <div className="text-[10.5px] text-[#7f859b] mt-1.5 leading-snug">
                        {opt.desc}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Remote PC Pairing Management Card */}
            <div className="px-4">
              <div className="rounded-[13px] bg-[#131722] border border-white/[0.09] p-3.5 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <Monitor className="w-4 h-4 text-[#38bdf8] shrink-0" />
                    <div className="text-[13px] font-semibold text-white truncate">
                      PC Eşleştirme (Uzaktan İndirme)
                    </div>
                  </div>
                  {remotePc?.paired && (
                    <span
                      className={`px-2 py-0.5 rounded-[5px] text-[10px] font-bold shrink-0 inline-flex items-center gap-1 ${
                        remotePc.online
                          ? "bg-[#22c55e]/15 text-[#86efac]"
                          : "bg-white/[0.07] text-[#8d93a8]"
                      }`}
                    >
                      {remotePc.transport === "lan" ? (
                        <Wifi className="w-2.5 h-2.5" />
                      ) : (
                        <Radio className="w-2.5 h-2.5" />
                      )}
                      {remotePc.online
                        ? remotePc.transport === "lan"
                          ? "LAN"
                          : "İnternet"
                        : "Çevrimdışı"}
                    </span>
                  )}
                </div>

                {remotePc?.paired ? (
                  <>
                    <div className="text-[11.5px] text-[#98a2ba] space-y-0.5">
                      <div>
                        Eşli PC:{" "}
                        <strong className="text-white">
                          {remotePc.state?.pc_name ??
                            remotePc.paired_pc?.pc_name ??
                            "PC"}
                        </strong>
                      </div>
                      {remotePc.state?.active_account_name && (
                        <div>
                          PC Aktif Hesap:{" "}
                          <strong className="text-[#e4e6ef]">
                            {remotePc.state.active_account_name}
                          </strong>
                        </div>
                      )}
                    </div>
                    <div className="space-y-2">
                      <button
                        type="button"
                        disabled={syncingPcAccounts}
                        onClick={() => void handleImportAccountsFromPc()}
                        className="w-full h-9 rounded-[9px] bg-[#38bdf8]/15 active:bg-[#38bdf8]/25 border border-[#38bdf8]/40 disabled:opacity-50 text-[#7dd3fc] text-[12px] font-semibold inline-flex items-center justify-center gap-1.5"
                      >
                        {syncingPcAccounts ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Download className="w-3.5 h-3.5" />
                        )}
                        {syncingPcAccounts
                          ? "Hesaplar Aktarılıyor..."
                          : "PC'deki Epic & Twitch Hesaplarını Aktar"}
                      </button>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setPairModalOpen(true)}
                          className="flex-1 h-8.5 rounded-[8px] bg-white/[0.08] active:bg-white/[0.15] text-white text-[12px] font-semibold inline-flex items-center justify-center gap-1.5"
                        >
                          <QrCode className="w-3.5 h-3.5 text-[#7dd3fc]" />
                          Yeniden Eşle
                        </button>
                        <button
                          type="button"
                          onClick={async () => {
                            await api.remoteUnpairPc();
                            setRemotePc(null);
                            notify("info", "PC eşleşmesi kaldırıldı");
                          }}
                          className="h-8.5 px-3 rounded-[8px] bg-[#ef4444]/12 active:bg-[#ef4444]/22 border border-[#ef4444]/30 text-[#fca5a5] text-[12px] font-semibold inline-flex items-center justify-center gap-1"
                        >
                          <Unlink className="w-3.5 h-3.5" />
                          Ayır
                        </button>
                      </div>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="text-[11.5px] text-[#8d96ad] leading-snug">
                      PC&apos;deki QR kodu okutarak aynı ağda LAN, dışarıdayken
                      şifreli internet rölesi üzerinden uzaktan oyun indirebilir
                      ve indirme hızını canlı takip edebilirsin.
                    </div>
                    <button
                      type="button"
                      onClick={() => setPairModalOpen(true)}
                      className="w-full h-9 rounded-[9px] bg-[#f4f5f8] active:bg-white text-[#0b0c10] text-[12.5px] font-semibold inline-flex items-center justify-center gap-1.5"
                    >
                      <QrCode className="w-4 h-4" />
                      QR ile PC Eşle
                    </button>
                  </>
                )}
              </div>
            </div>

            <div className="px-4">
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
            isMobile={true}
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

      {/* Bottom Navigation Bar — Edge-to-Edge Tactical Precision Dock (B) or Floating Glass Island (C) */}
      <div
        className={
          isTactical
            ? "relative z-20 shrink-0 border-t border-white/[0.08] bg-[#0b0c10]/96 backdrop-blur-xl"
            : "relative z-20 shrink-0 px-3 pt-2 bg-gradient-to-t from-[#0c0d12] via-[#0c0d12]/95 to-transparent"
        }
        style={{
          paddingBottom: isTactical
            ? "calc(6px + env(safe-area-inset-bottom))"
            : "calc(10px + env(safe-area-inset-bottom))",
        }}
      >
        <nav
          className={
            isTactical
              ? "mx-auto max-w-[480px] h-[58px] px-1 grid grid-cols-6 items-center"
              : "mx-auto max-w-[440px] h-[64px] rounded-[22px] bg-[#12141c]/95 backdrop-blur-xl border border-white/[0.11] shadow-[0_12px_32px_rgba(0,0,0,0.55)] px-1 grid grid-cols-6 items-center"
          }
        >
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
                className={
                  isTactical
                    ? `relative h-[58px] flex flex-col items-center justify-center gap-1 transition-colors duration-150 ${
                        active ? "text-[#38bdf8]" : "text-[#7a8196] active:text-[#c8cede]"
                      }`
                    : `relative h-[52px] rounded-[14px] flex flex-col items-center justify-center gap-1 transition-all duration-150 ${
                        active
                          ? "bg-[#38bdf8]/12 text-[#38bdf8]"
                          : "text-[#80889b] active:bg-white/[0.06]"
                      }`
                }
              >
                {active && isTactical && (
                  <span
                    className="absolute top-0 w-9 h-[2px] rounded-b-full bg-[#38bdf8]"
                    style={{ boxShadow: "0 0 10px rgba(56,189,248,0.85)" }}
                  />
                )}
                {active && !isTactical && (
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
              { id: "library" as MobileTab, label: "Epic Kütüphane & PC", desc: "Uzaktan PC indir, güncelle ve izle", emblem: <LayoutGrid className="w-[18px] h-[18px]" /> },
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

      {/* Remote PC QR Pairing Modal */}
      <RemotePcPairModal
        open={pairModalOpen}
        onClose={() => setPairModalOpen(false)}
        onPaired={(resp) => {
          setRemotePc(resp);
          notify(
            "success",
            `${resp.state?.pc_name ?? resp.paired_pc?.pc_name ?? "PC"} eşleştirildi`,
            resp.online
              ? resp.transport === "lan"
                ? "Aynı Wi-Fi üzerinden anlık LAN bağlantısı kuruldu"
                : "Şifreli internet rölesi üzerinden bağlantı kuruldu"
              : "Eşleşme kaydedildi; PC açık olduğunda otomatik bağlanır"
          );
          if (accounts.length === 0 && resp.online) {
            void handleImportAccountsFromPc();
          }
        }}
      />
    </div>
  );
}
