import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { CheckCircle2, AlertCircle, Info, X } from "lucide-react";
import { api } from "./api";
import { TitleBar } from "./components/TitleBar";
import { Sidebar } from "./components/Sidebar";
import { SocialPanel } from "./components/SocialPanel";
import { AddAccountModal } from "./components/AddAccountModal";
import { AddTwitchAccountModal } from "./components/AddTwitchAccountModal";
import { AccountToolsModal } from "./components/AccountToolsModal";
import { InstallModal } from "./components/InstallModal";
import { AppUpdateModal } from "./components/AppUpdateModal";
import {
  GameSettingsModal,
  UninstallGameModal,
  VerifyGameModal,
  type UninstallTarget,
} from "./components/GameActionModals";
import { FreeGameCheckoutModal } from "./components/FreeGameCheckoutModal";
import { HomePage } from "./pages/HomePage";
import { LibraryPage } from "./pages/LibraryPage";
import { LockerPage } from "./pages/LockerPage";
import { ShopPage } from "./pages/ShopPage";
import { FortniteHubPage } from "./pages/FortniteHubPage";
import { DailyQuestsPage } from "./pages/DailyQuestsPage";
import { StwAlertsPage } from "./pages/StwAlertsPage";
import { DropsPage } from "./pages/DropsPage";
import { AccountsPage } from "./pages/AccountsPage";
import { DownloadsPage } from "./pages/DownloadsPage";
import { SettingsPage } from "./pages/SettingsPage";
import type {
  AccountSummary,
  AppUpdateInfo,
  AppUpdateProgressEvent,
  BulkDiscountClaimResult,
  CompletedDownloadEntry,
  DownloadProgressEvent,
  EpicFreeGame,
  EpicRewardsInfo,
  FortniteCrashDiagnosis,
  FortnitePresenceEntry,
  FortniteServerStatus,
  LauncherSettings,
  LibraryGame,
  NavTab,
  RunningGameInfo,
  ToastMessage,
  TwitchAccountSummary,
  TwitchDropClaimedEvent,
  TwitchDropsDashboardState,
  UiTheme,
  UpdateAvailableInfo,
  VerifyReport,
} from "./types";
import { errorMessage } from "./utils";

const DEFAULT_SETTINGS: LauncherSettings = {
  default_install_dir: "C:\\Program Files\\Epic Games",
  max_download_workers: 10,
  speed_limit_mbps: 0,
  sync_egl_installed_dat: true,
  auto_update_fortnite: true,
  default_fortnite_args: "",
  custom_fortnite_path: null,
  minimize_on_launch: false,
  enable_eglv2_install_api: false,
  twitch_drop_windows_notifications: true,
  twitch_drop_notify_only_in_background: true,
  social_dm_notifications: true,
  ui_theme: "cinematic",
  close_to_tray: true,
  start_with_windows: true,
  autostart_default_applied: true,
  discord_rpc_enabled: true,
  discord_rpc: {
    enabled: true,
    show_when_in_tray: true,
    show_playing_game: true,
    show_downloads: true,
    show_elapsed_time: true,
    show_account_name: true,
    show_fn_level: true,
    show_fn_rank: true,
    rank_mode: "highest",
    show_crown_wins: true,
    show_vbucks: false,
    language: "tr",
    image_mode: "equipped_skin",
    show_skin_badge: true,
    custom_status: "",
    button_label: "",
    button_url: "",
  },
};

const COMPLETED_DOWNLOADS_STORAGE_KEY = "nexus_completed_downloads_v1";

