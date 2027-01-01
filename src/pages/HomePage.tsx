import { useEffect, useMemo, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  Play,
  Download,
  RefreshCw,
  FolderInput,
  Plus,
  ShieldCheck,
  Check,
  Loader2,
  Gamepad2,
  SlidersHorizontal,
  ArrowUpRight,
  KeyRound,
  Trash2,
  Wallet,
  Square,
  Clock,
  UserCheck,
  Gift,
  Sliders,
  ChevronDown,
  Layers,
  X,
  Pause,
  HardDrive,
} from "lucide-react";
import { AccountAvatar } from "../components/AccountAvatar";
import type {
  AccountSummary,
  BulkClaimFallbackItem,
  BulkClaimProgressEvent,
  BulkDiscountClaimResult,
  DownloadProgressEvent,
  EpicFreeGame,
  EpicRewardsInfo,
  LibraryGame,
  RunningGameInfo,
  UiTheme,
} from "../types";
import {
  formatBuildVersionPair,
  formatBytes,
  formatDuration,
  formatFreeGameTime,
  formatPlaytime,
  formatSpeed,
  getFortniteInstalledAddons,
  toCachedImageUrl,
} from "../utils";

interface HomePageProps {
  uiTheme: UiTheme;
  accounts: AccountSummary[];
  activeAccount: AccountSummary | null;
  library: LibraryGame[];
  runningGames: RunningGameInfo[];
  rewardsByAccount: Record<string, EpicRewardsInfo>;
  rewardsLoading: boolean;
  freeGames: EpicFreeGame[];
  freeGamesLoading: boolean;
  onRefreshRewards: () => void;
  onRefreshFreeGames: () => void;
  onClaimFreeGame: (
    game: EpicFreeGame,
    accountId?: string,
    claimAllAccounts?: boolean
  ) => Promise<void>;
  onBulkClaim100Off: (
    accountId?: string,
    allAccounts?: boolean
  ) => Promise<BulkDiscountClaimResult | null>;
  onSwitchAccount: (id: string) => void;
  onOpenAddAccount: () => void;
  onOpenExchangeTools: (acc: AccountSummary) => void;
  onQuickWebLogin: (acc: AccountSummary) => void;
  onLaunchGame: (appName: string, accountId?: string) => Promise<void>;
  onStopGame: (appName: string) => Promise<void>;
  onOpenGameSettings: (game: LibraryGame) => void;
  onOpenInstallModal: (game: LibraryGame) => void;
  onImportGame: (game: LibraryGame) => Promise<void>;
  onVerifyGame: (game: LibraryGame) => void;
  onUninstallGame: (game: LibraryGame) => void;
  onGoToLibrary: () => void;
  onGoToAccounts: () => void;
  onGoToDailyQuests: () => void;
  onGoToStwAlerts: () => void;
  downloadProgress?: DownloadProgressEvent | null;
  onPauseDownload?: () => void;
  onResumeDownload?: () => void;
  onCancelDownload?: () => void;
  onGoToDownloads?: () => void;
}

