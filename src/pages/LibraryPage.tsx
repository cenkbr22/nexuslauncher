import { useMemo, useState } from "react";
import {
  Search,
  RefreshCw,
  Play,
  Download,
  FolderInput,
  FolderOpen,
  ShieldCheck,
  Trash2,
  Sliders,
  SlidersHorizontal,
  Gamepad2,
  Loader2,
  MoreHorizontal,
  LayoutGrid,
  List,
  X,
  ExternalLink,
  Square,
  Clock,
  UserCheck,
} from "lucide-react";
import type { AccountSummary, LibraryGame, RunningGameInfo } from "../types";
import {
  formatBuildVersionPair,
  formatBytes,
  formatPlaytime,
  getFortniteInstalledAddons,
} from "../utils";

interface LibraryPageProps {
  library: LibraryGame[];
  accounts: AccountSummary[];
  loading: boolean;
  hasAccount: boolean;
  runningGames: RunningGameInfo[];
  onRefresh: () => void;
  onLaunchGame: (appName: string) => Promise<void>;
  onStopGame: (appName: string) => Promise<void>;
  onOpenInstallModal: (game: LibraryGame) => void;
  onImportGame: (game: LibraryGame) => Promise<void>;
  onVerifyGame: (game: LibraryGame) => void;
  onCreateShortcut: (game: LibraryGame) => void;
  onOpenFolder: (path: string) => void;
  onOpenGameSettings: (game: LibraryGame) => void;
  onUninstallGame: (game: LibraryGame) => void;
  onUninstallAddon: (tag: string, label: string) => void;
  onOpenAddAccount: () => void;
  onLaunchThirdPartyGame?: (game: LibraryGame) => Promise<void>;
  onOpenExternalUrl?: (url: string) => void;
}

const PROVIDER_META: Record<
  string,
  { label: string; short: string; badgeClass: string }
> = {
  ubisoft: {
    label: "Ubisoft Connect",
    short: "Ubisoft",
    badgeClass:
      "bg-[#0d1c33]/90 border-[#3b82f6]/40 text-[#93c5fd]",
  },
  ea: {
    label: "EA App",
    short: "EA App",
    badgeClass:
      "bg-[#26121b]/90 border-[#f43f5e]/40 text-[#fda4af]",
  },
  rockstar: {
    label: "Rockstar Games Launcher",
    short: "Rockstar",
    badgeClass:
      "bg-[#291e09]/90 border-[#f59e0b]/45 text-[#fcd34d]",
  },
};

type FilterMode = "all" | "installed" | "updates";
type ViewMode = "grid" | "list";