function loadCompletedDownloads(): CompletedDownloadEntry[] {
  try {
    const raw = window.localStorage.getItem(COMPLETED_DOWNLOADS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export default function App() {
  const [activeTab, setActiveTab] = useState<NavTab>("home");
  const [focusedAccountId, setFocusedAccountId] = useState<string | null>(null);
  const [fortniteInitialSubTab, setFortniteInitialSubTab] = useState<
    "overview" | "winterfest" | "status" | "friends" | "tools" | "stw" | null
  >(null);
  const [customStatuses, setCustomStatuses] = useState<FortnitePresenceEntry[]>([]);
  const [socialOpen, setSocialOpen] = useState<boolean>(false);
  const [accounts, setAccounts] = useState<AccountSummary[]>([]);
  const [library, setLibrary] = useState<LibraryGame[]>([]);
  const [libraryLoading, setLibraryLoading] = useState(false);
  const [runningGames, setRunningGames] = useState<RunningGameInfo[]>([]);
  const [serverStatus, setServerStatus] = useState<FortniteServerStatus | null>(
    null
  );
  const [rewardsByAccount, setRewardsByAccount] = useState<
    Record<string, EpicRewardsInfo>
  >({});
  const [rewardsLoading, setRewardsLoading] = useState(false);
  const [freeGames, setFreeGames] = useState<EpicFreeGame[]>([]);
  const [freeGamesLoading, setFreeGamesLoading] = useState(false);
  const freeGamesLastFetchRef = useRef<number>(0);
  const knownFreeNowIdsRef = useRef<Set<string> | null>(null);
  const [gameSettingsTarget, setGameSettingsTarget] =
    useState<LibraryGame | null>(null);
  const [savingGameSettings, setSavingGameSettings] = useState(false);
  const [checkoutTarget, setCheckoutTarget] = useState<{
    game: EpicFreeGame;
    accountIds: string[];
  } | null>(null);
  const lastServerStatusRef = useRef<string | null>(null);
  const avatarSyncInFlightRef = useRef(false);
  const lastAvatarSyncTsRef = useRef<number>(0);
  const lastSingleAccountSyncRef = useRef<Record<string, number>>({});
  const [settings, setSettings] = useState<LauncherSettings>(DEFAULT_SETTINGS);
  const [downloadProgress, setDownloadProgress] =
    useState<DownloadProgressEvent | null>(null);
  const [completedDownloads, setCompletedDownloads] = useState<
    CompletedDownloadEntry[]
  >(() => loadCompletedDownloads());
  const [speedHistory, setSpeedHistory] = useState<{
    dl: number[];
    wr: number[];
  }>({ dl: [], wr: [] });
  const libraryRef = useRef<LibraryGame[]>([]);
  const lastRecordedCompletionSigRef = useRef<string>("");
  const lastSampleTsRef = useRef<number>(0);

  useEffect(() => {
    libraryRef.current = library;
  }, [library]);

  // Sync live EOS custom Fortnite statuses on startup and while active (0% idle CPU when empty)
  useEffect(() => {
    let cancelled = false;
    api
      .getFortniteCustomStatuses()
      .then((list) => {
        if (!cancelled) setCustomStatuses(list);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (customStatuses.length === 0) return;
    const timer = window.setInterval(() => {
      api
        .getFortniteCustomStatuses()
        .then(setCustomStatuses)
        .catch(() => {});
    }, 10000);
    return () => window.clearInterval(timer);
  }, [customStatuses.length]);

  const recordCompletedDownload = useCallback((ev: DownloadProgressEvent) => {
    if (ev.phase !== "completed") return;
    const sig = `${ev.app_name}:${ev.downloaded_bytes}:${ev.total_download_bytes}:${ev.written_bytes}:${ev.total_files}`;
    if (lastRecordedCompletionSigRef.current === sig) return;
    lastRecordedCompletionSigRef.current = sig;

    const matchedGame = libraryRef.current.find(
      (g) => g.app_name.toLowerCase() === ev.app_name.toLowerCase()
    );
    const entry: CompletedDownloadEntry = {
      id: `${Date.now()}_${ev.app_name}`,
      app_name: ev.app_name,
      title: ev.title,
      art_url: matchedGame?.wide_art_url ?? matchedGame?.box_art_url ?? null,
      downloaded_bytes: ev.downloaded_bytes,
      total_download_bytes: ev.total_download_bytes,
      written_bytes: ev.written_bytes,
      total_write_bytes: ev.total_write_bytes,
      reused_bytes: ev.reused_bytes,
      total_files: ev.total_files,
      completed_at: new Date().toISOString(),
    };

    setCompletedDownloads((prev) => {
      // Replace older entry of the same app only if identical or keep history ordered newest-first
      const next = [
        entry,
        ...prev.filter((item) => item.app_name !== entry.app_name),
      ].slice(0, 20);
      try {
        window.localStorage.setItem(
          COMPLETED_DOWNLOADS_STORAGE_KEY,
          JSON.stringify(next)
        );
      } catch {
        // ignore quota errors
      }
      return next;
    });
  }, []);

  const handleRemoveCompletedDownload = useCallback((id: string) => {
    setCompletedDownloads((prev) => {
      const next = prev.filter((item) => item.id !== id);
      try {
        window.localStorage.setItem(
          COMPLETED_DOWNLOADS_STORAGE_KEY,
          JSON.stringify(next)
        );
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const handleClearCompletedDownloads = useCallback(() => {
    setCompletedDownloads([]);
    try {
      window.localStorage.removeItem(COMPLETED_DOWNLOADS_STORAGE_KEY);
    } catch {
      // ignore
    }
  }, []);

  const [addAccountOpen, setAddAccountOpen] = useState(false);
  const [addTwitchAccountOpen, setAddTwitchAccountOpen] = useState(false);
  const [twitchDropsState, setTwitchDropsState] =
    useState<TwitchDropsDashboardState>({ accounts: [], runtimes: {} });
  const [toolsAccount, setToolsAccount] = useState<AccountSummary | null>(null);
  const [installModalGame, setInstallModalGame] = useState<LibraryGame | null>(
    null
  );
  const [verifyGame, setVerifyGame] = useState<LibraryGame | null>(null);
  const [verifyLoading, setVerifyLoading] = useState(false);
  const [verifyReport, setVerifyReport] = useState<VerifyReport | null>(null);
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const [repairingGame, setRepairingGame] = useState(false);

  const [uninstallTarget, setUninstallTarget] =
    useState<UninstallTarget | null>(null);
  const [uninstalling, setUninstalling] = useState(false);
  const [uninstallError, setUninstallError] = useState<string | null>(null);

  const [appVersion, setAppVersion] = useState<string>("1.0.0");
  const [appUpdate, setAppUpdate] = useState<AppUpdateInfo | null>(null);
  const [appUpdateModalOpen, setAppUpdateModalOpen] = useState(false);
  const [appUpdateInstalling, setAppUpdateInstalling] = useState(false);
  const [appUpdateProgress, setAppUpdateProgress] =
    useState<AppUpdateProgressEvent | null>(null);
  const [appUpdateError, setAppUpdateError] = useState<string | null>(null);
  const dismissedUpdateVerRef = useRef<string | null>(null);

  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const lastAnnouncedUpdatesRef = useRef<string>("");
  const lastFocusCheckRef = useRef<number>(0);

  const notify = useCallback(
    (
      type: "success" | "error" | "info",
      title: string,
      description?: string
    ) => {
      const id = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      setToasts((prev) => [...prev.slice(-3), { id, type, title, description }]);
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, 4000);
    },
    []
  );

  const activeAccount =
    accounts.find((a) => a.is_active) ?? accounts[0] ?? null;

  const loadLibrary = useCallback(
    async (accountId?: string, force = false) => {
      setLibraryLoading(true);
      try {
        const games = await api.getLibrary(accountId, force);
        setLibrary(games);
      } catch (err) {
        notify("error", "Kütüphane yüklenemedi", errorMessage(err));
      } finally {
        setLibraryLoading(false);
      }
    },
    [notify]
  );

  const loadAllAccountsRewards = useCallback(async () => {
    setRewardsLoading(true);
    try {
      const entries = await api.getAllAccountsRewards();
      const map: Record<string, EpicRewardsInfo> = {};
      for (const entry of entries) {
        map[entry.account_id] = entry.rewards;
      }
      setRewardsByAccount(map);
    } catch {
      // ignore transient network errors on background balance refresh
    } finally {
      setRewardsLoading(false);
    }
  }, []);

  const loadFreeGames = useCallback(
    async (force = false, silent = false) => {
      if (!silent) setFreeGamesLoading(true);
      try {
        const list = await api.getEpicFreeGames(force);
        freeGamesLastFetchRef.current = Date.now();
        const currentFreeNow = list.filter(
          (g) => g.status === "free_now" && !g.is_mystery
        );
        const prevIds = knownFreeNowIdsRef.current;
        if (prevIds !== null) {
          const brandNew = currentFreeNow.filter((g) => !prevIds.has(g.id));
          if (brandNew.length > 0) {
            notify(
              "info",
              "Yeni ücretsiz oyun geldi!",
              brandNew.map((g) => g.title).join(", ")
            );
          }
        }
        knownFreeNowIdsRef.current = new Set(currentFreeNow.map((g) => g.id));
        setFreeGames(list);
      } catch {
        // ignore transient network errors
      } finally {
        if (!silent) setFreeGamesLoading(false);
      }
    },
    [notify]
  );

  // Smart background refresh for Epic weekly/mystery free games:
  // - Checks every 10 min normally
  // - Aims a precise timer right after the next API start_date / end_date (+15s)
  // - Retries every 60s if a transition timestamp just passed while Epic CDN catches up
  useEffect(() => {
    const TEN_MIN = 10 * 60_000;
    const ONE_MIN = 60_000;
    const now = Date.now();
    let delayMs = TEN_MIN;

    let earliestFuture: number | null = null;
    let passedPending = false;

    for (const g of freeGames) {
      const targetIso = g.status === "upcoming" ? g.start_date : g.end_date;
      if (!targetIso) continue;
      const ms = Date.parse(targetIso);
      if (!Number.isFinite(ms)) continue;
      if (ms <= now) {
        passedPending = true;
      } else if (earliestFuture === null || ms < earliestFuture) {
        earliestFuture = ms;
      }
    }

    if (passedPending) {
      delayMs = ONE_MIN;
    } else if (earliestFuture !== null) {
      const until = earliestFuture - now + 15_000;
      delayMs = Math.max(15_000, Math.min(TEN_MIN, until));
    }

    const timer = window.setTimeout(() => {
      void loadFreeGames(true, true);
    }, delayMs);

    return () => window.clearTimeout(timer);
  }, [freeGames, loadFreeGames]);

  const checkServerStatus = useCallback(
    async (manual = false) => {
      try {
        const st = await api.getFortniteServerStatus();
        setServerStatus(st);
        const prev = lastServerStatusRef.current;
        if (prev && prev !== st.status && (st.status === "UP" || st.status === "DOWN")) {
          if (st.status === "UP") {
            notify("success", "Fortnite sunucuları açıldı!", st.message ?? undefined);
          } else {
            notify("info", "Fortnite sunucuları bakıma girdi", st.message ?? undefined);
          }
        }
        lastServerStatusRef.current = st.status;
        if (manual) {
          notify(
            st.status === "UP" ? "success" : "info",
            st.status === "UP"
              ? "Fortnite sunucuları çevrimiçi"
              : st.status === "DOWN"
              ? "Fortnite sunucuları bakımda"
              : "Sunucu durumu alınamadı"
          );
        }
      } catch {
        // ignore transient network check failures
      }
    },
    [notify]
  );

  const silentRefreshAccounts = useCallback(async (force = false) => {
    const now = Date.now();
    if (avatarSyncInFlightRef.current) return;
    if (!force && now - lastAvatarSyncTsRef.current < 45_000) return;
    avatarSyncInFlightRef.current = true;
    lastAvatarSyncTsRef.current = now;
    try {
      const refreshed = await api.refreshAllAccounts();
      setAccounts(refreshed);
    } catch {
      // keep cached account avatars on transient network error
    } finally {
      avatarSyncInFlightRef.current = false;
    }
  }, []);

  const checkAppUpdate = useCallback(
    async (manual = false) => {
      try {
        const info = await api.checkAppUpdate();
        setAppVersion(info.current_version);
        if (info.update_available && info.download_url && info.latest_version) {
          setAppUpdate(info);
          if (manual || dismissedUpdateVerRef.current !== info.latest_version) {
            setAppUpdateError(null);
            setAppUpdateModalOpen(true);
          }
        } else {
          setAppUpdate(null);
          if (manual) {
            notify(
              "info",
              info.configured
                ? `Nexus Launcher güncel (v${info.current_version})`
                : `Sürüm v${info.current_version} — Güncelleme sunucusu henüz bağlı değil`
            );
          }
        }
      } catch (err) {
        if (manual) {
          notify("error", "Güncelleme kontrol edilemedi", errorMessage(err));
        }
      }
    },
    [notify]
  );

  const handleInstallAppUpdate = useCallback(async () => {
    if (!appUpdate?.download_url || !appUpdate.latest_version) return;
    setAppUpdateInstalling(true);
    setAppUpdateError(null);
    setAppUpdateProgress({
      phase: "downloading",
      downloaded_bytes: 0,
      total_bytes: appUpdate.size_bytes ?? 0,
      speed_bps: 0,
      percent: 0,
      message: "Güncelleme bağlantısı başlatılıyor...",
    });
    try {
      await api.installAppUpdate({
        version: appUpdate.latest_version,
        downloadUrl: appUpdate.download_url,
        sha256: appUpdate.sha256,
        sizeBytes: appUpdate.size_bytes,
      });
    } catch (err) {
      setAppUpdateInstalling(false);
      setAppUpdateError(errorMessage(err));
    }
  }, [appUpdate]);

  const handleDismissAppUpdate = useCallback(() => {
    if (appUpdate?.latest_version) {
      dismissedUpdateVerRef.current = appUpdate.latest_version;
    }
    setAppUpdateModalOpen(false);
  }, [appUpdate]);

  useEffect(() => {
    api
      .getAppVersion()
      .then(setAppVersion)
      .catch(() => {});

    let unlisten: (() => void) | null = null;
    listen<AppUpdateProgressEvent>("app-update-progress", (ev) => {
      setAppUpdateProgress(ev.payload);
    }).then((fn) => {
      unlisten = fn;
    });

    const bootTimer = window.setTimeout(() => {
      checkAppUpdate(false);
    }, 3000);
    const interval = window.setInterval(() => {
      checkAppUpdate(false);
    }, 30 * 60_000);

    return () => {
      window.clearTimeout(bootTimer);
      window.clearInterval(interval);
      if (unlisten) unlisten();
    };
  }, [checkAppUpdate]);

  useEffect(() => {
    checkServerStatus(false);
    const interval = window.setInterval(() => {
      checkServerStatus(false);
    }, 60_000);
    return () => window.clearInterval(interval);
  }, [checkServerStatus]);

  // Periodic live skin & profile avatar synchronization (every 3 minutes while window is visible)
  useEffect(() => {
    const interval = window.setInterval(() => {
      if (!document.hidden) {
        silentRefreshAccounts(false);
      }
    }, 180_000);
    return () => window.clearInterval(interval);
  }, [silentRefreshAccounts]);

  // Boot & automatic silent Fortnite skin sync on EVERY startup
  useEffect(() => {
    (async () => {
      try {
        const [accs, sets, running, activeDl, twitchSt] = await Promise.all([
          api.getAccounts(),
          api.getSettings(),
          api.getRunningGames(),
          api.getActiveDownload(),
          api.getTwitchDropsState().catch(() => ({
            accounts: [],
            runtimes: {},
          })),
        ]);
        setAccounts(accs);
        setSettings(sets);
        setRunningGames(running);
        setTwitchDropsState(twitchSt);
        if (activeDl) {
          setDownloadProgress(activeDl);
          if (activeDl.phase === "completed") {
            recordCompletedDownload(activeDl);
          }
        }

        const active = accs.find((a) => a.is_active) ?? accs[0];
        if (active) {
          loadLibrary(active.account_id, false);
          loadAllAccountsRewards();
        }

        // Always sync live equipped Fortnite skins & display names on startup
        if (accs.some((a) => a.session_valid)) {
          silentRefreshAccounts(true);
        }
        loadFreeGames(false);
      } catch (err) {
        notify("error", "Başlatma hatası", errorMessage(err));
      }
    })();
  }, [loadAllAccountsRewards, loadFreeGames, loadLibrary, notify, silentRefreshAccounts]);

  // Backend events
  useEffect(() => {
    const unlisteners: Array<() => void> = [];

    listen<DownloadProgressEvent>("download-progress", (ev) => {
      const p = ev.payload;
      setDownloadProgress(p);
      const now = Date.now();
      if (now - lastSampleTsRef.current >= 450 || p.phase === "completed") {
        lastSampleTsRef.current = now;
        const dlVal =
          p.phase === "completed" || p.phase === "paused" || p.phase === "cancelled" || p.phase === "failed"
            ? 0
            : p.download_speed_bps;
        const wrVal =
          p.phase === "completed" || p.phase === "paused" || p.phase === "cancelled" || p.phase === "failed"
            ? 0
            : p.disk_speed_bps;
        setSpeedHistory((prev) => ({
          dl: [...prev.dl.slice(-47), dlVal],
          wr: [...prev.wr.slice(-47), wrVal],
        }));
      }
      if (p.phase === "completed") {
        recordCompletedDownload(p);
      }
    }).then((u) => unlisteners.push(u));

    listen("install-completed", async () => {
      await api.reloadInstalledDb();
      notify("success", "Yükleme tamamlandı", "Tüm dosyalar doğrulandı.");
      loadLibrary(undefined, true);
    }).then((u) => unlisteners.push(u));

    listen<RunningGameInfo>("game-launched", (ev) => {
      setRunningGames((prev) =>
        prev.some((g) => g.pid === ev.payload.pid)
          ? prev
          : [...prev, ev.payload]
      );
    }).then((u) => unlisteners.push(u));

    listen<RunningGameInfo>("game-exited", (ev) => {
      setRunningGames((prev) => prev.filter((g) => g.pid !== ev.payload.pid));
      // Immediately refresh equipped skins, updated playtime & check for game updates after closing a game
      window.setTimeout(() => {
        loadLibrary(undefined, false);
        silentRefreshAccounts(true);
        api.checkForUpdatesNow(true).catch(() => {});
      }, 1500);
    }).then((u) => unlisteners.push(u));

    listen<FortniteCrashDiagnosis>("game-crash-detected", (ev) => {
      const d = ev.payload;
      notify(
        "error",
        "Fortnite çöktü — Detay: Ayarlar → Hata Konsolu",
        d.summary_tr || d.error_message
      );
    }).then((u) => unlisteners.push(u));

    listen<UpdateAvailableInfo[]>("updates-detected", (ev) => {
      const updates = ev.payload;
      if (!updates || updates.length === 0) return;
      loadLibrary(undefined, true);
      const sig = updates
        .map((u) => `${u.app_name}:${u.remote_build_version}`)
        .join("|");
      if (sig !== lastAnnouncedUpdatesRef.current) {
        lastAnnouncedUpdatesRef.current = sig;
        const first = updates[0];
        notify(
          "info",
          `${first.title} güncellemesi mevcut`,
          first.remote_build_version
        );
      }
    }).then((u) => unlisteners.push(u));

    listen<UpdateAvailableInfo>("auto-update-started", (ev) => {
      const upd = ev.payload;
      notify(
        "success",
        `${upd.title} güncellemesi otomatik başlatıldı`,
        `${upd.installed_build_version} → ${upd.remote_build_version}`
      );
      loadLibrary(undefined, true);
    }).then((u) => unlisteners.push(u));

    listen<string>("download-resumed", (ev) => {
      notify(
        "info",
        `${ev.payload} indirmesi kaldığı yerden devam ediyor`
      );
    }).then((u) => unlisteners.push(u));

    listen<string>("ingame-download-started", (ev) => {
      notify(
        "info",
        "Oyun içi içerik indirmesi başladı",
        ev.payload
      );
    }).then((u) => unlisteners.push(u));

    listen<TwitchDropsDashboardState>("twitch-drop-state", (ev) => {
      setTwitchDropsState(ev.payload);
    }).then((u) => unlisteners.push(u));

    listen<TwitchDropClaimedEvent>("twitch-drop-claimed", (ev) => {
      const d = ev.payload;
      notify(
        "success",
        `Twitch Drop Alındı: ${d.benefit_name}`,
        `${d.game_name} · ${d.display_name} (${d.status_text})`
      );
    }).then((u) => unlisteners.push(u));

    listen("social:open-chat", () => {
      setSocialOpen(true);
    }).then((u) => unlisteners.push(u));

    const handleWindowFocus = () => {
      const now = Date.now();
      if (now - lastFocusCheckRef.current >= 60_000) {
        lastFocusCheckRef.current = now;
        api.checkForUpdatesNow(false).catch(() => {});
        silentRefreshAccounts(false);
        if (now - freeGamesLastFetchRef.current >= 5 * 60_000) {
          void loadFreeGames(true, true);
        }
      }
    };
    window.addEventListener("focus", handleWindowFocus);

    return () => {
      unlisteners.forEach((u) => u());
      window.removeEventListener("focus", handleWindowFocus);
    };
  }, [loadFreeGames, loadLibrary, notify, recordCompletedDownload, silentRefreshAccounts]);

  const handleSwitchAccount = async (accountId: string) => {
    try {
      const updated = await api.switchAccount(accountId);
      setAccounts(updated);
      setFocusedAccountId(accountId);
      const next = updated.find((a) => a.account_id === accountId);
      notify("success", "Aktif hesap değiştirildi", next?.display_name);
      loadLibrary(accountId, false);
      // Silently refresh the newly selected account's live equipped skin (throttled 30s)
      const now = Date.now();
      if (now - (lastSingleAccountSyncRef.current[accountId] ?? 0) >= 30_000) {
        lastSingleAccountSyncRef.current[accountId] = now;
        api
          .refreshAccount(accountId)
          .then((fresh) => {
            setAccounts((prev) =>
              prev.map((a) => (a.account_id === accountId ? fresh : a))
            );
          })
          .catch(() => {});
      }
    } catch (err) {
      notify("error", "Hesap değiştirilemedi", errorMessage(err));
    }
  };

  const handleAccountAdded = async (acc: AccountSummary) => {
    const all = await api.getAccounts();
    setAccounts(all);
    notify("success", `${acc.display_name} bağlandı`);
    loadLibrary(acc.account_id, true);
    loadAllAccountsRewards();
  };

  const handleTwitchAccountAdded = async (acc: TwitchAccountSummary) => {
    try {
      const st = await api.getTwitchDropsState();
      setTwitchDropsState(st);
    } catch {
      // ignore
    }
    notify(
      "success",
      `Twitch hesabı bağlandı: ${acc.display_name}`,
      `@${acc.login} drop toplamaya hazır.`
    );
  };

  const handleRefreshAllAccounts = async () => {
    try {
      const updated = await api.refreshAllAccounts();
      setAccounts(updated);
      loadAllAccountsRewards();
      notify("success", "Hesaplar yenilendi");
    } catch (err) {
      notify("error", "Hesaplar yenilenemedi", errorMessage(err));
    }
  };

  const handleRefreshOneAccount = async (accountId: string) => {
    try {
      const updatedAcc = await api.refreshAccount(accountId);
      setAccounts((prev) =>
        prev.map((a) => (a.account_id === accountId ? updatedAcc : a))
      );
      notify("success", `${updatedAcc.display_name} güncellendi`);
    } catch (err) {
      notify("error", "Yenilenemedi", errorMessage(err));
    }
  };

  const handleRemoveAccount = async (
    accountId: string,
    revokeOnEpic: boolean
  ) => {
    try {
      const remaining = await api.removeAccount(accountId, revokeOnEpic);
      setAccounts(remaining);
      notify("info", "Hesap kaldırıldı");
      const nextActive = remaining.find((a) => a.is_active) ?? remaining[0];
      if (nextActive) {
        loadLibrary(nextActive.account_id, false);
        loadAllAccountsRewards();
      } else {
        setLibrary([]);
        setRewardsByAccount({});
      }
    } catch (err) {
      notify("error", "Hesap kaldırılamadı", errorMessage(err));
    }
  };

  const handleQuickWebLogin = async (account: AccountSummary) => {
    try {
      const info = await api.getExchangeCode(account.account_id);
      await api.openExternalUrl(info.web_login_url);
      notify("success", "Tarayıcıda açıldı", account.display_name);
    } catch (err) {
      notify("error", "Web girişi başarısız", errorMessage(err));
    }
  };

  const handleLaunchGame = async (appName: string, accountId?: string) => {
    const displayTitle =
      library.find((g) => g.app_name.toLowerCase() === appName.toLowerCase())
        ?.title || appName;
    try {
      const running = await api.launchGame(appName, accountId);
      setRunningGames((prev) =>
        prev.some((g) => g.pid === running.pid) ? prev : [...prev, running]
      );
      notify(
        "success",
        `${running.title} başlatıldı`,
        running.display_name
      );
      if (settings.minimize_on_launch) {
        getCurrentWindow().minimize().catch(() => {});
      }
    } catch (err) {
      notify("error", `${displayTitle} başlatılamadı`, errorMessage(err));
    }
  };

  const handleStopGame = async (appName: string) => {
    try {
      await api.stopGame(appName);
      setRunningGames((prev) =>
        prev.filter((g) => g.app_name.toLowerCase() !== appName.toLowerCase())
      );
      notify("info", `${appName} durduruldu`);
    } catch (err) {
      notify("error", "Oyun durdurulamadı", errorMessage(err));
    }
  };

  const handleClaimFreeGame = async (
    game: EpicFreeGame,
    accountId?: string,
    claimAllAccounts = false
  ) => {
    const targetAcc =
      (accountId
        ? accounts.find((a) => a.account_id === accountId)
        : activeAccount) ?? activeAccount;
    const claimMode = settings?.free_game_claim_mode ?? "popup";
    try {
      if (game.status === "free_now" && !game.is_mystery && targetAcc) {
        if (claimMode === "popup" || claimAllAccounts) {
          const ids = claimAllAccounts
            ? accounts.map((a) => a.account_id)
            : [targetAcc.account_id];
          setCheckoutTarget({ game, accountIds: ids });
          return;
        }
        const purchaseUrl = await api.getFreeGamePurchaseUrl(
          game.id,
          game.namespace,
          targetAcc.account_id
        );
        await api.openExternalUrl(purchaseUrl);
        notify(
          "success",
          `${game.title} — Ödeme bağlantısı açıldı`,
          `${targetAcc.display_name} için kişisel purchaseToken üretildi.`
        );
      } else if (targetAcc) {
        const authedUrl = await api.getStoreWebLoginUrl(
          game.store_url,
          targetAcc.account_id
        );
        await api.openExternalUrl(authedUrl);
        notify(
          "success",
          `${game.title} tarayıcıda açıldı`,
          `${targetAcc.display_name} oturumuyla açıldı.`
        );
      } else {
        await api.openExternalUrl(game.store_url);
      }
    } catch (err) {
      notify("error", `${game.title} alınamadı`, errorMessage(err));
    }
  };

  const handleBulkClaim100Off = async (
    accountId?: string,
    allAccounts = false
  ): Promise<BulkDiscountClaimResult | null> => {
    try {
      const res = await api.claimAll100PercentOffGames({
        accountId,
        allAccounts,
      });
      if (res.total_offers_found === 0) {
        notify(
          "info",
          "%100 indirimli oyun bulunamadı",
          "Şu an Epic mağazasında %100 indirimli ücretli oyun yok."
        );
      } else if (res.total_claimed > 0) {
        notify(
          "success",
          `${res.total_claimed} yeni oyun kütüphaneye eklendi`,
          res.total_already_owned > 0
            ? `${res.total_offers_found} indirimli oyun tarandı · ${res.total_already_owned} oyun zaten kütüphanedeydi.`
            : `${res.total_offers_found} %100 indirimli oyun tek tıkla kütüphaneye eklendi.`
        );
        loadLibrary(activeAccount?.account_id, true);
      } else if (res.total_fallback > 0) {
        notify(
          "info",
          `${res.total_fallback} oyun için onay gerekiyor`,
          "Listeden tek tıkla ödeme penceresini açarak tamamlayabilirsin."
        );
      } else {
        notify(
          "info",
          "Tüm %100 indirimli oyunlar zaten kütüphanende",
          `${res.total_offers_found} oyun kontrol edildi, hepsi hesabında mevcut.`
        );
      }
      return res;
    } catch (err) {
      notify("error", "%100 indirimli oyunlar alınamadı", errorMessage(err));
      return null;
    }
  };

  const handleChangeFreeGameClaimMode = async (mode: "popup" | "browser") => {
    if (!settings) return;
    const next: LauncherSettings = { ...settings, free_game_claim_mode: mode };
    setSettings(next);
    try {
      await api.saveSettings(next);
      notify(
        "info",
        mode === "popup"
          ? "Uygulama içi popup modu aktif"
          : "Tarayıcı modu aktif",
        "Ücretsiz oyun alım tercihin kaydedildi."
      );
    } catch (err) {
      notify("error", "Ayar kaydedilemedi", errorMessage(err));
    }
  };

  const handleSaveGameSettings = async (
    appName: string,
    customArgs: string,
    preferredAccountId: string | null
  ) => {
    setSavingGameSettings(true);
    try {
      await api.updateGameLaunchArgs(appName, customArgs);
      await api.setGamePreferredAccount(appName, preferredAccountId);
      const pinnedName = preferredAccountId
        ? accounts.find((a) => a.account_id === preferredAccountId)?.display_name
        : null;
      notify(
        "success",
        "Oyun ayarları kaydedildi",
        pinnedName
          ? `Varsayılan hesap: ${pinnedName}`
          : "Aktif hesap kullanılacak."
      );
      setGameSettingsTarget(null);
      await loadLibrary(activeAccount?.account_id, true);
    } catch (err) {
      notify("error", "Oyun ayarları kaydedilemedi", errorMessage(err));
    } finally {
      setSavingGameSettings(false);
    }
  };

  const handleImportGame = async (game: LibraryGame) => {
    const picked = await api.pickDirectory(
      `${game.title} Kurulum Klasörü`,
      settings.default_install_dir
    );
    if (!picked) return;
    try {
      await api.importExistingGame({
        appName: game.app_name,
        catalogItemId: game.catalog_item_id,
        namespace: game.namespace,
        title: game.title,
        installDir: picked,
      });
      notify("success", `${game.title} tanıtıldı`);
      await loadLibrary(activeAccount?.account_id, true);
    } catch (err) {
      notify("error", "Klasör tanıtılamadı", errorMessage(err));
    }
  };

  const runVerifyGame = useCallback(async (game: LibraryGame) => {
    setVerifyGame(game);
    setVerifyLoading(true);
    setVerifyReport(null);
    setVerifyError(null);
    try {
      const report = await api.verifyGameFiles(game.app_name);
      setVerifyReport(report);
    } catch (err) {
      setVerifyError(errorMessage(err));
    } finally {
      setVerifyLoading(false);
    }
  }, []);

  const handleRepairVerifiedGame = async () => {
    if (!verifyGame) return;
    setRepairingGame(true);
    try {
      await api.repairGameFiles(verifyGame.app_name);
      notify(
        "success",
        `${verifyGame.title} onarımı başlatıldı`,
        "Yalnızca eksik ve bozuk dosyalar indiriliyor."
      );
      setVerifyGame(null);
      setActiveTab("downloads");
    } catch (err) {
      const msg = errorMessage(err);
      setVerifyError(msg);
      notify("error", "Onarım başlatılamadı", msg);
    } finally {
      setRepairingGame(false);
    }
  };

  const handleOpenInstallModal = (game: LibraryGame) => {
    // If the user clicked Install on Fortnite Save the World / LEGO Fortnite while Fortnite is installed,
    // route directly to Fortnite's Components modal so the add-on installs cleanly into the shared Fortnite folder!
    const isFnAddon =
      !game.is_fortnite &&
      game.namespace.toLowerCase() === "fn" &&
      (game.app_name === "aa31f9e94e844b299ca757d1d0b97a09" ||
        game.app_name === "94bc5ec13f8f438c97fdbef3e9019e27" ||
        game.title.toLowerCase().includes("save the world") ||
        game.title.toLowerCase().includes("lego"));
    if (isFnAddon) {
      const fnGame = library.find((g) => g.is_fortnite);
      if (fnGame) {
        setInstallModalGame(fnGame);
        return;
      }
    }
    setInstallModalGame(game);
  };

  const handleRequestUninstallAddon = (tag: string, label: string) => {
    const fnGame = library.find((g) => g.is_fortnite);
    setUninstallError(null);
    setUninstallTarget({
      kind: "addon",
      tag,
      label,
      installLocation: fnGame?.install_location ?? null,
    });
  };

  const handleRequestUninstallGame = (game: LibraryGame) => {
    const addonTag =
      !game.is_fortnite &&
      game.install_tags.find(
        (t) => t === "GFP_SaveTheWorldRoot" || t === "GFP_JunoRoot"
      );
    if (addonTag) {
      handleRequestUninstallAddon(addonTag, game.title);
      return;
    }
    setUninstallError(null);
    setUninstallTarget({ kind: "game", game });
  };

  const handleConfirmUninstall = async (deleteFiles: boolean) => {
    if (!uninstallTarget) return;
    setUninstalling(true);
    setUninstallError(null);
    try {
      if (uninstallTarget.kind === "addon") {
        await api.uninstallGame(uninstallTarget.tag, deleteFiles);
        notify(
          "success",
          `${uninstallTarget.label} kaldırıldı`,
          deleteFiles ? "Disk alanı geri verildi." : "Kayıt güncellendi."
        );
      } else {
        await api.uninstallGame(uninstallTarget.game.app_name, deleteFiles);
        notify(
          "success",
          `${uninstallTarget.game.title} kaldırıldı`,
          deleteFiles
            ? "Oyun dosyaları diskten silindi."
            : "Oyun kaydı kaldırıldı."
        );
      }
      setUninstallTarget(null);
      await loadLibrary(activeAccount?.account_id, true);
    } catch (err) {
      const msg = errorMessage(err);
      setUninstallError(msg);
      notify("error", "Kaldırılamadı", msg);
    } finally {
      setUninstalling(false);
    }
  };

  const handleCreateGameShortcut = async (game: LibraryGame) => {
    try {
      await api.createGameShortcut(game.app_name);
      notify(
        "success",
        "Masaüstü kısayolu oluşturuldu",
        `${game.title} artık masaüstünden tek tıkla başlatılabilir.`
      );
    } catch (err) {
      notify("error", "Kısayol oluşturulamadı", errorMessage(err));
    }
  };

  const handleSyncAllGamesToEgl = async () => {
    try {
      const synced = await api.syncAllGamesToEgl();
      if (synced.length === 0) {
        notify("info", "Senkronize edilecek kurulu oyun bulunamadı");
      } else {
        notify(
          "success",
          `${synced.length} oyun Epic Games Launcher'a kaydedildi`,
          `${synced.join(", ")} · EGL açıksa bir kez kapatıp açın.`
        );
      }
    } catch (err) {
      notify("error", "EGL senkronizasyonu başarısız", errorMessage(err));
    }
  };

  const handleSaveSettings = async (next: LauncherSettings) => {
    try {
      const saved = await api.saveSettings(next);
      setSettings(saved);
      notify("success", "Ayarlar kaydedildi");
      if (activeAccount) {
        loadLibrary(activeAccount.account_id, true);
        if (saved.auto_update_fortnite) {
          api.checkForUpdatesNow(true).catch(() => {});
        }
      }
    } catch (err) {
      notify("error", "Kaydedilemedi", errorMessage(err));
    }
  };

  const openLockerForAccount = useCallback((accountId: string) => {
    setFocusedAccountId(accountId);
    setActiveTab("locker");
  }, []);

  const openFortniteForAccount = useCallback((accountId: string) => {
    setFocusedAccountId(accountId);
    setActiveTab("fortnite");
  }, []);

  const uiTheme: UiTheme =
    settings.ui_theme === "classic" ? "classic" : "cinematic";

  const handleSetUiTheme = useCallback(
    async (nextTheme: UiTheme) => {
      if (uiTheme === nextTheme) return;
      const nextSettings: LauncherSettings = {
        ...settings,
        ui_theme: nextTheme,
      };
      setSettings(nextSettings);
      try {
        await api.saveSettings(nextSettings);
        notify(
          "info",
          nextTheme === "cinematic"
            ? "Sinematik Arayüz (Konsept C) aktif"
            : "Klasik Arayüz aktif"
        );
      } catch (err) {
        notify("error", "Tema kaydedilemedi", errorMessage(err));
      }
    },
    [notify, settings, uiTheme]
  );

  const handleToggleUiTheme = useCallback(() => {
    handleSetUiTheme(uiTheme === "cinematic" ? "classic" : "cinematic");
  }, [handleSetUiTheme, uiTheme]);

  const updatesCount = library.filter((g) => g.update_available).length;
  const activeDropWatchersCount = Object.values(
    twitchDropsState.runtimes
  ).filter((r) =>
    ["watching", "starting", "switching"].includes(r.state)
  ).length;
  const fortniteInstalled = library.some(
    (g) => g.is_fortnite && g.is_installed
  );
  const isCinematicHome = uiTheme === "cinematic" && activeTab === "home";

  return (
    <div
      className={`h-screen w-screen flex flex-col text-[#f4f4f6] overflow-hidden bg-[#0c0d11] ${
        uiTheme === "cinematic" ? "nexus-shell-cinematic" : ""
      }`}
    >
      <TitleBar
        uiTheme={uiTheme}
        isCinematicHome={isCinematicHome}
        accounts={accounts}
        activeAccount={activeAccount}
        runningGames={runningGames}
        serverStatus={serverStatus}
        customStatuses={customStatuses}
        onCustomStatusesChange={setCustomStatuses}
        onOpenCustomStatusTab={() => {
          setFortniteInitialSubTab("status");
          setActiveTab("fortnite");
        }}
        onNotify={notify}
        onToggleTheme={handleToggleUiTheme}
        onRefreshServerStatus={() => checkServerStatus(true)}
        onSwitchAccount={handleSwitchAccount}
        onOpenAddAccount={() => setAddAccountOpen(true)}
        onStopGame={handleStopGame}
      />

      <div className="flex-1 flex min-h-0">
        <Sidebar
          uiTheme={uiTheme}
          isCinematicHome={isCinematicHome}
          activeTab={activeTab}
          onSelectTab={setActiveTab}
          accountsCount={accounts.length}
          activeDropWatchersCount={activeDropWatchersCount}
          activeAccount={activeAccount}
          downloadProgress={downloadProgress}
          updatesCount={updatesCount}
          appUpdate={appUpdate}
          appUpdateInstalling={appUpdateInstalling}
          onOpenAppUpdate={() => setAppUpdateModalOpen(true)}
          onQuickWebLogin={handleQuickWebLogin}
          onOpenAddAccount={() => setAddAccountOpen(true)}
        />

        <main
          className={`flex-1 overflow-y-auto bg-[#0c0d11] ${
            uiTheme === "cinematic" ? "pl-[64px] pt-[46px]" : ""
          }`}
        >
          {activeTab === "home" && (
            <HomePage
              uiTheme={uiTheme}
              accounts={accounts}
              activeAccount={activeAccount}
              library={library}
              runningGames={runningGames}
              rewardsByAccount={rewardsByAccount}
              rewardsLoading={rewardsLoading}
              freeGames={freeGames}
              freeGamesLoading={freeGamesLoading}
              onRefreshRewards={loadAllAccountsRewards}
              onRefreshFreeGames={() => loadFreeGames(true)}
              onClaimFreeGame={handleClaimFreeGame}
              onBulkClaim100Off={handleBulkClaim100Off}
              onSwitchAccount={handleSwitchAccount}
              onOpenAddAccount={() => setAddAccountOpen(true)}
              onOpenExchangeTools={(acc) => setToolsAccount(acc)}
              onQuickWebLogin={handleQuickWebLogin}
              onLaunchGame={handleLaunchGame}
              onStopGame={handleStopGame}
              onOpenGameSettings={(g) => setGameSettingsTarget(g)}
              onOpenInstallModal={(g) => setInstallModalGame(g)}
              onImportGame={handleImportGame}
              onVerifyGame={runVerifyGame}
              onUninstallGame={handleRequestUninstallGame}
              onGoToLibrary={() => setActiveTab("library")}
              onGoToAccounts={() => setActiveTab("accounts")}
              onGoToDailyQuests={() => setActiveTab("daily-quests")}
              onGoToStwAlerts={() => setActiveTab("stw-alerts")}
              downloadProgress={downloadProgress}
              onPauseDownload={() => void api.pauseDownload()}
              onResumeDownload={() => void api.resumeDownload()}
              onCancelDownload={() => void api.cancelDownload()}
              onGoToDownloads={() => setActiveTab("downloads")}
            />
          )}

          {activeTab === "library" && (
            <LibraryPage
              library={library}
              accounts={accounts}
              loading={libraryLoading}
              hasAccount={accounts.length > 0}
              runningGames={runningGames}
              onRefresh={() => loadLibrary(activeAccount?.account_id, true)}
              onLaunchGame={(app) => handleLaunchGame(app)}
              onStopGame={handleStopGame}
              onOpenInstallModal={handleOpenInstallModal}
              onImportGame={handleImportGame}
              onVerifyGame={runVerifyGame}
              onCreateShortcut={handleCreateGameShortcut}
              onOpenFolder={(p) => api.openInstallFolder(p)}
              onOpenGameSettings={(g) => setGameSettingsTarget(g)}
              onUninstallGame={handleRequestUninstallGame}
              onUninstallAddon={handleRequestUninstallAddon}
              onOpenAddAccount={() => setAddAccountOpen(true)}
              onLaunchThirdPartyGame={async (game) => {
                try {
                  const msg = await api.launchThirdPartyGame({
                    appName: game.app_name,
                    provider: game.third_party_provider || "",
                    title: game.title,
                    installLocation: game.install_location,
                  });
                  notify("success", msg);
                } catch (e) {
                  notify("error", String(e));
                }
              }}
              onOpenExternalUrl={(url) => void api.openExternalUrl(url)}
            />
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

          {activeTab === "fortnite" && (
            <FortniteHubPage
              accounts={accounts}
              activeAccount={activeAccount}
              initialAccountId={focusedAccountId}
              initialSubTab={fortniteInitialSubTab}
              customStatuses={customStatuses}
              onCustomStatusesChange={setCustomStatuses}
              onOpenAddAccount={() => setAddAccountOpen(true)}
              onNotify={notify}
            />
          )}

          {activeTab === "daily-quests" && (
            <DailyQuestsPage
              accounts={accounts}
              onOpenAddAccount={() => setAddAccountOpen(true)}
              onNotify={notify}
            />
          )}

          {activeTab === "stw-alerts" && (
            <StwAlertsPage
              accounts={accounts}
              activeAccount={activeAccount}
              onNotify={notify}
            />
          )}

          {activeTab === "drops" && (
            <DropsPage
              dropsState={twitchDropsState}
              onStateChange={setTwitchDropsState}
              onOpenAddAccount={() => setAddTwitchAccountOpen(true)}
              onNotify={notify}
            />
          )}

          {activeTab === "accounts" && (
            <AccountsPage
              accounts={accounts}
              fortniteInstalled={fortniteInstalled}
              onOpenAddAccount={() => setAddAccountOpen(true)}
              onSwitchAccount={handleSwitchAccount}
              onRefreshAll={handleRefreshAllAccounts}
              onRefreshOne={handleRefreshOneAccount}
              onRemoveAccount={handleRemoveAccount}
              onQuickWebLogin={handleQuickWebLogin}
              onLaunchFortniteWith={(accId) =>
                handleLaunchGame("Fortnite", accId)
              }
              onOpenLockerFor={openLockerForAccount}
              onOpenFortniteFor={openFortniteForAccount}
              onNotify={notify}
            />
          )}

          {activeTab === "downloads" && (
            <DownloadsPage
              progress={downloadProgress}
              speedHistory={speedHistory}
              completedDownloads={completedDownloads}
              library={library}
              runningGames={runningGames}
              onPause={() => api.pauseDownload()}
              onResume={() => api.resumeDownload()}
              onCancel={() => api.cancelDownload()}
              onLaunchGame={(appName) => handleLaunchGame(appName)}
              onRemoveCompleted={handleRemoveCompletedDownload}
              onClearCompleted={handleClearCompletedDownloads}
              onGoToSettings={() => setActiveTab("settings")}
              onOpenFolder={(p) => api.openInstallFolder(p)}
            />
          )}

          {activeTab === "settings" && (
            <SettingsPage
              settings={settings}
              appVersion={appVersion}
              appUpdate={appUpdate}
              onCheckAppUpdate={() => checkAppUpdate(true)}
              onOpenAppUpdate={() => setAppUpdateModalOpen(true)}
              completedDownloadsCount={completedDownloads.length}
              onClearCompletedDownloads={handleClearCompletedDownloads}
              onSyncEglNow={handleSyncAllGamesToEgl}
              onSelectUiTheme={handleSetUiTheme}
              onSave={handleSaveSettings}
            />
          )}
        </main>

        <SocialPanel
          open={socialOpen}
          onOpen={() => setSocialOpen(true)}
          onClose={() => setSocialOpen(false)}
          activeAccount={activeAccount}
          customStatuses={customStatuses}
          cinematicTopOffset={uiTheme === "cinematic"}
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
          onOpenCustomStatusTab={() => {
            setFortniteInitialSubTab("status");
            setActiveTab("fortnite");
          }}
          onNotify={notify}
        />
      </div>

      {/* Modals */}
      <AddAccountModal
        open={addAccountOpen}
        onClose={() => setAddAccountOpen(false)}
        onAccountAdded={handleAccountAdded}
      />

      <AddTwitchAccountModal
        open={addTwitchAccountOpen}
        onClose={() => setAddTwitchAccountOpen(false)}
        onAccountAdded={handleTwitchAccountAdded}
      />

      <AccountToolsModal
        account={toolsAccount}
        onClose={() => setToolsAccount(null)}
        onNotify={notify}
      />

      <InstallModal
        game={installModalGame}
        defaultInstallBase={settings.default_install_dir}
        onClose={() => setInstallModalGame(null)}
        onStarted={() => setActiveTab("downloads")}
        onVerifyGame={runVerifyGame}
        onUninstallGame={handleRequestUninstallGame}
        onCreateShortcut={handleCreateGameShortcut}
        onNotify={notify}
      />

      <VerifyGameModal
        game={verifyGame}
        loading={verifyLoading}
        report={verifyReport}
        error={verifyError}
        repairing={repairingGame}
        onClose={() => !verifyLoading && !repairingGame && setVerifyGame(null)}
        onRetry={() => verifyGame && runVerifyGame(verifyGame)}
        onRepair={handleRepairVerifiedGame}
      />

      <UninstallGameModal
        target={uninstallTarget}
        deleting={uninstalling}
        error={uninstallError}
        onClose={() => !uninstalling && setUninstallTarget(null)}
        onConfirm={handleConfirmUninstall}
      />

      <GameSettingsModal
        game={gameSettingsTarget}
        accounts={accounts}
        saving={savingGameSettings}
        onClose={() => !savingGameSettings && setGameSettingsTarget(null)}
        onSave={handleSaveGameSettings}
      />

      <FreeGameCheckoutModal
        game={checkoutTarget?.game ?? null}
        accounts={accounts}
        initialAccountIds={checkoutTarget?.accountIds ?? []}
        claimMode={settings?.free_game_claim_mode ?? "popup"}
        onChangeClaimMode={handleChangeFreeGameClaimMode}
        onClaimCompleted={(claimedAccId, claimedGame) => {
          const accName =
            accounts.find((a) => a.account_id === claimedAccId)?.display_name ??
            "Epic hesabı";
          notify(
            "success",
            `${claimedGame.title} kütüphaneye eklendi!`,
            `${accName} için ücretsiz oyun başarıyla alındı.`
          );
          if (activeAccount?.account_id === claimedAccId) {
            void loadLibrary(activeAccount.account_id, true);
          }
        }}
        onClose={() => setCheckoutTarget(null)}
      />

      <AppUpdateModal
        open={appUpdateModalOpen}
        update={appUpdate}
        installing={appUpdateInstalling}
        progress={appUpdateProgress}
        error={appUpdateError}
        onInstall={handleInstallAppUpdate}
        onLater={handleDismissAppUpdate}
      />

      {/* Crisp minimal Toast Stack */}
      <div
        className={`fixed bottom-4 z-50 flex flex-col gap-2 w-80 pointer-events-none transition-[right] duration-150 ${
          socialOpen ? "right-[372px]" : "right-[80px]"
        }`}
      >
        {toasts.map((t) => (
          <div
            key={t.id}
            className="pointer-events-auto px-3.5 py-3 rounded-[10px] bg-[#13141b] border border-white/[0.11] shadow-2xl shadow-black/75 flex items-start gap-2.5"
          >
            {t.type === "success" ? (
              <CheckCircle2 className="w-4 h-4 text-[#2ecc71] shrink-0 mt-0.5" />
            ) : t.type === "error" ? (
              <AlertCircle className="w-4 h-4 text-[#e5484d] shrink-0 mt-0.5" />
            ) : (
              <Info className="w-4 h-4 text-[#0078f2] shrink-0 mt-0.5" />
            )}
            <div className="flex-1 min-w-0">
              <div className="text-[12.5px] font-semibold text-[#f4f4f6]">
                {t.title}
              </div>
              {t.description && (
                <div className="text-[11.5px] text-[#9b9ba8] mt-0.5 break-words">
                  {t.description}
                </div>
              )}
            </div>
            <button
              onClick={() =>
                setToasts((prev) => prev.filter((x) => x.id !== t.id))
              }
              className="text-[#7d7d8a] hover:text-white"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
