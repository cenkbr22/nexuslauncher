import { useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  AlertTriangle,
  Bell,
  Box,
  Bug,
  Check,
  ChevronRight,
  Copy,
  Cpu,
  Download,
  ExternalLink,
  FolderCog,
  FolderOpen,
  Gamepad2,
  Gauge,
  Gift,
  LayoutPanelLeft,
  Link2,
  Loader2,
  Power,
  QrCode,
  Radio,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Terminal,
  Trash2,
  Wifi,
} from "lucide-react";
import QRCode from "qrcode";
import { api } from "../api";
import type {
  AppUpdateInfo,
  ConsoleLogEntry,
  DiscordFortniteSnapshot,
  DiscordRpcConfig,
  DiscordRpcStatus,
  LauncherSettings,
  MemoryStats,
  RankedTrackInfo,
  RemoteHostStatus,
  ThirdPartyLaunchersOverview,
  UiTheme,
  Viewer3DStatus,
} from "../types";

interface SettingsPageProps {
  settings: LauncherSettings;
  appVersion: string;
  appUpdate: AppUpdateInfo | null;
  onCheckAppUpdate: () => Promise<void>;
  onOpenAppUpdate: () => void;
  completedDownloadsCount: number;
  onClearCompletedDownloads: () => void;
  onSyncEglNow: () => Promise<void>;
  onSelectUiTheme: (theme: UiTheme) => Promise<void>;
  onSave: (next: LauncherSettings) => Promise<void>;
  isMobile?: boolean;
}

type SettingsCategory =
  | "general"
  | "remote"
  | "drops"
  | "discord"
  | "downloads"
  | "fortnite"
  | "console";
type ConsoleFilter = "all" | "errors" | "launch" | "system";

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const DEFAULT_DISCORD_RPC: DiscordRpcConfig = {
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
};

const RANK_MODE_OPTIONS: Array<{ id: string; label: string }> = [
  { id: "highest", label: "Otomatik (En Yüksek Rank)" },
  { id: "ranked-br", label: "Battle Royale Dereceli" },
  { id: "ranked-zb", label: "Sıfır İnşa Dereceli" },
  { id: "reload", label: "Reload Dereceli" },
  { id: "og", label: "Fortnite OG Dereceli" },
  { id: "ballistic", label: "Ballistic Dereceli" },
  { id: "racing", label: "Rocket Racing" },
];

const IMAGE_MODE_OPTIONS: Array<{ id: string; label: string; desc: string }> = [
  {
    id: "auto",
    label: "Akıllı (Oyun / Logo)",
    desc: "Oyundayken oyun kapağı, boştayken NL logosu (+ sağ altta skin)",
  },
  {
    id: "equipped_skin",
    label: "Takılı Skin",
    desc: "Aktif Fortnite hesabındaki takılı skin büyük görsel olur",
  },
  {
    id: "nexus_logo",
    label: "Nexus Logosu",
    desc: "Her zaman Nexus Launcher logosunu gösterir (+ sağ altta skin)",
  },
];

function normalizeRpcConfig(s: LauncherSettings): DiscordRpcConfig {
  return {
    ...DEFAULT_DISCORD_RPC,
    enabled: s.discord_rpc?.enabled ?? s.discord_rpc_enabled ?? true,
    ...(s.discord_rpc ?? {}),
  };
}

const EN_DIVISION_NAMES = [
  "Bronze I",
  "Bronze II",
  "Bronze III",
  "Silver I",
  "Silver II",
  "Silver III",
  "Gold I",
  "Gold II",
  "Gold III",
  "Platinum I",
  "Platinum II",
  "Platinum III",
  "Diamond I",
  "Diamond II",
  "Diamond III",
  "Elite",
  "Champion",
  "Unreal",
];

function formatRankBadgeClient(track: RankedTrackInfo, en = false): string {
  const divName = en
    ? EN_DIVISION_NAMES[Math.min(Math.max(track.division, 0), 17)] ??
      track.division_name
    : track.division_name;
  const rankStr =
    track.division >= 17
      ? track.leaderboard_rank && track.leaderboard_rank > 0
        ? `${divName} #${track.leaderboard_rank}`
        : divName
      : en
      ? `${divName} (${track.progress_pct}%)`
      : `${divName} (%${track.progress_pct})`;
  if (track.mode_group === "ranked-br") return rankStr;
  const modeLabel = en
    ? track.mode_group === "ranked-zb"
      ? "Zero Build"
      : track.mode_group === "reload"
      ? track.ranking_type.toLowerCase().includes("nobuild")
        ? "Reload ZB"
        : "Reload"
      : track.mode_group === "og"
      ? track.ranking_type.toLowerCase().includes("nobuild")
        ? "OG ZB"
        : "OG"
      : track.mode_group === "ballistic"
      ? "Ballistic"
      : track.mode_group === "racing"
      ? "Racing"
      : "Ranked"
    : track.mode_label;
  return `${modeLabel} • ${rankStr}`;
}

function computeClientPreview(
  cfg: DiscordRpcConfig,
  snap: DiscordFortniteSnapshot | null
): {
  details: string;
  state: string;
  largeImage: string;
  smallImage: string | null;
  buttonLabel: string | null;
} {
  const en = (cfg.language ?? "tr").toLowerCase() === "en";
  const pickRank = (): RankedTrackInfo | null => {
    if (!snap || snap.ranked_tracks.length === 0) return null;
    if (!cfg.rank_mode || cfg.rank_mode === "highest") {
      return snap.ranked_tracks[0];
    }
    return (
      snap.ranked_tracks.find(
        (t) =>
          t.mode_group.toLowerCase() === cfg.rank_mode.toLowerCase() ||
          t.ranking_type.toLowerCase() === cfg.rank_mode.toLowerCase()
      ) ?? snap.ranked_tracks[0]
    );
  };

  const buildChips = (includeLevel: boolean, includeName: boolean): string[] => {
    if (!snap) return [];
    const chips: string[] = [];
    if (includeName && cfg.show_account_name && snap.display_name.trim()) {
      chips.push(snap.display_name.trim());
    }
    if (includeLevel && cfg.show_fn_level && snap.season_level > 0) {
      chips.push(en ? `Level ${snap.season_level}` : `Seviye ${snap.season_level}`);
    }
    if (cfg.show_fn_rank) {
      const t = pickRank();
      if (t) chips.push(formatRankBadgeClient(t, en));
    }
    if (cfg.show_crown_wins && snap.crown_wins > 0) {
      chips.push(
        en
          ? snap.crown_wins === 1
            ? "👑 1 Crown"
            : `👑 ${snap.crown_wins} Crowns`
          : `👑 ${snap.crown_wins} Taç`
      );
    }
    if (cfg.show_vbucks) {
      chips.push(
        en
          ? `${snap.vbucks.toLocaleString("en-US")} V-Bucks`
          : `${snap.vbucks.toLocaleString("tr-TR")} V-Papel`
      );
    }
    return chips;
  };

  const custom = cfg.custom_status.trim();
  let details = "";
  let state = "";

  if (custom) {
    details = custom;
    state = buildChips(true, true).join(" • ");
  } else if (snap) {
    const header: string[] = [];
    if (cfg.show_account_name && snap.display_name.trim()) {
      header.push(snap.display_name.trim());
    } else if (
      cfg.show_fn_level ||
      cfg.show_fn_rank ||
      cfg.show_crown_wins ||
      cfg.show_vbucks
    ) {
      header.push("Fortnite");
    }
    if (cfg.show_fn_level && snap.season_level > 0) {
      header.push(
        en ? `Level ${snap.season_level}` : `Seviye ${snap.season_level}`
      );
    }
    const sec = buildChips(false, false);
    details = header.join(" • ");
    state = sec.join(" • ");
    if (!details && state) {
      details = state;
      state = "";
    }
  }

  const skinUrl = snap?.skin_icon_url ?? null;
  const largeImage =
    cfg.image_mode === "equipped_skin" && skinUrl ? skinUrl : "/logo.png";
  const smallImage: string | null =
    cfg.show_skin_badge && skinUrl
      ? cfg.image_mode === "equipped_skin"
        ? "/logo.png"
        : skinUrl
      : null;
  const buttonLabel =
    cfg.button_label.trim() &&
    /^https?:\/\//i.test(cfg.button_url.trim())
      ? cfg.button_label.trim()
      : null;

  return { details, state, largeImage, smallImage, buttonLabel };
}

const FORTNITE_PRESET_ARGS = [
  "-nosplash",
  "-USEALLAVAILABLECORES",
  "-d3d11",
  "-d3d12",
  "-lanplay",
];

function Switch({
  checked,
  onToggle,
}: {
  checked: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={(e) => {
        e.stopPropagation();
        onToggle();
      }}
      className={`relative inline-flex h-[20px] w-[36px] shrink-0 items-center rounded-full transition-colors cursor-pointer ${
        checked ? "bg-[#22c55e]" : "bg-white/[0.15]"
      }`}
    >
      <span
        className={`inline-block h-[14px] w-[14px] transform rounded-full bg-white shadow transition-transform ${
          checked ? "translate-x-[19px]" : "translate-x-[3px]"
        }`}
      />
    </button>
  );
}

