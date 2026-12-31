import { useMemo, useState } from "react";
import {
  Download,
  Pause,
  Play,
  X,
  CheckCircle2,
  AlertCircle,
  HardDrive,
  Settings,
  FolderOpen,
  MoreHorizontal,
} from "lucide-react";
import type {
  CompletedDownloadEntry,
  DownloadProgressEvent,
  LibraryGame,
  RunningGameInfo,
} from "../types";
import { formatBytes, formatDuration, formatSpeed } from "../utils";

interface DownloadsPageProps {
  progress: DownloadProgressEvent | null;
  speedHistory: { dl: number[]; wr: number[] };
  completedDownloads: CompletedDownloadEntry[];
  library: LibraryGame[];
  runningGames: RunningGameInfo[];
  onPause: () => void;
  onResume: () => void;
  onCancel: () => void;
  onLaunchGame: (appName: string) => void;
  onRemoveCompleted: (id: string) => void;
  onClearCompleted: () => void;
  onGoToSettings: () => void;
  onOpenFolder: (path: string) => void;
}

function formatCompletedTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("tr-TR", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function phaseLabel(progress: DownloadProgressEvent): string {
  switch (progress.phase) {
    case "analyzing":
    case "staging":
      return "Hazırlanıyor";
    case "downloading":
      return "İndiriliyor";
    case "verifying":
      return "Doğrulanıyor";
    case "cleaning":
      return "Tamamlanıyor";
    case "paused":
      return "Duraklatıldı";
    case "failed":
      return "Başarısız";
    case "cancelled":
      return "İptal edildi";
    case "completed":
      return "Tamamlandı";
    default:
      return progress.status_text || "İndiriliyor";
  }
}

interface SpeedSparklineProps {
  samples: number[];
  strokeColor: string;
  gradientId: string;
}

function SpeedSparkline({
  samples,
  strokeColor,
  gradientId,
}: SpeedSparklineProps) {
  const width = 186;
  const height = 44;
  const slots = 48;

  const { linePath, areaPath } = useMemo(() => {
    const padded =
      samples.length >= slots
        ? samples.slice(-slots)
        : [...Array(slots - samples.length).fill(0), ...samples];

    const peak = Math.max(...padded, 1024 * 1024); // min 1 MB/s scale so idle stays flat
    const pts = padded.map((v, idx) => {
      const x = (idx / (slots - 1)) * width;
      const ratio = Math.min(1, Math.max(0, v / peak));
      const y = height - 2 - ratio * (height - 8);
      return [x, y] as const;
    });

    const line = pts
      .map(
        ([x, y], i) =>
          `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`
      )
      .join(" ");
    const area = `${line} L${width},${height} L0,${height} Z`;
    return { linePath: line, areaPath: area };
  }, [samples]);

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      className="w-[140px] sm:w-[156px] h-[42px] shrink-0 overflow-visible"
      preserveAspectRatio="none"
    >
      <defs>
        <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={strokeColor} stopOpacity="0.28" />
          <stop offset="100%" stopColor={strokeColor} stopOpacity="0.0" />
        </linearGradient>
      </defs>
      <path d={areaPath} fill={`url(#${gradientId})`} />
      <path
        d={linePath}
        fill="none"
        stroke={strokeColor}
        strokeWidth="1.75"
        strokeLinejoin="round"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function DownloadsPage({
  progress,
  speedHistory,
  completedDownloads,
  library,
  runningGames,
  onPause,
  onResume,
  onCancel,
  onLaunchGame,
  onRemoveCompleted,
  onClearCompleted,
  onGoToSettings,
  onOpenFolder,
}: DownloadsPageProps) {
  const [detailsOpen, setDetailsOpen] = useState(false);

  const isActive =
    progress !== null &&
    [
      "analyzing",
      "staging",
      "downloading",
      "verifying",
      "cleaning",
      "paused",
    ].includes(progress.phase);

  const isFailedOrCancelled =
    progress !== null &&
    (progress.phase === "failed" || progress.phase === "cancelled");

  const showActiveCard = isActive || isFailedOrCancelled;

  const findGame = (appName: string) =>
    library.find((g) => g.app_name.toLowerCase() === appName.toLowerCase());

  const activeGame = progress ? findGame(progress.app_name) : undefined;
  const activeArtUrl =
    activeGame?.wide_art_url ?? activeGame?.box_art_url ?? null;

  const dlPercent =
    progress && progress.total_download_bytes > 0
      ? Math.min(
          100,
          (progress.downloaded_bytes / progress.total_download_bytes) * 100
        )
      : progress && progress.total_write_bytes > 0
      ? Math.min(
          100,
          (progress.written_bytes / progress.total_write_bytes) * 100
        )
      : progress?.phase === "completed"
      ? 100
      : 0;

  const activeDownloadSpeed = isActive && progress ? progress.download_speed_bps : 0;
  const activeWriteSpeed = isActive && progress ? progress.disk_speed_bps : 0;

  const peakDl = useMemo(
    () => (speedHistory.dl.length > 0 ? Math.max(...speedHistory.dl) : 0),
    [speedHistory.dl]
  );

  const primaryInstallPath =
    activeGame?.install_location ??
    library.find((g) => g.is_installed && g.install_location)?.install_location ??
    null;

  return (
    <div className="p-7 space-y-5 max-w-[1340px] mx-auto">
      {/* Top Header Row — Epic Games Downloads style */}
      <div className="flex items-center justify-between gap-4">
        <h1 className="text-[22px] font-semibold tracking-[-0.02em] text-[#f4f4f6]">
          İndirmeler
        </h1>

        <div className="flex items-center gap-1.5">
          <button
            onClick={onGoToSettings}
            title="İndirme ayarları"
            className="w-8 h-8 rounded-[6px] text-[#9b9ba8] hover:text-white hover:bg-white/[0.07] flex items-center justify-center transition-colors"
          >
            <Settings className="w-[17px] h-[17px]" />
          </button>
          {primaryInstallPath && (
            <button
              onClick={() => onOpenFolder(primaryInstallPath)}
              title="Kurulum klasörünü aç"
              className="w-8 h-8 rounded-[6px] text-[#9b9ba8] hover:text-white hover:bg-white/[0.07] flex items-center justify-center transition-colors"
            >
              <FolderOpen className="w-[17px] h-[17px]" />
            </button>
          )}
        </div>
      </div>

      {/* 2-Column Epic Games Layout: Left (Queue + Recently Completed) | Right (Speed Graph Card) */}
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_310px] gap-5 items-start">
        {/* LEFT COLUMN */}
        <div className="space-y-5 min-w-0">
          {/* Active Download Hero Card (with seamless left banner artwork + sleek progress bar) */}
          {showActiveCard && progress ? (
            <div className="rounded-[10px] bg-[#13141b] border border-white/[0.075] overflow-hidden">
              <div className="relative min-h-[108px] flex items-center">
                {/* Left seamless fading game artwork */}
                <div className="relative w-[180px] sm:w-[220px] self-stretch shrink-0 overflow-hidden bg-[#1e1e26]">
                  {activeArtUrl ? (
                    <img
                      src={activeArtUrl}
                      alt={progress.title}
                      className="absolute inset-0 w-full h-full object-cover object-center"
                    />
                  ) : (
                    <div className="absolute inset-0 flex items-center justify-center bg-[#1c1c24]">
                      {isFailedOrCancelled ? (
                        <AlertCircle className="w-7 h-7 text-[#e5484d]" />
                      ) : (
                        <Download className="w-7 h-7 text-[#4f6ef7]" />
                      )}
                    </div>
                  )}
                  <div className="absolute inset-0 bg-gradient-to-r from-transparent via-[#13141b]/55 to-[#13141b]" />
                </div>

                {/* Center progress bar & live ratios */}
                <div className="flex-1 min-w-0 py-4 pr-3 sm:pr-5 pl-2 flex items-center gap-4">
                  <div className="flex-1 min-w-0 space-y-2.5">
                    <div className="flex items-baseline justify-between gap-3">
                      <h2 className="text-[15.5px] font-semibold text-[#f4f4f6] truncate">
                        {progress.title}
                      </h2>
                      <span className="text-[12px] text-[#9b9ba8] tabular-nums shrink-0">
                        {formatBytes(progress.downloaded_bytes)} /{" "}
                        {formatBytes(progress.total_download_bytes)}
                      </span>
                    </div>

                    {/* Crisp download progress bar */}
                    <div className="w-full h-[6px] rounded-full bg-white/[0.08] overflow-hidden">
                      <div
                        className="h-full rounded-full transition-all duration-300"
                        style={{
                          width: `${Math.max(dlPercent, isActive ? 1.5 : 0)}%`,
                          background: isFailedOrCancelled
                            ? "#ef4444"
                            : progress.is_paused
                            ? "#656878"
                            : "#38bdf8",
                        }}
                      />
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-[#9b9ba8] tabular-nums">
                      <div className="flex items-center gap-2">
                        <span className="text-[#d4d4dc] font-medium">
                          {phaseLabel(progress)}
                        </span>
                        <span className="text-[#9b9ba8]">
                          %{Math.round(dlPercent)}
                        </span>
                        {progress.eta_seconds !== null &&
                          progress.eta_seconds > 0 &&
                          !progress.is_paused && (
                            <span className="text-[#7d7d8a]">
                              · {formatDuration(progress.eta_seconds)} kaldı
                            </span>
                          )}
                      </div>

                      <span className="text-[11.5px] text-[#7d7d8a]">
                        Disk: {formatBytes(progress.written_bytes)} /{" "}
                        {formatBytes(progress.total_write_bytes)}
                      </span>
                    </div>
                  </div>

                  {/* Action Controls (Pause / Cancel / Details) */}
                  <div className="flex items-center gap-1.5 shrink-0">
                    {isActive &&
                      (progress.is_paused ? (
                        <button
                          onClick={onResume}
                          title="Devam et"
                          className="w-9 h-9 rounded-[7px] bg-[#f4f4f6] hover:bg-white text-[#0b0c10] flex items-center justify-center transition-colors cursor-pointer"
                        >
                          <Play className="w-4 h-4 fill-current" />
                        </button>
                      ) : (
                        <button
                          onClick={onPause}
                          title="Duraklat"
                          className="w-9 h-9 rounded-[7px] bg-white/[0.08] hover:bg-white/[0.14] text-[#f4f4f6] flex items-center justify-center transition-colors"
                        >
                          <Pause className="w-4 h-4" />
                        </button>
                      ))}

                    {isActive && (
                      <button
                        onClick={onCancel}
                        title="İndirmeyi iptal et"
                        className="w-9 h-9 rounded-[7px] bg-white/[0.05] hover:bg-[#e5484d]/20 text-[#9b9ba8] hover:text-[#e5484d] flex items-center justify-center transition-colors"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    )}

                    <button
                      onClick={() => setDetailsOpen((v) => !v)}
                      title="Ayrıntılar"
                      className={`w-9 h-9 rounded-[7px] flex items-center justify-center transition-colors ${
                        detailsOpen
                          ? "bg-white/[0.12] text-white"
                          : "text-[#9b9ba8] hover:text-white hover:bg-white/[0.06]"
                      }`}
                    >
                      <MoreHorizontal className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              </div>

              {/* Expandable Technical Details Drawer */}
              {(detailsOpen || progress.error) && (
                <div className="px-5 py-3 bg-[#0e0f14] border-t border-white/[0.06] space-y-2 text-[12px]">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[#8a8a98] tabular-nums">
                    <span>
                      Dosya:{" "}
                      <strong className="text-[#d4d4dc]">
                        {progress.completed_files}/{progress.total_files}
                      </strong>
                    </span>
                    {progress.reused_bytes > 0 && (
                      <span className="text-[#2ecc71]">
                        Diskten korunan: {formatBytes(progress.reused_bytes)}
                      </span>
                    )}
                    <span>{progress.status_text}</span>
                  </div>
                  {progress.current_file && (
                    <div className="text-[11px] font-mono text-[#6e6e7c] truncate">
                      {progress.current_file}
                    </div>
                  )}
                  {progress.error && (
                    <div className="p-2.5 rounded-[6px] bg-[#e5484d]/10 border border-[#e5484d]/25 text-[#f59c9f]">
                      {progress.error}
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="rounded-[10px] bg-[#13141b] border border-white/[0.07] px-6 py-7 flex items-center justify-between gap-4">
              <div className="flex items-center gap-3.5">
                <div className="w-10 h-10 rounded-[8px] bg-[#0e0f14] border border-white/[0.07] flex items-center justify-center text-[#787b8a]">
                  <Download className="w-5 h-5" />
                </div>
                <div>
                  <div className="text-[14px] font-medium text-[#e4e6ef]">
                    Aktif indirme yok
                  </div>
                  <div className="text-[12.5px] text-[#787b8a] mt-0.5">
                    Bir oyun indirdiğinizde veya güncellediğinizde ilerleme
                    burada görünür.
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Recently Completed Section ("Yakın zamanda tamamlananlar") */}
          <section className="rounded-[10px] bg-[#13141b] border border-white/[0.07] overflow-hidden">
            <div className="px-5 py-3.5 border-b border-white/[0.06] flex items-center justify-between">
              <div className="flex items-center gap-2">
                <h2 className="text-[14px] font-semibold text-[#f4f4f6]">
                  Yakın zamanda tamamlananlar
                </h2>
                {completedDownloads.length > 0 && (
                  <span className="text-[12px] text-[#7d7d8a] tabular-nums">
                    {completedDownloads.length}
                  </span>
                )}
              </div>

              {completedDownloads.length > 0 && (
                <button
                  onClick={onClearCompleted}
                  className="text-[12.5px] text-[#8a8a98] hover:text-[#f4f4f6] transition-colors"
                >
                  Listeyi temizle
                </button>
              )}
            </div>

            {completedDownloads.length === 0 ? (
              <div className="px-5 py-9 text-center text-[12.5px] text-[#6e6e7c]">
                Tamamlanan indirmeler burada oyun kapak görseli ve boyut
                özetiyle listelenir.
              </div>
            ) : (
              <div className="divide-y divide-white/[0.06]">
                {completedDownloads.map((item) => {
                  const libGame = findGame(item.app_name);
                  const artUrl =
                    libGame?.wide_art_url ??
                    libGame?.box_art_url ??
                    item.art_url ??
                    null;
                  const isRunning = runningGames.some(
                    (r) =>
                      r.app_name.toLowerCase() === item.app_name.toLowerCase()
                  );
                  const canPlay = Boolean(libGame?.is_installed);

                  return (
                    <div
                      key={item.id}
                      className="relative min-h-[88px] flex items-center hover:bg-white/[0.02] transition-colors"
                    >
                      {/* Seamless Left Game Cover Art */}
                      <div className="relative w-[150px] sm:w-[176px] self-stretch shrink-0 overflow-hidden bg-[#1e1e26]">
                        {artUrl ? (
                          <img
                            src={artUrl}
                            alt={item.title}
                            className="absolute inset-0 w-full h-full object-cover object-center"
                          />
                        ) : (
                          <div className="absolute inset-0 flex items-center justify-center bg-[#1c1c24]">
                            <CheckCircle2 className="w-6 h-6 text-[#2ecc71]" />
                          </div>
                        )}
                        <div className="absolute inset-0 bg-gradient-to-r from-transparent via-[#13141b]/55 to-[#13141b]" />
                      </div>

                      {/* Info + Downloaded GB / Total GB */}
                      <div className="flex-1 min-w-0 py-3.5 px-3 sm:px-4 flex flex-wrap sm:flex-nowrap items-center justify-between gap-3">
                        <div className="min-w-0 space-y-1">
                          <div className="flex items-center gap-2">
                            <h3 className="text-[14.5px] font-semibold text-[#f4f4f6] truncate">
                              {item.title}
                            </h3>
                            <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[#2ecc71]">
                              <CheckCircle2 className="w-3 h-3" />
                              Tamamlandı
                            </span>
                          </div>

                          <div className="flex flex-wrap items-center gap-x-3.5 gap-y-0.5 text-[12px] text-[#b4b4c0] tabular-nums">
                            <span>
                              İndirilen:{" "}
                              <strong className="text-[#f4f4f6] font-medium">
                                {formatBytes(item.downloaded_bytes)}
                              </strong>{" "}
                              / {formatBytes(item.total_download_bytes)}
                            </span>
                            {item.total_write_bytes > 0 && (
                              <span className="text-[#8a8a98]">
                                Disk: {formatBytes(item.written_bytes)} /{" "}
                                {formatBytes(item.total_write_bytes)}
                              </span>
                            )}
                          </div>

                          <div className="flex flex-wrap items-center gap-x-2 text-[11px] text-[#7d7d8a] tabular-nums">
                            <span>{formatCompletedTime(item.completed_at)}</span>
                            <span>·</span>
                            <span>{item.total_files} dosya</span>
                            {item.reused_bytes > 0 && (
                              <>
                                <span>·</span>
                                <span className="text-[#2ecc71]">
                                  {formatBytes(item.reused_bytes)} diskten
                                  korundu
                                </span>
                              </>
                            )}
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5 shrink-0">
                          {canPlay && (
                            <button
                              onClick={() => onLaunchGame(item.app_name)}
                              disabled={isRunning}
                              className="h-8 px-3.5 rounded-[7px] bg-[#f4f4f6] hover:bg-white disabled:opacity-45 text-[#0b0c10] text-[12px] font-semibold flex items-center gap-1.5 transition-colors cursor-pointer"
                            >
                              <Play className="w-3.5 h-3.5 fill-current" />
                              {isRunning ? "Çalışıyor" : "Oyna"}
                            </button>
                          )}
                          <button
                            onClick={() => onRemoveCompleted(item.id)}
                            title="Listeden kaldır"
                            className="w-8 h-8 rounded-[6px] bg-white/[0.04] hover:bg-white/[0.1] text-[#7d7d8a] hover:text-white flex items-center justify-center transition-colors"
                          >
                            <X className="w-4 h-4" />
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>

        {/* RIGHT COLUMN: Live Speed Telemetry Card ("İndirme hızı") */}
        <aside className="rounded-[10px] bg-[#13141b] border border-white/[0.07] p-5 space-y-5 xl:sticky xl:top-6">
          <h2 className="text-[14.5px] font-semibold text-[#f4f4f6]">
            İndirme hızı
          </h2>

          {/* Download Speed Row + Blue/Indigo Sparkline */}
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-[13px] font-medium text-[#d4d4dc]">
                <Download className="w-3.5 h-3.5 text-[#5b7cfa]" />
                <span>İndirme</span>
              </div>
              <div className="text-[14px] font-semibold text-[#f4f4f6] tabular-nums mt-1">
                {formatSpeed(activeDownloadSpeed)}
              </div>
              {peakDl > 0 && (
                <div className="text-[11px] text-[#6e6e7c] tabular-nums mt-0.5">
                  Tepe: {formatSpeed(peakDl)}
                </div>
              )}
            </div>

            <SpeedSparkline
              samples={speedHistory.dl}
              strokeColor="#5b7cfa"
              gradientId="dlSpeedGrad"
            />
          </div>

          {/* Write Speed Row + Rose/Magenta Sparkline */}
          <div className="flex items-center justify-between gap-3 pt-1">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-[13px] font-medium text-[#d4d4dc]">
                <HardDrive className="w-3.5 h-3.5 text-[#d9468f]" />
                <span>Yazma</span>
              </div>
              <div className="text-[14px] font-semibold text-[#f4f4f6] tabular-nums mt-1">
                {formatSpeed(activeWriteSpeed)}
              </div>
            </div>

            <SpeedSparkline
              samples={speedHistory.wr}
              strokeColor="#d9468f"
              gradientId="wrSpeedGrad"
            />
          </div>

          {/* Subtle Live Session Summary Footer */}
          {progress && isActive && (
            <div className="pt-4 border-t border-white/[0.06] grid grid-cols-2 gap-3 text-[12px]">
              <div className="min-w-0">
                <div className="text-[#7d7d8a] text-[11px] truncate">
                  Diskten korunan
                </div>
                <div className="text-[#2ecc71] font-medium tabular-nums mt-0.5 truncate">
                  {formatBytes(progress.reused_bytes)}
                </div>
              </div>
              <div className="min-w-0">
                <div className="text-[#7d7d8a] text-[11px] truncate">
                  Dosya
                </div>
                <div className="text-[#e4e4ea] font-medium tabular-nums mt-0.5 truncate">
                  {progress.completed_files} / {progress.total_files}
                </div>
              </div>
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}
