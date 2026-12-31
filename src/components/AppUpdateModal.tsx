import { AlertTriangle, ArrowDownCircle, CheckCircle2, RefreshCw, Sparkles, X } from "lucide-react";
import type { AppUpdateInfo, AppUpdateProgressEvent } from "../types";
import { formatBytes, formatSpeed } from "../utils";

interface AppUpdateModalProps {
  open: boolean;
  update: AppUpdateInfo | null;
  installing: boolean;
  progress: AppUpdateProgressEvent | null;
  error: string | null;
  onInstall: () => void;
  onLater: () => void;
}

export function AppUpdateModal({
  open,
  update,
  installing,
  progress,
  error,
  onInstall,
  onLater,
}: AppUpdateModalProps) {
  if (!open || !update || !update.update_available || !update.latest_version) {
    return null;
  }

  const pct = progress?.percent ?? 0;
  const isBusy = installing;

  return (
    <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="w-full max-w-[460px] rounded-[14px] bg-[#141722] border border-[#f59e0b]/35 shadow-[0_24px_70px_rgba(0,0,0,0.85)] overflow-hidden">
        {/* Top Glowing Amber Accent Bar */}
        <div className="h-[3px] bg-gradient-to-r from-[#f59e0b] via-[#fbbf24] to-[#f59e0b]" />

        <div className="p-5 space-y-4">
          {/* Header */}
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="w-11 h-11 rounded-[11px] bg-[#f59e0b]/15 border border-[#f59e0b]/40 flex items-center justify-center shrink-0 shadow-[0_0_20px_rgba(245,158,11,0.22)]">
                <Sparkles className="w-5 h-5 text-[#fbbf24]" />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <h2 className="text-[16px] font-bold text-white tracking-[-0.01em]">
                    Yeni Güncelleme Mevcut
                  </h2>
                </div>
                <div className="flex items-center gap-1.5 text-[12px] text-[#9aa3b8] mt-0.5">
                  <span className="font-mono">v{update.current_version}</span>
                  <span>→</span>
                  <span className="font-mono font-semibold text-[#fbbf24]">
                    v{update.latest_version}
                  </span>
                  {update.size_bytes ? (
                    <>
                      <span>•</span>
                      <span>{formatBytes(update.size_bytes)}</span>
                    </>
                  ) : null}
                </div>
              </div>
            </div>

            {!isBusy && (
              <button
                type="button"
                onClick={onLater}
                title="Daha Sonra"
                className="w-7 h-7 rounded-[7px] flex items-center justify-center text-[#8a92a6] hover:text-white hover:bg-white/[0.08] transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>

          {/* Release Notes */}
          {update.notes.trim() && (
            <div className="rounded-[9px] bg-[#0d1018] border border-white/[0.07] p-3.5 max-h-40 overflow-y-auto">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-[#8e97ad] mb-1.5">
                Yenilikler
              </div>
              <div className="text-[12.5px] text-[#d9dfec] leading-relaxed whitespace-pre-wrap">
                {update.notes.trim()}
              </div>
            </div>
          )}

          {/* Live Download & Verification Progress */}
          {isBusy && (
            <div className="rounded-[9px] bg-[#0d1018] border border-[#f59e0b]/25 p-3.5 space-y-2.5">
              <div className="flex items-center justify-between text-[12px]">
                <span className="text-[#f4f4f6] font-medium flex items-center gap-2">
                  {progress?.phase === "installing" ? (
                    <CheckCircle2 className="w-4 h-4 text-[#2ecc71]" />
                  ) : (
                    <RefreshCw className="w-3.5 h-3.5 text-[#fbbf24] animate-spin" />
                  )}
                  {progress?.message ?? "Güncelleme indiriliyor..."}
                </span>
                <span className="font-mono font-semibold text-[#fbbf24] tabular-nums">
                  %{pct}
                </span>
              </div>

              <div className="w-full h-2 rounded-full bg-white/[0.08] overflow-hidden">
                <div
                  className="h-full rounded-full bg-gradient-to-r from-[#f59e0b] to-[#fbbf24] transition-all duration-150"
                  style={{ width: `${Math.max(4, pct)}%` }}
                />
              </div>

              {progress && progress.total_bytes > 0 && (
                <div className="flex items-center justify-between text-[11px] text-[#8e97ad] font-mono tabular-nums">
                  <span>
                    {formatBytes(progress.downloaded_bytes)} /{" "}
                    {formatBytes(progress.total_bytes)}
                  </span>
                  {progress.speed_bps > 0 && (
                    <span>{formatSpeed(progress.speed_bps)}</span>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Error Banner */}
          {error && (
            <div className="rounded-[8px] bg-[#e5484d]/12 border border-[#e5484d]/35 p-3 flex items-start gap-2.5 text-[12px] text-[#ff9b9e]">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-[#e5484d]" />
              <span className="break-words">{error}</span>
            </div>
          )}

          {/* Footer Buttons */}
          <div className="flex items-center justify-end gap-2.5 pt-1">
            {!isBusy && (
              <button
                type="button"
                onClick={onLater}
                className="h-9 px-4 rounded-[8px] bg-white/[0.06] hover:bg-white/[0.11] text-[13px] font-medium text-[#d2d7e4] transition-colors"
              >
                Daha Sonra
              </button>
            )}
            <button
              type="button"
              disabled={isBusy}
              onClick={onInstall}
              className="h-9 px-4 rounded-[8px] bg-gradient-to-r from-[#f59e0b] to-[#eab308] hover:from-[#fbbf24] hover:to-[#facc15] disabled:opacity-55 text-[#111216] text-[13px] font-bold flex items-center gap-2 shadow-[0_6px_22px_rgba(245,158,11,0.3)] transition-all"
            >
              <ArrowDownCircle className="w-4 h-4 stroke-[2.2]" />
              {isBusy ? "Güncelleniyor..." : "Şimdi İndir ve Kur"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