function formatRewardAmount(amount: number, currency: string): string {
  const num = amount.toLocaleString("tr-TR", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  if (currency === "TRY") return `${num} ₺`;
  if (currency === "USD") return `$${num}`;
  if (currency === "EUR") return `${num} €`;
  return `${num} ${currency}`;
}

export function HomePage({
  uiTheme,
  accounts,
  activeAccount,
  library,
  runningGames,
  rewardsByAccount,
  rewardsLoading,
  freeGames,
  freeGamesLoading,
  onRefreshRewards,
  onRefreshFreeGames,
  onClaimFreeGame,
  onBulkClaim100Off,
  onSwitchAccount,
  onOpenAddAccount,
  onOpenExchangeTools,
  onQuickWebLogin,
  onLaunchGame,
  onStopGame,
  onOpenGameSettings,
  onOpenInstallModal,
  onImportGame,
  onVerifyGame,
  onUninstallGame,
  onGoToLibrary,
  onGoToAccounts,
  onGoToDailyQuests,
  onGoToStwAlerts,
  downloadProgress = null,
  onPauseDownload,
  onResumeDownload,
  onCancelDownload,
  onGoToDownloads,
}: HomePageProps) {
  const [launching, setLaunching] = useState(false);
  const [claimingId, setClaimingId] = useState<string | null>(null);
  const [claimMenuFor, setClaimMenuFor] = useState<string | null>(null);
  const [bulkClaiming, setBulkClaiming] = useState(false);
  const [bulkMenuOpen, setBulkMenuOpen] = useState(false);
  const [bulkProgress, setBulkProgress] = useState<BulkClaimProgressEvent | null>(
    null
  );
  const [bulkResult, setBulkResult] = useState<BulkDiscountClaimResult | null>(
    null
  );
  const [selectedHeroApp, setSelectedHeroApp] = useState<string>("Fortnite");

  useEffect(() => {
    let active = true;
    const unlistenPromise = listen<BulkClaimProgressEvent>(
      "epic-bulk-claim-progress",
      (ev) => {
        if (active) setBulkProgress(ev.payload);
      }
    );
    return () => {
      active = false;
      unlistenPromise.then((u) => u()).catch(() => {});
    };
  }, []);

  const handleBulkClaim100 = async (
    accountId?: string,
    allAccounts = false
  ) => {
    if (bulkClaiming) return;
    setBulkMenuOpen(false);
    setBulkClaiming(true);
    setBulkResult(null);
    setBulkProgress({
      phase: "scanning",
      account_name: "",
      account_index: 0,
      account_total: allAccounts ? accounts.length : 1,
      offer_index: 0,
      offer_total: 0,
      offer_title: "%100 indirimli oyunlar taranıyor...",
    });
    try {
      const res = await onBulkClaim100Off(accountId, allAccounts);
      if (res) setBulkResult(res);
    } finally {
      setBulkClaiming(false);
      setBulkProgress(null);
    }
  };

  const handleOpenFallbackPopup = async (
    item: BulkClaimFallbackItem,
    accountId: string
  ) => {
    const synthetic: EpicFreeGame = {
      id: item.offer_id,
      namespace: item.namespace,
      title: item.title,
      description: "",
      image_url: item.image_url,
      store_url: item.store_url,
      original_price: item.original_price,
      status: "free_now",
      is_mystery: false,
      start_date: null,
      end_date: null,
    };
    await onClaimFreeGame(synthetic, accountId, false);
  };

  const renderActiveDownloadCard = (isCinematic: boolean) => {
    if (
      !downloadProgress ||
      ![
        "analyzing",
        "staging",
        "downloading",
        "verifying",
        "cleaning",
        "paused",
      ].includes(downloadProgress.phase)
    ) {
      return null;
    }

    const dlPct =
      downloadProgress.total_download_bytes > 0
        ? Math.min(
            100,
            (downloadProgress.downloaded_bytes /
              downloadProgress.total_download_bytes) *
              100
          )
        : downloadProgress.total_write_bytes > 0
        ? Math.min(
            100,
            (downloadProgress.written_bytes /
              downloadProgress.total_write_bytes) *
              100
          )
        : 0;

    const matchedGame = library.find(
      (g) => g.app_name.toLowerCase() === downloadProgress.app_name.toLowerCase()
    );
    const artUrl = matchedGame?.wide_art_url ?? matchedGame?.box_art_url ?? null;
    const isPaused =
      downloadProgress.is_paused || downloadProgress.phase === "paused";
    const phaseText =
      downloadProgress.phase === "paused" || isPaused
        ? "Duraklatıldı"
        : downloadProgress.phase === "verifying"
        ? "Doğrulanıyor"
        : downloadProgress.phase === "analyzing" ||
          downloadProgress.phase === "staging"
        ? "Hazırlanıyor"
        : downloadProgress.phase === "cleaning"
        ? "Tamamlanıyor"
        : matchedGame?.is_installed
        ? "Güncelleniyor"
        : "İndiriliyor";

    return (
      <section className="space-y-2.5">
        <div className="flex items-center justify-between">
          <h2 className="text-[14px] font-semibold text-[#f4f4f6] flex items-center gap-2">
            <span
              className={`w-2 h-2 rounded-full ${
                isPaused ? "bg-[#f59e0b]" : "bg-[#38bdf8] animate-pulse"
              }`}
            />
            <span>Aktif İndirme / Güncelleme</span>
          </h2>
          {onGoToDownloads && (
            <button
              type="button"
              onClick={onGoToDownloads}
              className="text-[12px] text-[#8a8d9e] hover:text-white inline-flex items-center gap-1 transition-colors"
            >
              İndirmeler
              <ArrowUpRight className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        <div
          className={`rounded-[10px] border overflow-hidden ${
            isCinematic
              ? "bg-[#13141b] border-white/[0.09]"
              : "bg-[#16161b] border-white/[0.08]"
          }`}
        >
          <div className="flex flex-col sm:flex-row items-stretch">
            {artUrl && (
              <div className="relative w-full sm:w-[172px] h-24 sm:h-auto shrink-0 bg-[#1a1c26] overflow-hidden">
                <img
                  src={artUrl}
                  alt={downloadProgress.title}
                  className="w-full h-full object-cover"
                />
                <div
                  className={`hidden sm:block absolute inset-0 bg-gradient-to-r from-transparent ${
                    isCinematic
                      ? "via-[#13141b]/45 to-[#13141b]"
                      : "via-[#16161b]/45 to-[#16161b]"
                  }`}
                />
              </div>
            )}

            <div className="flex-1 min-w-0 p-4 flex flex-col justify-between gap-2.5">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="text-[14.5px] font-semibold text-white truncate">
                      {downloadProgress.title}
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded-[5px] text-[10.5px] font-semibold shrink-0 ${
                        isPaused
                          ? "bg-[#f59e0b]/15 text-[#fbbf24]"
                          : "bg-[#38bdf8]/15 text-[#7dd3fc]"
                      }`}
                    >
                      {phaseText}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-[#9b9ba8] mt-1 tabular-nums">
                    <span className="text-[#f4f4f6] font-semibold">
                      %{dlPct.toFixed(1)}
                    </span>
                    <span>
                      {formatBytes(downloadProgress.downloaded_bytes)} /{" "}
                      {formatBytes(downloadProgress.total_download_bytes)}
                    </span>
                    <span className="inline-flex items-center gap-1 text-[#7dd3fc]">
                      <Download className="w-3 h-3" />
                      {formatSpeed(isPaused ? 0 : downloadProgress.download_speed_bps)}
                    </span>
                    <span className="inline-flex items-center gap-1 text-[#f472b6]">
                      <HardDrive className="w-3 h-3" />
                      {formatSpeed(isPaused ? 0 : downloadProgress.disk_speed_bps)}
                    </span>
                    {!isPaused &&
                      downloadProgress.eta_seconds !== null &&
                      downloadProgress.eta_seconds > 0 && (
                        <span>
                          {formatDuration(downloadProgress.eta_seconds)} kaldı
                        </span>
                      )}
                    {downloadProgress.total_files > 0 && (
                      <span className="text-[#7d7d8a]">
                        {downloadProgress.completed_files}/
                        {downloadProgress.total_files} dosya
                      </span>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  {isPaused ? (
                    onResumeDownload && (
                      <button
                        type="button"
                        onClick={onResumeDownload}
                        title="Devam Et"
                        className="h-8 px-3 rounded-[7px] bg-[#f4f4f6] hover:bg-white text-[#0b0c10] text-[12px] font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer"
                      >
                        <Play className="w-3.5 h-3.5 fill-current" />
                        Devam
                      </button>
                    )
                  ) : (
                    onPauseDownload && (
                      <button
                        type="button"
                        onClick={onPauseDownload}
                        title="Duraklat"
                        className="h-8 px-3 rounded-[7px] bg-white/[0.08] hover:bg-white/[0.15] text-[#f4f4f6] text-[12px] font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer"
                      >
                        <Pause className="w-3.5 h-3.5" />
                        Duraklat
                      </button>
                    )
                  )}
                  {onCancelDownload && (
                    <button
                      type="button"
                      onClick={onCancelDownload}
                      title="İptal Et"
                      className="w-8 h-8 rounded-[7px] bg-white/[0.05] hover:bg-[#e5484d]/20 text-[#9b9ba8] hover:text-[#ff8a8f] flex items-center justify-center transition-colors cursor-pointer"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  )}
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
            </div>
          </div>
        </div>
      </section>
    );
  };

  const renderBulk100OffBar = (isCinematic: boolean) => {
    const hasOfferProgress =
      bulkClaiming &&
      bulkProgress?.phase === "claiming" &&
      bulkProgress.offer_total > 0;
    const progressPct = hasOfferProgress
      ? Math.min(
          100,
          Math.round(
            (bulkProgress!.offer_index / bulkProgress!.offer_total) * 100
          )
        )
      : 0;

    return (
      <div
        className={`relative rounded-[10px] border transition-colors ${
          isCinematic
            ? "bg-[#13141b] border-white/[0.075] hover:border-white/[0.15]"
            : "bg-[#16161b] border-white/[0.07] hover:border-white/[0.15]"
        }`}
      >
        <div className="px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <span
              aria-hidden="true"
              className="w-[3px] h-7 rounded-full bg-[#2ecc71]/80 shrink-0"
            />
            <div className="min-w-0">
              <div className="flex items-center gap-2 min-w-0">
                <span className="text-[13px] font-semibold tracking-[-0.01em] text-[#f4f4f6] truncate">
                  Mağazadaki Tüm %100 İndirimli Oyunlar
                </span>
                <span className="px-1.5 py-[1px] rounded-[4px] bg-[#2ecc71]/12 text-[#4ade80] font-mono text-[10.5px] font-bold tracking-tight shrink-0">
                  -%100
                </span>
                {bulkResult && bulkResult.total_offers_found > 0 && (
                  <span className="text-[11px] font-mono text-white/45 tabular-nums shrink-0">
                    {bulkResult.total_offers_found} oyun
                  </span>
                )}
              </div>

              <div className="text-[11.5px] text-white/50 truncate mt-0.5 tabular-nums">
                {bulkClaiming ? (
                  hasOfferProgress ? (
                    <span className="inline-flex items-center gap-1.5 text-white/75">
                      {bulkProgress!.account_total > 1 &&
                        bulkProgress!.account_name && (
                          <span className="text-white/45">
                            {bulkProgress!.account_name} ·
                          </span>
                        )}
                      <span className="font-mono text-[#4ade80]">
                        {bulkProgress!.offer_index}/{bulkProgress!.offer_total}
                      </span>
                      <span className="truncate">
                        {bulkProgress!.offer_title}
                      </span>
                    </span>
                  ) : (
                    <span className="text-white/70">
                      {bulkProgress?.offer_title ||
                        "Epic mağazası taranıyor..."}
                    </span>
                  )
                ) : (
                  "Normalde ücretli olup şu an ücretsiz olan tüm oyunlar · F2P hariç"
                )}
              </div>
            </div>
          </div>

          <div className="flex items-center justify-end shrink-0 relative">
            <div
              className={`inline-flex items-stretch rounded-[7px] ${
                isCinematic
                  ? "bg-[#f4f4f6] text-[#0b0c10]"
                  : "bg-[#0078f2] text-white"
              } ${
                bulkClaiming || !activeAccount ? "opacity-55" : ""
              } transition-opacity`}
            >
              <button
                type="button"
                disabled={bulkClaiming || !activeAccount}
                onClick={() =>
                  handleBulkClaim100(activeAccount?.account_id, false)
                }
                title={
                  activeAccount
                    ? `${activeAccount.display_name} için Epic mağazasındaki tüm %100 indirimli oyunları tara ve kütüphaneye ekle`
                    : "Önce bir Epic hesabı ekle"
                }
                className={`h-8 px-3.5 text-[12px] font-semibold flex items-center gap-1.5 transition-colors cursor-pointer disabled:cursor-not-allowed ${
                  accounts.length > 1 ? "rounded-l-[7px]" : "rounded-[7px]"
                } ${
                  isCinematic ? "hover:bg-white" : "hover:bg-[#1a88ff]"
                }`}
              >
                {bulkClaiming ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Plus className="w-3.5 h-3.5 stroke-[2.4]" />
                )}
                <span>
                  {bulkClaiming
                    ? "Alınıyor..."
                    : activeAccount
                    ? `${activeAccount.display_name} ile Tümünü Al`
                    : "Hesap Gerekli"}
                </span>
              </button>

              {accounts.length > 1 && (
                <>
                  <span
                    aria-hidden="true"
                    className={`w-px my-1.5 ${
                      isCinematic ? "bg-black/15" : "bg-white/25"
                    }`}
                  />
                  <button
                    type="button"
                    disabled={bulkClaiming}
                    onClick={() => setBulkMenuOpen((v) => !v)}
                    title="Başka hesap veya tüm hesaplar için al"
                    className={`h-8 w-8 rounded-r-[7px] flex items-center justify-center transition-colors cursor-pointer disabled:cursor-not-allowed ${
                      isCinematic ? "hover:bg-white" : "hover:bg-[#1a88ff]"
                    }`}
                  >
                    <ChevronDown
                      className={`w-3.5 h-3.5 transition-transform duration-150 ${
                        bulkMenuOpen ? "rotate-180" : ""
                      }`}
                    />
                  </button>
                </>
              )}
            </div>

            {accounts.length > 1 && bulkMenuOpen && (
              <div className="absolute right-0 bottom-10 w-60 rounded-[10px] bg-[#141620] border border-white/[0.12] shadow-2xl shadow-black/80 py-1.5 z-50">
                <div className="px-3 py-1 text-[10.5px] font-medium text-white/45">
                  Hedef hesap seç
                </div>
                <div className="px-1 pb-1 mb-1 border-b border-white/[0.07]">
                  <button
                    type="button"
                    onClick={() => handleBulkClaim100(undefined, true)}
                    className="w-full px-2.5 py-1.5 rounded-[7px] hover:bg-white/[0.08] flex items-center gap-2 text-left transition-colors cursor-pointer"
                  >
                    <Layers className="w-3.5 h-3.5 text-[#4ade80] shrink-0" />
                    <span className="text-[12px] font-semibold text-white truncate flex-1">
                      Tüm Hesaplarla Al ({accounts.length})
                    </span>
                  </button>
                </div>
                <div className="max-h-52 overflow-y-auto px-1">
                  {accounts.map((acc) => (
                    <button
                      key={acc.account_id}
                      type="button"
                      onClick={() => handleBulkClaim100(acc.account_id, false)}
                      className="w-full px-2 py-1.5 rounded-[7px] hover:bg-white/[0.07] flex items-center gap-2 text-left transition-colors cursor-pointer"
                    >
                      <AccountAvatar account={acc} size="xs" />
                      <span className="text-[12px] font-medium text-white/90 truncate flex-1">
                        {acc.display_name}
                      </span>
                      <ArrowUpRight className="w-3 h-3 text-white/40 shrink-0" />
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Hairline live progress track along bottom edge while claiming */}
        {bulkClaiming && (
          <div className="h-[2px] w-full bg-white/[0.05] overflow-hidden rounded-b-[10px]">
            <div
              className="h-full bg-[#4ade80] transition-all duration-300"
              style={{
                width: hasOfferProgress ? `${Math.max(8, progressPct)}%` : "35%",
              }}
            />
          </div>
        )}

        {bulkResult && (
          <div className="px-4 pb-3.5 pt-2.5 border-t border-white/[0.06] space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 flex-wrap text-[11.5px] tabular-nums">
                <span className="text-[#4ade80] font-semibold">
                  +{bulkResult.total_claimed} eklendi
                </span>
                <span className="text-white/25">·</span>
                <span className="text-white/55">
                  {bulkResult.total_already_owned} zaten kütüphanede
                </span>
                {bulkResult.total_fallback > 0 && (
                  <>
                    <span className="text-white/25">·</span>
                    <span className="text-[#fbbf24] font-medium">
                      {bulkResult.total_fallback} onay gerekiyor
                    </span>
                  </>
                )}
                {bulkResult.total_failed > 0 && (
                  <>
                    <span className="text-white/25">·</span>
                    <span className="text-rose-400 font-medium">
                      {bulkResult.total_failed} hata
                    </span>
                  </>
                )}
              </div>
              <button
                type="button"
                onClick={() => setBulkResult(null)}
                title="Özeti kapat"
                className="text-white/40 hover:text-white transition-colors cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>

            {bulkResult.accounts.map((accOut) => (
              <div key={accOut.account_id} className="space-y-2 text-[11.5px]">
                {bulkResult.accounts.length > 1 && (
                  <div className="text-[11px] font-semibold text-white/75 uppercase tracking-wide">
                    {accOut.display_name}
                  </div>
                )}
                {accOut.claimed.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {accOut.claimed.map((title) => (
                      <span
                        key={`${accOut.account_id}:c:${title}`}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[5px] bg-white/[0.045] border border-white/[0.08] text-white/90 text-[11px]"
                      >
                        <Check className="w-3 h-3 text-[#4ade80] shrink-0" />
                        <span>{title}</span>
                      </span>
                    ))}
                  </div>
                )}
                {accOut.already_owned.length > 0 && (
                  <div className="text-[11px] text-white/45 leading-relaxed">
                    <span className="text-white/60 font-medium">
                      Zaten mevcut:{" "}
                    </span>
                    {accOut.already_owned.join(", ")}
                  </div>
                )}
                {accOut.fallback_items.length > 0 && (
                  <div className="space-y-1.5 pt-0.5">
                    {accOut.fallback_items.map((fb) => (
                      <div
                        key={`${accOut.account_id}:${fb.offer_id}`}
                        className="flex items-center justify-between gap-2 rounded-[7px] bg-white/[0.03] border border-white/[0.07] px-3 py-1.5"
                      >
                        <div className="min-w-0 flex items-center gap-2">
                          <span className="text-white/90 font-medium truncate">
                            {fb.title}
                          </span>
                          <span className="text-[10.5px] line-through text-white/35 shrink-0">
                            {fb.original_price}
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            handleOpenFallbackPopup(fb, accOut.account_id)
                          }
                          className="h-7 px-2.5 rounded-[6px] bg-[#f4f4f6] hover:bg-white text-[#0b0c10] text-[11px] font-semibold flex items-center gap-1 shrink-0 transition-colors cursor-pointer"
                        >
                          <ArrowUpRight className="w-3 h-3" />
                          Popup ile Al
                        </button>
                      </div>
                    ))}
                  </div>
                )}
                {accOut.failed.length > 0 && (
                  <div className="text-rose-400/90 text-[11px] leading-relaxed">
                    {accOut.failed.join(" · ")}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    );
  };
  const [failedHeroUrls, setFailedHeroUrls] = useState<Record<string, true>>({});

  const accountNameById = useMemo(() => {
    const m: Record<string, string> = {};
    for (const a of accounts) m[a.account_id] = a.display_name;
    return m;
  }, [accounts]);

  const handleClaimFree = async (
    fg: EpicFreeGame,
    accountId?: string,
    claimAllAccounts = false
  ) => {
    setClaimMenuFor(null);
    setClaimingId(fg.id);
    try {
      await onClaimFreeGame(
        fg,
        claimAllAccounts ? undefined : accountId ?? activeAccount?.account_id,
        claimAllAccounts
      );
    } finally {
      setClaimingId(null);
    }
  };

  const fortniteGame: LibraryGame = useMemo(
    () =>
      library.find((g) => g.is_fortnite) ?? {
        app_name: "Fortnite",
        catalog_item_id: "4fe75bbc5a674f4f9b356b5c90567da5",
        namespace: "fn",
        title: "Fortnite",
        developer: "Epic Games",
        description: null,
        box_art_url: null,
        wide_art_url: null,
        hero_art_url: null,
        remote_build_version: "",
        is_installed: false,
        install_location: null,
        installed_build_version: null,
        install_size: 0,
        install_tags: [],
        update_available: false,
        is_fortnite: true,
        custom_launch_args: "",
        imported_from_egl: false,
      },
    [library]
  );

  const fortniteRunning = runningGames.find(
    (r) => r.app_name.toLowerCase() === "fortnite"
  );
  const fortniteAddons = fortniteGame.is_installed
    ? getFortniteInstalledAddons(fortniteGame.install_tags)
    : [];
  const fortniteVersions = fortniteGame.is_installed
    ? formatBuildVersionPair(
        fortniteGame.installed_build_version,
        fortniteGame.remote_build_version
      )
    : { installed: null, remote: null };
  const installedGames = useMemo(
    () => library.filter((g) => g.is_installed),
    [library]
  );

  // Selected showcase game for Konsept C full-bleed hero
  const heroGame: LibraryGame = useMemo(() => {
    const found = installedGames.find(
      (g) => g.app_name.toLowerCase() === selectedHeroApp.toLowerCase()
    );
    return found ?? fortniteGame;
  }, [installedGames, selectedHeroApp, fortniteGame]);

  const heroRunning = runningGames.find(
    (r) =>
      r.app_name.toLowerCase() === heroGame.app_name.toLowerCase() ||
      (heroGame.is_fortnite && r.app_name.toLowerCase() === "fortnite")
  );
  const heroAddons =
    heroGame.is_fortnite && heroGame.is_installed
      ? getFortniteInstalledAddons(heroGame.install_tags)
      : [];
  const heroVersions = heroGame.is_installed
    ? formatBuildVersionPair(
        heroGame.installed_build_version,
        heroGame.remote_build_version
      )
    : { installed: null, remote: null };

  const handleLaunchApp = async (appName: string, accId?: string) => {
    setLaunching(true);
    try {
      await onLaunchGame(appName, accId);
    } finally {
      setLaunching(false);
    }
  };

  const handleLaunchFortnite = async (accId?: string) =>
    handleLaunchApp("Fortnite", accId);

  // ═══════════════════════════════════════════════════════════════════════════
  // KONSEPT C — CINEMATIC DOCK & FULL-BLEED SHOWCASE
  // ═══════════════════════════════════════════════════════════════════════════
  if (uiTheme === "cinematic") {
    const primaryHero =
      heroGame.hero_art_url && !failedHeroUrls[heroGame.hero_art_url]
        ? heroGame.hero_art_url
        : null;
    const heroArt = primaryHero || heroGame.wide_art_url || heroGame.box_art_url;
    const dockGames =
      installedGames.length > 0 ? installedGames.slice(0, 8) : [fortniteGame];

    return (
      <div className="relative min-h-full bg-[#0c0d11] overflow-x-hidden">
        {/* Full-Bleed Aspect-Safe Hero Canvas */}
        <div className="pointer-events-none absolute inset-x-0 top-0 h-[88vh] min-h-[540px] max-h-full overflow-hidden select-none">
          {heroArt ? (
            <>
              {/* Soft color-matched ambient fill for ultrawide / short-wide aspect ratios */}
              <img
                key={`${heroArt}-ambient`}
                src={toCachedImageUrl(heroArt)}
                alt=""
                aria-hidden="true"
                className="absolute inset-0 w-full h-full object-cover object-center blur-2xl scale-110 opacity-35"
              />
              {/* Crisp aspect-bounded hero artwork (caps effective ratio around ~2.05:1 so 16:9 / 2:1 art stays sharp and never over-crops) */}
              <div
                className="absolute inset-y-0 right-0 w-full"
                style={{
                  maxWidth: "calc(max(560px, 92vh) * 2.05)",
                  maskImage:
                    "linear-gradient(to right, transparent 0%, black 12%, black 100%)",
                  WebkitMaskImage:
                    "linear-gradient(to right, transparent 0%, black 12%, black 100%)",
                }}
              >
                <img
                  key={heroArt}
                  src={toCachedImageUrl(heroArt)}
                  alt={heroGame.title}
                  onError={() => {
                    if (primaryHero && heroArt === primaryHero) {
                      setFailedHeroUrls((prev) =>
                        prev[primaryHero] ? prev : { ...prev, [primaryHero]: true }
                      );
                    }
                  }}
                  className="w-full h-full object-cover object-[center_28%] opacity-90 transition-opacity duration-500"
                />
              </div>
            </>
          ) : (
            <div className="w-full h-full bg-[radial-gradient(ellipse_at_70%_20%,_#1b2e59_0%,_#10182b_48%,_#080a0f_100%)]" />
          )}

          {/* Seamless dark obsidian readability scrims */}
          <div className="absolute inset-0 bg-gradient-to-r from-[#0c0d11]/92 via-[#0c0d11]/48 to-transparent" />
          <div
            className="absolute inset-0"
            style={{
              background:
                "linear-gradient(to bottom, rgba(12,13,17,0.45) 0%, rgba(12,13,17,0.06) 26%, rgba(12,13,17,0.45) 56%, rgba(12,13,17,0.92) 82%, #0c0d11 100%)",
            }}
          />

          {/* Right Foreground Active Fortnite Skin Character */}
          {heroGame.is_fortnite && activeAccount?.skin_featured_url && (
            <div className="hidden md:flex items-end justify-end absolute right-6 lg:right-12 top-6 h-[440px] xl:h-[520px] w-[380px] pointer-events-none">
              <img
                src={toCachedImageUrl(activeAccount.skin_featured_url)}
                alt={activeAccount.skin_name ?? activeAccount.display_name}
                draggable={false}
                className="relative z-10 h-[94%] max-w-[330px] object-contain object-bottom drop-shadow-[0_22px_40px_rgba(0,0,0,0.88)]"
                style={{
                  maskImage:
                    "linear-gradient(to top, transparent 0%, rgba(0,0,0,0.94) 18%, black 46%)",
                  WebkitMaskImage:
                    "linear-gradient(to top, transparent 0%, rgba(0,0,0,0.94) 18%, black 46%)",
                }}
              />
            </div>
          )}
        </div>

        {/* Foreground Content Stack (docked cleanly after 64px rail) */}
        <div className="@container relative z-10 px-7 lg:px-10 pt-[68px] pb-10 max-w-[1440px] mx-auto space-y-8">
          {/* Open Frameless Cinematic Hero Area */}
          <section className="min-h-[240px] xl:min-h-[300px] 2xl:min-h-[350px] flex flex-col justify-end pb-2">
            <div className="max-w-2xl space-y-3.5">
              <h1
                className="font-locker-heading text-[54px] sm:text-[66px] leading-[0.94] tracking-[0.015em] text-white uppercase drop-shadow-[0_10px_30px_rgba(0,0,0,0.85)]"
                style={{ fontStyle: "italic" }}
              >
                {heroGame.title}
              </h1>

              {/* Clean Horizontal Metadata Row */}
              <div className="flex flex-wrap items-center gap-2 text-[13.5px] text-white/80 drop-shadow-[0_2px_10px_rgba(0,0,0,0.9)]">
                {heroGame.is_installed ? (
                  <>
                    <span className="inline-flex items-center gap-1.5 font-semibold text-white">
                      <span
                        className={`w-2 h-2 rounded-full ${
                          heroRunning
                            ? "bg-[#38bdf8] shadow-[0_0_8px_#38bdf8]"
                            : heroGame.update_available
                            ? "bg-[#f0a500]"
                            : "bg-[#2ecc71]"
                        }`}
                      />
                      {heroRunning
                        ? "Çalışıyor"
                        : heroGame.update_available
                        ? "Güncelleme Mevcut"
                        : "Kurulu"}
                    </span>
                    {heroGame.install_size > 0 && (
                      <>
                        <span className="text-white/35">·</span>
                        <span className="tabular-nums text-white/85">
                          {formatBytes(heroGame.install_size)}
                        </span>
                      </>
                    )}
                    {heroVersions.installed && (
                      <>
                        <span className="text-white/35">·</span>
                        <span className="font-mono text-[12.5px] tabular-nums inline-flex items-center gap-1 text-white/75">
                          <span>{heroVersions.installed}</span>
                          {heroGame.update_available && heroVersions.remote && (
                            <>
                              <span className="text-white/40">→</span>
                              <span className="text-[#4ade80] font-bold">
                                {heroVersions.remote}
                              </span>
                            </>
                          )}
                        </span>
                      </>
                    )}
                    {heroAddons.map((addon) => (
                      <span
                        key={addon.id}
                        className="inline-flex items-center gap-1.5 text-white/85"
                      >
                        <span className="text-white/35">·</span>
                        <span>{addon.fullLabel}</span>
                      </span>
                    ))}
                    {formatPlaytime(heroGame.total_playtime_secs) && (
                      <span className="inline-flex items-center gap-1.5 text-white/80 tabular-nums">
                        <span className="text-white/35">·</span>
                        <Clock className="w-3.5 h-3.5 text-[#7dd3fc]" />
                        <span>
                          {formatPlaytime(heroGame.total_playtime_secs)}
                        </span>
                      </span>
                    )}
                    {heroGame.preferred_account_id &&
                      accountNameById[heroGame.preferred_account_id] && (
                        <button
                          type="button"
                          onClick={() => onOpenGameSettings(heroGame)}
                          title="Sabitlenen başlatma hesabını değiştir"
                          className="ml-1 inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-[#38bdf8]/18 hover:bg-[#38bdf8]/28 border border-[#38bdf8]/40 text-[12px] font-semibold text-[#7dd3fc] transition-colors"
                        >
                          <UserCheck className="w-3 h-3" />
                          <span>
                            {accountNameById[heroGame.preferred_account_id]}
                          </span>
                        </button>
                      )}
                  </>
                ) : (
                  <span className="text-white/70">Kurulu değil</span>
                )}
              </div>

              {/* Authoritative High-Contrast CTA Row */}
              <div className="flex flex-wrap items-center gap-2.5 pt-2">
                {!activeAccount ? (
                  <button
                    type="button"
                    onClick={onOpenAddAccount}
                    className="h-10 px-6 rounded-[9px] bg-[#f4f4f6] hover:bg-white text-[#0b0c10] text-[13.5px] font-semibold flex items-center gap-2 transition-colors cursor-pointer"
                  >
                    <Plus className="w-4 h-4" />
                    Hesap Ekle
                  </button>
                ) : heroGame.is_installed ? (
                  <>
                    <button
                      type="button"
                      onClick={() => handleLaunchApp(heroGame.app_name)}
                      disabled={launching}
                      className="h-10 px-7 rounded-[9px] bg-[#f4f4f6] hover:bg-white disabled:opacity-50 text-[#0b0c10] text-[13.5px] font-semibold flex items-center gap-2 transition-colors active:scale-[0.98] cursor-pointer"
                    >
                      {launching ? (
                        <Loader2 className="w-4 h-4 animate-spin" />
                      ) : (
                        <Play className="w-3.5 h-3.5 fill-current" />
                      )}
                      {heroRunning ? "Yeni Oturum" : "Başlat"}
                    </button>

                    {heroRunning && (
                      <button
                        type="button"
                        onClick={() => onStopGame(heroGame.app_name)}
                        className="h-10 px-4.5 rounded-[9px] bg-[#ef4444]/90 hover:bg-[#ef4444] text-white text-[13px] font-semibold flex items-center gap-2 transition-colors cursor-pointer"
                      >
                        <Square className="w-3 h-3 fill-white" />
                        Durdur
                      </button>
                    )}

                    {heroGame.update_available && (
                      <button
                        type="button"
                        onClick={() => onOpenInstallModal(heroGame)}
                        className="h-10 px-4.5 rounded-[9px] bg-[#f59e0b] hover:bg-[#fbbf24] text-[#0b0c10] text-[13px] font-semibold flex items-center gap-2 transition-colors cursor-pointer"
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                        Güncelle
                      </button>
                    )}

                    {heroGame.is_fortnite && (
                      <button
                        type="button"
                        onClick={() => onOpenInstallModal(heroGame)}
                        title="Seçmeli bileşenler (SDL) ve güncelleme"
                        className="h-10 px-4 rounded-[9px] bg-[#13141b]/90 hover:bg-[#1c1e28] border border-white/[0.12] hover:border-white/[0.24] text-[#f4f4f6] text-[13px] font-medium flex items-center gap-2 transition-colors cursor-pointer"
                      >
                        Bileşenler
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => onVerifyGame(heroGame)}
                      title="Dosya bütünlüğünü doğrula"
                      className="h-10 px-4 rounded-[9px] bg-[#13141b]/90 hover:bg-[#1c1e28] border border-white/[0.12] hover:border-white/[0.24] text-[#f4f4f6] text-[13px] font-medium flex items-center gap-2 transition-colors cursor-pointer"
                    >
                      Doğrula
                    </button>

                    <button
                      type="button"
                      onClick={() => onOpenGameSettings(heroGame)}
                      title={`${heroGame.title} ayarları & varsayılan hesap`}
                      className="h-10 w-10 rounded-[9px] bg-[#13141b]/90 hover:bg-[#1c1e28] border border-white/[0.12] hover:border-white/[0.24] text-[#c8cad6] hover:text-white flex items-center justify-center transition-colors cursor-pointer"
                    >
                      <Sliders className="w-4 h-4" />
                    </button>

                    <button
                      type="button"
                      onClick={() => onUninstallGame(heroGame)}
                      title={`${heroGame.title} oyununu kaldır`}
                      className="h-10 w-10 rounded-[9px] bg-[#13141b]/90 hover:bg-[#ef4444]/20 border border-white/[0.12] hover:border-[#ef4444]/40 text-[#c8cad6] hover:text-[#fca5a5] flex items-center justify-center transition-colors cursor-pointer"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => onOpenInstallModal(heroGame)}
                      className="h-10 px-6 rounded-[9px] bg-[#f4f4f6] hover:bg-white text-[#0b0c10] text-[13.5px] font-semibold flex items-center gap-2 transition-colors cursor-pointer"
                    >
                      <Download className="w-4 h-4" />
                      Yükle
                    </button>
                    <button
                      type="button"
                      onClick={() => onImportGame(heroGame)}
                      className="h-10 px-4.5 rounded-[9px] bg-[#13141b]/90 hover:bg-[#1c1e28] border border-white/[0.12] text-[#f4f4f6] text-[13px] font-medium flex items-center gap-2 transition-colors cursor-pointer"
                    >
                      <FolderInput className="w-4 h-4" />
                      Kurulu Klasörü Tanıt
                    </button>
                  </>
                )}
              </div>
            </div>
          </section>

          {/* Middle Horizontal Strip: "Hızlı Hesap Değiştir" */}
          <section className="space-y-3">
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-[16px] font-bold tracking-[-0.01em] text-white drop-shadow">
                Hızlı Hesap Değiştir
              </h2>
              <div className="flex items-center gap-3">
                {accounts.length > 0 && (
                  <button
                    type="button"
                    onClick={onRefreshRewards}
                    disabled={rewardsLoading}
                    title="Epic Ödülleri bakiyelerini yenile"
                    className="text-white/55 hover:text-white disabled:opacity-45 transition-colors"
                  >
                    <RefreshCw
                      className={`w-3.5 h-3.5 ${
                        rewardsLoading ? "animate-spin" : ""
                      }`}
                    />
                  </button>
                )}
                <button
                  type="button"
                  onClick={onGoToAccounts}
                  className="text-[12.5px] font-medium text-white/60 hover:text-white transition-colors"
                >
                  Yönet
                </button>
                <button
                  type="button"
                  onClick={onOpenAddAccount}
                  className="text-[12.5px] font-semibold text-[#38bdf8] hover:text-[#7dd3fc] inline-flex items-center gap-1 transition-colors"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Ekle
                </button>
              </div>
            </div>

            {accounts.length === 0 ? (
              <div className="rounded-[14px] bg-[#101420]/88 border border-white/[0.09] p-6 flex items-center justify-between gap-4">
                <p className="text-[13.5px] text-white/70">
                  Henüz bağlı Epic Games hesabı bulunmuyor.
                </p>
                <button
                  type="button"
                  onClick={onOpenAddAccount}
                  className="h-9 px-4 rounded-full bg-[#0078f2] hover:bg-[#1a88ff] text-white text-[12.5px] font-semibold"
                >
                  İlk Hesabı Bağla
                </button>
              </div>
            ) : (
              <div className="grid grid-cols-[repeat(auto-fill,minmax(250px,1fr))] gap-3.5">
                {accounts.map((acc) => {
                  const reward = rewardsByAccount[acc.account_id];
                  const hasRewardData = Boolean(reward && !reward.error);
                  const avail = reward?.available ?? 0;
                  const pend = reward?.pending ?? 0;
                  const curr = reward?.currency ?? "TRY";
                  const rewardTitle = hasRewardData
                    ? `Epic Ödülleri · Kullanılabilir: ${formatRewardAmount(
                        avail,
                        curr
                      )}${
                        pend > 0
                          ? ` · Bekleyen: ${formatRewardAmount(pend, curr)}`
                          : ""
                      }`
                    : "Epic Ödülleri";

                  return (
                    <div
                      key={acc.account_id}
                      onClick={() =>
                        !acc.is_active && onSwitchAccount(acc.account_id)
                      }
                      role="button"
                      tabIndex={0}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          if (!acc.is_active) onSwitchAccount(acc.account_id);
                        }
                      }}
                      className={`group relative rounded-[10px] px-3.5 py-3 border flex items-center justify-between gap-3 transition-colors cursor-pointer ${
                        acc.is_active
                          ? "bg-[#161822]/95 border-white/[0.24]"
                          : "bg-[#13141b]/90 hover:bg-[#181a24] border-white/[0.075] hover:border-white/[0.16]"
                      }`}
                    >
                      {acc.is_active && (
                        <span className="absolute left-0 top-2.5 bottom-2.5 w-[2.5px] rounded-r-full bg-[#f4f4f6]" />
                      )}
                      <div className="flex items-center gap-3 min-w-0 flex-1">
                        <div className="shrink-0">
                          <AccountAvatar account={acc} size="md" />
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="text-[13.5px] font-bold text-white truncate">
                            {acc.display_name}
                          </div>
                          <div className="mt-1 flex items-center gap-1.5 flex-wrap">
                            {acc.session_valid &&
                              (hasRewardData ? (
                                <span
                                  title={rewardTitle}
                                  className={`px-2 py-0.5 rounded-[6px] border text-[11px] font-semibold tabular-nums whitespace-nowrap inline-flex items-center gap-1 ${
                                    avail > 0
                                      ? "bg-[#2ecc71]/14 border-[#2ecc71]/35 text-[#4ade80]"
                                      : pend > 0
                                      ? "bg-[#f0a500]/14 border-[#f0a500]/35 text-[#fbbf24]"
                                      : "bg-white/[0.06] border-white/[0.1] text-white/60"
                                  }`}
                                >
                                  {avail > 0 || pend === 0
                                    ? formatRewardAmount(avail, curr)
                                    : `+${formatRewardAmount(pend, curr)}`}
                                </span>
                              ) : rewardsLoading ? (
                                <span className="inline-block w-14 h-5 rounded bg-white/[0.07] animate-pulse" />
                              ) : (
                                <span className="text-[11px] text-white/45 truncate">
                                  {acc.skin_name || "Hazır"}
                                </span>
                              ))}
                          </div>
                        </div>
                      </div>

                      {/* Quick Action Icons + Signature Circular Play Button */}
                      <div
                        className="flex items-center gap-1 shrink-0"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          onClick={() => onOpenExchangeTools(acc)}
                          title="Exchange Kodu & Tokenlar"
                          className="w-7 h-7 rounded-full opacity-0 group-hover:opacity-100 hover:bg-white/[0.12] text-white/65 hover:text-white flex items-center justify-center transition-all"
                        >
                          <KeyRound className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => onQuickWebLogin(acc)}
                          title="epicgames.com'da oturum aç"
                          className="w-7 h-7 rounded-full opacity-0 group-hover:opacity-100 hover:bg-white/[0.12] text-white/65 hover:text-white flex items-center justify-center transition-all"
                        >
                          <ArrowUpRight className="w-3.5 h-3.5" />
                        </button>
                        {fortniteGame.is_installed && (
                          <button
                            type="button"
                            onClick={() => handleLaunchFortnite(acc.account_id)}
                            title={`${acc.display_name} ile Fortnite Başlat`}
                            className={`w-8.5 h-8.5 rounded-[8px] flex items-center justify-center transition-colors cursor-pointer ${
                              acc.is_active
                                ? "bg-[#f4f4f6] hover:bg-white text-[#0b0c10]"
                                : "bg-white/[0.07] hover:bg-[#f4f4f6] text-[#d4d6e0] hover:text-[#0b0c10]"
                            }`}
                          >
                            <Play className="w-3.5 h-3.5 fill-current ml-0.5" />
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* Bottom Widescreen Game Dock: "Kurulu Oyunlar" */}
          <section className="space-y-3">
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-[16px] font-bold tracking-[-0.01em] text-white">
                {installedGames.length > 0 ? "Kurulu Oyunlar" : "Kütüphane"}
              </h2>
              <button
                type="button"
                onClick={onGoToLibrary}
                className="text-[12.5px] font-medium text-white/60 hover:text-white transition-colors"
              >
                Tümünü Gör
              </button>
            </div>

            <div className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-4">
              {dockGames.map((g) => {
                const isSelected =
                  heroGame.app_name.toLowerCase() === g.app_name.toLowerCase();
                const isRunning = runningGames.some(
                  (r) =>
                    r.app_name.toLowerCase() === g.app_name.toLowerCase() ||
                    (g.is_fortnite && r.app_name.toLowerCase() === "fortnite")
                );
                const art = g.wide_art_url || g.box_art_url;
                return (
                  <div
                    key={g.app_name}
                    onClick={() => setSelectedHeroApp(g.app_name)}
                    onDoubleClick={() =>
                      g.is_installed
                        ? handleLaunchApp(g.app_name)
                        : onOpenInstallModal(g)
                    }
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setSelectedHeroApp(g.app_name);
                      }
                    }}
                    className={`group relative aspect-[16/9] rounded-[11px] overflow-hidden cursor-pointer transition-all duration-200 border ${
                      isSelected
                        ? "border-white/70 ring-1 ring-white/25 -translate-y-0.5"
                        : "border-white/[0.08] hover:border-white/[0.22] hover:-translate-y-0.5"
                    }`}
                  >
                    {art ? (
                      <img
                        src={toCachedImageUrl(art)}
                        alt={g.title}
                        className="w-full h-full object-cover group-hover:scale-[1.04] transition-transform duration-300"
                      />
                    ) : (
                      <div className="w-full h-full bg-[#131826] flex items-center justify-center">
                        <Gamepad2 className="w-8 h-8 text-white/25" />
                      </div>
                    )}

                    {/* Clean bottom glass title scrim */}
                    <div className="absolute inset-0 bg-gradient-to-t from-[#06080d]/92 via-[#06080d]/20 to-transparent" />

                    {/* Top-right hover micro-controls */}
                    {g.is_installed && (
                      <div
                        className="absolute top-2.5 right-2.5 flex items-center gap-1.5 opacity-0 group-hover:opacity-100 transition-opacity"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          onClick={() => handleLaunchApp(g.app_name)}
                          title={`${g.title} Başlat`}
                          className="h-7 px-2.5 rounded-[6px] bg-[#f4f4f6] hover:bg-white text-[#0b0c10] text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer"
                        >
                          <Play className="w-3 h-3 fill-current" />
                          Başlat
                        </button>
                        <button
                          type="button"
                          onClick={() => onVerifyGame(g)}
                          title="Doğrula"
                          className="w-7 h-7 rounded-full bg-black/65 hover:bg-black/85 border border-white/[0.16] text-white/85 flex items-center justify-center"
                        >
                          <ShieldCheck className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    )}

                    {/* Bottom Title + Status/Size */}
                    <div className="absolute inset-x-3.5 bottom-3 flex items-end justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-[13.5px] font-bold text-white truncate drop-shadow">
                          {g.title}
                        </div>
                        <div className="text-[11px] text-white/65 tabular-nums flex items-center gap-1.5">
                          {isRunning ? (
                            <span className="text-[#4ade80] font-semibold">
                              Çalışıyor
                            </span>
                          ) : g.update_available ? (
                            <span className="text-[#fbbf24] font-semibold">
                              Güncelleme var
                            </span>
                          ) : g.is_installed ? (
                            <span>Hazır</span>
                          ) : (
                            <span>Kurulu değil</span>
                          )}
                          {g.install_size > 0 && (
                            <>
                              <span className="text-white/30">·</span>
                              <span>{formatBytes(g.install_size)}</span>
                            </>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          {/* Compact Translucent STW Quick Access Strip */}
          <section className="grid grid-cols-1 @[620px]:grid-cols-2 gap-3.5 pt-1">
            <button
              type="button"
              onClick={onGoToDailyQuests}
              className="group rounded-[10px] bg-[#13141b] hover:bg-[#181a24] border border-white/[0.075] hover:border-white/[0.16] px-4 py-3 flex items-center justify-between gap-4 text-left transition-colors cursor-pointer"
            >
              <div className="min-w-0 flex items-center gap-3">
                <img
                  src="https://bot.withsay.com/assets/dq.webp"
                  alt="Günlük Görevler"
                  className="w-6 h-6 object-contain shrink-0"
                />
                <div className="min-w-0">
                  <div className="text-[13.5px] font-bold text-white">
                    Günlük Görevler
                  </div>
                  <div className="text-[11.5px] text-white/55 truncate">
                    Tüm hesapların STW günlük görevlerini gör, değiştir ve sabitle
                  </div>
                </div>
              </div>
              <ArrowUpRight className="w-4 h-4 text-white/45 group-hover:text-white shrink-0 transition-colors" />
            </button>

            <button
              type="button"
              onClick={onGoToStwAlerts}
              className="group rounded-[10px] bg-[#13141b] hover:bg-[#181a24] border border-white/[0.075] hover:border-white/[0.16] px-4 py-3 flex items-center justify-between gap-4 text-left transition-colors cursor-pointer"
            >
              <div className="min-w-0 flex items-center gap-3">
                <img
                  src="https://bot.withsay.com/assets/stw.png"
                  alt="Harita Uyarıları"
                  className="w-6 h-6 object-contain shrink-0"
                />
                <div className="min-w-0">
                  <div className="text-[13.5px] font-bold text-white">
                    Harita Uyarıları
                  </div>
                  <div className="text-[11.5px] text-white/55 truncate">
                    Bugünün canlı V-Papel veren Dünyayı Kurtar görevlerini incele
                  </div>
                </div>
              </div>
              <ArrowUpRight className="w-4 h-4 text-white/45 group-hover:text-white shrink-0 transition-colors" />
            </button>
          </section>

          {/* Epic Games Weekly Free Games Strip (Cinematic) */}
          {(freeGames.length > 0 || freeGamesLoading) && (
            <section className="space-y-3 pt-1">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <Gift className="w-4 h-4 text-[#4ade80]" />
                  <h2 className="text-[15.5px] font-bold tracking-[-0.01em] text-white drop-shadow">
                    Epic Haftalık Ücretsiz Oyunlar
                  </h2>
                </div>
                <button
                  type="button"
                  onClick={onRefreshFreeGames}
                  disabled={freeGamesLoading}
                  title="Ücretsiz oyunları yenile"
                  className="text-white/55 hover:text-white disabled:opacity-45 transition-colors"
                >
                  <RefreshCw
                    className={`w-3.5 h-3.5 ${
                      freeGamesLoading ? "animate-spin" : ""
                    }`}
                  />
                </button>
              </div>

              <div className="grid grid-cols-1 @[760px]:grid-cols-2 gap-3.5">
                {freeGames.slice(0, 4).map((fg) => {
                  const isFreeNow = fg.status === "free_now";
                  const timeText = isFreeNow
                    ? formatFreeGameTime(fg.end_date, "ends")
                    : formatFreeGameTime(fg.start_date, "starts");
                  return (
                    <div
                      key={fg.id}
                      className="group relative rounded-[10px] bg-[#13141b] border border-white/[0.075] hover:border-white/[0.16] flex items-stretch transition-colors"
                    >
                      <div className="w-32 @[480px]:w-44 shrink-0 bg-[#182032] relative overflow-hidden rounded-l-[12px]">
                        {fg.image_url ? (
                          <img
                            src={toCachedImageUrl(fg.image_url)}
                            alt={fg.title}
                            loading="lazy"
                            className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                          />
                        ) : (
                          <div className="w-full h-full flex items-center justify-center">
                            <Gift className="w-7 h-7 text-white/25" />
                          </div>
                        )}
                        <span
                          className={`absolute top-2 left-2 px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wide ${
                            isFreeNow
                              ? "bg-[#2ecc71] text-[#08150f]"
                              : "bg-[#f0a500] text-[#141008]"
                          }`}
                        >
                          {isFreeNow ? "Şu An Ücretsiz" : "Yakında"}
                        </span>
                      </div>

                      <div className="p-3.5 flex-1 min-w-0 flex flex-col justify-between gap-2">
                        <div className="min-w-0">
                          <div
                            className="text-[13.5px] font-bold text-white truncate"
                            title={fg.title}
                          >
                            {fg.title}
                          </div>
                          <div className="flex items-center gap-2 mt-1 text-[11.5px] text-white/60">
                            {fg.original_price && (
                              <span className="line-through text-white/40">
                                {fg.original_price}
                              </span>
                            )}
                            {timeText && (
                              <span className="inline-flex items-center gap-1 text-[#7dd3fc]">
                                <Clock className="w-3 h-3" />
                                {timeText}
                              </span>
                            )}
                          </div>
                        </div>

                        <div className="flex items-center justify-end gap-1.5 relative">
                          <button
                            type="button"
                            disabled={claimingId === fg.id}
                            onClick={() => handleClaimFree(fg)}
                            title={
                              isFreeNow && activeAccount
                                ? `${activeAccount.display_name} için kişisel purchaseToken oluştur ve doğrudan ödeme ekranını aç`
                                : undefined
                            }
                            className={`h-8 px-3.5 rounded-[7px] text-[12px] font-semibold flex items-center gap-1.5 transition-colors cursor-pointer ${
                              isFreeNow
                                ? "bg-[#f4f4f6] hover:bg-white text-[#0b0c10]"
                                : "bg-white/[0.07] hover:bg-white/[0.13] text-[#e4e6ef]"
                            }`}
                          >
                            {claimingId === fg.id ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <ArrowUpRight className="w-3.5 h-3.5" />
                            )}
                            {isFreeNow
                              ? activeAccount
                                ? `${activeAccount.display_name} ile Al`
                                : "Mağazada Al"
                              : "İncele"}
                          </button>

                          {isFreeNow && !fg.is_mystery && accounts.length > 1 && (
                            <div className="relative">
                              <button
                                type="button"
                                disabled={claimingId === fg.id}
                                onClick={() =>
                                  setClaimMenuFor(
                                    claimMenuFor === fg.id ? null : fg.id
                                  )
                                }
                                title="Başka bir hesap için purchaseToken üret"
                                className="h-8 w-8 rounded-full bg-white/[0.08] hover:bg-white/[0.16] border border-white/[0.12] text-white/80 hover:text-white flex items-center justify-center transition-colors"
                              >
                                <ChevronDown className="w-3.5 h-3.5" />
                              </button>
                              {claimMenuFor === fg.id && (
                                <div className="absolute right-0 bottom-10 w-56 rounded-[10px] bg-[#131722] border border-white/[0.14] shadow-2xl shadow-black/80 py-1.5 z-50">
                                  <div className="px-3 py-1 text-[10.5px] font-semibold text-[#7d8597]">
                                    Hangi hesap için alınsın?
                                  </div>
                                  <div className="px-1 pb-1 mb-1 border-b border-white/[0.08]">
                                    <button
                                      type="button"
                                      onClick={() =>
                                        handleClaimFree(fg, undefined, true)
                                      }
                                      className="w-full px-2 py-1.5 rounded-[7px] bg-[#2ecc71]/12 hover:bg-[#2ecc71]/22 border border-[#2ecc71]/25 flex items-center gap-2 text-left transition-colors cursor-pointer"
                                    >
                                      <Layers className="w-3.5 h-3.5 text-[#4ade80] shrink-0" />
                                      <span className="text-[11.5px] font-semibold text-[#86efac] truncate flex-1">
                                        Tüm Hesaplarla Sırayla Al ({accounts.length})
                                      </span>
                                    </button>
                                  </div>
                                  <div className="max-h-52 overflow-y-auto px-1">
                                    {accounts.map((acc) => (
                                      <button
                                        key={acc.account_id}
                                        type="button"
                                        onClick={() =>
                                          handleClaimFree(fg, acc.account_id)
                                        }
                                        className="w-full px-2 py-1.5 rounded-[7px] hover:bg-white/[0.07] flex items-center gap-2 text-left transition-colors"
                                      >
                                        <AccountAvatar account={acc} size="xs" />
                                        <span className="text-[12px] font-medium text-white truncate flex-1">
                                          {acc.display_name}
                                        </span>
                                        <ArrowUpRight className="w-3 h-3 text-[#4ade80] shrink-0" />
                                      </button>
                                    ))}
                                  </div>
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>

              {renderBulk100OffBar(true)}
            </section>
          )}

          {renderActiveDownloadCard(true)}
        </div>
      </div>
    );
  }

  return (
    <div className="@container p-7 space-y-8 max-w-[1280px] mx-auto">
      {/* Editorial Full-Bleed Hero Banner (Epic Games Store / Riot Client style) */}
      <section className="relative h-[300px] rounded-[10px] overflow-hidden border border-white/[0.08] bg-[#16161b]">
        {fortniteGame.wide_art_url ? (
          <img
            src={fortniteGame.wide_art_url}
            alt="Fortnite"
            className="absolute inset-0 w-full h-full object-cover object-center"
          />
        ) : (
          <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_top_right,_#23242f_0%,_#141418_60%)]" />
        )}
        {/* Clean photographic scrim */}
        <div className="absolute inset-0 bg-gradient-to-r from-[#101014] via-[#101014]/82 to-[#101014]/25" />
        <div className="absolute inset-0 bg-gradient-to-t from-[#101014]/92 via-transparent to-transparent" />

        {/* Subtle active account Fortnite skin render on right side of hero */}
        {activeAccount?.skin_featured_url && (
          <img
            src={activeAccount.skin_featured_url}
            alt={activeAccount.skin_name ?? activeAccount.display_name}
            draggable={false}
            className="hidden @[760px]:block pointer-events-none select-none absolute right-6 bottom-0 h-[92%] max-w-[270px] object-contain object-bottom opacity-85 drop-shadow-[0_14px_28px_rgba(0,0,0,0.85)]"
            style={{
              maskImage:
                "linear-gradient(to top, transparent 0%, rgba(0,0,0,0.92) 22%, black 55%)",
              WebkitMaskImage:
                "linear-gradient(to top, transparent 0%, rgba(0,0,0,0.92) 22%, black 55%)",
            }}
          />
        )}

        <div className="relative z-10 h-full p-8 flex flex-col justify-between">
          {/* Top metadata line */}
          <div className="flex items-center gap-2.5 text-[12px] text-[#c8c8d2]">
            {fortniteGame.is_installed ? (
              <>
                <span className="flex items-center gap-1.5 font-medium">
                  <span
                    className={`w-1.5 h-1.5 rounded-full ${
                      fortniteGame.update_available
                        ? "bg-[#f0a500]"
                        : "bg-[#2ecc71]"
                    }`}
                  />
                  {fortniteGame.update_available
                    ? "Güncelleme mevcut"
                    : "Kurulu"}
                </span>
                {fortniteGame.install_size > 0 && (
                  <>
                    <span className="text-white/25">·</span>
                    <span className="tabular-nums text-[#9b9ba8]">
                      {formatBytes(fortniteGame.install_size)}
                    </span>
                  </>
                )}
                {fortniteVersions.installed && (
                  <>
                    <span className="text-white/25">·</span>
                    <span className="font-mono text-[11.5px] tabular-nums inline-flex items-center gap-1">
                      <span className="text-[#8a8a98]">
                        {fortniteVersions.installed}
                      </span>
                      {fortniteGame.update_available &&
                        fortniteVersions.remote && (
                          <>
                            <span className="text-white/30">→</span>
                            <span className="text-[#2ecc71] font-semibold">
                              {fortniteVersions.remote}
                            </span>
                          </>
                        )}
                    </span>
                  </>
                )}
                {fortniteAddons.map((addon) => (
                  <span
                    key={addon.id}
                    className="px-2 py-0.5 rounded bg-white/[0.1] border border-white/[0.12] text-[11px] font-medium text-[#ececf1]"
                  >
                    {addon.fullLabel}
                  </span>
                ))}
                {formatPlaytime(fortniteGame.total_playtime_secs) && (
                  <span className="inline-flex items-center gap-1.5 text-[#c8c8d2] tabular-nums">
                    <span className="text-white/25">·</span>
                    <Clock className="w-3.5 h-3.5 text-[#58a6ff]" />
                    <span>{formatPlaytime(fortniteGame.total_playtime_secs)}</span>
                  </span>
                )}
              </>
            ) : (
              <span className="text-[#9b9ba8]">Kurulu değil</span>
            )}
          </div>

          {/* Bottom title & CTA */}
          <div className="flex flex-col @[700px]:flex-row @[700px]:items-end justify-between gap-5">
            <div className="space-y-2 max-w-lg">
              <h1 className="text-[32px] font-bold tracking-[-0.03em] text-white leading-none">
                Fortnite
              </h1>
              <p className="text-[13.5px] text-[#b4b4c0] leading-relaxed">
                {activeAccount
                  ? fortniteGame.is_installed
                    ? `${activeAccount.display_name} hesabıyla başlatmaya hazır.`
                    : `${activeAccount.display_name} hesabıyla yüklemeye hazır.`
                  : "Başlamak için bir Epic Games hesabı ekleyin."}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {!activeAccount ? (
                <button
                  onClick={onOpenAddAccount}
                  className="h-10 px-5 rounded-[6px] bg-[#0078f2] hover:bg-[#1a88ff] text-white text-[13.5px] font-semibold flex items-center gap-2 transition-colors"
                >
                  <Plus className="w-4 h-4" />
                  Hesap Ekle
                </button>
              ) : fortniteGame.is_installed ? (
                <>
                  <button
                    onClick={() => handleLaunchFortnite()}
                    disabled={launching}
                    className="h-9.5 px-5 rounded-[8px] bg-[#f4f4f6] hover:bg-white disabled:opacity-50 text-[#0b0c10] text-[13px] font-semibold flex items-center gap-2 transition-colors cursor-pointer"
                  >
                    {launching ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <Play className="w-3.5 h-3.5 fill-current" />
                    )}
                    {fortniteRunning ? "Yeni Oturum Başlat" : "Başlat"}
                  </button>

                  {fortniteRunning && (
                    <button
                      onClick={() => onStopGame("Fortnite")}
                      className="h-10 px-4 rounded-[6px] bg-[#e5484d] hover:bg-[#f0585d] text-white text-[13px] font-semibold flex items-center gap-2 transition-colors"
                    >
                      <Square className="w-3.5 h-3.5 fill-white" />
                      Durdur
                    </button>
                  )}

                  {fortniteGame.update_available && (
                    <button
                      onClick={() => onOpenInstallModal(fortniteGame)}
                      className="h-10 px-4 rounded-[6px] bg-[#f0a500] hover:bg-[#ffb71a] text-[#101014] text-[13px] font-semibold flex items-center gap-2 transition-colors"
                    >
                      <RefreshCw className="w-4 h-4" />
                      Güncelle
                    </button>
                  )}

                  <button
                    onClick={() => onOpenInstallModal(fortniteGame)}
                    className="h-10 px-3.5 rounded-[6px] bg-white/[0.08] hover:bg-white/[0.14] text-[#f4f4f6] text-[13px] font-medium flex items-center gap-2 backdrop-blur-sm transition-colors"
                    title="Seçmeli bileşenler (SDL) ve güncelleme"
                  >
                    <SlidersHorizontal className="w-4 h-4" />
                    Bileşenler
                  </button>

                  <button
                    onClick={() => onVerifyGame(fortniteGame)}
                    title="Fortnite dosya bütünlüğünü doğrula"
                    className="h-10 px-3.5 rounded-[6px] bg-white/[0.08] hover:bg-white/[0.14] text-[#f4f4f6] text-[13px] font-medium flex items-center gap-2 backdrop-blur-sm transition-colors"
                  >
                    <ShieldCheck className="w-4 h-4" />
                    Doğrula
                  </button>

                  <button
                    onClick={() => onOpenGameSettings(fortniteGame)}
                    title="Fortnite ayarları & varsayılan hesap"
                    className="h-10 w-10 rounded-[6px] bg-white/[0.08] hover:bg-white/[0.14] text-[#d4d4dc] hover:text-[#7dd3fc] flex items-center justify-center backdrop-blur-sm transition-colors"
                  >
                    <Sliders className="w-4 h-4" />
                  </button>

                  <button
                    onClick={() => onUninstallGame(fortniteGame)}
                    title="Fortnite'ı kaldır"
                    className="h-10 w-10 rounded-[6px] bg-white/[0.08] hover:bg-[#e5484d]/25 text-[#d4d4dc] hover:text-[#ff8a8f] flex items-center justify-center backdrop-blur-sm transition-colors"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </>
              ) : (
                <>
                  <button
                    onClick={() => onOpenInstallModal(fortniteGame)}
                    className="h-10 px-5 rounded-[6px] bg-[#0078f2] hover:bg-[#1a88ff] text-white text-[13.5px] font-semibold flex items-center gap-2 transition-colors"
                  >
                    <Download className="w-4 h-4" />
                    Yükle
                  </button>
                  <button
                    onClick={() => onImportGame(fortniteGame)}
                    className="h-10 px-4 rounded-[6px] bg-white/[0.08] hover:bg-white/[0.14] text-[#f4f4f6] text-[13px] font-medium flex items-center gap-2 backdrop-blur-sm transition-colors"
                  >
                    <FolderInput className="w-4 h-4" />
                    Kurulu Klasörü Tanıt
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      </section>

      {/* Two-Column Structured Deck */}
      <div className="grid grid-cols-1 @[960px]:grid-cols-12 gap-6 items-start">
        {/* Left: Accounts Quick Switcher (7 cols when no other games, 5 cols when games exist) */}
        <section
          className={`${
            installedGames.length > 0 ? "@[960px]:col-span-5" : "@[960px]:col-span-7"
          } space-y-3`}
        >
          <div className="flex items-center justify-between">
            <h2 className="text-[14px] font-semibold text-[#f4f4f6]">
              Hesaplar
              <span className="ml-2 text-[12px] font-normal text-[#7d7d8a] tabular-nums">
                {accounts.length}
              </span>
            </h2>
            <div className="flex items-center gap-3">
              {accounts.length > 0 && (
                <button
                  onClick={onRefreshRewards}
                  disabled={rewardsLoading}
                  title="Epic Ödülleri bakiyelerini yenile"
                  className="text-[#8a8a98] hover:text-white disabled:opacity-50 transition-colors"
                >
                  <RefreshCw
                    className={`w-3.5 h-3.5 ${
                      rewardsLoading ? "animate-spin" : ""
                    }`}
                  />
                </button>
              )}
              <button
                onClick={onGoToAccounts}
                className="text-[12.5px] text-[#9b9ba8] hover:text-white transition-colors"
              >
                Yönet
              </button>
              <button
                onClick={onOpenAddAccount}
                className="text-[12.5px] font-medium text-[#58a6ff] hover:text-[#79b8ff] flex items-center gap-1 transition-colors"
              >
                <Plus className="w-3.5 h-3.5" />
                Ekle
              </button>
            </div>
          </div>

          <div className="rounded-[8px] bg-[#16161b] border border-white/[0.07] divide-y divide-white/[0.06]">
            {accounts.length === 0 ? (
              <div className="p-6 text-center space-y-3">
                <p className="text-[13px] text-[#9b9ba8]">
                  Henüz bağlı hesap bulunmuyor.
                </p>
                <button
                  onClick={onOpenAddAccount}
                  className="h-8 px-4 rounded-[6px] bg-[#0078f2] hover:bg-[#1a88ff] text-white text-[12.5px] font-semibold transition-colors"
                >
                  İlk Hesabı Bağla
                </button>
              </div>
            ) : (
              accounts.map((acc) => {
                const reward = rewardsByAccount[acc.account_id];
                const hasRewardData = Boolean(reward && !reward.error);
                const avail = reward?.available ?? 0;
                const pend = reward?.pending ?? 0;
                const curr = reward?.currency ?? "TRY";
                const rewardTitle = hasRewardData
                  ? `Epic Ödülleri · Kullanılabilir: ${formatRewardAmount(
                      avail,
                      curr
                    )}${
                      pend > 0
                        ? ` · Bekleyen: ${formatRewardAmount(pend, curr)}`
                        : ""
                    }`
                  : reward?.error
                  ? `Epic Ödülleri alınamadı: ${reward.error}`
                  : "Epic Ödülleri yükleniyor...";

                return (
                  <div
                    key={acc.account_id}
                    className="px-3.5 py-2.5 flex items-center justify-between gap-2.5 hover:bg-white/[0.03] transition-colors"
                  >
                    <button
                      onClick={() =>
                        !acc.is_active && onSwitchAccount(acc.account_id)
                      }
                      className="flex items-center gap-3 min-w-0 flex-1 text-left"
                    >
                      <AccountAvatar account={acc} size="md" />
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="text-[13.5px] font-medium text-[#f4f4f6] truncate">
                            {acc.display_name}
                          </span>
                          {acc.is_active && (
                            <Check className="w-3.5 h-3.5 text-[#0078f2] shrink-0" />
                          )}
                        </div>
                        <div className="text-[11.5px] text-[#7d7d8a] truncate">
                          {acc.skin_name ||
                            (acc.session_valid ? "Aktif" : "Yenileme gerekli")}
                        </div>
                      </div>
                    </button>

                    <div className="flex items-center gap-1 shrink-0">
                      {acc.session_valid &&
                        (hasRewardData ? (
                          <div
                            title={rewardTitle}
                            className={`mr-1 px-2 py-1 rounded-[5px] border text-[11.5px] font-medium tabular-nums inline-flex items-center gap-1.5 whitespace-nowrap ${
                              avail > 0
                                ? "bg-[#2ecc71]/10 border-[#2ecc71]/25 text-[#2ecc71]"
                                : pend > 0
                                ? "bg-[#f0a500]/10 border-[#f0a500]/25 text-[#f0a500]"
                                : "bg-white/[0.04] border-white/[0.07] text-[#8e8e9c]"
                            }`}
                          >
                            <Wallet className="w-3 h-3 shrink-0 opacity-85" />
                            <span>
                              {avail > 0 || pend === 0
                                ? formatRewardAmount(avail, curr)
                                : `+${formatRewardAmount(pend, curr)}`}
                            </span>
                          </div>
                        ) : rewardsLoading ? (
                          <div className="mr-1 w-14 h-6 rounded-[5px] bg-white/[0.05] animate-pulse" />
                        ) : null)}
                      {fortniteGame.is_installed && (
                        <button
                          onClick={() => handleLaunchFortnite(acc.account_id)}
                          title={`${acc.display_name} ile Fortnite Başlat`}
                          className="w-8 h-8 rounded-[6px] hover:bg-[#0078f2] text-[#c8c8d2] hover:text-white flex items-center justify-center transition-colors"
                        >
                          <Play className="w-3.5 h-3.5 fill-current" />
                        </button>
                      )}
                      <button
                        onClick={() => onOpenExchangeTools(acc)}
                        title="Exchange Kodu & Tokenlar"
                        className="w-8 h-8 rounded-[6px] hover:bg-white/[0.08] text-[#9b9ba8] hover:text-white flex items-center justify-center transition-colors"
                      >
                        <KeyRound className="w-3.5 h-3.5" />
                      </button>
                      <button
                        onClick={() => onQuickWebLogin(acc)}
                        title="epicgames.com'da oturum aç"
                        className="w-8 h-8 rounded-[6px] hover:bg-white/[0.08] text-[#9b9ba8] hover:text-white flex items-center justify-center transition-colors"
                      >
                        <ArrowUpRight className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </section>

        {/* Right: Installed Games Shelf or Quick Library Preview */}
        <section
          className={`${
            installedGames.length > 0 ? "@[960px]:col-span-7" : "@[960px]:col-span-5"
          } space-y-3`}
        >
          <div className="flex items-center justify-between">
            <h2 className="text-[14px] font-semibold text-[#f4f4f6]">
              {installedGames.length > 0 ? "Kurulu Oyunlar" : "Kütüphane Özeti"}
            </h2>
            <button
              onClick={onGoToLibrary}
              className="text-[12.5px] text-[#9b9ba8] hover:text-white transition-colors"
            >
              Tümünü Gör
            </button>
          </div>

          {installedGames.length > 0 ? (
            <div className="grid grid-cols-[repeat(auto-fill,minmax(200px,1fr))] gap-3">
              {installedGames.slice(0, 6).map((g) => {
                const isRunning = runningGames.some(
                  (r) =>
                    r.app_name.toLowerCase() === g.app_name.toLowerCase() ||
                    (g.is_fortnite && r.app_name.toLowerCase() === "fortnite")
                );
                return (
                  <div
                    key={g.app_name}
                    className="group rounded-[8px] bg-[#16161b] border border-white/[0.07] overflow-hidden hover:border-white/[0.15] transition-colors"
                  >
                    <div className="relative aspect-[16/10] bg-[#1e1e24] overflow-hidden">
                      {g.wide_art_url || g.box_art_url ? (
                        <img
                          src={g.wide_art_url || g.box_art_url!}
                          alt={g.title}
                          className="w-full h-full object-cover group-hover:scale-[1.03] transition-transform duration-300"
                        />
                      ) : (
                        <div className="w-full h-full flex items-center justify-center">
                          <Gamepad2 className="w-6 h-6 text-[#4a4a55]" />
                        </div>
                      )}
                      <div className="absolute inset-0 bg-black/50 opacity-0 group-hover:opacity-100 flex items-center justify-center gap-1.5 transition-opacity">
                        {isRunning ? (
                          <button
                            type="button"
                            onClick={() => onStopGame(g.app_name)}
                            className="h-8 px-3.5 rounded-[6px] bg-[#e5484d] hover:bg-[#f0585d] text-white text-[12px] font-semibold flex items-center gap-1.5 transition-colors"
                          >
                            <Square className="w-3 h-3 fill-white" />
                            Durdur
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => onLaunchGame(g.app_name)}
                            className="h-8 px-3.5 rounded-[6px] bg-[#0078f2] hover:bg-[#1a88ff] text-white text-[12px] font-semibold flex items-center gap-1.5 transition-colors"
                          >
                            <Play className="w-3.5 h-3.5 fill-white" />
                            Başlat
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="p-2.5 flex items-start justify-between gap-1.5">
                      <div className="min-w-0">
                        <div className="text-[12.5px] font-medium text-[#f4f4f6] truncate">
                          {g.title}
                        </div>
                        <div className="text-[11px] text-[#7d7d8a] mt-0.5 flex items-center gap-1.5 tabular-nums">
                          {isRunning ? (
                            <span className="text-[#2ecc71] font-medium">
                              Çalışıyor
                            </span>
                          ) : g.update_available ? (
                            <span className="text-[#f0a500] font-medium">
                              Güncelleme var
                            </span>
                          ) : (
                            <span>Hazır</span>
                          )}
                          {g.install_size > 0 && (
                            <>
                              <span className="text-white/20">·</span>
                              <span>{formatBytes(g.install_size)}</span>
                            </>
                          )}
                        </div>
                      </div>
                      <div className="flex items-center gap-0.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => onOpenGameSettings(g)}
                          title="Oyun Ayarları & Varsayılan Hesap"
                          className="w-6 h-6 rounded-[5px] text-[#7d7d8a] hover:text-[#7dd3fc] hover:bg-white/[0.08] flex items-center justify-center transition-colors"
                        >
                          <Sliders className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => onVerifyGame(g)}
                          title="Dosya Bütünlüğünü Doğrula"
                          className="w-6 h-6 rounded-[5px] text-[#7d7d8a] hover:text-[#58a6ff] hover:bg-white/[0.08] flex items-center justify-center transition-colors"
                        >
                          <ShieldCheck className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => onUninstallGame(g)}
                          title="Oyunu Kaldır"
                          className="w-6 h-6 rounded-[5px] text-[#7d7d8a] hover:text-[#e5484d] hover:bg-[#e5484d]/10 flex items-center justify-center transition-colors"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="rounded-[8px] bg-[#16161b] border border-white/[0.07] p-5 space-y-4">
              <div className="flex items-center justify-between text-[13px]">
                <span className="text-[#9b9ba8]">Kütüphanedeki oyunlar</span>
                <span className="font-semibold text-[#f4f4f6] tabular-nums">
                  {library.length}
                </span>
              </div>
              <div className="flex items-center justify-between text-[13px]">
                <span className="text-[#9b9ba8]">Kurulu oyunlar</span>
                <span className="font-semibold text-[#f4f4f6] tabular-nums">
                  {library.filter((g) => g.is_installed).length}
                </span>
              </div>
              <div className="pt-2 border-t border-white/[0.06] flex gap-2">
                <button
                  onClick={onGoToLibrary}
                  className="flex-1 h-9 rounded-[6px] bg-[#222229] hover:bg-[#2b2b34] text-[12.5px] font-medium text-[#f4f4f6] transition-colors"
                >
                  Kütüphaneyi Aç
                </button>
                {!fortniteGame.is_installed && activeAccount && (
                  <button
                    onClick={() => onImportGame(fortniteGame)}
                    className="flex-1 h-9 rounded-[6px] bg-[#222229] hover:bg-[#2b2b34] text-[12.5px] font-medium text-[#f4f4f6] transition-colors"
                  >
                    Fortnite Klasörü Tanıt
                  </button>
                )}
              </div>
            </div>
          )}
        </section>
      </div>

      {/* Save the World Quick Access Cards */}
      <section className="grid grid-cols-1 @[620px]:grid-cols-2 gap-4">
        <button
          onClick={onGoToDailyQuests}
          className="group rounded-[8px] bg-[#16161b] hover:bg-[#1a1a22] border border-white/[0.07] hover:border-white/[0.15] px-4 py-3.5 flex items-center justify-between gap-4 text-left transition-colors"
        >
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-[14px] font-semibold text-[#f4f4f6]">
              <img
                src="https://bot.withsay.com/assets/dq.webp"
                alt="Günlük Görevler"
                className="w-5 h-5 object-contain shrink-0"
              />
              <span>Günlük Görevler</span>
            </div>
            <div className="text-[12px] text-[#8a8a98] truncate mt-1">
              Tüm hesapların STW günlük görevlerini gör, değiştir ve sabitle
            </div>
          </div>
          <ArrowUpRight className="w-4 h-4 text-[#7d7d8a] group-hover:text-white shrink-0 transition-colors" />
        </button>

        <button
          onClick={onGoToStwAlerts}
          className="group rounded-[8px] bg-[#16161b] hover:bg-[#1a1a22] border border-white/[0.07] hover:border-white/[0.15] px-4 py-3.5 flex items-center justify-between gap-4 text-left transition-colors"
        >
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-[14px] font-semibold text-[#f4f4f6]">
              <img
                src="https://bot.withsay.com/assets/stw.png"
                alt="Harita Uyarıları"
                className="w-5 h-5 object-contain shrink-0"
              />
              <span>Harita Uyarıları</span>
            </div>
            <div className="text-[12px] text-[#8a8a98] truncate mt-1">
              Bugünün canlı V-Papel veren Dünyayı Kurtar görevlerini incele
            </div>
          </div>
          <ArrowUpRight className="w-4 h-4 text-[#7d7d8a] group-hover:text-white shrink-0 transition-colors" />
        </button>
      </section>

      {/* Epic Games Weekly Free Games Strip (Classic) */}
      {(freeGames.length > 0 || freeGamesLoading) && (
        <section className="space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-[14px] font-semibold text-[#f4f4f6] flex items-center gap-2">
              <Gift className="w-4 h-4 text-[#2ecc71]" />
              <span>Epic Haftalık Ücretsiz Oyunlar</span>
            </h2>
            <button
              type="button"
              onClick={onRefreshFreeGames}
              disabled={freeGamesLoading}
              title="Ücretsiz oyunları yenile"
              className="text-[#8a8a98] hover:text-white disabled:opacity-50 transition-colors"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${
                  freeGamesLoading ? "animate-spin" : ""
                }`}
              />
            </button>
          </div>
          <div className="grid grid-cols-1 @[760px]:grid-cols-2 gap-4">
            {freeGames.slice(0, 4).map((fg) => {
              const isFreeNow = fg.status === "free_now";
              const timeText = isFreeNow
                ? formatFreeGameTime(fg.end_date, "ends")
                : formatFreeGameTime(fg.start_date, "starts");
              return (
                <div
                  key={fg.id}
                  className="group relative rounded-[8px] bg-[#16161b] border border-white/[0.07] hover:border-white/[0.16] flex items-stretch transition-colors"
                >
                  <div className="w-32 @[480px]:w-40 shrink-0 bg-[#1e1e24] relative overflow-hidden rounded-l-[7px]">
                    {fg.image_url ? (
                      <img
                        src={toCachedImageUrl(fg.image_url)}
                        alt={fg.title}
                        loading="lazy"
                        className="w-full h-full object-cover group-hover:scale-[1.03] transition-transform duration-300"
                      />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center">
                        <Gift className="w-6 h-6 text-[#555562]" />
                      </div>
                    )}
                    <span
                      className={`absolute top-2 left-2 px-1.5 py-0.5 rounded text-[10px] font-bold uppercase ${
                        isFreeNow
                          ? "bg-[#2ecc71] text-[#08150f]"
                          : "bg-[#f0a500] text-[#141008]"
                      }`}
                    >
                      {isFreeNow ? "Ücretsiz" : "Yakında"}
                    </span>
                  </div>
                  <div className="p-3 flex-1 min-w-0 flex flex-col justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-[13.5px] font-semibold text-[#f4f4f6] truncate">
                        {fg.title}
                      </div>
                      <div className="flex items-center gap-2 mt-1 text-[11.5px] text-[#8a8a98]">
                        {fg.original_price && (
                          <span className="line-through text-[#666674]">
                            {fg.original_price}
                          </span>
                        )}
                        {timeText && (
                          <span className="inline-flex items-center gap-1 text-[#58a6ff]">
                            <Clock className="w-3 h-3" />
                            {timeText}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="flex justify-end gap-1.5 relative">
                      <button
                        type="button"
                        disabled={claimingId === fg.id}
                        onClick={() => handleClaimFree(fg)}
                        title={
                          isFreeNow && activeAccount
                            ? `${activeAccount.display_name} için kişisel purchaseToken oluştur ve doğrudan ödeme ekranını aç`
                            : undefined
                        }
                        className={`h-8 px-3 rounded-[6px] text-[12px] font-semibold flex items-center gap-1.5 transition-colors ${
                          isFreeNow
                            ? "bg-[#0078f2] hover:bg-[#1a88ff] text-white"
                            : "bg-[#222229] hover:bg-[#2c2c35] text-[#e4e4ea]"
                        }`}
                      >
                        {claimingId === fg.id ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <ArrowUpRight className="w-3.5 h-3.5" />
                        )}
                        {isFreeNow
                          ? activeAccount
                            ? `${activeAccount.display_name} ile Al`
                            : "Mağazada Al"
                          : "İncele"}
                      </button>

                      {isFreeNow && !fg.is_mystery && accounts.length > 1 && (
                        <div className="relative">
                          <button
                            type="button"
                            disabled={claimingId === fg.id}
                            onClick={() =>
                              setClaimMenuFor(
                                claimMenuFor === fg.id ? null : fg.id
                              )
                            }
                            title="Başka bir hesap için purchaseToken üret"
                            className="h-8 w-8 rounded-[6px] bg-[#222229] hover:bg-[#2c2c36] border border-white/[0.08] text-[#c8c8d2] hover:text-white flex items-center justify-center transition-colors"
                          >
                            <ChevronDown className="w-3.5 h-3.5" />
                          </button>
                          {claimMenuFor === fg.id && (
                            <div className="absolute right-0 bottom-10 w-56 rounded-[8px] bg-[#1b1b22] border border-white/[0.12] shadow-2xl shadow-black/80 py-1.5 z-50">
                              <div className="px-3 py-1 text-[10.5px] font-semibold text-[#7d7d8a]">
                                Hangi hesap için alınsın?
                              </div>
                              <div className="px-1 pb-1 mb-1 border-b border-white/[0.08]">
                                <button
                                  type="button"
                                  onClick={() =>
                                    handleClaimFree(fg, undefined, true)
                                  }
                                  className="w-full px-2 py-1.5 rounded-[6px] bg-[#2ecc71]/12 hover:bg-[#2ecc71]/22 border border-[#2ecc71]/25 flex items-center gap-2 text-left transition-colors cursor-pointer"
                                >
                                  <Layers className="w-3.5 h-3.5 text-[#2ecc71] shrink-0" />
                                  <span className="text-[11.5px] font-semibold text-[#86efac] truncate flex-1">
                                    Tüm Hesaplarla Sırayla Al ({accounts.length})
                                  </span>
                                </button>
                              </div>
                              <div className="max-h-52 overflow-y-auto px-1">
                                {accounts.map((acc) => (
                                  <button
                                    key={acc.account_id}
                                    type="button"
                                    onClick={() =>
                                      handleClaimFree(fg, acc.account_id)
                                    }
                                    className="w-full px-2 py-1.5 rounded-[6px] hover:bg-white/[0.07] flex items-center gap-2 text-left transition-colors"
                                  >
                                    <AccountAvatar account={acc} size="xs" />
                                    <span className="text-[12px] font-medium text-[#f4f4f6] truncate flex-1">
                                      {acc.display_name}
                                    </span>
                                    <ArrowUpRight className="w-3 h-3 text-[#2ecc71] shrink-0" />
                                  </button>
                                ))}
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {renderBulk100OffBar(false)}
        </section>
      )}

      {renderActiveDownloadCard(false)}
    </div>
  );
}
