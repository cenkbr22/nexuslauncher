import { useEffect, useState } from "react";
import {
  X,
  ShieldCheck,
  AlertTriangle,
  CheckCircle2,
  Loader2,
  Trash2,
  Wrench,
  RefreshCw,
  FolderOpen,
  ChevronDown,
  ChevronUp,
  Sliders,
  UserCheck,
  Clock,
  Check,
} from "lucide-react";
import type { AccountSummary, LibraryGame, VerifyReport } from "../types";
import { formatBytes, formatPlaytime } from "../utils";
import { AccountAvatar } from "./AccountAvatar";

// ── Verify File Integrity Modal ──────────────────────────────────────────────

interface VerifyGameModalProps {
  game: LibraryGame | null;
  loading: boolean;
  report: VerifyReport | null;
  error: string | null;
  repairing: boolean;
  onClose: () => void;
  onRetry: () => void;
  onRepair: () => void;
}

export function VerifyGameModal({
  game,
  loading,
  report,
  error,
  repairing,
  onClose,
  onRetry,
  onRepair,
}: VerifyGameModalProps) {
  const [showFiles, setShowFiles] = useState(false);

  useEffect(() => {
    setShowFiles(false);
  }, [game?.app_name, report]);

  if (!game) return null;

  const brokenCount = report
    ? report.missing_files + report.corrupted_files
    : 0;
  const allIntact = report !== null && brokenCount === 0;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
      <div className="w-full max-w-[500px] rounded-[12px] bg-[#18181d] border border-white/[0.11] shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-white/[0.07]">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-[7px] bg-[#0078f2]/15 border border-[#0078f2]/30 flex items-center justify-center shrink-0">
              <ShieldCheck className="w-4 h-4 text-[#58a6ff]" />
            </div>
            <div className="min-w-0">
              <h2 className="text-[15.5px] font-semibold text-[#f4f4f6] truncate">
                Dosya Bütünlüğünü Doğrula
              </h2>
              <p className="text-[12px] text-[#8e8e9c] truncate">
                {game.title}
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            disabled={loading || repairing}
            className="w-8 h-8 rounded-[6px] flex items-center justify-center text-[#9b9ba8] hover:text-white hover:bg-white/[0.07] disabled:opacity-40 shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 space-y-4">
          {game.install_location && (
            <div className="px-3 py-2 rounded-[6px] bg-[#101014] border border-white/[0.07] flex items-center gap-2 text-[11.5px] font-mono text-[#9b9ba8]">
              <FolderOpen className="w-3.5 h-3.5 text-[#656572] shrink-0" />
              <span className="truncate" title={game.install_location}>
                {game.install_location}
              </span>
            </div>
          )}

          {loading ? (
            <div className="py-8 flex flex-col items-center justify-center text-center gap-3">
              <div className="w-11 h-11 rounded-full bg-[#0078f2]/12 border border-[#0078f2]/25 flex items-center justify-center">
                <Loader2 className="w-5 h-5 animate-spin text-[#0078f2]" />
              </div>
              <div className="space-y-1">
                <div className="text-[13.5px] font-semibold text-[#f4f4f6]">
                  Dosyalar SHA-1 ile taranıyor...
                </div>
                <p className="text-[12px] text-[#8e8e9c] max-w-xs">
                  Tüm kurulu dosyalar Epic manifestiyle karşılaştırılıyor. Büyük
                  oyunlarda birkaç saniye sürebilir.
                </p>
              </div>
            </div>
          ) : error ? (
            <div className="p-3.5 rounded-[8px] bg-[#e5484d]/10 border border-[#e5484d]/25 text-[#f59c9f] text-[12.5px] flex items-start gap-2.5">
              <AlertTriangle className="w-4 h-4 text-[#e5484d] shrink-0 mt-0.5" />
              <div className="space-y-1 min-w-0">
                <div className="font-semibold text-[#f4f4f6]">
                  Doğrulama tamamlanamadı
                </div>
                <div className="break-words">{error}</div>
              </div>
            </div>
          ) : allIntact && report ? (
            <div className="space-y-3.5">
              <div className="p-3.5 rounded-[8px] bg-[#2ecc71]/10 border border-[#2ecc71]/25 flex items-center gap-3">
                <CheckCircle2 className="w-5 h-5 text-[#2ecc71] shrink-0" />
                <div>
                  <div className="text-[13.5px] font-semibold text-[#f4f4f6]">
                    Tüm dosyalar sağlam
                  </div>
                  <div className="text-[12px] text-[#9edbb8]">
                    Eksik veya bozuk dosya tespit edilmedi.
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-3 rounded-[8px] bg-[#121216] border border-white/[0.07] divide-x divide-white/[0.06] text-center">
                <div className="p-3">
                  <div className="text-[11px] text-[#7d7d8a]">Toplam Dosya</div>
                  <div className="text-[15px] font-semibold text-[#f4f4f6] tabular-nums mt-0.5">
                    {report.total_files.toLocaleString("tr-TR")}
                  </div>
                </div>
                <div className="p-3">
                  <div className="text-[11px] text-[#7d7d8a]">Sağlam</div>
                  <div className="text-[15px] font-semibold text-[#2ecc71] tabular-nums mt-0.5">
                    {report.intact_files.toLocaleString("tr-TR")}
                  </div>
                </div>
                <div className="p-3">
                  <div className="text-[11px] text-[#7d7d8a]">Eksik / Bozuk</div>
                  <div className="text-[15px] font-semibold text-[#9b9ba8] tabular-nums mt-0.5">
                    0
                  </div>
                </div>
              </div>
            </div>
          ) : report ? (
            <div className="space-y-3.5">
              <div className="p-3.5 rounded-[8px] bg-[#f0a500]/10 border border-[#f0a500]/30 flex items-start gap-3">
                <AlertTriangle className="w-5 h-5 text-[#f0a500] shrink-0 mt-0.5" />
                <div>
                  <div className="text-[13.5px] font-semibold text-[#f4f4f6]">
                    {brokenCount.toLocaleString("tr-TR")} eksik veya bozuk dosya
                    bulundu
                  </div>
                  <div className="text-[12px] text-[#d6be86] mt-0.5">
                    Onar dediğinde yalnızca sorunlu bloklar indirilir, sağlam
                    dosyalara dokunulmaz.
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-4 rounded-[8px] bg-[#121216] border border-white/[0.07] divide-x divide-white/[0.06] text-center">
                <div className="p-2.5">
                  <div className="text-[10.5px] text-[#7d7d8a]">Sağlam</div>
                  <div className="text-[14px] font-semibold text-[#2ecc71] tabular-nums mt-0.5">
                    {report.intact_files.toLocaleString("tr-TR")}
                  </div>
                </div>
                <div className="p-2.5">
                  <div className="text-[10.5px] text-[#7d7d8a]">Eksik</div>
                  <div className="text-[14px] font-semibold text-[#f0a500] tabular-nums mt-0.5">
                    {report.missing_files.toLocaleString("tr-TR")}
                  </div>
                </div>
                <div className="p-2.5">
                  <div className="text-[10.5px] text-[#7d7d8a]">Bozuk</div>
                  <div className="text-[14px] font-semibold text-[#e5484d] tabular-nums mt-0.5">
                    {report.corrupted_files.toLocaleString("tr-TR")}
                  </div>
                </div>
                <div className="p-2.5">
                  <div className="text-[10.5px] text-[#7d7d8a]">Onarım</div>
                  <div className="text-[13.5px] font-semibold text-[#f4f4f6] tabular-nums mt-0.5">
                    {formatBytes(report.repair_download_bytes)}
                  </div>
                </div>
              </div>

              {report.broken_filenames.length > 0 && (
                <div className="rounded-[8px] bg-[#121216] border border-white/[0.07] overflow-hidden">
                  <button
                    type="button"
                    onClick={() => setShowFiles((v) => !v)}
                    className="w-full px-3 py-2 flex items-center justify-between text-[12px] font-medium text-[#c8c8d2] hover:bg-white/[0.03] transition-colors"
                  >
                    <span>
                      Sorunlu dosyaları göster ({report.broken_filenames.length})
                    </span>
                    {showFiles ? (
                      <ChevronUp className="w-3.5 h-3.5 text-[#8e8e9c]" />
                    ) : (
                      <ChevronDown className="w-3.5 h-3.5 text-[#8e8e9c]" />
                    )}
                  </button>
                  {showFiles && (
                    <div className="max-h-36 overflow-y-auto border-t border-white/[0.06] px-3 py-2 space-y-1 font-mono text-[11px] text-[#9b9ba8]">
                      {report.broken_filenames.slice(0, 100).map((f) => (
                        <div key={f} className="truncate" title={f}>
                          {f}
                        </div>
                      ))}
                      {report.broken_filenames.length > 100 && (
                        <div className="text-[#7d7d8a] pt-1">
                          +{report.broken_filenames.length - 100} dosya daha...
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : null}
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 border-t border-white/[0.07] bg-[#141418] flex items-center justify-end gap-2.5">
          {error && (
            <button
              onClick={onRetry}
              disabled={loading}
              className="h-9 px-3.5 rounded-[6px] bg-[#24242b] hover:bg-[#2e2e37] text-[#f4f4f6] text-[12.5px] font-medium flex items-center gap-1.5 transition-colors"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Tekrar Dene
            </button>
          )}
          <button
            onClick={onClose}
            disabled={loading || repairing}
            className="h-9 px-4 rounded-[6px] text-[13px] font-medium text-[#c8c8d2] hover:text-white hover:bg-white/[0.06] disabled:opacity-40 transition-colors"
          >
            {allIntact ? "Tamam" : "Kapat"}
          </button>
          {report && brokenCount > 0 && (
            <button
              onClick={onRepair}
              disabled={repairing}
              className="h-9 px-4 rounded-[6px] bg-[#0078f2] hover:bg-[#1a88ff] disabled:opacity-50 text-white text-[13px] font-semibold flex items-center gap-2 transition-colors"
            >
              {repairing ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Wrench className="w-3.5 h-3.5" />
              )}
              Dosyaları Onar
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

// ── Uninstall Confirmation Modal ─────────────────────────────────────────────

export type UninstallTarget =
  | { kind: "game"; game: LibraryGame }
  | { kind: "addon"; tag: string; label: string; installLocation?: string | null };

interface UninstallGameModalProps {
  target: UninstallTarget | null;
  deleting: boolean;
  error: string | null;
  onClose: () => void;
  onConfirm: (deleteFiles: boolean) => void;
}

export function UninstallGameModal({
  target,
  deleting,
  error,
  onClose,
  onConfirm,
}: UninstallGameModalProps) {
  const [deleteFiles, setDeleteFiles] = useState(true);

  useEffect(() => {
    setDeleteFiles(true);
  }, [target]);

  if (!target) return null;

  const isAddon = target.kind === "addon";
  const title = isAddon ? target.label : target.game.title;
  const installLocation = isAddon
    ? target.installLocation
    : target.game.install_location;
  const installSize = isAddon ? 0 : target.game.install_size;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
      <div className="w-full max-w-[460px] rounded-[12px] bg-[#18181d] border border-white/[0.11] shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-white/[0.07]">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-[7px] bg-[#e5484d]/15 border border-[#e5484d]/30 flex items-center justify-center shrink-0">
              <Trash2 className="w-4 h-4 text-[#e5484d]" />
            </div>
            <div className="min-w-0">
              <h2 className="text-[15.5px] font-semibold text-[#f4f4f6] truncate">
                {isAddon ? "Eklentiyi Kaldır" : "Oyunu Kaldır"}
              </h2>
              <p className="text-[12px] text-[#8e8e9c] truncate">{title}</p>
            </div>
          </div>
          <button
            onClick={onClose}
            disabled={deleting}
            className="w-8 h-8 rounded-[6px] flex items-center justify-center text-[#9b9ba8] hover:text-white hover:bg-white/[0.07] disabled:opacity-40 shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 space-y-4">
          <p className="text-[13px] text-[#c8c8d2] leading-relaxed">
            {isAddon ? (
              <>
                <span className="font-semibold text-white">{title}</span>{" "}
                eklentisini kaldırmak istediğine emin misin? Fortnite ana oyun
                dosyalarına dokunulmaz.
              </>
            ) : (
              <>
                <span className="font-semibold text-white">{title}</span>{" "}
                oyununu bu bilgisayardan kaldırmak istediğine emin misin?
              </>
            )}
          </p>

          {(installLocation || installSize > 0) && (
            <div className="rounded-[8px] bg-[#121216] border border-white/[0.07] p-3 space-y-1.5 text-[12px]">
              {installLocation && (
                <div className="flex items-center justify-between gap-3">
                  <span className="text-[#7d7d8a] shrink-0">Klasör</span>
                  <span
                    className="font-mono text-[11.5px] text-[#d4d4dc] truncate"
                    title={installLocation}
                  >
                    {installLocation}
                  </span>
                </div>
              )}
              {installSize > 0 && (
                <div className="flex items-center justify-between gap-3">
                  <span className="text-[#7d7d8a]">Açılacak disk alanı</span>
                  <span className="font-semibold text-[#2ecc71] tabular-nums">
                    ~{formatBytes(installSize)}
                  </span>
                </div>
              )}
            </div>
          )}

          <label className="flex items-start gap-2.5 p-3 rounded-[8px] bg-[#121216] border border-white/[0.07] hover:border-white/[0.14] cursor-pointer transition-colors">
            <input
              type="checkbox"
              checked={deleteFiles}
              disabled={deleting}
              onChange={(e) => setDeleteFiles(e.target.checked)}
              className="mt-0.5 w-4 h-4 rounded accent-[#e5484d] cursor-pointer"
            />
            <div className="space-y-0.5">
              <div className="text-[12.5px] font-medium text-[#f4f4f6]">
                Diskteki oyun dosyalarını da kalıcı olarak sil
              </div>
              <div className="text-[11.5px] text-[#8e8e9c]">
                {deleteFiles
                  ? "Kurulum klasöründeki dosyalar tamamen silinir ve disk alanı hemen geri verilir."
                  : "Dosyalar diskte kalır, yalnızca launcher kaydı kaldırılır."}
              </div>
            </div>
          </label>

          {error && (
            <div className="p-3 rounded-[8px] bg-[#e5484d]/10 border border-[#e5484d]/25 text-[#f59c9f] text-[12px] flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-[#e5484d] shrink-0 mt-0.5" />
              <span className="break-words">{error}</span>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 border-t border-white/[0.07] bg-[#141418] flex items-center justify-end gap-2.5">
          <button
            onClick={onClose}
            disabled={deleting}
            className="h-9 px-4 rounded-[6px] text-[13px] font-medium text-[#c8c8d2] hover:text-white hover:bg-white/[0.06] disabled:opacity-40 transition-colors"
          >
            İptal
          </button>
          <button
            onClick={() => onConfirm(deleteFiles)}
            disabled={deleting}
            className="h-9 px-4 rounded-[6px] bg-[#e5484d] hover:bg-[#f0585d] disabled:opacity-50 text-white text-[13px] font-semibold flex items-center gap-2 transition-colors"
          >
            {deleting ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Trash2 className="w-3.5 h-3.5" />
            )}
            {deleting
              ? "Kaldırılıyor..."
              : deleteFiles
              ? "Kalıcı Olarak Sil"
              : "Kayıttan Kaldır"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Per-Game Settings Modal (Pinned Account, Launch Args & Playtime) ─────────

interface GameSettingsModalProps {
  game: LibraryGame | null;
  accounts: AccountSummary[];
  saving: boolean;
  onClose: () => void;
  onSave: (
    appName: string,
    customArgs: string,
    preferredAccountId: string | null
  ) => Promise<void>;
}

const FN_QUICK_ARGS = ["-nosplash", "-USEALLAVAILABLECORES", "-d3d11", "-d3d12"];

export function GameSettingsModal({
  game,
  accounts,
  saving,
  onClose,
  onSave,
}: GameSettingsModalProps) {
  const [args, setArgs] = useState("");
  const [preferredId, setPreferredId] = useState<string>("");

  useEffect(() => {
    if (game) {
      setArgs(game.custom_launch_args ?? "");
      setPreferredId(game.preferred_account_id ?? "");
    }
  }, [game]);

  if (!game) return null;

  const playtimeLabel = formatPlaytime(game.total_playtime_secs);
  const lastPlayedLabel = game.last_played_at
    ? new Date(game.last_played_at).toLocaleString("tr-TR", {
        day: "2-digit",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      })
    : null;

  const toggleFlag = (flag: string) => {
    const tokens = args.split(/\s+/).filter(Boolean);
    const next = tokens.includes(flag)
      ? tokens.filter((t) => t !== flag)
      : [...tokens, flag];
    setArgs(next.join(" "));
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-[500px] rounded-[12px] bg-[#18181d] border border-white/[0.11] shadow-2xl overflow-hidden"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-white/[0.07]">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-[7px] bg-[#0078f2]/15 border border-[#0078f2]/30 flex items-center justify-center shrink-0">
              <Sliders className="w-4 h-4 text-[#58a6ff]" />
            </div>
            <div className="min-w-0">
              <h2 className="text-[15.5px] font-semibold text-[#f4f4f6] truncate">
                Oyun Ayarları
              </h2>
              <p className="text-[12px] text-[#8e8e9c] truncate">
                {game.title}
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            disabled={saving}
            className="w-8 h-8 rounded-[6px] flex items-center justify-center text-[#9b9ba8] hover:text-white hover:bg-white/[0.07] disabled:opacity-40 shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 space-y-5">
          {/* Playtime & Folder Summary */}
          {(playtimeLabel || lastPlayedLabel || game.install_location) && (
            <div className="rounded-[8px] bg-[#121216] border border-white/[0.07] p-3 space-y-2 text-[12px]">
              {(playtimeLabel || lastPlayedLabel) && (
                <div className="flex items-center justify-between gap-3">
                  <span className="text-[#7d7d8a] flex items-center gap-1.5">
                    <Clock className="w-3.5 h-3.5 text-[#58a6ff]" />
                    Oynama Süresi
                  </span>
                  <span className="text-[#f4f4f6] font-medium tabular-nums">
                    {playtimeLabel || "Yeni"}
                    {lastPlayedLabel ? (
                      <span className="text-[#7d7d8a] font-normal">
                        {" "}
                        · Son: {lastPlayedLabel}
                      </span>
                    ) : null}
                  </span>
                </div>
              )}
              {game.install_location && (
                <div className="flex items-center justify-between gap-3">
                  <span className="text-[#7d7d8a] shrink-0">Klasör</span>
                  <span
                    className="font-mono text-[11px] text-[#b4b4c0] truncate"
                    title={game.install_location}
                  >
                    {game.install_location}
                  </span>
                </div>
              )}
            </div>
          )}

          {/* Per-Game Default Account Selector */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <label className="text-[13px] font-medium text-[#f4f4f6] flex items-center gap-1.5">
                <UserCheck className="w-3.5 h-3.5 text-[#38bdf8]" />
                Varsayılan Başlatma Hesabı
              </label>
              <span className="text-[11px] text-[#7d7d8a]">
                Oyun bazlı otomatik hesap
              </span>
            </div>
            <p className="text-[11.5px] text-[#8e8e9c] leading-relaxed">
              Bu oyuna özel bir Epic hesabı sabitleyebilirsin. Sabitlenen oyunlar
              aktif hesabın farklı olsa bile her zaman seçtiğin hesapla açılır.
            </p>
            <div className="grid grid-cols-1 gap-1.5 max-h-44 overflow-y-auto pr-0.5">
              <button
                type="button"
                onClick={() => setPreferredId("")}
                className={`w-full px-3 py-2 rounded-[7px] border text-left flex items-center justify-between transition-colors ${
                  preferredId === ""
                    ? "bg-[#0078f2]/15 border-[#0078f2]/55 text-white"
                    : "bg-[#121216] border-white/[0.07] text-[#c8c8d2] hover:border-white/[0.18]"
                }`}
              >
                <div>
                  <div className="text-[12.5px] font-medium">
                    Aktif Hesabı Kullan (Varsayılan)
                  </div>
                  <div className="text-[11px] text-[#7d7d8a]">
                    Launcher&apos;da o an hangi hesap seçiliyse onunla açar
                  </div>
                </div>
                {preferredId === "" && (
                  <Check className="w-4 h-4 text-[#38bdf8] shrink-0" />
                )}
              </button>

              {accounts.map((acc) => {
                const selected = preferredId === acc.account_id;
                return (
                  <button
                    key={acc.account_id}
                    type="button"
                    onClick={() => setPreferredId(acc.account_id)}
                    className={`w-full px-3 py-2 rounded-[7px] border text-left flex items-center justify-between gap-2.5 transition-colors ${
                      selected
                        ? "bg-[#0078f2]/15 border-[#0078f2]/55 text-white"
                        : "bg-[#121216] border-white/[0.07] text-[#c8c8d2] hover:border-white/[0.18]"
                    }`}
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <AccountAvatar account={acc} size="sm" />
                      <div className="min-w-0">
                        <div className="text-[12.5px] font-medium truncate">
                          {acc.display_name}
                        </div>
                        <div className="text-[11px] text-[#7d7d8a] truncate">
                          {acc.skin_name || "Epic Hesabı"}
                        </div>
                      </div>
                    </div>
                    {selected && (
                      <Check className="w-4 h-4 text-[#38bdf8] shrink-0" />
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Launch Arguments */}
          <div className="space-y-2">
            <label className="text-[13px] font-medium text-[#f4f4f6]">
              Başlatma Argümanları
            </label>
            <input
              type="text"
              value={args}
              onChange={(e) => setArgs(e.target.value)}
              placeholder={
                game.is_fortnite
                  ? "-nosplash -USEALLAVAILABLECORES"
                  : "Örn: -windowed -nobattleye"
              }
              className="w-full h-9 px-3 rounded-[6px] bg-[#101014] border border-white/[0.09] text-[12.5px] font-mono text-[#e4e4ea] placeholder:text-[#555562] focus:outline-none focus:border-[#0078f2]"
            />
            {game.is_fortnite && (
              <div className="flex flex-wrap gap-1.5 pt-0.5">
                {FN_QUICK_ARGS.map((flag) => {
                  const on = args.split(/\s+/).includes(flag);
                  return (
                    <button
                      key={flag}
                      type="button"
                      onClick={() => toggleFlag(flag)}
                      className={`h-6 px-2 rounded-[5px] text-[11px] font-mono border transition-colors ${
                        on
                          ? "bg-[#0078f2]/20 text-[#58a6ff] border-[#0078f2]/45"
                          : "bg-[#1e1e24] text-[#9b9ba8] border-white/[0.07] hover:text-white"
                      }`}
                    >
                      {flag}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 border-t border-white/[0.07] bg-[#141418] flex items-center justify-end gap-2.5">
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="h-9 px-4 rounded-[6px] text-[13px] font-medium text-[#c8c8d2] hover:text-white hover:bg-white/[0.06] disabled:opacity-40 transition-colors"
          >
            İptal
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() =>
              onSave(
                game.app_name,
                args.trim(),
                preferredId ? preferredId : null
              )
            }
            className="h-9 px-4 rounded-[6px] bg-[#0078f2] hover:bg-[#1a88ff] disabled:opacity-50 text-white text-[13px] font-semibold flex items-center gap-2 transition-colors"
          >
            {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            Kaydet
          </button>
        </div>
      </div>
    </div>
  );
}