export function LibraryPage({
  library,
  accounts,
  loading,
  hasAccount,
  runningGames,
  onRefresh,
  onLaunchGame,
  onStopGame,
  onOpenInstallModal,
  onImportGame,
  onVerifyGame,
  onCreateShortcut,
  onOpenFolder,
  onOpenGameSettings,
  onUninstallGame,
  onUninstallAddon,
  onOpenAddAccount,
  onLaunchThirdPartyGame,
  onOpenExternalUrl,
}: LibraryPageProps) {
  const accountNameMap = useMemo(() => {
    const m: Record<string, string> = {};
    for (const a of accounts) {
      m[a.account_id] = a.display_name;
    }
    return m;
  }, [accounts]);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<FilterMode>("all");
  const [viewMode, setViewMode] = useState<ViewMode>("grid");
  const [menuOpenFor, setMenuOpenFor] = useState<string | null>(null);
  const [busyApp, setBusyApp] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return library.filter((g) => {
      if (filter === "installed" && !g.is_installed) return false;
      if (filter === "updates" && !g.update_available) return false;
      if (q) {
        const addons = g.is_fortnite
          ? getFortniteInstalledAddons(g.install_tags)
          : [];
        const matchesAddon = addons.some(
          (a) =>
            a.shortLabel.toLowerCase().includes(q) ||
            a.fullLabel.toLowerCase().includes(q) ||
            (q.includes("save the world") && a.id === "stw")
        );
        if (
          !g.title.toLowerCase().includes(q) &&
          !g.app_name.toLowerCase().includes(q) &&
          !matchesAddon
        ) {
          return false;
        }
      }
      return true;
    });
  }, [library, search, filter]);

  const installedCount = library.filter((g) => g.is_installed).length;
  const updatesCount = library.filter((g) => g.update_available).length;

  if (!hasAccount) {
    return (
      <div className="h-full flex flex-col items-center justify-center p-10 text-center">
        <div className="max-w-sm space-y-4">
          <h2 className="text-[20px] font-semibold tracking-[-0.02em] text-[#f4f4f6]">
            Kütüphane
          </h2>
          <p className="text-[13.5px] text-[#9b9ba8] leading-relaxed">
            Sahip olduğunuz Epic Games oyunlarını görmek ve başlatmak için bir
            hesap ekleyin.
          </p>
          <button
            onClick={onOpenAddAccount}
            className="h-9 px-4 rounded-[6px] bg-[#0078f2] hover:bg-[#1a88ff] text-white text-[13px] font-semibold transition-colors"
          >
            Hesap Ekle
          </button>
        </div>
      </div>
    );
  }

  const renderContextMenu = (game: LibraryGame, openDown = false) => (
    <div
      onClick={(e) => e.stopPropagation()}
      className={`absolute right-0 ${
        openDown ? "top-10" : "bottom-9"
      } w-56 rounded-[10px] bg-[#13141b] border border-white/[0.11] shadow-2xl shadow-black/80 py-1 z-40 text-[12.5px]`}
    >
      {game.is_installed ? (
        <>
          {game.update_available && (
            <button
              onClick={() => {
                setMenuOpenFor(null);
                onLaunchGame(game.app_name);
              }}
              className="w-full px-3 py-1.5 text-left text-[#e4e4ea] hover:bg-white/[0.06] flex items-center gap-2"
            >
              <Play className="w-3.5 h-3.5 text-[#9b9ba8]" />
              Güncellemeden Başlat
            </button>
          )}
          <button
            onClick={() => {
              setMenuOpenFor(null);
              onOpenInstallModal(game);
            }}
            className="w-full px-3 py-1.5 text-left text-[#e4e4ea] hover:bg-white/[0.06] flex items-center gap-2"
          >
            <Download className="w-3.5 h-3.5 text-[#9b9ba8]" />
            Bileşenler / Güncelle
          </button>
          <button
            onClick={() => {
              setMenuOpenFor(null);
              onVerifyGame(game);
            }}
            className="w-full px-3 py-1.5 text-left text-[#e4e4ea] hover:bg-white/[0.06] flex items-center gap-2"
          >
            <ShieldCheck className="w-3.5 h-3.5 text-[#58a6ff]" />
            Dosya Bütünlüğünü Doğrula
          </button>
          <button
            onClick={() => {
              setMenuOpenFor(null);
              onOpenGameSettings(game);
            }}
            className="w-full px-3 py-1.5 text-left text-[#e4e4ea] hover:bg-white/[0.06] flex items-center gap-2"
          >
            <Sliders className="w-3.5 h-3.5 text-[#38bdf8]" />
            Oyun Ayarları &amp; Hesap
          </button>
          {runningGames.some(
            (r) => r.app_name.toLowerCase() === game.app_name.toLowerCase()
          ) && (
            <button
              onClick={() => {
                setMenuOpenFor(null);
                onStopGame(game.app_name);
              }}
              className="w-full px-3 py-1.5 text-left text-[#fca5a5] hover:bg-[#e5484d]/15 flex items-center gap-2"
            >
              <Square className="w-3.5 h-3.5 fill-current" />
              Oyunu Durdur
            </button>
          )}
          {game.install_location && (
            <button
              onClick={() => {
                setMenuOpenFor(null);
                onOpenFolder(game.install_location!);
              }}
              className="w-full px-3 py-1.5 text-left text-[#e4e4ea] hover:bg-white/[0.06] flex items-center gap-2"
            >
              <FolderOpen className="w-3.5 h-3.5 text-[#9b9ba8]" />
              Klasörü Aç
            </button>
          )}
          <button
            onClick={() => {
              setMenuOpenFor(null);
              onCreateShortcut(game);
            }}
            className="w-full px-3 py-1.5 text-left text-[#e4e4ea] hover:bg-white/[0.06] flex items-center gap-2"
          >
            <ExternalLink className="w-3.5 h-3.5 text-[#9b9ba8]" />
            Masaüstüne Kısayol Oluştur
          </button>
          <div className="my-1 border-t border-white/[0.07]" />
          <button
            onClick={() => {
              setMenuOpenFor(null);
              onUninstallGame(game);
            }}
            className="w-full px-3 py-1.5 text-left text-[#e5484d] hover:bg-[#e5484d]/10 flex items-center gap-2"
          >
            <Trash2 className="w-3.5 h-3.5" />
            Oyunu Kaldır
          </button>
        </>
      ) : (
          <button
            onClick={() => {
              setMenuOpenFor(null);
              onImportGame(game);
            }}
            className="w-full px-3 py-1.5 text-left text-[#e4e4ea] hover:bg-white/[0.06] flex items-center gap-2"
          >
            <FolderInput className="w-3.5 h-3.5 text-[#9b9ba8]" />
            Mevcut Klasörü Tanıt
          </button>
        )}
      {game.third_party_provider && PROVIDER_META[game.third_party_provider] && (
        <>
          <div className="my-1 border-t border-white/[0.07]" />
          {onLaunchThirdPartyGame && (
            <button
              onClick={() => {
                setMenuOpenFor(null);
                void onLaunchThirdPartyGame(game);
              }}
              className="w-full px-3 py-1.5 text-left text-[#e4e4ea] hover:bg-white/[0.06] flex items-center gap-2"
            >
              <ExternalLink className="w-3.5 h-3.5 text-[#7dd3fc]" />
              {PROVIDER_META[game.third_party_provider].label} ile Aç
            </button>
          )}
          {onOpenExternalUrl && (
            <button
              onClick={() => {
                setMenuOpenFor(null);
                onOpenExternalUrl("https://www.epicgames.com/account/connections");
              }}
              className="w-full px-3 py-1.5 text-left text-[#b8bcc9] hover:bg-white/[0.06] flex items-center gap-2"
            >
              <UserCheck className="w-3.5 h-3.5 text-[#9b9ba8]" />
              Epic Hesap Bağlantıları
            </button>
          )}
        </>
      )}
    </div>
  );

  return (
    <div
      className="p-7 space-y-6 max-w-[1360px] mx-auto"
      onClick={() => menuOpenFor && setMenuOpenFor(null)}
    >
      {/* Header & Controls */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 pb-4 border-b border-white/[0.07]">
        <div className="flex items-baseline gap-3">
          <h1 className="text-[22px] font-semibold tracking-[-0.02em] text-[#f4f4f6]">
            Kütüphane
          </h1>
          <span className="text-[12.5px] text-[#7d7d8a] tabular-nums">
            {library.length} oyun · {installedCount} kurulu
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Filter Tabs */}
          <div className="flex items-center p-0.5 rounded-[8px] bg-[#13141b] border border-white/[0.07] text-[12px]">
            {(
              [
                { id: "all", label: "Tümü" },
                { id: "installed", label: `Kurulu (${installedCount})` },
                { id: "updates", label: `Güncelleme (${updatesCount})` },
              ] as const
            ).map((f) => (
              <button
                key={f.id}
                onClick={() => setFilter(f.id)}
                className={`h-7 px-3 rounded-[6px] font-medium transition-colors cursor-pointer ${
                  filter === f.id
                    ? "bg-white/[0.1] text-[#f4f4f6]"
                    : "text-[#787b8a] hover:text-[#e4e6ef]"
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>

          {/* Search */}
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-[#656878] absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Oyun ara..."
              className="h-8 pl-8 pr-3 w-48 rounded-[7px] bg-[#13141b] border border-white/[0.08] text-[12px] text-[#f4f4f6] placeholder:text-[#5c5f6e] focus:outline-none focus:border-white/[0.24]"
            />
          </div>

          {/* View Mode */}
          <div className="flex items-center p-0.5 rounded-[8px] bg-[#13141b] border border-white/[0.07]">
            <button
              onClick={() => setViewMode("grid")}
              title="Izgara görünümü"
              className={`w-7 h-7 rounded-[6px] flex items-center justify-center transition-colors cursor-pointer ${
                viewMode === "grid"
                  ? "bg-white/[0.1] text-white"
                  : "text-[#787b8a] hover:text-white"
              }`}
            >
              <LayoutGrid className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={() => setViewMode("list")}
              title="Liste görünümü"
              className={`w-7 h-7 rounded-[6px] flex items-center justify-center transition-colors cursor-pointer ${
                viewMode === "list"
                  ? "bg-white/[0.1] text-white"
                  : "text-[#787b8a] hover:text-white"
              }`}
            >
              <List className="w-3.5 h-3.5" />
            </button>
          </div>

          <button
            onClick={onRefresh}
            disabled={loading}
            title="Kütüphaneyi yenile"
            className="w-8 h-8 rounded-[7px] bg-[#13141b] hover:bg-[#1a1c26] border border-white/[0.08] text-[#8d90a0] hover:text-white flex items-center justify-center transition-colors cursor-pointer"
          >
            <RefreshCw
              className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`}
            />
          </button>
        </div>
      </div>

      {/* Content */}
      {loading && library.length === 0 ? (
        <div className="py-24 flex flex-col items-center justify-center gap-3 text-[#9b9ba8]">
          <Loader2 className="w-6 h-6 animate-spin text-[#0078f2]" />
          <span className="text-[13px]">Kütüphane yükleniyor...</span>
        </div>
      ) : filtered.length === 0 ? (
        <div className="py-20 text-center text-[13.5px] text-[#7d7d8a]">
          Aramanızla eşleşen oyun bulunamadı.
        </div>
      ) : viewMode === "grid" ? (
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-x-4 gap-y-6">
          {filtered.map((game) => {
            const isRunning = runningGames.some(
              (r) => r.app_name === game.app_name
            );
            const isBusy = busyApp === game.app_name;
            const addons =
              game.is_fortnite && game.is_installed
                ? getFortniteInstalledAddons(game.install_tags)
                : [];
            const versions = game.is_installed
              ? formatBuildVersionPair(
                  game.installed_build_version,
                  game.remote_build_version
                )
              : { installed: null, remote: null };
            const isFnAddonCard =
              !game.is_fortnite &&
              game.install_tags.some(
                (t) => t === "GFP_SaveTheWorldRoot" || t === "GFP_JunoRoot"
              );

            return (
              <div key={game.app_name} className="group flex flex-col">
                {/* Clean Epic-style portrait cover */}
                <div className="relative aspect-[3/4] w-full rounded-[8px] overflow-hidden bg-[#19191f] border border-white/[0.07] group-hover:border-white/[0.18] transition-colors">
                  {game.box_art_url ? (
                    <img
                      src={game.box_art_url}
                      alt={game.title}
                      loading="lazy"
                      className={`w-full h-full object-cover transition-all duration-300 group-hover:scale-[1.03] ${
                        game.is_installed ? "opacity-100" : "opacity-75 group-hover:opacity-100"
                      }`}
                    />
                  ) : (
                    <div className="w-full h-full flex flex-col items-center justify-center text-[#555562] p-4 text-center">
                      <Gamepad2 className="w-8 h-8 mb-2" />
                      <span className="text-[12px] font-medium">
                        {game.title}
                      </span>
                    </div>
                  )}

                  {/* Minimal top-left status pill & companion launcher badge */}
                  {(game.is_installed ||
                    (game.third_party_provider &&
                      PROVIDER_META[game.third_party_provider])) && (
                    <div className="absolute top-2 left-2 flex flex-col items-start gap-1 pointer-events-none">
                      {game.is_installed &&
                        (isRunning ? (
                          <span className="px-2 py-0.5 rounded-[5px] bg-[#0c0d11]/90 border border-[#22c55e]/35 text-[10.5px] font-medium text-[#86efac] inline-flex items-center gap-1.5">
                            <span className="w-1.5 h-1.5 rounded-full bg-[#22c55e]" />
                            Çalışıyor
                          </span>
                        ) : game.update_available ? (
                          <span className="px-2 py-0.5 rounded-[5px] bg-[#0c0d11]/90 border border-[#f59e0b]/40 text-[10.5px] font-medium text-[#fcd34d] inline-flex items-center gap-1.5">
                            <span className="w-1.5 h-1.5 rounded-full bg-[#f59e0b]" />
                            Güncelleme
                          </span>
                        ) : isFnAddonCard ? (
                          <span className="px-2 py-0.5 rounded-[5px] bg-[#0c0d11]/90 border border-white/[0.12] text-[10.5px] font-medium text-[#d4d6e0] inline-flex items-center gap-1.5">
                            <span className="w-1.5 h-1.5 rounded-full bg-[#22c55e]" />
                            Eklenti
                          </span>
                        ) : null)}
                      {game.third_party_provider &&
                        PROVIDER_META[game.third_party_provider] && (
                          <span
                            title={`${PROVIDER_META[game.third_party_provider].label} gerektirir`}
                            className={`px-1.5 py-0.5 rounded-[5px] border text-[10px] font-semibold leading-none ${PROVIDER_META[game.third_party_provider].badgeClass}`}
                          >
                            {PROVIDER_META[game.third_party_provider].short}
                          </span>
                        )}
                    </div>
                  )}

                  {/* Top-right quick Verify & Uninstall icons on installed cover hover */}
                  {game.is_installed && (
                    <div className="absolute top-2 right-2 z-20 flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onVerifyGame(game);
                        }}
                        title="Dosya Bütünlüğünü Doğrula"
                        className="w-7 h-7 rounded-[6px] bg-[#0c0d11]/92 hover:bg-[#f4f4f6] border border-white/[0.14] text-[#e4e6ef] hover:text-[#0b0c10] flex items-center justify-center transition-colors cursor-pointer"
                      >
                        <ShieldCheck className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onUninstallGame(game);
                        }}
                        title="Oyunu Kaldır"
                        className="w-7 h-7 rounded-[6px] bg-[#0c0d11]/92 hover:bg-[#ef4444] border border-white/[0.14] text-[#e4e6ef] hover:text-white flex items-center justify-center transition-colors cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  )}

                  {/* Subtle hover primary overlay */}
                  <div className="absolute inset-0 bg-gradient-to-t from-black/85 via-black/15 to-transparent opacity-0 group-hover:opacity-100 transition-opacity flex items-end gap-1.5 p-2.5">
                    {game.is_installed ? (
                      <>
                        {isRunning ? (
                          <button
                            onClick={() => onStopGame(game.app_name)}
                            className="flex-1 h-8 rounded-[6px] bg-[#e5484d] hover:bg-[#f0585d] text-white text-[12.5px] font-semibold flex items-center justify-center gap-1.5 transition-colors"
                          >
                            <Square className="w-3 h-3 fill-white" />
                            Durdur
                          </button>
                        ) : game.update_available ? (
                          <button
                            onClick={() => onOpenInstallModal(game)}
                            className="flex-1 h-8 rounded-[6px] bg-[#f0a500] hover:bg-[#ffb71a] text-[#101014] text-[12.5px] font-semibold flex items-center justify-center gap-1.5 transition-colors"
                          >
                            <RefreshCw className="w-3.5 h-3.5" />
                            Güncelle
                          </button>
                        ) : (
                          <button
                            onClick={async () => {
                              setBusyApp(game.app_name);
                              try {
                                await onLaunchGame(game.app_name);
                              } finally {
                                setBusyApp(null);
                              }
                            }}
                            disabled={isBusy}
                            className="flex-1 h-8 rounded-[6px] bg-[#f4f4f6] hover:bg-white text-[#0b0c10] text-[12px] font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                          >
                            {isBusy ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <Play className="w-3.5 h-3.5 fill-current" />
                            )}
                            Başlat
                          </button>
                        )}
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            onOpenGameSettings(game);
                          }}
                          title="Oyun Ayarları & Varsayılan Hesap"
                          className="w-8 h-8 rounded-[6px] bg-[#16161b]/90 hover:bg-[#23232c] border border-white/[0.14] text-[#e4e4ea] flex items-center justify-center shrink-0 transition-colors"
                        >
                          <SlidersHorizontal className="w-3.5 h-3.5" />
                        </button>
                      </>
                    ) : onLaunchThirdPartyGame &&
                      (game.third_party_provider === "ubisoft" ||
                        game.third_party_provider === "ea") ? (
                      <>
                        <button
                          onClick={async () => {
                            setBusyApp(game.app_name);
                            try {
                              await onLaunchThirdPartyGame(game);
                            } finally {
                              setBusyApp(null);
                            }
                          }}
                          disabled={isBusy}
                          className="flex-1 h-8 rounded-[6px] bg-white/95 hover:bg-white text-[#101014] text-[11.5px] font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                        >
                          {isBusy ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <ExternalLink className="w-3.5 h-3.5" />
                          )}
                          {PROVIDER_META[game.third_party_provider].short} ile Aç
                        </button>
                        <button
                          onClick={() => onOpenInstallModal(game)}
                          title="Epic CDN üzerinden yüklemeyi dene"
                          className="w-8 h-8 rounded-[6px] bg-[#16161b]/90 hover:bg-[#23232c] border border-white/[0.14] text-[#e4e4ea] flex items-center justify-center shrink-0 transition-colors cursor-pointer"
                        >
                          <Download className="w-3.5 h-3.5" />
                        </button>
                      </>
                    ) : (
                      <button
                        onClick={() => onOpenInstallModal(game)}
                        className="w-full h-8 rounded-[6px] bg-white/95 hover:bg-white text-[#101014] text-[12.5px] font-semibold flex items-center justify-center gap-1.5 transition-colors"
                      >
                        <Download className="w-3.5 h-3.5" />
                        Yükle
                      </button>
                    )}
                  </div>
                </div>

                {/* Metadata below cover (authentic Epic Games Launcher layout) */}
                <div className="pt-2.5 flex items-start justify-between gap-1.5 relative">
                  <div className="min-w-0">
                    <h3
                      className="text-[13px] font-medium text-[#f4f4f6] truncate"
                      title={game.title}
                    >
                      {game.title}
                    </h3>
                    <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 mt-0.5 text-[11px] text-[#7d7d8a]">
                      {isRunning ? (
                        <span className="text-[#2ecc71] font-medium whitespace-nowrap">
                          Çalışıyor
                        </span>
                      ) : game.update_available ? (
                        <span className="text-[#f0a500] font-medium whitespace-nowrap">
                          Güncelleme var
                        </span>
                      ) : game.is_installed ? (
                        <span className="inline-flex items-center gap-1 whitespace-nowrap">
                          <span className="w-1.5 h-1.5 rounded-full bg-[#2ecc71] shrink-0" />
                          {game.install_size > 0
                            ? formatBytes(game.install_size)
                            : "Kurulu"}
                        </span>
                      ) : (
                        <span>Yükle</span>
                      )}
                      {game.is_installed &&
                        formatPlaytime(game.total_playtime_secs) && (
                          <span className="inline-flex items-center gap-0.5 text-[#8e8e9c] tabular-nums whitespace-nowrap">
                            <span>·</span>
                            <Clock className="w-2.5 h-2.5 shrink-0" />
                            <span>
                              {formatPlaytime(game.total_playtime_secs)}
                            </span>
                          </span>
                        )}
                    </div>
                    {game.is_installed &&
                      game.preferred_account_id &&
                      accountNameMap[game.preferred_account_id] && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onOpenGameSettings(game);
                          }}
                          title="Sabitlenen başlatma hesabını değiştir"
                          className="mt-1 inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#38bdf8]/12 border border-[#38bdf8]/30 text-[10px] font-medium text-[#7dd3fc] hover:bg-[#38bdf8]/20 max-w-full transition-colors"
                        >
                          <UserCheck className="w-2.5 h-2.5 shrink-0" />
                          <span className="truncate">
                            {accountNameMap[game.preferred_account_id]}
                          </span>
                        </button>
                      )}
                    {game.is_installed && versions.installed && (
                      <div
                        className="mt-0.5 text-[11px] font-mono tabular-nums flex items-center gap-1 flex-wrap"
                        title={
                          game.update_available
                            ? `${game.installed_build_version ?? ""} → ${game.remote_build_version}`
                            : game.installed_build_version ?? ""
                        }
                      >
                        <span className="text-[#7d7d8a]">
                          {versions.installed}
                        </span>
                        {game.update_available && versions.remote && (
                          <>
                            <span className="text-[#5c5c68]">→</span>
                            <span className="text-[#2ecc71] font-semibold">
                              {versions.remote}
                            </span>
                          </>
                        )}
                      </div>
                    )}
                    {addons.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1 mt-1.5">
                        {addons.map((a) =>
                          a.removable ? (
                            <button
                              key={a.id}
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onUninstallAddon(a.tag, a.fullLabel);
                              }}
                              title={`${a.fullLabel} kurulu — kaldırmak için tıkla`}
                              className="group/chip px-1.5 py-0.5 rounded bg-white/[0.07] hover:bg-[#e5484d]/20 border border-white/[0.08] hover:border-[#e5484d]/40 text-[10px] font-medium text-[#d4d4dc] hover:text-[#f59c9f] leading-none inline-flex items-center gap-1 transition-colors"
                            >
                              <span>{a.shortLabel}</span>
                              <X className="w-2.5 h-2.5 opacity-60 group-hover/chip:opacity-100" />
                            </button>
                          ) : (
                            <span
                              key={a.id}
                              title={`${a.fullLabel} kurulu`}
                              className="px-1.5 py-0.5 rounded bg-white/[0.07] border border-white/[0.08] text-[10px] font-medium text-[#d4d4dc] leading-none"
                            >
                              {a.shortLabel}
                            </span>
                          )
                        )}
                      </div>
                    )}
                  </div>

                  <div className="flex items-center gap-0.5 shrink-0">
                    {game.is_installed && (
                      <>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onVerifyGame(game);
                          }}
                          title="Dosya Bütünlüğünü Doğrula"
                          className="w-6 h-6 rounded-[5px] text-[#7d7d8a] hover:text-[#58a6ff] hover:bg-white/[0.08] flex items-center justify-center transition-colors"
                        >
                          <ShieldCheck className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onUninstallGame(game);
                          }}
                          title="Oyunu Kaldır"
                          className="w-6 h-6 rounded-[5px] text-[#7d7d8a] hover:text-[#e5484d] hover:bg-[#e5484d]/10 flex items-center justify-center transition-colors"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </>
                    )}
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        setMenuOpenFor(
                          menuOpenFor === game.app_name ? null : game.app_name
                        );
                      }}
                      title="Diğer seçenekler"
                      className="w-6 h-6 rounded-[5px] text-[#7d7d8a] hover:text-white hover:bg-white/[0.08] flex items-center justify-center transition-colors"
                    >
                      <MoreHorizontal className="w-4 h-4" />
                    </button>
                  </div>

                  {menuOpenFor === game.app_name && renderContextMenu(game, false)}
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        /* Clean List View */
        <div className="rounded-[10px] bg-[#13141b] border border-white/[0.07] divide-y divide-white/[0.05]">
          {filtered.map((game, idx) => {
            const isBusy = busyApp === game.app_name;
            const addons =
              game.is_fortnite && game.is_installed
                ? getFortniteInstalledAddons(game.install_tags)
                : [];
            const versions = game.is_installed
              ? formatBuildVersionPair(
                  game.installed_build_version,
                  game.remote_build_version
                )
              : { installed: null, remote: null };
            return (
              <div
                key={game.app_name}
                className="px-4 py-2.5 flex items-center justify-between gap-4 hover:bg-white/[0.03] transition-colors relative"
              >
                <div className="flex items-center gap-3.5 min-w-0 flex-1">
                  {game.box_art_url ? (
                    <img
                      src={game.box_art_url}
                      alt={game.title}
                      loading="lazy"
                      className="w-9 h-12 rounded-[5px] object-cover bg-[#202026] shrink-0"
                    />
                  ) : (
                    <div className="w-9 h-12 rounded-[5px] bg-[#202026] flex items-center justify-center shrink-0">
                      <Gamepad2 className="w-4 h-4 text-[#555562]" />
                    </div>
                  )}
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 min-w-0 flex-wrap">
                      <span className="text-[13.5px] font-medium text-[#f4f4f6] truncate">
                        {game.title}
                      </span>
                      {game.third_party_provider &&
                        PROVIDER_META[game.third_party_provider] && (
                          <span
                            title={`${PROVIDER_META[game.third_party_provider].label} gerektirir`}
                            className={`px-1.5 py-0.5 rounded border text-[10px] font-semibold leading-none shrink-0 ${PROVIDER_META[game.third_party_provider].badgeClass}`}
                          >
                            {PROVIDER_META[game.third_party_provider].short}
                          </span>
                        )}
                      {addons.map((a) =>
                        a.removable ? (
                          <button
                            key={a.id}
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onUninstallAddon(a.tag, a.fullLabel);
                            }}
                            title={`${a.fullLabel} kurulu — kaldırmak için tıkla`}
                            className="px-1.5 py-0.5 rounded bg-white/[0.07] hover:bg-[#e5484d]/20 border border-white/[0.08] hover:border-[#e5484d]/40 text-[10.5px] font-medium text-[#d4d4dc] hover:text-[#f59c9f] leading-none inline-flex items-center gap-1 shrink-0 transition-colors"
                          >
                            <span>{a.fullLabel}</span>
                            <X className="w-2.5 h-2.5" />
                          </button>
                        ) : (
                          <span
                            key={a.id}
                            title={`${a.fullLabel} kurulu`}
                            className="px-1.5 py-0.5 rounded bg-white/[0.07] border border-white/[0.08] text-[10.5px] font-medium text-[#d4d4dc] leading-none shrink-0"
                          >
                            {a.fullLabel}
                          </span>
                        )
                      )}
                    </div>
                    <div className="text-[12px] text-[#7d7d8a] flex items-center gap-2 flex-wrap">
                      <span>
                        {game.is_installed
                          ? game.install_size > 0
                            ? `Kurulu · ${formatBytes(game.install_size)}`
                            : "Kurulu"
                          : game.developer || "Epic Games"}
                      </span>
                      {game.is_installed && versions.installed && (
                        <span className="font-mono text-[11px] tabular-nums inline-flex items-center gap-1">
                          <span className="text-[#7d7d8a]">
                            {versions.installed}
                          </span>
                          {game.update_available && versions.remote && (
                            <>
                              <span className="text-[#5c5c68]">→</span>
                              <span className="text-[#2ecc71] font-semibold">
                                {versions.remote}
                              </span>
                            </>
                          )}
                        </span>
                      )}
                      {game.is_installed &&
                        formatPlaytime(game.total_playtime_secs) && (
                          <span className="inline-flex items-center gap-1 text-[#8e8e9c] tabular-nums">
                            <Clock className="w-3 h-3" />
                            {formatPlaytime(game.total_playtime_secs)}
                          </span>
                        )}
                      {game.is_installed &&
                        game.preferred_account_id &&
                        accountNameMap[game.preferred_account_id] && (
                          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#38bdf8]/12 border border-[#38bdf8]/30 text-[10.5px] font-medium text-[#7dd3fc]">
                            <UserCheck className="w-3 h-3" />
                            {accountNameMap[game.preferred_account_id]}
                          </span>
                        )}
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  {game.is_installed ? (
                    <>
                      {runningGames.some(
                        (r) =>
                          r.app_name.toLowerCase() ===
                          game.app_name.toLowerCase()
                      ) ? (
                        <button
                          onClick={() => onStopGame(game.app_name)}
                          className="h-8 px-3.5 rounded-[6px] bg-[#e5484d] hover:bg-[#f0585d] text-white text-[12.5px] font-semibold flex items-center gap-1.5"
                        >
                          <Square className="w-3 h-3 fill-white" />
                          Durdur
                        </button>
                      ) : game.update_available ? (
                        <button
                          onClick={() => onOpenInstallModal(game)}
                          className="h-8 px-3.5 rounded-[6px] bg-[#f0a500] hover:bg-[#ffb71a] text-[#101014] text-[12.5px] font-semibold flex items-center gap-1.5"
                        >
                          <RefreshCw className="w-3.5 h-3.5" />
                          Güncelle
                        </button>
                      ) : (
                        <button
                          onClick={async () => {
                            setBusyApp(game.app_name);
                            try {
                              await onLaunchGame(game.app_name);
                            } finally {
                              setBusyApp(null);
                            }
                          }}
                          disabled={isBusy}
                          className="h-8 px-4 rounded-[7px] bg-[#f4f4f6] hover:bg-white text-[#0b0c10] text-[12px] font-semibold flex items-center gap-1.5 cursor-pointer"
                        >
                          {isBusy ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Play className="w-3.5 h-3.5 fill-current" />
                          )}
                          Başlat
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => onVerifyGame(game)}
                        title="Dosya Bütünlüğünü Doğrula"
                        className="h-8 px-2.5 rounded-[6px] bg-[#22222a] hover:bg-[#2c2c36] border border-white/[0.07] text-[#d4d4dc] hover:text-white text-[12px] font-medium flex items-center gap-1.5 transition-colors"
                      >
                        <ShieldCheck className="w-3.5 h-3.5 text-[#58a6ff]" />
                        <span className="hidden sm:inline">Doğrula</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => onUninstallGame(game)}
                        title="Oyunu Kaldır"
                        className="h-8 px-2.5 rounded-[6px] bg-[#e5484d]/10 hover:bg-[#e5484d]/20 border border-[#e5484d]/25 text-[#f59c9f] hover:text-white text-[12px] font-medium flex items-center gap-1.5 transition-colors"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        <span className="hidden sm:inline">Kaldır</span>
                      </button>
                    </>
                  ) : onLaunchThirdPartyGame &&
                    (game.third_party_provider === "ubisoft" ||
                      game.third_party_provider === "ea") ? (
                    <>
                      <button
                        onClick={async () => {
                          setBusyApp(game.app_name);
                          try {
                            await onLaunchThirdPartyGame(game);
                          } finally {
                            setBusyApp(null);
                          }
                        }}
                        disabled={isBusy}
                        className="h-8 px-3 rounded-[6px] bg-[#24242b] hover:bg-[#2e2e37] text-[#f4f4f6] text-[12px] font-medium flex items-center gap-1.5 cursor-pointer"
                      >
                        {isBusy ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <ExternalLink className="w-3.5 h-3.5" />
                        )}
                        {PROVIDER_META[game.third_party_provider].short} ile Aç
                      </button>
                      <button
                        onClick={() => onOpenInstallModal(game)}
                        title="Epic CDN üzerinden yüklemeyi dene"
                        className="w-8 h-8 rounded-[6px] bg-[#22222a] hover:bg-[#2c2c36] border border-white/[0.07] text-[#d4d4dc] hover:text-white flex items-center justify-center transition-colors cursor-pointer"
                      >
                        <Download className="w-3.5 h-3.5" />
                      </button>
                    </>
                  ) : (
                    <button
                      onClick={() => onOpenInstallModal(game)}
                      className="h-8 px-3.5 rounded-[6px] bg-[#24242b] hover:bg-[#2e2e37] text-[#f4f4f6] text-[12.5px] font-medium flex items-center gap-1.5"
                    >
                      <Download className="w-3.5 h-3.5" />
                      Yükle
                    </button>
                  )}

                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      setMenuOpenFor(
                        menuOpenFor === game.app_name ? null : game.app_name
                      );
                    }}
                    title="Diğer seçenekler"
                    className="w-8 h-8 rounded-[6px] hover:bg-white/[0.08] text-[#9b9ba8] hover:text-white flex items-center justify-center"
                  >
                    <MoreHorizontal className="w-4 h-4" />
                  </button>
                  {menuOpenFor === game.app_name &&
                    renderContextMenu(game, idx < 2)}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