export function SettingsPage({
  settings,
  appVersion,
  appUpdate,
  onCheckAppUpdate,
  onOpenAppUpdate,
  completedDownloadsCount,
  onClearCompletedDownloads,
  onSyncEglNow,
  onSelectUiTheme,
  onSave,
  isMobile = false,
}: SettingsPageProps) {
  const [checkingAppUpdate, setCheckingAppUpdate] = useState(false);
  const [form, setForm] = useState<LauncherSettings>(() => ({
    ...settings,
    discord_rpc: normalizeRpcConfig(settings),
  }));
  const [category, setCategory] = useState<SettingsCategory>("general");
  const [saving, setSaving] = useState(false);
  const [syncingEgl, setSyncingEgl] = useState(false);
  const [savedBadge, setSavedBadge] = useState(false);
  const [rpcStatus, setRpcStatus] = useState<DiscordRpcStatus | null>(null);
  const [refreshingRpc, setRefreshingRpc] = useState(false);
  const [consoleLogs, setConsoleLogs] = useState<ConsoleLogEntry[]>([]);
  const [consoleFilter, setConsoleFilter] = useState<ConsoleFilter>("all");
  const [scanningCrash, setScanningCrash] = useState(false);
  const [copiedLogs, setCopiedLogs] = useState(false);
  const [memoryStats, setMemoryStats] = useState<MemoryStats | null>(null);
  const [optimizingMem, setOptimizingMem] = useState(false);
  const [memFreedNote, setMemFreedNote] = useState<string | null>(null);
  const [viewer3DStatus, setViewer3DStatus] = useState<Viewer3DStatus | null>(
    null
  );
  const [viewer3DBusy, setViewer3DBusy] = useState<
    "install" | "cache" | "uninstall" | "stop" | null
  >(null);
  const [viewer3DNote, setViewer3DNote] = useState<string | null>(null);
  const [tpOverview, setTpOverview] =
    useState<ThirdPartyLaunchersOverview | null>(null);
  const [tpLoading, setTpLoading] = useState(false);
  const [tpBusyProvider, setTpBusyProvider] = useState<string | null>(null);
  const [tpError, setTpError] = useState<string | null>(null);
  const [remoteHost, setRemoteHost] = useState<RemoteHostStatus | null>(null);
  const [remoteQrDataUrl, setRemoteQrDataUrl] = useState<string | null>(null);
  const [remoteBusy, setRemoteBusy] = useState(false);
  const [remoteCopied, setRemoteCopied] = useState(false);
  const consoleEndRef = useRef<HTMLDivElement | null>(null);

  const loadRemoteHostStatus = async () => {
    if (isMobile) return;
    try {
      const st = await api.remoteGetHostStatus();
      setRemoteHost(st);
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    if (category === "remote" && !isMobile) {
      void loadRemoteHostStatus();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [category, isMobile]);

  useEffect(() => {
    if (!remoteHost?.pairing_uri) {
      setRemoteQrDataUrl(null);
      return;
    }
    let cancelled = false;
    QRCode.toDataURL(remoteHost.pairing_uri, {
      width: 240,
      margin: 2,
      errorCorrectionLevel: "M",
      color: { dark: "#0b0c10", light: "#ffffff" },
    })
      .then((url) => {
        if (!cancelled) setRemoteQrDataUrl(url);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [remoteHost?.pairing_uri]);

  const loadThirdPartyOverview = async () => {
    setTpLoading(true);
    setTpError(null);
    try {
      const data = await api.getThirdPartyOverview();
      setTpOverview(data);
    } catch (e) {
      setTpError(String(e));
    } finally {
      setTpLoading(false);
    }
  };

  useEffect(() => {
    if (category === "general" && !tpOverview && !tpLoading) {
      void loadThirdPartyOverview();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [category]);

  useEffect(() => {
    setForm({
      ...settings,
      discord_rpc: normalizeRpcConfig(settings),
    });
  }, [settings]);

  useEffect(() => {
    api
      .getConsoleLogs()
      .then(setConsoleLogs)
      .catch(() => {});
    let unlisten: (() => void) | null = null;
    listen<ConsoleLogEntry>("console-log", (ev) => {
      setConsoleLogs((prev) => [...prev.slice(-399), ev.payload]);
    }).then((u) => {
      unlisten = u;
    });
    return () => {
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (category === "console") {
      api
        .getMemoryStats()
        .then(setMemoryStats)
        .catch(() => {});
      api
        .getViewer3DStatus()
        .then(setViewer3DStatus)
        .catch(() => {});
      const timer = window.setInterval(() => {
        api
          .getMemoryStats()
          .then(setMemoryStats)
          .catch(() => {});
        api
          .getViewer3DStatus()
          .then(setViewer3DStatus)
          .catch(() => {});
      }, 4000);
      return () => window.clearInterval(timer);
    }
  }, [category]);

  useEffect(() => {
    if (category === "console") {
      consoleEndRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [category, consoleLogs.length]);

  const errorLogCount = useMemo(
    () => consoleLogs.filter((l) => l.level === "error").length,
    [consoleLogs]
  );

  const filteredConsoleLogs = useMemo(() => {
    return consoleLogs.filter((entry) => {
      if (consoleFilter === "errors") {
        return entry.level === "error" || entry.level === "warn";
      }
      if (consoleFilter === "launch") {
        return (
          entry.category === "launch" ||
          entry.category === "crash" ||
          entry.category === "auth"
        );
      }
      if (consoleFilter === "system") {
        return (
          entry.category === "system" ||
          entry.category === "install_api" ||
          entry.category === "download" ||
          entry.category === "twitch_inventory"
        );
      }
      return true;
    });
  }, [consoleLogs, consoleFilter]);

  const handleCopyConsoleLogs = async () => {
    const text = filteredConsoleLogs
      .map((l) => {
        const head = `[${l.timestamp}] [${l.level.toUpperCase()}] [${l.category}] ${l.message}`;
        return l.details ? `${head}\n    ${l.details.replace(/\n/g, "\n    ")}` : head;
      })
      .join("\n");
    try {
      await navigator.clipboard.writeText(text || "(Log yok)");
      setCopiedLogs(true);
      window.setTimeout(() => setCopiedLogs(false), 1800);
    } catch {
      // ignore clipboard error
    }
  };

  const handleClearConsole = async () => {
    await api.clearConsoleLogs().catch(() => {});
    setConsoleLogs([]);
  };

  const handleScanLatestCrash = async () => {
    setScanningCrash(true);
    try {
      await api.scanLatestFortniteCrash();
    } catch {
      // error already logged or ignored
    } finally {
      setScanningCrash(false);
    }
  };

  const handleOptimizeMemory = async () => {
    setOptimizingMem(true);
    setMemFreedNote(null);
    try {
      const res = await api.optimizeMemoryNow();
      setMemoryStats(res.after);
      const freedMb = res.freed_bytes / (1024 * 1024);
      setMemFreedNote(
        freedMb >= 0.5
          ? `${freedMb.toFixed(1)} MB bellek temizlendi`
          : "Bellek zaten optimize durumda"
      );
      window.setTimeout(() => setMemFreedNote(null), 3500);
    } catch {
      // ignore
    } finally {
      setOptimizingMem(false);
    }
  };

  useEffect(() => {
    if (category === "discord" || category === "general") {
      api
        .getDiscordRpcStatus()
        .then(setRpcStatus)
        .catch(() => {});
    }
  }, [category, settings]);

  const rpcForm = useMemo(() => normalizeRpcConfig(form), [form]);
  const rpcOrig = useMemo(() => normalizeRpcConfig(settings), [settings]);

  const patchRpc = (patch: Partial<DiscordRpcConfig>) => {
    const nextRpc: DiscordRpcConfig = { ...rpcForm, ...patch };
    setForm({
      ...form,
      discord_rpc_enabled: nextRpc.enabled,
      discord_rpc: nextRpc,
    });
  };

  const handleRefreshRpcStats = async () => {
    setRefreshingRpc(true);
    try {
      const next = await api.refreshDiscordRpcStats();
      setRpcStatus(next);
    } catch {
      // ignore transient network errors
    } finally {
      setRefreshingRpc(false);
    }
  };

  const livePreview = useMemo(
    () => computeClientPreview(rpcForm, rpcStatus?.snapshot ?? null),
    [rpcForm, rpcStatus?.snapshot]
  );

  const [sendingTestDrop, setSendingTestDrop] = useState(false);
  const [testDropFeedback, setTestDropFeedback] = useState<{
    ok: boolean;
    msg: string;
  } | null>(null);

  const handleSendTestDropNotification = async () => {
    setSendingTestDrop(true);
    setTestDropFeedback(null);
    try {
      await api.sendTestDropNotification();
      setTestDropFeedback({
        ok: true,
        msg: "Windows test bildirimi gönderildi!",
      });
    } catch (err) {
      setTestDropFeedback({
        ok: false,
        msg: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSendingTestDrop(false);
    }
  };

  const hasChanges = useMemo(
    () =>
      form.default_install_dir !== settings.default_install_dir ||
      (form.custom_fortnite_path ?? "") !==
        (settings.custom_fortnite_path ?? "") ||
      form.max_download_workers !== settings.max_download_workers ||
      form.speed_limit_mbps !== settings.speed_limit_mbps ||
      form.sync_egl_installed_dat !== settings.sync_egl_installed_dat ||
      (form.auto_update_all_games ?? true) !==
        (settings.auto_update_all_games ?? true) ||
      form.auto_update_fortnite !== settings.auto_update_fortnite ||
      (form.enable_eglv2_install_api ?? false) !==
        (settings.enable_eglv2_install_api ?? false) ||
      (form.twitch_drop_windows_notifications ?? true) !==
        (settings.twitch_drop_windows_notifications ?? true) ||
      (form.twitch_drop_notify_only_in_background ?? true) !==
        (settings.twitch_drop_notify_only_in_background ?? true) ||
      (form.social_dm_notifications ?? true) !==
        (settings.social_dm_notifications ?? true) ||
      form.default_fortnite_args !== settings.default_fortnite_args ||
      form.minimize_on_launch !== settings.minimize_on_launch ||
      (form.free_game_claim_mode ?? "popup") !==
        (settings.free_game_claim_mode ?? "popup") ||
      (form.epic_presence_custom_enabled ?? false) !==
        (settings.epic_presence_custom_enabled ?? false) ||
      (form.epic_presence_custom_text ?? "Nexus Launcher") !==
        (settings.epic_presence_custom_text ?? "Nexus Launcher") ||
      (form.close_to_tray ?? true) !== (settings.close_to_tray ?? true) ||
      (form.start_with_windows ?? true) !==
        (settings.start_with_windows ?? true) ||
      JSON.stringify(rpcForm) !== JSON.stringify(rpcOrig) ||
      (form.ui_theme ?? "cinematic") !== (settings.ui_theme ?? "cinematic"),
    [form, settings, rpcForm, rpcOrig]
  );

  const handleSave = async () => {
    setSaving(true);
    try {
      await onSave({
        ...form,
        discord_rpc_enabled: rpcForm.enabled,
        discord_rpc: rpcForm,
      });
      setSavedBadge(true);
      setTimeout(() => setSavedBadge(false), 1800);
      api
        .getDiscordRpcStatus()
        .then(setRpcStatus)
        .catch(() => {});
    } finally {
      setSaving(false);
    }
  };

  const togglePresetFlag = (flag: string) => {
    const tokens = form.default_fortnite_args
      .split(/\s+/)
      .filter((t) => t.length > 0);
    const exists = tokens.includes(flag);
    const next = exists
      ? tokens.filter((t) => t !== flag)
      : [...tokens, flag];
    setForm({ ...form, default_fortnite_args: next.join(" ") });
  };

  const pickDefaultDir = async () => {
    const p = await api.pickDirectory(
      "Varsayılan Kurulum Klasörü",
      form.default_install_dir
    );
    if (p) setForm({ ...form, default_install_dir: p });
  };

  const pickFortniteDir = async () => {
    const p = await api.pickDirectory(
      "Mevcut Fortnite Kurulum Klasörü",
      form.custom_fortnite_path ?? form.default_install_dir
    );
    if (p) setForm({ ...form, custom_fortnite_path: p });
  };

  const navItems: Array<{
    id: SettingsCategory;
    label: string;
    icon: typeof FolderCog;
    badge?: number;
  }> = [
    { id: "general", label: "Genel & Klasörler", icon: FolderCog },
    ...(!isMobile
      ? [{ id: "remote" as SettingsCategory, label: "Mobil Bağlantı", icon: Smartphone }]
      : []),
    { id: "drops", label: "Droplar", icon: Gift },
    { id: "discord", label: "Discord RPC", icon: Radio },
    { id: "downloads", label: "İndirme & Ağ", icon: Gauge },
    { id: "fortnite", label: "Fortnite", icon: Gamepad2 },
    {
      id: "console",
      label: "Hata Konsolu",
      icon: Terminal,
      badge: errorLogCount > 0 ? errorLogCount : undefined,
    },
  ];

  return (
    <div className="p-4 md:p-7 space-y-5 md:space-y-6 max-w-[1040px] mx-auto">
      {/* Header */}
      <div className="flex items-center justify-between gap-4 pb-4 border-b border-white/[0.07]">
        <div>
          <h1 className="text-[22px] font-semibold tracking-[-0.02em] text-[#f4f4f6]">
            Ayarlar
          </h1>
          <p className="text-[12.5px] text-[#8a8a98] mt-0.5">
            Kurulum klasörleri, indirme performansı ve Fortnite başlatma tercihleri
          </p>
        </div>

        <div className="flex items-center gap-3 shrink-0">
          {hasChanges && !savedBadge && (
            <span className="text-[12px] text-[#f0a500]">
              Kaydedilmemiş değişiklik
            </span>
          )}
          <button
            onClick={handleSave}
            disabled={saving || (!hasChanges && !savedBadge)}
            className="h-8.5 px-4 rounded-[7px] bg-[#f4f4f6] hover:bg-white disabled:opacity-40 text-[#0b0c10] text-[12.5px] font-semibold flex items-center gap-1.5 transition-colors cursor-pointer"
          >
            {savedBadge ? (
              <>
                <Check className="w-4 h-4" />
                Kaydedildi
              </>
            ) : (
              "Kaydet"
            )}
          </button>
        </div>
      </div>

      {/* 2-Column Desktop Settings Layout */}
      <div className="grid grid-cols-1 md:grid-cols-[204px_minmax(0,1fr)] gap-6 items-start">
        {/* Left Category Rail */}
        <nav className="flex md:flex-col gap-1 overflow-x-auto pb-1 md:pb-0">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = category === item.id;
            return (
              <button
                key={item.id}
                onClick={() => setCategory(item.id)}
                className={`relative h-9 px-3 rounded-[7px] flex items-center gap-2.5 text-[13px] font-medium whitespace-nowrap transition-colors cursor-pointer ${
                  active
                    ? "bg-white/[0.085] text-white"
                    : "text-[#8e91a0] hover:text-[#e4e6ef] hover:bg-white/[0.04]"
                }`}
              >
                {active && (
                  <span className="hidden md:block absolute left-0 top-2 bottom-2 w-[2.5px] rounded-r-full bg-[#f4f4f6]" />
                )}
                <Icon
                  className={`w-4 h-4 ${
                    active ? "text-white" : "text-[#787b8a]"
                  }`}
                />
                <span className="flex-1 text-left">{item.label}</span>
                {item.badge !== undefined && (
                  <span className="px-1.5 py-0.5 rounded-full bg-[#e5484d]/20 border border-[#e5484d]/40 text-[#ff8a8f] text-[10.5px] font-bold tabular-nums">
                    {item.badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        {/* Right Panel */}
        <div className="space-y-5 min-w-0">
          {category === "general" && (
            <>
              {/* Visual 2-Mode UI Theme Selector */}
              <section className="space-y-3">
                <div className="flex items-center justify-between">
                  <h2 className="text-[13px] font-semibold text-[#9b9ba8]">
                    Görünüm &amp; Arayüz Teması
                  </h2>
                  <span className="text-[11.5px] text-[#6f6f7e]">
                    Tek tıkla anında geçiş yapabilirsin
                  </span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                  {/* Option 1: Classic */}
                  {(() => {
                    const isClassic = settings.ui_theme === "classic";
                    return (
                      <button
                        type="button"
                        onClick={() => onSelectUiTheme("classic")}
                        className={`group rounded-[10px] p-3.5 text-left border transition-colors cursor-pointer ${
                          isClassic
                            ? "bg-[#161822] border-white/[0.32]"
                            : "bg-[#13141b] border-white/[0.07] hover:border-white/[0.18]"
                        }`}
                      >
                        {/* Mini Classic Wireframe Preview */}
                        <div className="h-[86px] rounded-[7px] bg-[#101014] border border-white/[0.08] overflow-hidden flex flex-col mb-3">
                          <div className="h-2.5 bg-[#141418] border-b border-white/[0.07] flex items-center justify-between px-2">
                            <span className="w-6 h-1 rounded-full bg-white/25" />
                            <span className="w-8 h-1 rounded-full bg-[#2ecc71]/50" />
                            <span className="w-5 h-1 rounded-full bg-white/20" />
                          </div>
                          <div className="flex-1 flex min-h-0">
                            <div className="w-10 bg-[#141418] border-r border-white/[0.07] p-1.5 space-y-1">
                              <div className="h-1.5 rounded bg-[#0078f2]/60" />
                              <div className="h-1.5 rounded bg-white/10" />
                              <div className="h-1.5 rounded bg-white/10" />
                              <div className="h-1.5 rounded bg-white/10" />
                            </div>
                            <div className="flex-1 p-2 space-y-1.5">
                              <div className="h-7 rounded-[4px] bg-gradient-to-r from-[#1e2230] to-[#282038] border border-white/[0.07]" />
                              <div className="grid grid-cols-2 gap-1.5">
                                <div className="h-5 rounded-[3px] bg-[#181820]" />
                                <div className="h-5 rounded-[3px] bg-[#181820]" />
                              </div>
                            </div>
                          </div>
                        </div>

                        <div className="flex items-start justify-between gap-2">
                          <div>
                            <div className="flex items-center gap-1.5 text-[13.5px] font-semibold text-white">
                              <LayoutPanelLeft className="w-3.5 h-3.5 text-[#9b9ba8]" />
                              Klasik Arayüz
                            </div>
                            <p className="text-[11.5px] text-[#8a8a98] mt-1 leading-snug">
                              Alıştığın sol metin menüsü, üst başlık çubuğu ve 2 sütunlu kompakt ana ekran.
                            </p>
                          </div>
                          <span
                            className={`w-5 h-5 rounded-full flex items-center justify-center shrink-0 border ${
                              isClassic
                                ? "bg-[#f4f4f6] border-[#f4f4f6] text-[#0b0c10]"
                                : "border-white/[0.18]"
                            }`}
                          >
                            {isClassic && <Check className="w-3 h-3 stroke-[3]" />}
                          </span>
                        </div>
                      </button>
                    );
                  })()}

                  {/* Option 2: Cinematic (Konsept C) */}
                  {(() => {
                    const isCinematic = (settings.ui_theme ?? "cinematic") !== "classic";
                    return (
                      <button
                        type="button"
                        onClick={() => onSelectUiTheme("cinematic")}
                        className={`group rounded-[10px] p-3.5 text-left border transition-colors cursor-pointer ${
                          isCinematic
                            ? "bg-[#161822] border-white/[0.32]"
                            : "bg-[#13141b] border-white/[0.07] hover:border-white/[0.18]"
                        }`}
                      >
                        {/* Mini Docked Cinematic Wireframe Preview */}
                        <div className="relative h-[86px] rounded-[7px] bg-[#0c0d11] border border-white/[0.1] overflow-hidden flex mb-3">
                          {/* Docked Icon Rail */}
                          <div className="w-4 bg-[#0d0e13] border-r border-white/[0.1] flex flex-col items-center justify-between py-1.5">
                            <span className="w-2 h-2 rounded-[2px] bg-white/75" />
                            <div className="space-y-1">
                              <span className="block w-1.5 h-1.5 rounded-full bg-white" />
                              <span className="block w-1.5 h-1.5 rounded-full bg-white/25" />
                              <span className="block w-1.5 h-1.5 rounded-full bg-white/25" />
                            </div>
                            <span className="w-1.5 h-1.5 rounded-full bg-white/25" />
                          </div>
                          {/* Full-Bleed Showcase + Account Strip + Game Dock */}
                          <div className="flex-1 flex flex-col justify-between p-1.5 bg-gradient-to-br from-[#192030] via-[#11131c] to-[#0c0d11]">
                            <div className="flex items-center justify-between">
                              <span className="w-8 h-1.5 rounded-full bg-[#2ecc71]/55" />
                              <span className="w-7 h-1.5 rounded-full bg-white/20" />
                            </div>
                            <div className="space-y-1">
                              <div className="w-12 h-2 rounded bg-white/85" />
                              <div className="flex gap-1">
                                <span className="w-7 h-2 rounded-[3px] bg-white/90" />
                                <span className="w-5 h-2 rounded-[3px] bg-white/15" />
                              </div>
                            </div>
                            <div className="grid grid-cols-4 gap-1">
                              <div className="h-3 rounded-[3px] bg-white/20 border border-white/55" />
                              <div className="h-3 rounded-[3px] bg-white/[0.08]" />
                              <div className="h-3 rounded-[3px] bg-white/[0.08]" />
                              <div className="h-3 rounded-[3px] bg-white/[0.08]" />
                            </div>
                          </div>
                        </div>

                        <div className="flex items-start justify-between gap-2">
                          <div>
                            <div className="flex items-center gap-1.5 text-[13.5px] font-semibold text-white">
                              <Sparkles className="w-3.5 h-3.5 text-[#9a9ca8]" />
                              Sinematik Arayüz
                              <span className="px-1.5 py-0.5 rounded bg-white/[0.08] text-[#d4d6e0] text-[10px] font-semibold">
                                Varsayılan
                              </span>
                            </div>
                            <p className="text-[11.5px] text-[#787b8a] mt-1 leading-snug">
                              Sabit 64px ikon rayı, tam ekran oyun sahnesi, hızlı hesap geçişi ve geniş çalışma alanı.
                            </p>
                          </div>
                          <span
                            className={`w-5 h-5 rounded-full flex items-center justify-center shrink-0 border ${
                              isCinematic
                                ? "bg-[#f4f4f6] border-[#f4f4f6] text-[#0b0c10]"
                                : "border-white/[0.18]"
                            }`}
                          >
                            {isCinematic && <Check className="w-3 h-3 stroke-[3]" />}
                          </span>
                        </div>
                      </button>
                    );
                  })()}
                </div>
              </section>

              <section className="space-y-3">
                <h2 className="text-[13px] font-semibold text-[#9b9ba8]">
                  Masaüstü &amp; Sistem Tepsisi
                </h2>
                <div className="rounded-[8px] bg-[#16161b] border border-white/[0.07] divide-y divide-white/[0.06]">
                  <div
                    onClick={() =>
                      setForm({
                        ...form,
                        close_to_tray: !(form.close_to_tray ?? true),
                      })
                    }
                    className="p-4 flex items-center justify-between gap-6 cursor-pointer hover:bg-white/[0.02] transition-colors"
                  >
                    <div>
                      <div className="text-[13px] font-medium text-[#f4f4f6]">
                        Kapatınca Sistem Tepsisine küçült
                      </div>
                      <div className="text-[12px] text-[#7d7d8a] mt-0.5">
                        Pencereyi kapattığında Nexus Launcher arka planda
                        tepside kalır; otomatik güncellemeler ve hızlı oyun
                        başlatma kesilmez. (Tam çıkış için tepsi simgesine sağ
                        tıkla.)
                      </div>
                    </div>
                    <Switch
                      checked={form.close_to_tray ?? true}
                      onToggle={() =>
                        setForm({
                          ...form,
                          close_to_tray: !(form.close_to_tray ?? true),
                        })
                      }
                    />
                  </div>

                  <div
                    onClick={() =>
                      setForm({
                        ...form,
                        start_with_windows: !(form.start_with_windows ?? true),
                      })
                    }
                    className="p-4 flex items-center justify-between gap-6 cursor-pointer hover:bg-white/[0.02] transition-colors"
                  >
                    <div>
                      <div className="text-[13px] font-medium text-[#f4f4f6]">
                        Windows ile otomatik başlat (simge durumunda)
                      </div>
                      <div className="text-[12px] text-[#7d7d8a] mt-0.5">
                        Bilgisayar açıldığında Nexus Launcher pencere açmadan
                        doğrudan Sistem Tepsisinde (simge durumunda) sessizce
                        başlar.
                      </div>
                    </div>
                    <Switch
                      checked={form.start_with_windows ?? true}
                      onToggle={() =>
                        setForm({
                          ...form,
                          start_with_windows: !(form.start_with_windows ?? true),
                        })
                      }
                    />
                  </div>

                  <div className="p-4 space-y-3">
                    <div
                      onClick={() =>
                        setForm({
                          ...form,
                          epic_presence_custom_enabled: !(
                            form.epic_presence_custom_enabled ?? false
                          ),
                        })
                      }
                      className="flex items-center justify-between gap-6 cursor-pointer"
                    >
                      <div>
                        <div className="text-[13px] font-medium text-[#f4f4f6]">
                          Epic çevrimiçi durum metni
                        </div>
                        <div className="text-[12px] text-[#7d7d8a] mt-0.5">
                          Kapalıyken sadece Çevrimiçi (15 dk hareketsizlikte
                          Uzakta) görünür. Açıldığında oyunda değilken özel
                          metin gösterilir.
                        </div>
                      </div>
                      <Switch
                        checked={form.epic_presence_custom_enabled ?? false}
                        onToggle={() =>
                          setForm({
                            ...form,
                            epic_presence_custom_enabled: !(
                              form.epic_presence_custom_enabled ?? false
                            ),
                          })
                        }
                      />
                    </div>
                    {(form.epic_presence_custom_enabled ?? false) && (
                      <div className="flex items-center gap-2">
                        <input
                          type="text"
                          maxLength={64}
                          value={
                            form.epic_presence_custom_text ?? "Nexus Launcher"
                          }
                          onChange={(e) =>
                            setForm({
                              ...form,
                              epic_presence_custom_text: e.target.value,
                            })
                          }
                          placeholder="Nexus Launcher"
                          className="flex-1 h-9 px-3 rounded-[8px] bg-[#0c0d12] border border-white/[0.09] text-[12.5px] text-[#f4f4f6] placeholder:text-[#585c6c] focus:outline-none focus:border-white/[0.24]"
                        />
                        <button
                          type="button"
                          onClick={() =>
                            setForm({
                              ...form,
                              epic_presence_custom_text: "Nexus Launcher",
                            })
                          }
                          className="h-9 px-3 rounded-[8px] bg-white/[0.06] hover:bg-white/[0.11] text-[12px] font-medium text-[#d2d2dc] transition-colors cursor-pointer shrink-0"
                        >
                          Varsayılan
                        </button>
                      </div>
                    )}
                  </div>

                  <div
                    onClick={() => patchRpc({ enabled: !rpcForm.enabled })}
                    className="p-4 flex items-center justify-between gap-6 cursor-pointer hover:bg-white/[0.02] transition-colors"
                  >
                    <div>
                      <div className="text-[13px] font-medium text-[#f4f4f6]">
                        Discord Rich Presence (Oynuyor durumu)
                      </div>
                      <div className="text-[12px] text-[#7d7d8a] mt-0.5">
                        Oynadığın oyunu, Fortnite seviye / rank / taç bilgilerini
                        ve özel durumunu Discord profilinde gösterir.
                      </div>
                    </div>
                    <div className="flex items-center gap-3 shrink-0">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setCategory("discord");
                        }}
                        className="h-7 px-2.5 rounded-[6px] bg-white/[0.06] hover:bg-white/[0.11] text-[11.5px] font-medium text-[#d2d2dc] flex items-center gap-1 transition-colors"
                      >
                        Özelleştir
                        <ChevronRight className="w-3.5 h-3.5 text-[#8a8a98]" />
                      </button>
                      <Switch
                        checked={rpcForm.enabled}
                        onToggle={() => patchRpc({ enabled: !rpcForm.enabled })}
                      />
                    </div>
                  </div>

                  <div
                    onClick={() =>
                      setForm({
                        ...form,
                        minimize_on_launch: !form.minimize_on_launch,
                      })
                    }
                    className="p-4 flex items-center justify-between gap-6 cursor-pointer hover:bg-white/[0.02] transition-colors"
                  >
                    <div>
                      <div className="text-[13px] font-medium text-[#f4f4f6]">
                        Oyun başlatınca pencereyi küçült
                      </div>
                      <div className="text-[12px] text-[#7d7d8a] mt-0.5">
                        Bir oyun açıldığında Nexus Launcher penceresi otomatik
                        olarak küçültülür.
                      </div>
                    </div>
                    <Switch
                      checked={form.minimize_on_launch}
                      onToggle={() =>
                        setForm({
                          ...form,
                          minimize_on_launch: !form.minimize_on_launch,
                        })
                      }
                    />
                  </div>

                  <div className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                    <div>
                      <div className="text-[13px] font-medium text-[#f4f4f6] flex items-center gap-2">
                        <Gift className="w-3.5 h-3.5 text-[#4ade80]" />
                        Epic Ücretsiz Oyun Alım Ekranı
                      </div>
                      <div className="text-[12px] text-[#7d7d8a] mt-0.5">
                        Uygulama İçi Popup seçeneği önce tek tıkla hızlı alım
                        (EGLv2) dener; Epic ek onay isterse doğrudan Nexus
                        Launcher içinde küçük karanlık onay penceresi açar ve
                        sipariş bitince otomatik kapatır.
                      </div>
                    </div>
                    <div className="inline-flex p-1 rounded-[8px] bg-[#101015] border border-white/[0.08] shrink-0 self-start sm:self-center">
                      {(
                        [
                          { id: "popup", label: "Uygulama İçi Popup" },
                          { id: "browser", label: "Tarayıcıda Aç" },
                        ] as const
                      ).map((opt) => {
                        const active =
                          (form.free_game_claim_mode ?? "popup") === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() =>
                              setForm({ ...form, free_game_claim_mode: opt.id })
                            }
                            className={`h-7 px-3 rounded-[6px] text-[11.5px] font-semibold transition-all cursor-pointer ${
                              active
                                ? "bg-[#0078f2] text-white shadow-sm"
                                : "text-[#8e8e9c] hover:text-white"
                            }`}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>
              </section>

              <section className="space-y-3">
                <h2 className="text-[13px] font-semibold text-[#9b9ba8]">
                  Kurulum Klasörleri
                </h2>
                <div className="rounded-[8px] bg-[#16161b] border border-white/[0.07] divide-y divide-white/[0.06]">
                  <div className="p-4 space-y-2">
                    <label className="text-[13px] font-medium text-[#f4f4f6]">
                      Varsayılan yükleme klasörü
                    </label>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        value={form.default_install_dir}
                        onChange={(e) =>
                          setForm({
                            ...form,
                            default_install_dir: e.target.value,
                          })
                        }
                        className="flex-1 h-9 px-3 rounded-[6px] bg-[#101014] border border-white/[0.08] text-[12.5px] font-mono text-[#e4e4ea] focus:outline-none focus:border-white/20"
                      />
                      <button
                        onClick={pickDefaultDir}
                        className="h-9 px-3 rounded-[6px] bg-[#24242b] hover:bg-[#2e2e37] text-[12.5px] font-medium text-[#f4f4f6] flex items-center gap-1.5 shrink-0"
                      >
                        <FolderOpen className="w-3.5 h-3.5 text-[#9b9ba8]" />
                        Gözat
                      </button>
                    </div>
                  </div>

                  <div className="p-4 space-y-2">
                    <label className="text-[13px] font-medium text-[#f4f4f6]">
                      Özel Fortnite klasörü (opsiyonel)
                    </label>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        value={form.custom_fortnite_path ?? ""}
                        onChange={(e) =>
                          setForm({
                            ...form,
                            custom_fortnite_path: e.target.value || null,
                          })
                        }
                        placeholder="C:\Program Files\Epic Games\Fortnite"
                        className="flex-1 h-9 px-3 rounded-[6px] bg-[#101014] border border-white/[0.08] text-[12.5px] font-mono text-[#e4e4ea] placeholder:text-[#555562] focus:outline-none focus:border-white/20"
                      />
                      <button
                        onClick={pickFortniteDir}
                        className="h-9 px-3 rounded-[6px] bg-[#24242b] hover:bg-[#2e2e37] text-[12.5px] font-medium text-[#f4f4f6] flex items-center gap-1.5 shrink-0"
                      >
                        <FolderOpen className="w-3.5 h-3.5 text-[#9b9ba8]" />
                        Gözat
                      </button>
                    </div>
                  </div>
                </div>
              </section>

              <section className="space-y-3">
                <h2 className="text-[13px] font-semibold text-[#9b9ba8]">
                  Uyumluluk & Depolama
                </h2>
                <div className="rounded-[8px] bg-[#16161b] border border-white/[0.07] divide-y divide-white/[0.06]">
                  <div
                    onClick={() =>
                      setForm({
                        ...form,
                        sync_egl_installed_dat: !form.sync_egl_installed_dat,
                      })
                    }
                    className="p-4 flex items-center justify-between gap-6 cursor-pointer hover:bg-white/[0.02] transition-colors"
                  >
                    <div>
                      <div className="text-[13px] font-medium text-[#f4f4f6]">
                        Epic Games Launcher ile senkronize et
                      </div>
                      <div className="text-[12px] text-[#7d7d8a] mt-0.5">
                        İndirilen ve güncellenen oyunları resmi Epic Games
                        Launcher'da (.item, .mancpn ve LauncherInstalled.dat)
                        doğrudan yüklü olarak gösterir.
                      </div>
                    </div>
                    <Switch
                      checked={form.sync_egl_installed_dat}
                      onToggle={() =>
                        setForm({
                          ...form,
                          sync_egl_installed_dat: !form.sync_egl_installed_dat,
                        })
                      }
                    />
                  </div>

                  <div className="p-4 flex items-center justify-between gap-6">
                    <div>
                      <div className="text-[13px] font-medium text-[#f4f4f6]">
                        Mevcut oyunları Epic Games Launcher'a kaydet
                      </div>
                      <div className="text-[12px] text-[#7d7d8a] mt-0.5">
                        Halihazırda kurulu tüm oyunları şimdi EGL manifest
                        klasörüne yazar (EGL açıksa bir kez kapatıp açın).
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={syncingEgl}
                      onClick={async () => {
                        setSyncingEgl(true);
                        try {
                          await onSyncEglNow();
                        } finally {
                          setSyncingEgl(false);
                        }
                      }}
                      className="h-8 px-3 rounded-[6px] bg-[#222229] hover:bg-[#2c2c35] disabled:opacity-40 text-[12px] font-medium text-[#e4e4ea] flex items-center gap-1.5 shrink-0 transition-colors"
                    >
                      <RefreshCw
                        className={`w-3.5 h-3.5 text-[#58a6ff] ${
                          syncingEgl ? "animate-spin" : ""
                        }`}
                      />
                      Şimdi Senkronize Et
                    </button>
                  </div>

                  <div className="p-4 flex items-center justify-between gap-6">
                    <div>
                      <div className="text-[13px] font-medium text-[#f4f4f6] flex items-center gap-2">
                        <span>Nexus Launcher Güncellemeleri</span>
                        <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-white/[0.07] text-[#a5aec0]">
                          v{appVersion}
                        </span>
                      </div>
                      <div className="text-[12px] text-[#7d7d8a] mt-0.5">
                        {appUpdate?.update_available && appUpdate.latest_version
                          ? `Yeni sürüm hazır: v${appUpdate.latest_version}`
                          : "Yeni sürüm veya ikon güncellemesi çıktığında otomatik bildirilir."}
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {appUpdate?.update_available && (
                        <button
                          type="button"
                          onClick={onOpenAppUpdate}
                          className="h-8 px-3 rounded-[6px] bg-[#f59e0b] hover:bg-[#fbbf24] text-[#111216] text-[12px] font-bold transition-colors"
                        >
                          Güncelle
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={checkingAppUpdate}
                        onClick={async () => {
                          setCheckingAppUpdate(true);
                          try {
                            await onCheckAppUpdate();
                          } finally {
                            setCheckingAppUpdate(false);
                          }
                        }}
                        className="h-8 px-3 rounded-[6px] bg-[#222229] hover:bg-[#2c2c35] disabled:opacity-40 text-[12px] font-medium text-[#e4e4ea] flex items-center gap-1.5 transition-colors"
                      >
                        <RefreshCw
                          className={`w-3.5 h-3.5 text-[#58a6ff] ${
                            checkingAppUpdate ? "animate-spin" : ""
                          }`}
                        />
                        Kontrol Et
                      </button>
                    </div>
                  </div>

                  <div className="p-4 flex items-center justify-between gap-6">
                    <div>
                      <div className="text-[13px] font-medium text-[#f4f4f6]">
                        Tamamlanan indirme geçmişi
                      </div>
                      <div className="text-[12px] text-[#7d7d8a] mt-0.5">
                        {completedDownloadsCount > 0
                          ? `İndirmeler sayfasında ${completedDownloadsCount} tamamlanmış kayıt bulunuyor.`
                          : "Kayıtlı tamamlanmış indirme geçmişi yok."}
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={completedDownloadsCount === 0}
                      onClick={onClearCompletedDownloads}
                      className="h-8 px-3 rounded-[6px] bg-[#222229] hover:bg-[#2c2c35] disabled:opacity-40 text-[12px] font-medium text-[#e4e4ea] flex items-center gap-1.5 shrink-0 transition-colors"
                    >
                      <Trash2 className="w-3.5 h-3.5 text-[#9b9ba8]" />
                      Temizle
                    </button>
                  </div>
                </div>
              </section>

              <section className="space-y-3">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2">
                    <h2 className="text-[13px] font-semibold text-[#9b9ba8]">
                      Harici Başlatıcılar (Ubisoft, EA, Rockstar)
                    </h2>
                    {tpOverview?.active_account_name && (
                      <span className="text-[11px] text-[#6d7180]">
                        · {tpOverview.active_account_name}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        void api.openExternalUrl(
                          "https://www.epicgames.com/account/connections"
                        )
                      }
                      className="h-7 px-2.5 rounded-[6px] bg-[#222229] hover:bg-[#2c2c35] text-[11.5px] font-medium text-[#d4d6e0] flex items-center gap-1.5 transition-colors cursor-pointer"
                    >
                      <Link2 className="w-3 h-3 text-[#7dd3fc]" />
                      Epic Bağlantıları
                    </button>
                    <button
                      type="button"
                      disabled={tpLoading}
                      onClick={() => void loadThirdPartyOverview()}
                      className="h-7 px-2.5 rounded-[6px] bg-[#222229] hover:bg-[#2c2c35] disabled:opacity-40 text-[11.5px] font-medium text-[#e4e4ea] flex items-center gap-1.5 transition-colors cursor-pointer"
                    >
                      <RefreshCw
                        className={`w-3 h-3 text-[#58a6ff] ${
                          tpLoading ? "animate-spin" : ""
                        }`}
                      />
                      Yenile
                    </button>
                  </div>
                </div>

                <div className="rounded-[8px] bg-[#16161b] border border-white/[0.07] divide-y divide-white/[0.06]">
                  {tpError && (
                    <div className="px-4 py-2.5 text-[12px] text-[#fca5a5] bg-[#ef4444]/10">
                      {tpError}
                    </div>
                  )}
                  {!tpOverview && tpLoading ? (
                    <div className="p-4 text-[12px] text-[#7d7d8a] flex items-center gap-2">
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      Başlatıcılar ve Epic hesap bağlantıları kontrol ediliyor...
                    </div>
                  ) : (
                    (tpOverview?.launchers ?? []).map((item) => {
                      const link = tpOverview?.partner_links.find(
                        (p) => p.provider === item.provider
                      );
                      const busy = tpBusyProvider === item.provider;
                      return (
                        <div
                          key={item.provider}
                          className="p-4 flex items-center justify-between gap-4"
                        >
                          <div className="min-w-0 space-y-1">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="text-[13px] font-medium text-[#f4f4f6]">
                                {item.display_name}
                              </span>
                              <span
                                className={`px-1.5 py-0.5 rounded text-[10.5px] font-medium border ${
                                  item.installed
                                    ? item.running
                                      ? "bg-[#22c55e]/15 border-[#22c55e]/35 text-[#86efac]"
                                      : "bg-white/[0.06] border-white/[0.1] text-[#c8cad6]"
                                    : "bg-[#f59e0b]/12 border-[#f59e0b]/35 text-[#fcd34d]"
                                }`}
                              >
                                {item.installed
                                  ? item.running
                                    ? "Kurulu · Çalışıyor"
                                    : "Kurulu"
                                  : "Kurulu değil"}
                              </span>
                              {tpOverview?.partner_links_checked && link && (
                                <span
                                  className={`px-1.5 py-0.5 rounded text-[10.5px] font-medium border ${
                                    link.linked
                                      ? "bg-[#0ea5e9]/15 border-[#0ea5e9]/35 text-[#7dd3fc]"
                                      : "bg-white/[0.04] border-white/[0.08] text-[#8a8a98]"
                                  }`}
                                >
                                  {link.linked
                                    ? link.external_display_name
                                      ? `Bağlı: ${link.external_display_name}`
                                      : "Epic'e bağlı"
                                    : "Bağlı değil"}
                                </span>
                              )}
                            </div>
                            <div
                              className="text-[11.5px] text-[#7d7d8a] truncate"
                              title={item.executable_path ?? item.download_url}
                            >
                              {item.executable_path ??
                                "Resmi başlatıcıyı kurup Epic hesabınızla eşleştirin."}
                            </div>
                          </div>

                          <div className="flex items-center gap-2 shrink-0">
                            {tpOverview?.partner_links_checked &&
                              link &&
                              !link.linked && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    void api.openExternalUrl(
                                      "https://www.epicgames.com/account/connections"
                                    )
                                  }
                                  className="h-8 px-2.5 rounded-[6px] bg-[#0078f2]/15 hover:bg-[#0078f2]/25 border border-[#0078f2]/35 text-[11.5px] font-medium text-[#7dd3fc] flex items-center gap-1.5 transition-colors cursor-pointer"
                                >
                                  <Link2 className="w-3.5 h-3.5" />
                                  Bağla
                                </button>
                              )}
                            {item.installed ? (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={async () => {
                                  setTpBusyProvider(item.provider);
                                  setTpError(null);
                                  try {
                                    await api.openThirdPartyLauncher(
                                      item.provider
                                    );
                                    window.setTimeout(
                                      () => void loadThirdPartyOverview(),
                                      1000
                                    );
                                  } catch (e) {
                                    setTpError(String(e));
                                  } finally {
                                    setTpBusyProvider(null);
                                  }
                                }}
                                className="h-8 px-3 rounded-[6px] bg-[#222229] hover:bg-[#2c2c35] disabled:opacity-40 text-[12px] font-medium text-[#e4e4ea] flex items-center gap-1.5 transition-colors cursor-pointer"
                              >
                                {busy ? (
                                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                ) : (
                                  <ExternalLink className="w-3.5 h-3.5 text-[#58a6ff]" />
                                )}
                                Aç
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={() =>
                                  void api.openExternalUrl(item.download_url)
                                }
                                className="h-8 px-3 rounded-[6px] bg-[#f4f4f6] hover:bg-white text-[12px] font-semibold text-[#0b0c10] flex items-center gap-1.5 transition-colors cursor-pointer"
                              >
                                <Download className="w-3.5 h-3.5" />
                                İndir
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </section>
            </>
          )}

          {category === "discord" && (
            <>
              {/* Live Discord Activity Card Preview */}
              <section className="space-y-3">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5">
                    <h2 className="text-[13px] font-semibold text-[#9b9ba8]">
                      Canlı Discord Önizlemesi
                    </h2>
                    <span
                      className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-medium border ${
                        !rpcForm.enabled
                          ? "bg-white/[0.04] text-[#8a8a98] border-white/[0.08]"
                          : rpcStatus?.connected
                          ? "bg-[#23a55a]/15 text-[#4ade80] border-[#23a55a]/30"
                          : "bg-[#f0a500]/15 text-[#fbbf24] border-[#f0a500]/30"
                      }`}
                    >
                      <span
                        className={`w-1.5 h-1.5 rounded-full ${
                          !rpcForm.enabled
                            ? "bg-[#7d7d8a]"
                            : rpcStatus?.connected
                            ? "bg-[#4ade80]"
                            : "bg-[#fbbf24]"
                        }`}
                      />
                      {!rpcForm.enabled
                        ? "Kapalı"
                        : rpcStatus?.connected
                        ? "Discord Bağlı"
                        : "Discord Bekleniyor"}
                    </span>
                  </div>

                  <button
                    type="button"
                    disabled={refreshingRpc}
                    onClick={handleRefreshRpcStats}
                    className="h-8 px-3 rounded-[6px] bg-[#222229] hover:bg-[#2c2c35] disabled:opacity-45 text-[12px] font-medium text-[#e4e4ea] flex items-center gap-1.5 transition-colors"
                  >
                    <RefreshCw
                      className={`w-3.5 h-3.5 text-[#58a6ff] ${
                        refreshingRpc ? "animate-spin" : ""
                      }`}
                    />
                    Fortnite Verilerini Yenile
                  </button>
                </div>

                <div className="rounded-[10px] bg-[#111214] border border-white/[0.08] p-4 space-y-3">
                  <div className="text-[11px] font-bold uppercase tracking-wider text-[#b5bac1]">
                    Oynuyor
                  </div>

                  {!rpcForm.enabled ? (
                    <div className="text-[12.5px] text-[#7d7d8a] py-2">
                      Discord Rich Presence şu an kapalı. Açtığında profilinde
                      buradaki gibi görünür.
                    </div>
                  ) : (
                    <div className="flex items-start gap-3.5">
                      <div className="relative w-[64px] h-[64px] shrink-0">
                        <img
                          src={livePreview.largeImage}
                          alt="Nexus Launcher"
                          className="w-[64px] h-[64px] rounded-[10px] object-cover bg-[#1e1f22] border border-white/[0.08]"
                        />
                        {livePreview.smallImage && (
                          <img
                            src={livePreview.smallImage}
                            alt="Skin"
                            className="w-[22px] h-[22px] rounded-full object-cover absolute -bottom-1 -right-1 ring-2 ring-[#111214] bg-[#1e1f22]"
                          />
                        )}
                      </div>

                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="text-[14px] font-bold text-white leading-tight">
                          Nexus Launcher
                        </div>
                        {livePreview.details && (
                          <div className="text-[12.5px] text-[#dbdee1] truncate">
                            {livePreview.details}
                          </div>
                        )}
                        {livePreview.state && (
                          <div className="text-[12px] text-[#b5bac1] truncate">
                            {livePreview.state}
                          </div>
                        )}
                        {rpcForm.show_elapsed_time && (
                          <div className="text-[11.5px] text-[#23a55a] font-mono pt-0.5 flex items-center gap-1">
                            <Gamepad2 className="w-3.5 h-3.5" />
                            <span>00:42</span>
                          </div>
                        )}
                        {livePreview.buttonLabel && (
                          <div className="pt-2">
                            <span className="inline-flex items-center justify-center h-7 px-4 rounded-[4px] bg-[#4e5058]/60 text-[12px] font-medium text-[#f2f3f5]">
                              {livePreview.buttonLabel}
                            </span>
                          </div>
                        )}
                      </div>
                    </div>
                  )}

                  {rpcStatus?.snapshot && (
                    <div className="pt-2.5 border-t border-white/[0.06] flex flex-wrap items-center gap-x-4 gap-y-1 text-[11.5px] text-[#8a8a98]">
                      <span>
                        Aktif Hesap:{" "}
                        <strong className="text-[#e4e4ea]">
                          {rpcStatus.snapshot.display_name}
                        </strong>
                      </span>
                      <span>
                        Seviye:{" "}
                        <strong className="text-[#e4e4ea]">
                          {rpcStatus.snapshot.season_level}
                        </strong>
                      </span>
                      <span>
                        Taçlı Zafer:{" "}
                        <strong className="text-[#e4e4ea]">
                          {rpcStatus.snapshot.crown_wins}
                        </strong>
                      </span>
                      <span>
                        Rank:{" "}
                        <strong className="text-[#e4e4ea]">
                          {rpcStatus.snapshot.ranked_tracks.length > 0
                            ? formatRankBadgeClient(
                                rpcStatus.snapshot.ranked_tracks[0]
                              )
                            : "Bu sezon derecesiz"}
                        </strong>
                      </span>
                    </div>
                  )}
                </div>
              </section>

              {/* General RPC Switches */}
              <section className="space-y-3">
                <h2 className="text-[13px] font-semibold text-[#9b9ba8]">
                  Genel Durum &amp; Görünürlük
                </h2>
                <div className="rounded-[8px] bg-[#16161b] border border-white/[0.07] divide-y divide-white/[0.06]">
                  <div
                    onClick={() => patchRpc({ enabled: !rpcForm.enabled })}
                    className="p-4 flex items-center justify-between gap-6 cursor-pointer hover:bg-white/[0.02] transition-colors"
                  >
                    <div>
                      <div className="text-[13px] font-medium text-[#f4f4f6]">
                        Discord Rich Presence aktif
                      </div>
                      <div className="text-[12px] text-[#7d7d8a] mt-0.5">
                        Kapattığında Discord profilindeki Nexus Launcher durumu
                        anında temizlenir.
                      </div>
                    </div>
                    <Switch
                      checked={rpcForm.enabled}
                      onToggle={() => patchRpc({ enabled: !rpcForm.enabled })}
                    />
                  </div>

                  <div
                    onClick={() =>
                      patchRpc({ show_when_in_tray: !rpcForm.show_when_in_tray })
                    }
                    className="p-4 flex items-center justify-between gap-6 cursor-pointer hover:bg-white/[0.02] transition-colors"
                  >
                    <div>
                      <div className="text-[13px] font-medium text-[#f4f4f6]">
                        Simge durumundayken de göster
                      </div>
                      <div className="text-[12px] text-[#7d7d8a] mt-0.5">
                        Kapalıysa pencere Sistem Tepsisindeyken (ve oyun açık
                        değilken) Discord durumunda hiçbir şey görünmez.
                      </div>
                    </div>
                    <Switch
                      checked={rpcForm.show_when_in_tray}
                      onToggle={() =>
                        patchRpc({
                          show_when_in_tray: !rpcForm.show_when_in_tray,
                        })
                      }
                    />
                  </div>

                  <div
                    onClick={() =>
                      patchRpc({ show_playing_game: !rpcForm.show_playing_game })
                    }
                    className="p-4 flex items-center justify-between gap-6 cursor-pointer hover:bg-white/[0.02] transition-colors"
                  >
                    <div>
                      <div className="text-[13px] font-medium text-[#f4f4f6]">
                        Oynanan oyunu göster
                      </div>
                      <div className="text-[12px] text-[#7d7d8a] mt-0.5">
                        Nexus Launcher üzerinden bir oyun açtığında oyunun adını
                        ve kapak görselini gösterir.
                      </div>
                    </div>
                    <Switch
                      checked={rpcForm.show_playing_game}
                      onToggle={() =>
                        patchRpc({
                          show_playing_game: !rpcForm.show_playing_game,
                        })
                      }
                    />
                  </div>

                  <div
                    onClick={() =>
                      patchRpc({ show_downloads: !rpcForm.show_downloads })
                    }
                    className="p-4 flex items-center justify-between gap-6 cursor-pointer hover:bg-white/[0.02] transition-colors"
                  >
                    <div>
                      <div className="text-[13px] font-medium text-[#f4f4f6]">
                        Aktif indirmeleri göster
                      </div>
                      <div className="text-[12px] text-[#7d7d8a] mt-0.5">
                        Oyun indirirken veya güncellerken canlı yüzde ve MB/s
                        hızını gösterir.
                      </div>
                    </div>
                    <Switch
                      checked={rpcForm.show_downloads}
                      onToggle={() =>
                        patchRpc({ show_downloads: !rpcForm.show_downloads })
                      }
                    />
                  </div>

                  <div
                    onClick={() =>
                      patchRpc({ show_elapsed_time: !rpcForm.show_elapsed_time })
                    }
                    className="p-4 flex items-center justify-between gap-6 cursor-pointer hover:bg-white/[0.02] transition-colors"
                  >
                    <div>
                      <div className="text-[13px] font-medium text-[#f4f4f6]">
                        Geçen süre sayacını göster
                      </div>
                      <div className="text-[12px] text-[#7d7d8a] mt-0.5">
                        Discord kartının altında geçen süreyi (örn. 00:42)
                        gösterir.
                      </div>
                    </div>
                    <Switch
                      checked={rpcForm.show_elapsed_time}
                      onToggle={() =>
                        patchRpc({
                          show_elapsed_time: !rpcForm.show_elapsed_time,
                        })
                      }
                    />
                  </div>
                </div>
              </section>

              {/* Fortnite Live Flex Stats */}
              <section className="space-y-3">
                <h2 className="text-[13px] font-semibold text-[#9b9ba8]">
                  Fortnite Profil Bilgileri
                </h2>
                <div className="rounded-[8px] bg-[#16161b] border border-white/[0.07] divide-y divide-white/[0.06]">
                  <div
                    onClick={() =>
                      patchRpc({ show_fn_level: !rpcForm.show_fn_level })
                    }
                    className="p-4 flex items-center justify-between gap-6 cursor-pointer hover:bg-white/[0.02] transition-colors"
                  >
                    <div>
                      <div className="text-[13px] font-medium text-[#f4f4f6]">
                        Sezon seviyesi (Level)
                      </div>
                      <div className="text-[12px] text-[#7d7d8a] mt-0.5">
                        Aktif Fortnite hesabının güncel sezon seviyesini gösterir
                        (örn. Seviye 142).
                      </div>
                    </div>
                    <Switch
                      checked={rpcForm.show_fn_level}
                      onToggle={() =>
                        patchRpc({ show_fn_level: !rpcForm.show_fn_level })
                      }
                    />
                  </div>

                  <div className="p-4 space-y-3">
                    <div
                      onClick={() =>
                        patchRpc({ show_fn_rank: !rpcForm.show_fn_rank })
                      }
                      className="flex items-center justify-between gap-6 cursor-pointer"
                    >
                      <div>
                        <div className="text-[13px] font-medium text-[#f4f4f6]">
                          Dereceli Rank (Ranked)
                        </div>
                        <div className="text-[12px] text-[#7d7d8a] mt-0.5">
                          Aktif sezon dereceli ligini ve yüzdesini gösterir (örn.
                          Elmas III %64 / Unreal #3412).
                        </div>
                      </div>
                      <Switch
                        checked={rpcForm.show_fn_rank}
                        onToggle={() =>
                          patchRpc({ show_fn_rank: !rpcForm.show_fn_rank })
                        }
                      />
                    </div>

                    {rpcForm.show_fn_rank && (
                      <div className="pt-1 flex items-center justify-between gap-4">
                        <span className="text-[12px] text-[#9b9ba8]">
                          Gösterilecek Dereceli Modu
                        </span>
                        <select
                          value={rpcForm.rank_mode}
                          onChange={(e) =>
                            patchRpc({ rank_mode: e.target.value })
                          }
                          className="h-8 px-2.5 rounded-[6px] bg-[#101014] border border-white/[0.1] text-[12px] text-[#f4f4f6] focus:outline-none focus:border-[#0078f2]"
                        >
                          {RANK_MODE_OPTIONS.map((opt) => (
                            <option key={opt.id} value={opt.id}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}
                  </div>

                  <div
                    onClick={() =>
                      patchRpc({ show_crown_wins: !rpcForm.show_crown_wins })
                    }
                    className="p-4 flex items-center justify-between gap-6 cursor-pointer hover:bg-white/[0.02] transition-colors"
                  >
                    <div>
                      <div className="text-[13px] font-medium text-[#f4f4f6]">
                        Taçlı Zafer (Crown Wins)
                      </div>
                      <div className="text-[12px] text-[#7d7d8a] mt-0.5">
                        Hesaptaki taçlı galibiyet sayısını gösterir (örn. 👑 18
                        Taç).
                      </div>
                    </div>
                    <Switch
                      checked={rpcForm.show_crown_wins}
                      onToggle={() =>
                        patchRpc({ show_crown_wins: !rpcForm.show_crown_wins })
                      }
                    />
                  </div>

                  <div
                    onClick={() =>
                      patchRpc({ show_account_name: !rpcForm.show_account_name })
                    }
                    className="p-4 flex items-center justify-between gap-6 cursor-pointer hover:bg-white/[0.02] transition-colors"
                  >
                    <div>
                      <div className="text-[13px] font-medium text-[#f4f4f6]">
                        Epic hesap adını göster
                      </div>
                      <div className="text-[12px] text-[#7d7d8a] mt-0.5">
                        Aktif Epic hesabının kullanıcı adını kartın üst satırında
                        gösterir.
                      </div>
                    </div>
                    <Switch
                      checked={rpcForm.show_account_name}
                      onToggle={() =>
                        patchRpc({
                          show_account_name: !rpcForm.show_account_name,
                        })
                      }
                    />
                  </div>

                  <div
                    onClick={() => patchRpc({ show_vbucks: !rpcForm.show_vbucks })}
                    className="p-4 flex items-center justify-between gap-6 cursor-pointer hover:bg-white/[0.02] transition-colors"
                  >
                    <div>
                      <div className="text-[13px] font-medium text-[#f4f4f6]">
                        V-Papel bakiyesini göster
                      </div>
                      <div className="text-[12px] text-[#7d7d8a] mt-0.5">
                        Varsayılan olarak gizlidir; dilersen aktif hesabın
                        V-Papel miktarını gösterebilirsin.
                      </div>
                    </div>
                    <Switch
                      checked={rpcForm.show_vbucks}
                      onToggle={() =>
                        patchRpc({ show_vbucks: !rpcForm.show_vbucks })
                      }
                    />
                  </div>
                </div>
              </section>

              {/* Visual Style, Custom Status & Optional Button */}
              <section className="space-y-3">
                <h2 className="text-[13px] font-semibold text-[#9b9ba8]">
                  Görsel, Özel Durum &amp; Buton
                </h2>
                <div className="rounded-[8px] bg-[#16161b] border border-white/[0.07] divide-y divide-white/[0.06]">
                  <div className="p-4 flex items-center justify-between gap-6">
                    <div>
                      <div className="text-[13px] font-medium text-[#f4f4f6]">
                        Discord durum dili
                      </div>
                      <div className="text-[12px] text-[#7d7d8a] mt-0.5">
                        Discord profilinde görünen metinleri Türkçe (Seviye,
                        Elmas, Taç) veya İngilizce (Level, Diamond, Crowns) yap.
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {[
                        { id: "tr", label: "Türkçe" },
                        { id: "en", label: "English" },
                      ].map((lang) => {
                        const active =
                          (rpcForm.language ?? "tr").toLowerCase() === lang.id;
                        return (
                          <button
                            key={lang.id}
                            type="button"
                            onClick={() => patchRpc({ language: lang.id })}
                            className={`h-8 px-3 rounded-[6px] text-[12px] font-semibold border transition-colors ${
                              active
                                ? "bg-[#0078f2] border-[#0078f2] text-white"
                                : "bg-[#101014] border-white/[0.08] text-[#9b9ba8] hover:text-white hover:border-white/[0.18]"
                            }`}
                          >
                            {lang.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="p-4 space-y-2.5">
                    <div className="text-[13px] font-medium text-[#f4f4f6]">
                      Kart Görseli Stili
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      {IMAGE_MODE_OPTIONS.map((opt) => {
                        const active = rpcForm.image_mode === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => patchRpc({ image_mode: opt.id })}
                            className={`p-2.5 rounded-[7px] text-left border transition-colors ${
                              active
                                ? "bg-[#0078f2]/15 border-[#0078f2] text-white"
                                : "bg-[#101014] border-white/[0.07] text-[#b4b4c2] hover:border-white/[0.18]"
                            }`}
                          >
                            <div className="text-[12px] font-semibold">
                              {opt.label}
                            </div>
                            <div className="text-[11px] text-[#7d7d8a] mt-0.5 leading-snug">
                              {opt.desc}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div
                    onClick={() =>
                      patchRpc({ show_skin_badge: !rpcForm.show_skin_badge })
                    }
                    className="p-4 flex items-center justify-between gap-6 cursor-pointer hover:bg-white/[0.02] transition-colors"
                  >
                    <div>
                      <div className="text-[13px] font-medium text-[#f4f4f6]">
                        Köşede takılı skin rozeti
                      </div>
                      <div className="text-[12px] text-[#7d7d8a] mt-0.5">
                        Durum görselinin (Nexus logosu veya oyun kapağı) sağ alt
                        köşesinde aktif Fortnite hesabının takılı skinini
                        yuvarlak rozet olarak gösterir.
                      </div>
                    </div>
                    <Switch
                      checked={rpcForm.show_skin_badge}
                      onToggle={() =>
                        patchRpc({ show_skin_badge: !rpcForm.show_skin_badge })
                      }
                    />
                  </div>

                  <div className="p-4 space-y-2">
                    <label className="text-[13px] font-medium text-[#f4f4f6]">
                      Özel durum yazısı (opsiyonel)
                    </label>
                    <input
                      type="text"
                      maxLength={100}
                      value={rpcForm.custom_status}
                      onChange={(e) =>
                        patchRpc({ custom_status: e.target.value })
                      }
                      placeholder="Örn: Nexus Land • SAC: ufukhan (boş bırakırsan otomatik)"
                      className="w-full h-9 px-3 rounded-[6px] bg-[#101014] border border-white/[0.08] text-[12.5px] text-[#e4e4ea] placeholder:text-[#555562] focus:outline-none focus:border-white/20"
                    />
                  </div>

                  <div className="p-4 space-y-2.5">
                    <div>
                      <div className="text-[13px] font-medium text-[#f4f4f6]">
                        Özel profil butonu (opsiyonel)
                      </div>
                      <div className="text-[12px] text-[#7d7d8a] mt-0.5">
                        İkisini de doldurursan Discord kartının altında tıklanabilir
                        buton çıkar (örn. Discord sunucun veya YouTube kanalın).
                      </div>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <input
                        type="text"
                        maxLength={32}
                        value={rpcForm.button_label}
                        onChange={(e) =>
                          patchRpc({ button_label: e.target.value })
                        }
                        placeholder="Buton yazısı (örn: Nexus Land Discord)"
                        className="h-9 px-3 rounded-[6px] bg-[#101014] border border-white/[0.08] text-[12.5px] text-[#e4e4ea] placeholder:text-[#555562] focus:outline-none focus:border-white/20"
                      />
                      <input
                        type="url"
                        maxLength={256}
                        value={rpcForm.button_url}
                        onChange={(e) =>
                          patchRpc({ button_url: e.target.value })
                        }
                        placeholder="https://discord.gg/..."
                        className="h-9 px-3 rounded-[6px] bg-[#101014] border border-white/[0.08] text-[12.5px] font-mono text-[#e4e4ea] placeholder:text-[#555562] focus:outline-none focus:border-white/20"
                      />
                    </div>
                  </div>
                </div>
              </section>
            </>
          )}

          {category === "downloads" && (
            <section className="space-y-3">
              <h2 className="text-[13px] font-semibold text-[#9b9ba8]">
                İndirme Motoru, Otomatik Güncelleme & Bant Genişliği
              </h2>
              <div className="rounded-[8px] bg-[#16161b] border border-white/[0.07] divide-y divide-white/[0.06]">
                <div
                  onClick={() =>
                    setForm({
                      ...form,
                      auto_update_all_games: !(form.auto_update_all_games ?? true),
                    })
                  }
                  className="p-4 flex items-center justify-between gap-6 cursor-pointer hover:bg-white/[0.02] transition-colors"
                >
                  <div>
                    <div className="text-[13px] font-medium text-[#f4f4f6]">
                      Tüm kurulu oyunları otomatik güncelle
                    </div>
                    <div className="text-[12px] text-[#7d7d8a] mt-0.5">
                      Launcher açıkken her 90 saniyede bir Fortnite, GTA V ve tüm
                      kurulu oyunları (bağlı tüm hesaplar üzerinden) kontrol eder;
                      güncelleme çıktığında kapatıp açmadan delta indirmeyi
                      otomatik başlatır ve Epic Games Launcher kayıtlarını
                      güncel tutar.
                    </div>
                  </div>
                  <Switch
                    checked={form.auto_update_all_games ?? true}
                    onToggle={() =>
                      setForm({
                        ...form,
                        auto_update_all_games: !(form.auto_update_all_games ?? true),
                      })
                    }
                  />
                </div>

                <div className="p-4 flex items-center justify-between gap-6">
                  <div>
                    <div className="text-[13px] font-medium text-[#f4f4f6]">
                      Paralel indirme bağlantısı
                    </div>
                    <div className="text-[12px] text-[#7d7d8a] mt-0.5">
                      Aynı anda CDN sunucularından indirilecek maksimum parça
                      sayısı (önerilen: 10–14).
                    </div>
                  </div>
                  <div className="flex items-center gap-3 w-44 shrink-0">
                    <input
                      type="range"
                      min={4}
                      max={24}
                      value={form.max_download_workers}
                      onChange={(e) =>
                        setForm({
                          ...form,
                          max_download_workers: Number(e.target.value),
                        })
                      }
                      className="flex-1 accent-[#0078f2]"
                    />
                    <span className="text-[12.5px] font-mono tabular-nums text-[#f4f4f6] w-6 text-right">
                      {form.max_download_workers}
                    </span>
                  </div>
                </div>

                <div className="p-4 flex items-center justify-between gap-6">
                  <div>
                    <div className="text-[13px] font-medium text-[#f4f4f6]">
                      Hız limiti (MB/s)
                    </div>
                    <div className="text-[12px] text-[#7d7d8a] mt-0.5">
                      Sınırsız indirme için 0 bırakın.
                    </div>
                  </div>
                  <input
                    type="number"
                    min={0}
                    max={1000}
                    value={form.speed_limit_mbps}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        speed_limit_mbps: Math.max(
                          0,
                          Number(e.target.value) || 0
                        ),
                      })
                    }
                    className="w-28 h-8 px-3 rounded-[6px] bg-[#101014] border border-white/[0.08] text-[12.5px] font-mono tabular-nums text-[#f4f4f6] focus:outline-none focus:border-white/20"
                  />
                </div>
              </div>
            </section>
          )}

          {category === "fortnite" && (
            <>
              <section className="space-y-3">
                <h2 className="text-[13px] font-semibold text-[#9b9ba8]">
                  Otomatik Güncelleme
                </h2>
                <div className="rounded-[8px] bg-[#16161b] border border-white/[0.07]">
                  <div
                    onClick={() =>
                      setForm({
                        ...form,
                        auto_update_fortnite: !form.auto_update_fortnite,
                      })
                    }
                    className="p-4 flex items-center justify-between gap-6 cursor-pointer hover:bg-white/[0.02] transition-colors"
                  >
                    <div>
                      <div className="text-[13px] font-medium text-[#f4f4f6]">
                        Fortnite otomatik güncelleme
                      </div>
                      <div className="text-[12px] text-[#7d7d8a] mt-0.5">
                        {(form.auto_update_all_games ?? true)
                          ? "İndirmeler altındaki \"Tüm kurulu oyunları otomatik güncelle\" açık olduğu için Fortnite dahil tüm oyunlar otomatik güncellenir; onu kapatırsan sadece Fortnite için bu ayar geçerli olur."
                          : "Launcher açıkken her 90 saniyede bir yeni Fortnite sürümlerini kontrol eder; güncelleme yayınlandığında kapatıp açmadan delta indirmeyi otomatik başlatır."}
                      </div>
                    </div>
                    <Switch
                      checked={form.auto_update_fortnite}
                      onToggle={() =>
                        setForm({
                          ...form,
                          auto_update_fortnite: !form.auto_update_fortnite,
                        })
                      }
                    />
                  </div>
                  <div
                    onClick={() =>
                      setForm({
                        ...form,
                        enable_eglv2_install_api: !(form.enable_eglv2_install_api ?? false),
                      })
                    }
                    className="p-4 border-t border-white/[0.06] flex items-center justify-between gap-6 cursor-pointer hover:bg-white/[0.02] transition-colors"
                  >
                    <div>
                      <div className="text-[13px] font-medium text-[#f4f4f6]">
                        Oyun içi içerik indirme köprüsü (EGLv2)
                      </div>
                      <div className="text-[12px] text-[#7d7d8a] mt-0.5">
                        Kapalıyken Fortnite tüm paketleri doğrudan diskten güvenli bağlar (önerilen). Sadece oyun içinden LEGO/STW indirirken açın; bileşenleri zaten Bileşenler menüsünden indirebilirsiniz.
                      </div>
                    </div>
                    <Switch
                      checked={form.enable_eglv2_install_api ?? false}
                      onToggle={() =>
                        setForm({
                          ...form,
                          enable_eglv2_install_api: !(form.enable_eglv2_install_api ?? false),
                        })
                      }
                    />
                  </div>
                </div>
              </section>

              <section className="space-y-3">
                <h2 className="text-[13px] font-semibold text-[#9b9ba8]">
                  Başlatma Parametreleri
                </h2>
                <div className="rounded-[8px] bg-[#16161b] border border-white/[0.07] p-4 space-y-3">
                  <input
                    type="text"
                    value={form.default_fortnite_args}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        default_fortnite_args: e.target.value,
                      })
                    }
                    placeholder="-nosplash -USEALLAVAILABLECORES"
                    className="w-full h-9 px-3 rounded-[6px] bg-[#101014] border border-white/[0.08] text-[12.5px] font-mono text-[#e4e4ea] placeholder:text-[#555562] focus:outline-none focus:border-white/20"
                  />
                  <div className="flex flex-wrap gap-1.5">
                    {FORTNITE_PRESET_ARGS.map((flag) => {
                      const active = form.default_fortnite_args
                        .split(/\s+/)
                        .includes(flag);
                      return (
                        <button
                          key={flag}
                          type="button"
                          onClick={() => togglePresetFlag(flag)}
                          className={`h-7 px-2.5 rounded-[5px] text-[12px] font-mono border transition-colors ${
                            active
                              ? "bg-[#0078f2]/20 text-[#58a6ff] border-[#0078f2]/40"
                              : "bg-[#1e1e24] text-[#9b9ba8] border-white/[0.07] hover:text-white"
                          }`}
                        >
                          {flag}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </section>
            </>
          )}

          {category === "console" && (
            <>
              {/* Memory Optimizer Card */}
              <section className="space-y-3">
                <h2 className="text-[13px] font-semibold text-[#9b9ba8]">
                  Bellek (RAM) Durumu & Optimizasyon
                </h2>
                <div className="rounded-[8px] bg-[#16161b] border border-white/[0.07] p-4 flex flex-wrap items-center justify-between gap-4">
                  <div className="flex items-start gap-3">
                    <div className="w-9 h-9 rounded-[7px] bg-[#0078f2]/15 border border-[#0078f2]/30 flex items-center justify-center shrink-0">
                      <Cpu className="w-4 h-4 text-[#58a6ff]" />
                    </div>
                    <div>
                      <div className="text-[13px] font-medium text-[#f4f4f6]">
                        Arka Plan RAM Kullanımı:{" "}
                        <span className="text-[#58a6ff] font-semibold tabular-nums">
                          {memoryStats
                            ? formatMb(memoryStats.rust_working_set_bytes)
                            : "Ölçülüyor..."}
                        </span>
                      </div>
                      <div className="text-[12px] text-[#7d7d8a] mt-0.5">
                        Görsel RAM önbelleği:{" "}
                        <span className="text-[#c8c8d4] tabular-nums">
                          {memoryStats
                            ? `${formatMb(memoryStats.shop_ram_cache_bytes)} (${memoryStats.shop_ram_cache_count} görsel)`
                            : "—"}
                        </span>
                        {" · "}Simge durumuna küçültülünce WebView2 otomatik uyku moduna alınır.
                      </div>
                      {memFreedNote && (
                        <div className="text-[11.5px] text-[#2ecc71] mt-1 font-medium">
                          {memFreedNote}
                        </div>
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={handleOptimizeMemory}
                    disabled={optimizingMem}
                    className="h-8 px-3 rounded-[6px] bg-[#222229] hover:bg-[#2c2c35] border border-white/[0.09] text-[12px] font-medium text-[#e4e4ea] flex items-center gap-1.5 transition-colors disabled:opacity-50"
                  >
                    <RefreshCw
                      className={`w-3.5 h-3.5 ${optimizingMem ? "animate-spin" : ""}`}
                    />
                    Belleği Temizle
                  </button>
                </div>
              </section>

              {/* 3D Cosmetic Viewer Module Management Card */}
              <section className="space-y-3">
                <h2 className="text-[13px] font-semibold text-[#9b9ba8]">
                  3D Karakter Önizleme Modülü
                </h2>
                <div className="rounded-[8px] bg-[#16161b] border border-white/[0.07] p-4 flex flex-wrap items-center justify-between gap-4">
                  <div className="flex items-start gap-3">
                    <div className="w-9 h-9 rounded-[7px] bg-white/[0.06] border border-white/[0.09] flex items-center justify-center shrink-0 text-[#e4e4ea]">
                      <Box className="w-4 h-4" />
                    </div>
                    <div>
                      <div className="text-[13px] font-medium text-[#f4f4f6] flex items-center gap-2 flex-wrap">
                        <span>
                          {viewer3DStatus?.installed
                            ? `Modül Yüklü${
                                viewer3DStatus.installed_version
                                  ? ` · v${viewer3DStatus.installed_version}`
                                  : ""
                              }`
                            : "Modül Yüklü Değil"}
                        </span>
                        {viewer3DStatus?.installed && (
                          <span
                            className={`px-1.5 py-0.5 rounded text-[10.5px] font-medium ${
                              viewer3DStatus.running
                                ? "bg-[#22c55e]/15 text-[#4ade80]"
                                : "bg-white/[0.06] text-[#9b9ba8]"
                            }`}
                          >
                            {viewer3DStatus.running
                              ? "Motor Aktif"
                              : "Beklemede · 0 MB RAM"}
                          </span>
                        )}
                        {viewer3DStatus?.installed &&
                          viewer3DStatus.update_available &&
                          viewer3DStatus.remote_version && (
                            <span className="px-1.5 py-0.5 rounded text-[10.5px] font-semibold bg-emerald-500/15 border border-emerald-500/30 text-emerald-300">
                              Güncelleme: v{viewer3DStatus.remote_version}
                            </span>
                          )}
                      </div>
                      <div className="text-[12px] text-[#7d7d8a] mt-0.5">
                        {viewer3DStatus?.installed ? (
                          <>
                            Modül:{" "}
                            <span className="text-[#c8c8d4] tabular-nums">
                              {formatMb(viewer3DStatus.module_bytes)}
                            </span>
                            {" · "}3D Önbellek:{" "}
                            <span className="text-[#c8c8d4] tabular-nums">
                              {formatMb(viewer3DStatus.cache_bytes)}
                            </span>
                            {" · "}3D ekranı kapanınca anında durdurulur (0 MB RAM).
                          </>
                        ) : (
                          "Mağaza ve Dolap sekmelerinde karakterleri 360° incelemek ve tarzlarını görmek için isteğe bağlı modül."
                        )}
                      </div>
                      {viewer3DNote && (
                        <div className="text-[11.5px] text-[#4ade80] mt-1 font-medium">
                          {viewer3DNote}
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {viewer3DStatus?.running && (
                      <button
                        type="button"
                        disabled={viewer3DBusy !== null}
                        onClick={async () => {
                          setViewer3DBusy("stop");
                          setViewer3DNote(null);
                          try {
                            await api.stopViewer3DSidecar();
                            setViewer3DStatus(await api.getViewer3DStatus());
                            setViewer3DNote("3D motoru durduruldu.");
                          } finally {
                            setViewer3DBusy(null);
                          }
                        }}
                        className="h-8 px-3 rounded-[6px] bg-[#222229] hover:bg-[#2c2c35] border border-white/[0.09] text-[12px] font-medium text-[#e4e4ea] inline-flex items-center gap-1.5 transition-colors disabled:opacity-50"
                      >
                        <Power className="w-3.5 h-3.5" />
                        Durdur
                      </button>
                    )}

                    {viewer3DStatus?.installed ? (
                      <>
                        {viewer3DStatus.update_available && (
                          <button
                            type="button"
                            disabled={viewer3DBusy !== null}
                            onClick={async () => {
                              setViewer3DBusy("install");
                              setViewer3DNote(null);
                              try {
                                const st = await api.installViewer3DModule();
                                setViewer3DStatus(st);
                                setViewer3DNote(
                                  `3D Önizleme Modülü v${st.installed_version ?? ""} sürümüne güncellendi.`
                                );
                              } catch (err) {
                                setViewer3DNote(
                                  err instanceof Error ? err.message : String(err)
                                );
                              } finally {
                                setViewer3DBusy(null);
                              }
                            }}
                            className="h-8 px-3 rounded-[6px] bg-[#f4f4f6] hover:bg-white text-[12px] font-semibold text-[#0b0c10] inline-flex items-center gap-1.5 transition-colors disabled:opacity-50 cursor-pointer"
                          >
                            {viewer3DBusy === "install" ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <Download className="w-3.5 h-3.5" />
                            )}
                            Güncelle{viewer3DStatus.remote_version ? ` (v${viewer3DStatus.remote_version})` : ""}
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={
                            viewer3DBusy !== null ||
                            (viewer3DStatus.cache_bytes ?? 0) === 0
                          }
                          onClick={async () => {
                            setViewer3DBusy("cache");
                            setViewer3DNote(null);
                            try {
                              const freed = await api.clearViewer3DCache();
                              setViewer3DStatus(await api.getViewer3DStatus());
                              setViewer3DNote(
                                `${formatMb(freed)} 3D önbellek temizlendi.`
                              );
                            } finally {
                              setViewer3DBusy(null);
                            }
                          }}
                          className="h-8 px-3 rounded-[6px] bg-[#222229] hover:bg-[#2c2c35] border border-white/[0.09] text-[12px] font-medium text-[#e4e4ea] inline-flex items-center gap-1.5 transition-colors disabled:opacity-50"
                        >
                          {viewer3DBusy === "cache" ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Trash2 className="w-3.5 h-3.5" />
                          )}
                          Önbelleği Temizle
                        </button>
                        <button
                          type="button"
                          disabled={viewer3DBusy !== null}
                          onClick={async () => {
                            setViewer3DBusy("uninstall");
                            setViewer3DNote(null);
                            try {
                              const freed = await api.uninstallViewer3DModule();
                              setViewer3DStatus(await api.getViewer3DStatus());
                              setViewer3DNote(
                                `Modül kaldırıldı (${formatMb(freed)} yer açıldı).`
                              );
                            } finally {
                              setViewer3DBusy(null);
                            }
                          }}
                          className="h-8 px-3 rounded-[6px] bg-[#ef4444]/12 hover:bg-[#ef4444]/20 border border-[#ef4444]/25 text-[12px] font-medium text-[#fca5a5] inline-flex items-center gap-1.5 transition-colors disabled:opacity-50"
                        >
                          Kaldır
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        disabled={viewer3DBusy !== null}
                        onClick={async () => {
                          setViewer3DBusy("install");
                          setViewer3DNote(null);
                          try {
                            const st = await api.installViewer3DModule();
                            setViewer3DStatus(st);
                            setViewer3DNote("3D Önizleme Modülü kuruldu.");
                          } catch (err) {
                            setViewer3DNote(
                              err instanceof Error ? err.message : String(err)
                            );
                          } finally {
                            setViewer3DBusy(null);
                          }
                        }}
                        className="h-8 px-3 rounded-[6px] bg-[#f4f4f6] hover:bg-white text-[12px] font-semibold text-[#0b0c10] inline-flex items-center gap-1.5 transition-colors disabled:opacity-50"
                      >
                        {viewer3DBusy === "install" ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Download className="w-3.5 h-3.5" />
                        )}
                        Modülü İndir
                      </button>
                    )}
                  </div>
                </div>
              </section>

              {/* Diagnostic & Game Launch Error Console */}
              <section className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-[13px] font-semibold text-[#9b9ba8]">
                      Başlatma & Hata Konsolu
                    </h2>
                    <p className="text-[11.5px] text-[#6e6e7c] mt-0.5">
                      Oyun başlatma argümanları, -obfuscationid/manifest kontrolü ve Fortnite çökme raporları (şifre/tokenlar otomatik gizlenir).
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={handleScanLatestCrash}
                      disabled={scanningCrash}
                      className="h-8 px-2.5 rounded-[6px] bg-[#e5484d]/15 hover:bg-[#e5484d]/25 border border-[#e5484d]/35 text-[12px] font-medium text-[#ff9aa0] flex items-center gap-1.5 transition-colors disabled:opacity-50"
                    >
                      <Bug
                        className={`w-3.5 h-3.5 ${scanningCrash ? "animate-pulse" : ""}`}
                      />
                      Son Fortnite Çökmesini Tara
                    </button>
                    <button
                      type="button"
                      onClick={handleCopyConsoleLogs}
                      className="h-8 px-2.5 rounded-[6px] bg-[#222229] hover:bg-[#2c2c35] border border-white/[0.08] text-[12px] font-medium text-[#d4d4dc] flex items-center gap-1.5 transition-colors"
                    >
                      {copiedLogs ? (
                        <>
                          <Check className="w-3.5 h-3.5 text-[#2ecc71]" />
                          Kopyalandı
                        </>
                      ) : (
                        <>
                          <Copy className="w-3.5 h-3.5" />
                          Kopyala
                        </>
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={handleClearConsole}
                      className="h-8 px-2.5 rounded-[6px] bg-[#1e1e24] hover:bg-[#282830] border border-white/[0.07] text-[12px] text-[#9b9ba8] hover:text-white flex items-center gap-1.5 transition-colors"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      Temizle
                    </button>
                  </div>
                </div>

                {/* Filter Pills */}
                <div className="flex flex-wrap items-center gap-1.5">
                  {(
                    [
                      { id: "all", label: `Tümü (${consoleLogs.length})` },
                      {
                        id: "errors",
                        label: `Hatalar & Uyarılar (${consoleLogs.filter((l) => l.level === "error" || l.level === "warn").length})`,
                      },
                      { id: "launch", label: "Oyun Başlatma & Çökme" },
                      { id: "system", label: "Sistem, API & Drop Envanteri" },
                    ] as Array<{ id: ConsoleFilter; label: string }>
                  ).map((f) => (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => setConsoleFilter(f.id)}
                      className={`h-7 px-2.5 rounded-[5px] text-[11.5px] font-medium border transition-colors ${
                        consoleFilter === f.id
                          ? "bg-[#0078f2]/20 text-[#58a6ff] border-[#0078f2]/40"
                          : "bg-[#16161b] text-[#8e8e9c] border-white/[0.07] hover:text-white"
                      }`}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>

                {/* Terminal Log Output */}
                <div className="rounded-[8px] bg-[#0c0d11] border border-white/[0.08] p-3 font-mono text-[11.5px] leading-relaxed max-h-[420px] overflow-y-auto space-y-2 select-text">
                  {filteredConsoleLogs.length === 0 ? (
                    <div className="py-10 text-center text-[#5e5e6c]">
                      Bu filtrede henüz kayıt yok. Fortnite veya bir oyun başlattığında tüm adımlar ve olası hatalar burada canlı görünür.
                    </div>
                  ) : (
                    filteredConsoleLogs.map((entry) => {
                      const badgeCls =
                        entry.level === "error"
                          ? "bg-[#e5484d]/20 text-[#ff8a8f] border-[#e5484d]/35"
                          : entry.level === "warn"
                          ? "bg-[#f0a500]/20 text-[#fcd34d] border-[#f0a500]/35"
                          : entry.level === "success"
                          ? "bg-[#2ecc71]/15 text-[#6ee7b7] border-[#2ecc71]/30"
                          : "bg-[#0078f2]/15 text-[#7dd3fc] border-[#0078f2]/30";
                      const msgCls =
                        entry.level === "error"
                          ? "text-[#ffb4b8]"
                          : entry.level === "warn"
                          ? "text-[#fde68a]"
                          : entry.level === "success"
                          ? "text-[#a7f3d0]"
                          : "text-[#e4e4ea]";
                      return (
                        <div
                          key={entry.id}
                          className="rounded-[6px] bg-white/[0.02] border border-white/[0.04] px-2.5 py-2 space-y-1"
                        >
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-[#666675] tabular-nums">
                              {entry.timestamp}
                            </span>
                            <span
                              className={`px-1.5 py-0.5 rounded text-[10px] font-bold uppercase border ${badgeCls}`}
                            >
                              {entry.level === "error" && (
                                <AlertTriangle className="w-2.5 h-2.5 inline mr-1 -mt-0.5" />
                              )}
                              {entry.category}
                            </span>
                            <span className={`font-sans text-[12.5px] font-medium ${msgCls}`}>
                              {entry.message}
                            </span>
                          </div>
                          {entry.details && (
                            <pre className="text-[11px] text-[#94a3b8] whitespace-pre-wrap break-all pl-2 border-l-2 border-white/[0.08] mt-1">
                              {entry.details}
                            </pre>
                          )}
                        </div>
                      );
                    })
                  )}
                  <div ref={consoleEndRef} />
                </div>
              </section>
            </>
          )}

          {category === "drops" && (
            <>
              <section className="space-y-3">
                <div className="flex items-center justify-between">
                  <h2 className="text-[13px] font-semibold text-[#9b9ba8]">
                    Twitch Drop Windows Bildirimleri
                  </h2>
                  <span className="text-[11.5px] text-[#6f6f7e]">
                    Alınan eşya resmi ve detaylarıyla masaüstü bildirimi
                  </span>
                </div>

                <div className="rounded-[8px] bg-[#16161b] border border-white/[0.07] divide-y divide-white/[0.06]">
                  <div
                    onClick={() =>
                      setForm({
                        ...form,
                        social_dm_notifications: !(
                          form.social_dm_notifications ?? true
                        ),
                      })
                    }
                    className="p-4 flex items-center justify-between gap-6 cursor-pointer hover:bg-white/[0.02] transition-colors"
                  >
                    <div>
                      <div className="text-[13px] font-medium text-[#f4f4f6]">
                        Sosyal mesaj (DM) bildirimleri ve görev çubuğu uyarısı
                      </div>
                      <div className="text-[12px] text-[#7d7d8a] mt-0.5">
                        Bir arkadaşın mesaj gönderdiğinde avatarlı Windows bildirimi
                        gösterir ve mesajı okuyana kadar görev çubuğundaki ikonu yanıp
                        söndürür. Sosyal panelin üstündeki çan ikonundan da anında
                        kapatıp açabilirsin.
                      </div>
                    </div>
                    <Switch
                      checked={form.social_dm_notifications ?? true}
                      onToggle={() =>
                        setForm({
                          ...form,
                          social_dm_notifications: !(
                            form.social_dm_notifications ?? true
                          ),
                        })
                      }
                    />
                  </div>

                  <div
                    onClick={() =>
                      setForm({
                        ...form,
                        twitch_drop_windows_notifications: !(
                          form.twitch_drop_windows_notifications ?? true
                        ),
                      })
                    }
                    className="p-4 flex items-center justify-between gap-6 cursor-pointer hover:bg-white/[0.02] transition-colors"
                  >
                    <div>
                      <div className="text-[13px] font-medium text-[#f4f4f6]">
                        Drop alındığında Windows bildirimi gönder
                      </div>
                      <div className="text-[12px] text-[#7d7d8a] mt-0.5">
                        NexusDROP yeni bir Twitch ödülünü hesabına tanımladığında
                        eşyanın görseli, oyun adı ve hesap detayıyla yerel Windows
                        bildirimi gösterir.
                      </div>
                    </div>
                    <Switch
                      checked={form.twitch_drop_windows_notifications ?? true}
                      onToggle={() =>
                        setForm({
                          ...form,
                          twitch_drop_windows_notifications: !(
                            form.twitch_drop_windows_notifications ?? true
                          ),
                        })
                      }
                    />
                  </div>

                  <div
                    onClick={() => {
                      if (!(form.twitch_drop_windows_notifications ?? true)) {
                        return;
                      }
                      setForm({
                        ...form,
                        twitch_drop_notify_only_in_background: !(
                          form.twitch_drop_notify_only_in_background ?? true
                        ),
                      });
                    }}
                    className={`p-4 flex items-center justify-between gap-6 transition-colors ${
                      form.twitch_drop_windows_notifications ?? true
                        ? "cursor-pointer hover:bg-white/[0.02]"
                        : "opacity-45 cursor-not-allowed"
                    }`}
                  >
                    <div>
                      <div className="text-[13px] font-medium text-[#f4f4f6]">
                        Sadece arka planda veya simge durumundayken göster
                      </div>
                      <div className="text-[12px] text-[#7d7d8a] mt-0.5">
                        Açıkken yalnızca launcher sistem tepsisinde, görev
                        çubuğunda küçültülmüş veya başka bir oyundayken Windows
                        bildirimi gelir. Kapatırsan launcher ön plandayken de
                        gönderilir.
                      </div>
                    </div>
                    <Switch
                      checked={
                        form.twitch_drop_notify_only_in_background ?? true
                      }
                      onToggle={() => {
                        if (!(form.twitch_drop_windows_notifications ?? true)) {
                          return;
                        }
                        setForm({
                          ...form,
                          twitch_drop_notify_only_in_background: !(
                            form.twitch_drop_notify_only_in_background ?? true
                          ),
                        });
                      }}
                    />
                  </div>
                </div>
              </section>

              {/* Windows Toast Live Preview + Test Trigger */}
              <section className="space-y-3">
                <h2 className="text-[13px] font-semibold text-[#9b9ba8]">
                  Bildirim Önizlemesi &amp; Test
                </h2>
                <div className="rounded-[8px] bg-[#16161b] border border-white/[0.07] p-4 space-y-4">
                  {/* Mock Windows 11 Toast */}
                  <div className="max-w-[364px] rounded-[10px] bg-[#1f2029] border border-white/[0.11] shadow-lg p-3.5 space-y-2.5">
                    <div className="flex items-center justify-between text-[11px] text-[#9b9ba8]">
                      <div className="flex items-center gap-1.5 font-medium text-[#d4d4de]">
                        <span className="w-4 h-4 rounded-[4px] bg-[#0078f2]/20 border border-[#0078f2]/40 flex items-center justify-center text-[9px] font-bold text-[#60a5fa]">
                          NL
                        </span>
                        Nexus Launcher
                      </div>
                      <span>Şimdi</span>
                    </div>
                    <div className="flex items-center gap-3">
                      <div className="w-12 h-12 rounded-[8px] bg-[#12131a] border border-white/[0.09] flex items-center justify-center shrink-0 text-[#c4c6d4]">
                        <Gift className="w-6 h-6" />
                      </div>
                      <div className="min-w-0">
                        <div className="text-[13px] font-semibold text-white leading-tight">
                          Drop Alındı
                        </div>
                        <div className="text-[12.5px] text-[#e4e4ec] truncate mt-0.5">
                          Armament Voucher
                        </div>
                        <div className="text-[11px] text-[#8e91a0] truncate mt-0.5">
                          Delta Force • Withsay • twitch.tv/nekomitumia (15 dk)
                        </div>
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3 pt-1 border-t border-white/[0.06]">
                    <div className="text-[12px] text-[#848494]">
                      {testDropFeedback ? (
                        <span
                          className={
                            testDropFeedback.ok
                              ? "text-[#86efac]"
                              : "text-[#fca5a5]"
                          }
                        >
                          {testDropFeedback.msg}
                        </span>
                      ) : (
                        "Masaüstünde nasıl göründüğünü hemen test edebilirsin."
                      )}
                    </div>
                    <button
                      type="button"
                      disabled={sendingTestDrop}
                      onClick={handleSendTestDropNotification}
                      className="h-8.5 px-3.5 rounded-[6px] bg-white/[0.08] hover:bg-white/[0.14] border border-white/[0.1] disabled:opacity-45 text-[#f4f4f6] text-[12px] font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
                    >
                      <Bell className="w-3.5 h-3.5 text-[#7dd3fc]" />
                      {sendingTestDrop
                        ? "Gönderiliyor..."
                        : "Test Bildirimi Gönder"}
                    </button>
                  </div>
                </div>
              </section>
            </>
          )}

          {category === "remote" && !isMobile && (
            <section className="space-y-4">
              <div className="rounded-[10px] bg-[#13141b] border border-white/[0.08] p-5 space-y-5">
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div className="space-y-1">
                    <div className="flex items-center gap-2">
                      <Smartphone className="w-4.5 h-4.5 text-[#38bdf8]" />
                      <h2 className="text-[15px] font-semibold text-white">
                        Mobil Uzaktan İndirme &amp; Canlı İzleme
                      </h2>
                    </div>
                    <p className="text-[12.5px] text-[#8e91a0] max-w-xl leading-relaxed">
                      Telefondaki Nexus Launcher&apos;dan bu bilgisayara uzaktan
                      oyun indirtebilir, bekleyen güncellemeleri başlatabilir ve
                      devam eden indirmelerin hızını, yüzdesini canlı olarak
                      izleyebilirsin.
                    </p>
                  </div>

                  <button
                    type="button"
                    disabled={remoteBusy || !remoteHost}
                    onClick={async () => {
                      if (!remoteHost) return;
                      setRemoteBusy(true);
                      try {
                        const next = await api.remoteSetHostEnabled(
                          !remoteHost.enabled
                        );
                        setRemoteHost(next);
                      } finally {
                        setRemoteBusy(false);
                      }
                    }}
                    className={`h-8.5 px-3.5 rounded-[7px] text-[12px] font-semibold border transition-colors cursor-pointer disabled:opacity-50 ${
                      remoteHost?.enabled
                        ? "bg-[#22c55e]/15 border-[#22c55e]/40 text-[#86efac] hover:bg-[#22c55e]/22"
                        : "bg-white/[0.06] border-white/[0.12] text-[#c4c6d4] hover:bg-white/[0.12]"
                    }`}
                  >
                    {remoteHost?.enabled ? "Aktif (Kapat)" : "Kapalı (Etkinleştir)"}
                  </button>
                </div>

                {/* Live Transport Status Bar */}
                <div className="flex flex-wrap items-center gap-2 text-[11.5px]">
                  <span
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[6px] border ${
                      remoteHost?.lan_running
                        ? "bg-[#22c55e]/10 border-[#22c55e]/30 text-[#86efac]"
                        : "bg-white/[0.04] border-white/[0.08] text-[#8e91a0]"
                    }`}
                  >
                    <Wifi className="w-3.5 h-3.5" />
                    LAN:{" "}
                    {remoteHost?.lan_addr
                      ? remoteHost.lan_addr
                      : "Bekleniyor..."}
                  </span>
                  <span
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[6px] border ${
                      remoteHost?.relay_connected
                        ? "bg-[#38bdf8]/10 border-[#38bdf8]/30 text-[#7dd3fc]"
                        : "bg-white/[0.04] border-white/[0.08] text-[#8e91a0]"
                    }`}
                  >
                    <Radio className="w-3.5 h-3.5" />
                    İnternet Rölesi (ntfy.sh):{" "}
                    {remoteHost?.relay_connected ? "Bağlı" : "Bağlanıyor..."}
                  </span>
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[6px] bg-white/[0.04] border border-white/[0.08] text-[#b4b7c6]">
                    <ShieldCheck className="w-3.5 h-3.5 text-[#4ade80]" />
                    256-bit Uçtan Uca Şifreli
                  </span>
                  <button
                    type="button"
                    onClick={() => void loadRemoteHostStatus()}
                    className="ml-auto h-7 px-2.5 rounded-[6px] bg-white/[0.06] hover:bg-white/[0.12] text-[#c4c6d4] inline-flex items-center gap-1.5 transition-colors cursor-pointer"
                  >
                    <RefreshCw className="w-3 h-3" />
                    Yenile
                  </button>
                </div>

                {remoteHost?.enabled ? (
                  <div className="grid grid-cols-1 md:grid-cols-[216px_minmax(0,1fr)] gap-5 items-center pt-2 border-t border-white/[0.06]">
                    {/* Crisp Scannable QR Box */}
                    <div className="rounded-[12px] bg-white p-3 w-[216px] h-[216px] mx-auto md:mx-0 flex items-center justify-center shadow-lg">
                      {remoteQrDataUrl ? (
                        <img
                          src={remoteQrDataUrl}
                          alt="Nexus PC Eşleşme QR Kodu"
                          className="w-full h-full object-contain"
                        />
                      ) : (
                        <Loader2 className="w-7 h-7 text-[#0b0c10] animate-spin" />
                      )}
                    </div>

                    <div className="space-y-3 min-w-0">
                      <div>
                        <div className="text-[13.5px] font-semibold text-white flex items-center gap-2">
                          <QrCode className="w-4 h-4 text-[#38bdf8]" />
                          Telefonundan QR Kodu Okut ({remoteHost.pc_name})
                        </div>
                        <p className="text-[12px] text-[#8e91a0] mt-1 leading-relaxed">
                          Mobil uygulamada <strong>Kütüphane</strong> veya{" "}
                          <strong>Ayarlar → PC Eşleştirme</strong> ekranını açıp
                          bu QR kodu okutman yeterli. Aynı Wi-Fi ağındayken
                          doğrudan LAN üzerinden gecikmesiz çalışır, dışarıdayken
                          otomatik olarak şifreli internet rölesine geçer.
                        </p>
                      </div>

                      <div className="space-y-1.5">
                        <div className="text-[11px] font-medium text-[#7e8294]">
                          Manuel Eşleşme Kodu (QR okutamazsan kopyala)
                        </div>
                        <div className="flex items-center gap-2">
                          <input
                            type="text"
                            readOnly
                            value={remoteHost.pairing_uri}
                            className="flex-1 min-w-0 h-8.5 px-3 rounded-[7px] bg-[#0b0c11] border border-white/[0.09] text-[11.5px] font-mono text-[#c8cbd8] select-all"
                          />
                          <button
                            type="button"
                            onClick={async () => {
                              try {
                                await navigator.clipboard.writeText(
                                  remoteHost.pairing_uri
                                );
                                setRemoteCopied(true);
                                window.setTimeout(
                                  () => setRemoteCopied(false),
                                  1800
                                );
                              } catch {
                                // ignore
                              }
                            }}
                            className="h-8.5 px-3 rounded-[7px] bg-[#f4f4f6] hover:bg-white text-[#0b0c10] text-[12px] font-semibold inline-flex items-center gap-1.5 shrink-0 cursor-pointer"
                          >
                            {remoteCopied ? (
                              <>
                                <Check className="w-3.5 h-3.5" />
                                Kopyalandı
                              </>
                            ) : (
                              <>
                                <Copy className="w-3.5 h-3.5" />
                                Kopyala
                              </>
                            )}
                          </button>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-white/[0.06]">
                        <span className="text-[11.5px] text-[#787c8e]">
                          Eşleşme anahtarını sıfırlarsan daha önce eşlenmiş
                          telefonların erişimi anında kesilir.
                        </span>
                        <button
                          type="button"
                          disabled={remoteBusy}
                          onClick={async () => {
                            setRemoteBusy(true);
                            try {
                              const next =
                                await api.remoteRegenerateHostSecret();
                              setRemoteHost(next);
                            } finally {
                              setRemoteBusy(false);
                            }
                          }}
                          className="h-8 px-3 rounded-[6px] bg-[#ef4444]/12 hover:bg-[#ef4444]/22 border border-[#ef4444]/30 text-[#fca5a5] text-[11.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                        >
                          <RefreshCw className="w-3 h-3" />
                          Anahtarı Sıfırla
                        </button>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="rounded-[8px] bg-[#0e0f15] border border-white/[0.06] p-4 text-[12.5px] text-[#8a8d9e]">
                    Uzaktan PC kontrolü şu anda kapalı. Etkinleştirdiğinde QR
                    eşleşme kodu ve yerel/internet bağlantısı otomatik olarak
                    başlar.
                  </div>
                )}
              </div>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
