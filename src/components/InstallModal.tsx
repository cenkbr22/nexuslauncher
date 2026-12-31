import { useEffect, useState } from "react";
import {
  X,
  FolderOpen,
  Download,
  RefreshCw,
  CheckCircle2,
  Loader2,
  AlertCircle,
  ChevronUp,
  ChevronDown,
  ShieldCheck,
  Trash2,
  ExternalLink,
} from "lucide-react";
import { api } from "../api";
import type { InstallAnalysis, LibraryGame } from "../types";
import {
  errorMessage,
  formatBytes,
  sanitizeInstallFolderName,
} from "../utils";

interface InstallModalProps {
  game: LibraryGame | null;
  defaultInstallBase: string;
  onClose: () => void;
  onStarted: () => void;
  onVerifyGame?: (game: LibraryGame) => void;
  onUninstallGame?: (game: LibraryGame) => void;
  onCreateShortcut?: (game: LibraryGame) => void;
  onNotify: (
    type: "success" | "error" | "info",
    title: string,
    desc?: string
  ) => void;
}

export function InstallModal({
  game,
  defaultInstallBase,
  onClose,
  onStarted,
  onVerifyGame,
  onUninstallGame,
  onCreateShortcut,
  onNotify,
}: InstallModalProps) {
  const [installDir, setInstallDir] = useState("");
  const [analysis, setAnalysis] = useState<InstallAnalysis | null>(null);
  const [manualSelectedIds, setManualSelectedIds] = useState<Set<string>>(
    () => new Set()
  );
  const [optionsExpanded, setOptionsExpanded] = useState(true);
  const [modesExpanded, setModesExpanded] = useState(false);
  const [createShortcut, setCreateShortcut] = useState(true);
  const [loading, setLoading] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const runAnalysis = async (
    targetGame: LibraryGame,
    dir: string,
    selectedTags?: string[],
    syncManual = false
  ) => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.analyzeInstall({
        namespace: targetGame.namespace,
        catalogItemId: targetGame.catalog_item_id,
        appName: targetGame.app_name,
        title: targetGame.title,
        installDir: dir,
        selectedTags,
      });
      setAnalysis(res);
      if (syncManual) {
        const init = new Set<string>();
        let anyModeSelected = false;
        for (const c of res.sdl_components) {
          if (!c.required && !c.locked_by_dependency && c.selected) {
            init.add(c.id);
            if (c.is_addon_mode) anyModeSelected = true;
          }
        }
        setManualSelectedIds(init);
        setModesExpanded(anyModeSelected);
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!game) {
      setAnalysis(null);
      setError(null);
      setManualSelectedIds(new Set());
      setOptionsExpanded(true);
      return;
    }
    const folderName = sanitizeInstallFolderName(game.title, game.app_name);
    const defaultDir =
      game.install_location ||
      `${defaultInstallBase.replace(/[\\/]+$/, "")}\\${folderName}`;
    setInstallDir(defaultDir);
    setCreateShortcut(!game.is_installed);
    runAnalysis(game, defaultDir, undefined, true);
  }, [game]);

  if (!game) return null;

  const handleBrowse = async () => {
    const picked = await api.pickDirectory(
      `${game.title} Kurulum Klasörü`,
      installDir
    );
    if (!picked) return;
    const folderName = sanitizeInstallFolderName(game.title, game.app_name);
    const finalPath = game.is_installed
      ? picked
      : picked.toLowerCase().endsWith(folderName.toLowerCase()) ||
        picked.toLowerCase().endsWith(game.app_name.toLowerCase())
      ? picked
      : `${picked.replace(/[\\/]+$/, "")}\\${folderName}`;
    setInstallDir(finalPath);
    await runAnalysis(game, finalPath, analysis?.selected_tags);
  };

  const toggleComponent = async (compId: string) => {
    if (!analysis || loading) return;
    const target = analysis.sdl_components.find((c) => c.id === compId);
    if (!target || target.required || target.locked_by_dependency) return;

    const nextManual = new Set(manualSelectedIds);
    if (target.selected) {
      nextManual.delete(compId);
    } else {
      nextManual.add(compId);
    }
    setManualSelectedIds(nextManual);

    const nextTags = new Set<string>();
    for (const c of analysis.sdl_components) {
      if (c.required || nextManual.has(c.id)) {
        c.tags.forEach((t) => nextTags.add(t));
      }
    }
    await runAnalysis(game, installDir, Array.from(nextTags));
  };

  const handleStart = async () => {
    if (!analysis) return;
    setStarting(true);
    try {
      await api.startInstallOrUpdate({
        namespace: game.namespace,
        catalogItemId: game.catalog_item_id,
        appName: game.app_name,
        title: game.title,
        installDir,
        selectedTags: analysis.selected_tags,
        createDesktopShortcut: game.is_installed ? false : createShortcut,
      });
      onNotify(
        "success",
        analysis.is_update ? "Güncelleme başlatıldı" : "Yükleme başlatıldı",
        `${game.title} · ${formatBytes(analysis.download_bytes)}`
      );
      onStarted();
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setStarting(false);
    }
  };

  const requiredSpaceBytes = analysis
    ? analysis.is_update
      ? Math.max(
          analysis.peak_extra_disk_bytes,
          analysis.disk_write_bytes > analysis.reused_bytes
            ? analysis.disk_write_bytes - analysis.reused_bytes
            : 0
        )
      : analysis.disk_write_bytes
    : 0;

  const hasInsufficientSpace =
    analysis !== null &&
    analysis.available_disk_bytes !== null &&
    requiredSpaceBytes > 0 &&
    analysis.available_disk_bytes < requiredSpaceBytes;

  const isUpToDate =
    analysis !== null &&
    analysis.download_bytes === 0 &&
    analysis.modified_or_new_files === 0 &&
    analysis.removed_files === 0;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
      <div className="w-full max-w-[560px] max-h-[88vh] flex flex-col rounded-[12px] bg-[#18181d] border border-white/[0.11] shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-white/[0.07]">
          <div className="min-w-0">
            <h2 className="text-[17px] font-semibold text-[#f4f4f6] tracking-[-0.01em] truncate">
              {analysis?.is_update
                ? `${game.title} oyununu güncelle`
                : `${game.title} oyununu yükle`}
            </h2>
            {analysis && (
              <p className="text-[11.5px] text-[#7d7d8a] font-mono mt-0.5 truncate">
                {analysis.old_build_version
                  ? `${analysis.old_build_version} → ${analysis.new_build_version}`
                  : analysis.new_build_version}
              </p>
            )}
          </div>
          <button
            onClick={onClose}
            className="w-8 h-8 rounded-[6px] flex items-center justify-center text-[#9b9ba8] hover:text-white hover:bg-white/[0.07] shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="px-6 py-5 overflow-y-auto space-y-5">
          {/* Install Folder */}
          <div className="space-y-1.5">
            <label className="text-[12.5px] font-medium text-[#b5b5c2]">
              Yükleme konumu
            </label>
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={installDir}
                onChange={(e) => setInstallDir(e.target.value)}
                onBlur={() => {
                  if (analysis && installDir !== analysis.install_dir) {
                    runAnalysis(game, installDir, analysis.selected_tags);
                  }
                }}
                disabled={game.is_installed}
                className="flex-1 h-9 px-3 rounded-[6px] bg-[#101014] border border-white/[0.1] text-[12.5px] font-mono text-[#e4e4ea] disabled:opacity-60 focus:outline-none focus:border-[#0078f2]"
              />
              {!game.is_installed && (
                <button
                  onClick={handleBrowse}
                  disabled={loading}
                  className="h-9 px-3.5 rounded-[6px] bg-[#2a2a33] hover:bg-[#343440] text-[12.5px] font-medium text-[#f4f4f6] flex items-center gap-1.5 shrink-0 transition-colors"
                >
                  <FolderOpen className="w-3.5 h-3.5 text-[#b5b5c2]" />
                  Göz at
                </button>
              )}
              <button
                onClick={() => runAnalysis(game, installDir, undefined, true)}
                disabled={loading}
                title="Manifest ve disk durumunu yenile"
                className="w-9 h-9 rounded-[6px] bg-[#24242b] hover:bg-[#2e2e37] text-[#c8c8d2] flex items-center justify-center shrink-0 transition-colors"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`}
                />
              </button>
            </div>
          </div>

          {/* Installed Game Quick Maintenance (Verify Integrity, Shortcut & Uninstall) */}
          {game.is_installed &&
            (onVerifyGame || onUninstallGame || onCreateShortcut) && (
              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                {onVerifyGame && (
                  <button
                    type="button"
                    onClick={() => {
                      const target = game;
                      onClose();
                      onVerifyGame(target);
                    }}
                    className="flex-1 h-9 px-3 rounded-[6px] bg-[#22222a] hover:bg-[#2b2b35] border border-white/[0.08] text-[12.5px] font-medium text-[#e4e4ea] flex items-center justify-center gap-1.5 transition-colors"
                  >
                    <ShieldCheck className="w-3.5 h-3.5 text-[#58a6ff]" />
                    Doğrula
                  </button>
                )}
                {onCreateShortcut && (
                  <button
                    type="button"
                    onClick={() => onCreateShortcut(game)}
                    title="Masaüstüne kısayol oluştur"
                    className="h-9 px-3 rounded-[6px] bg-[#22222a] hover:bg-[#2b2b35] border border-white/[0.08] text-[12.5px] font-medium text-[#e4e4ea] flex items-center justify-center gap-1.5 transition-colors"
                  >
                    <ExternalLink className="w-3.5 h-3.5 text-[#9b9ba8]" />
                    Kısayol
                  </button>
                )}
                {onUninstallGame && (
                  <button
                    type="button"
                    onClick={() => {
                      const target = game;
                      onClose();
                      onUninstallGame(target);
                    }}
                    className="h-9 px-3.5 rounded-[6px] bg-[#e5484d]/10 hover:bg-[#e5484d]/20 border border-[#e5484d]/25 text-[12.5px] font-medium text-[#f59c9f] hover:text-white flex items-center justify-center gap-1.5 transition-colors"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    Kaldır
                  </button>
                )}
              </div>
            )}

          {/* Fresh Install Option: Create Desktop Shortcut */}
          {!game.is_installed && (
            <label className="flex items-center gap-2.5 px-3 py-2.5 rounded-[7px] bg-[#121216] border border-white/[0.07] hover:border-white/[0.14] cursor-pointer transition-colors">
              <input
                type="checkbox"
                checked={createShortcut}
                onChange={(e) => setCreateShortcut(e.target.checked)}
                className="w-4 h-4 rounded accent-[#0078f2] cursor-pointer"
              />
              <div className="min-w-0">
                <div className="text-[12.5px] font-medium text-[#e4e4ea]">
                  Masaüstüne kısayol oluştur
                </div>
                <div className="text-[11px] text-[#7d7d8a]">
                  İndirme tamamlandığında oyunun kendi simgesiyle masaüstünde kısayol oluşturur.
                </div>
              </div>
            </label>
          )}

          {error && (
            <div className="p-3 rounded-[6px] bg-[#e5484d]/10 border border-[#e5484d]/25 text-[#f59c9f] text-[12.5px] flex items-start gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-[#e5484d]" />
              <span>{error}</span>
            </div>
          )}

          {loading && !analysis ? (
            <div className="py-12 flex flex-col items-center justify-center gap-3 text-[#9b9ba8]">
              <Loader2 className="w-6 h-6 animate-spin text-[#0078f2]" />
              <span className="text-[13px]">
                Manifest ve bileşenler analiz ediliyor...
              </span>
            </div>
          ) : analysis ? (
            <>
              {/* Update-specific Delta Breakdown (hidden on clean fresh installs) */}
              {analysis.is_update && (
                <div className="grid grid-cols-3 rounded-[8px] bg-[#121216] border border-white/[0.07] divide-x divide-white/[0.06]">
                  <div className="p-3">
                    <div className="text-[11px] text-[#7d7d8a]">
                      Diskten Kullanılan
                    </div>
                    <div className="text-[14px] font-semibold text-[#2ecc71] tabular-nums mt-0.5">
                      {formatBytes(analysis.reused_bytes)}
                    </div>
                  </div>
                  <div className="p-3">
                    <div className="text-[11px] text-[#7d7d8a]">
                      Temizlenecek
                    </div>
                    <div className="text-[14px] font-semibold text-[#f4f4f6] tabular-nums mt-0.5">
                      {formatBytes(analysis.removed_bytes)}
                    </div>
                  </div>
                  <div className="p-3">
                    <div className="text-[11px] text-[#7d7d8a] flex items-center justify-between gap-1">
                      <span>Dosya Farkı</span>
                      {analysis.used_delta_manifest && (
                        <span className="text-[10px] text-[#0078f2] font-medium">
                          Delta
                        </span>
                      )}
                    </div>
                    <div className="text-[12.5px] font-medium text-[#d4d4dc] tabular-nums mt-1">
                      {analysis.modified_or_new_files} yaz ·{" "}
                      {analysis.unchanged_files} sabit
                    </div>
                  </div>
                </div>
              )}

              {/* Selective Download Options (Epic `.sdmeta`) */}
              {analysis.sdl_components.length > 0 && (() => {
                const mainComps = analysis.sdl_components.filter(
                  (c) => !c.is_addon_mode
                );
                const addonModes = analysis.sdl_components.filter(
                  (c) => c.is_addon_mode
                );
                const renderRow = (comp: (typeof analysis.sdl_components)[number]) => {
                  const isChecked = comp.required || comp.selected;
                  const isLocked = comp.required || comp.locked_by_dependency;
                  return (
                    <div
                      key={comp.id}
                      onClick={() => {
                        if (!isLocked) toggleComponent(comp.id);
                      }}
                      className={`py-3.5 flex items-start justify-between gap-4 transition-colors ${
                        isLocked
                          ? "cursor-default"
                          : "cursor-pointer hover:bg-white/[0.02] -mx-2 px-2 rounded-[6px]"
                      }`}
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-[13px] font-semibold text-[#f4f4f6]">
                            {comp.name}
                          </span>
                          {comp.required && (
                            <span className="px-2 py-0.5 rounded-[4px] bg-white/[0.09] text-[11px] font-medium text-[#c8c8d2]">
                              Gereklidir
                            </span>
                          )}
                          {!comp.required && comp.locked_by_dependency && (
                            <span className="px-2 py-0.5 rounded-[4px] bg-[#0078f2]/15 text-[11px] font-medium text-[#60aaff]">
                              Epic Kalite ile gerekli
                            </span>
                          )}
                        </div>
                        {comp.description && (
                          <p className="text-[12px] text-[#8e8e9c] leading-[1.45]">
                            {comp.description}
                          </p>
                        )}
                      </div>

                      <div className="flex items-center gap-3 shrink-0 pt-0.5">
                        <span className="text-[12.5px] font-medium text-[#c8c8d2] tabular-nums whitespace-nowrap">
                          {formatBytes(comp.disk_size_bytes)}
                        </span>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={isChecked}
                          disabled={isLocked || loading}
                          onClick={(e) => {
                            e.stopPropagation();
                            if (!isLocked) toggleComponent(comp.id);
                          }}
                          className={`relative inline-flex h-[22px] w-[40px] shrink-0 items-center rounded-full transition-colors ${
                            isChecked
                              ? isLocked
                                ? "bg-[#0078f2]/45"
                                : "bg-[#0078f2]"
                              : "bg-[#353540]"
                          } ${
                            isLocked ? "cursor-not-allowed" : "cursor-pointer"
                          }`}
                        >
                          <span
                            className={`inline-block h-[16px] w-[16px] transform rounded-full bg-white shadow transition-transform ${
                              isChecked ? "translate-x-[21px]" : "translate-x-[3px]"
                            } ${isLocked ? "opacity-75" : ""}`}
                          />
                        </button>
                      </div>
                    </div>
                  );
                };

                return (
                  <div className="space-y-4">
                    <div className="space-y-3">
                      <button
                        type="button"
                        onClick={() => setOptionsExpanded((v) => !v)}
                        className="w-full flex items-center justify-between text-left group"
                      >
                        <div className="flex items-center gap-2 text-[13.5px] font-semibold text-[#f4f4f6]">
                          {optionsExpanded ? (
                            <ChevronUp className="w-4 h-4 text-[#9b9ba8] group-hover:text-white" />
                          ) : (
                            <ChevronDown className="w-4 h-4 text-[#9b9ba8] group-hover:text-white" />
                          )}
                          <span>Yükleme seçenekleri</span>
                        </div>
                        <span className="text-[12.5px] font-medium text-[#b5b5c2] tabular-nums">
                          {formatBytes(analysis.final_install_size_bytes)}
                        </span>
                      </button>

                      {optionsExpanded && (
                        <div className="divide-y divide-white/[0.06] border-t border-white/[0.06]">
                          {mainComps.map(renderRow)}
                        </div>
                      )}
                    </div>

                    {addonModes.length > 0 && (
                      <div className="space-y-2 pt-1">
                        <button
                          type="button"
                          onClick={() => setModesExpanded((v) => !v)}
                          className="w-full flex items-center justify-between text-left group"
                        >
                          <div className="flex items-center gap-2 text-[13px] font-semibold text-[#d4d4dc]">
                            {modesExpanded ? (
                              <ChevronUp className="w-4 h-4 text-[#9b9ba8] group-hover:text-white" />
                            ) : (
                              <ChevronDown className="w-4 h-4 text-[#9b9ba8] group-hover:text-white" />
                            )}
                            <span>Ek Oyun Modları (İsteğe Bağlı)</span>
                          </div>
                          <span className="text-[11.5px] text-[#7d7d8a]">
                            STW · LEGO
                          </span>
                        </button>

                        {modesExpanded && (
                          <div className="divide-y divide-white/[0.06] border-t border-white/[0.06]">
                            {addonModes.map(renderRow)}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })()}

              {hasInsufficientSpace && (
                <div className="p-3 rounded-[6px] bg-[#e5484d]/10 border border-[#e5484d]/25 text-[#f59c9f] text-[12px] flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-[#e5484d]" />
                  <span>
                    Seçili diskte yeterli boş alan yok. Farklı bir sürücü seçebilir veya
                    isteğe bağlı paketleri kapatabilirsin.
                  </span>
                </div>
              )}
            </>
          ) : null}
        </div>

        {/* Footer (Epic-style compact space summary + actions) */}
        <div className="px-6 py-4 border-t border-white/[0.07] bg-[#141418] flex items-center justify-between gap-4">
          <div className="text-[12px] space-y-0.5 tabular-nums">
            {isUpToDate ? (
              <span className="text-[#2ecc71] flex items-center gap-1.5 font-medium">
                <CheckCircle2 className="w-4 h-4" />
                Tüm seçili dosyalar güncel
              </span>
            ) : analysis ? (
              <>
                <div className="flex items-center gap-2">
                  <span className="text-[#8e8e9c]">İndirme boyutu</span>
                  <span className="font-semibold text-[#f4f4f6]">
                    {formatBytes(analysis.download_bytes)}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-[#8e8e9c]">Gerekli alan</span>
                  <span className="font-semibold text-[#f4f4f6]">
                    {formatBytes(analysis.final_install_size_bytes)}
                  </span>
                </div>
                {analysis.available_disk_bytes !== null && (
                  <div className="flex items-center gap-2">
                    <span className="text-[#8e8e9c]">Kullanılabilir alan</span>
                    <span
                      className={`font-semibold ${
                        hasInsufficientSpace ? "text-[#e5484d]" : "text-[#e4e4ea]"
                      }`}
                    >
                      {formatBytes(analysis.available_disk_bytes)}
                    </span>
                  </div>
                )}
              </>
            ) : null}
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <button
              onClick={onClose}
              className="h-9 px-4 rounded-[6px] text-[13px] font-medium text-[#c8c8d2] hover:text-white hover:bg-white/[0.06] transition-colors"
            >
              İptal
            </button>
            <button
              onClick={handleStart}
              disabled={!analysis || loading || starting || hasInsufficientSpace}
              className="h-9 px-5 rounded-[6px] bg-[#0078f2] hover:bg-[#1a88ff] disabled:opacity-40 text-white text-[13px] font-semibold flex items-center gap-2 transition-colors"
            >
              {starting ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Download className="w-4 h-4" />
              )}
              {analysis?.is_update ? "Güncelle" : "Yükle"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
