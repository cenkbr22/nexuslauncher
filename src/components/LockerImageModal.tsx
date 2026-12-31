import { useCallback, useEffect, useRef, useState } from "react";
import {
  Check,
  Copy,
  Download,
  Image as ImageIcon,
  Loader2,
  RefreshCw,
  X,
} from "lucide-react";
import { api } from "../api";
import type { AccountSummary, LockerItem } from "../types";
import { errorMessage } from "../utils";

const OVERLAY_ASSET_URL = "/locker-assets/overlay.png";
const FONT_FAMILY =
  '"BurbankLocker", "Segoe UI Variable Display", "Segoe UI", sans-serif';

const CATEGORY_ICON_ASSETS: Record<string, string> = {
  all: "/locker-assets/outfit.png",
  outfit: "/locker-assets/outfit.png",
  backpack: "/locker-assets/backpack.png",
  pickaxe: "/locker-assets/pickaxe.png",
  glider: "/locker-assets/glider.png",
  emote: "/locker-assets/emote.png",
  wrap: "/locker-assets/outfit.png",
  shoes: "/locker-assets/shoes.png",
  contrail: "/locker-assets/skydive.png",
  loading: "/locker-assets/outfit.png",
  music: "/locker-assets/jam.png",
};

interface LockerImageModalProps {
  open: boolean;
  onClose: () => void;
  account: AccountSummary | null;
  displayName: string;
  categoryId: string;
  categoryLabel: string;
  items: LockerItem[];
  onNotify: (
    type: "success" | "error" | "info",
    title: string,
    desc?: string
  ) => void;
}

/** Matches nexusbot.py `_compute_locker_grid` proportions while staying cleanly within Chromium's 16,384px limit. */
function computeLockerGrid(total: number): {
  cols: number;
  tileSize: number;
  padding: number;
} {
  const padding = 10;
  const targetMaxWidth = 4200;
  const cols = total > 0 ? Math.max(4, Math.ceil(Math.sqrt(total))) : 4;
  const calculated = Math.floor((targetMaxWidth - (cols - 1) * padding) / cols);
  let tileSize = Math.max(150, Math.min(calculated, 340));

  const rows = Math.max(1, Math.ceil(total / cols));
  while (rows * (tileSize + padding) + 460 > 15200 && tileSize > 96) {
    tileSize -= 10;
  }
  return { cols, tileSize, padding };
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

function loadImageElement(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

function fitSingleLineFontSize(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxW: number,
  maxFs: number,
  minFs: number
): number {
  let fs = maxFs;
  while (fs > minFs) {
    ctx.font = `700 ${fs}px ${FONT_FAMILY}`;
    if (ctx.measureText(text).width <= maxW) {
      return fs;
    }
    fs -= 1;
  }
  return minFs;
}

function truncateToWidth(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxW: number
): string {
  if (ctx.measureText(text).width <= maxW) return text;
  let out = text;
  while (out.length > 3 && ctx.measureText(`${out}…`).width > maxW) {
    out = out.slice(0, -1);
  }
  return `${out}…`;
}

function splitIntoTwoBalancedLines(
  ctx: CanvasRenderingContext2D,
  text: string
): [string, string] | null {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length < 2) return null;

  let bestSplit: [string, string] | null = null;
  let bestMaxW = Infinity;

  for (let i = 1; i < words.length; i++) {
    const line1 = words.slice(0, i).join(" ");
    const line2 = words.slice(i).join(" ");
    const w = Math.max(ctx.measureText(line1).width, ctx.measureText(line2).width);
    if (w < bestMaxW) {
      bestMaxW = w;
      bestSplit = [line1, line2];
    }
  }
  return bestSplit;
}

/** Authentic Fortnite Burbank.otf locker label with bottom scrim + crisp dark stroke outline. */
function drawLockerTileLabel(
  ctx: CanvasRenderingContext2D,
  itemName: string,
  tileX: number,
  tileY: number,
  tileSize: number
) {
  const label = itemName.trim();
  if (!label) return;

  // Extra subtle bottom contrast scrim so white text stays razor-sharp over Gold/Bright backgrounds
  const scrimH = Math.round(tileSize * 0.3);
  const scrimGrad = ctx.createLinearGradient(
    0,
    tileY + tileSize - scrimH,
    0,
    tileY + tileSize
  );
  scrimGrad.addColorStop(0, "rgba(0, 0, 0, 0)");
  scrimGrad.addColorStop(0.55, "rgba(0, 0, 0, 0.48)");
  scrimGrad.addColorStop(1, "rgba(0, 0, 0, 0.82)");
  ctx.fillStyle = scrimGrad;
  ctx.fillRect(tileX, tileY + tileSize - scrimH, tileSize, scrimH);

  const maxW = tileSize - Math.max(16, Math.round(tileSize * 0.09));
  const maxFs = Math.max(18, Math.round(tileSize * 0.142));
  const minSingleFs = Math.max(13, Math.round(tileSize * 0.084));
  const minWrapFs = Math.max(12, Math.round(tileSize * 0.072));

  let fs = fitSingleLineFontSize(ctx, label, maxW, maxFs, minSingleFs);
  ctx.font = `700 ${fs}px ${FONT_FAMILY}`;

  let lines: string[] = [label];
  if (ctx.measureText(label).width > maxW) {
    // Wrap long names cleanly onto 2 balanced lines instead of shrinking into unreadable tiny text
    const wrapStartFs = Math.max(minWrapFs, Math.round(tileSize * 0.105));
    let wfs = wrapStartFs;
    ctx.font = `700 ${wfs}px ${FONT_FAMILY}`;
    const split = splitIntoTwoBalancedLines(ctx, label);
    if (split) {
      while (wfs > minWrapFs) {
        ctx.font = `700 ${wfs}px ${FONT_FAMILY}`;
        if (
          ctx.measureText(split[0]).width <= maxW &&
          ctx.measureText(split[1]).width <= maxW
        ) {
          break;
        }
        wfs -= 1;
      }
      fs = wfs;
      ctx.font = `700 ${fs}px ${FONT_FAMILY}`;
      lines = [
        truncateToWidth(ctx, split[0], maxW),
        truncateToWidth(ctx, split[1], maxW),
      ];
    } else {
      fs = fitSingleLineFontSize(ctx, label, maxW, minSingleFs, minWrapFs);
      ctx.font = `700 ${fs}px ${FONT_FAMILY}`;
      lines = [truncateToWidth(ctx, label, maxW)];
    }
  }

  const centerX = tileX + tileSize / 2;
  const bottomPad = Math.max(8, Math.round(tileSize * 0.042));
  const lineHeight = Math.round(fs * 1.08);
  const bottomY = tileY + tileSize - bottomPad;

  ctx.textAlign = "center";
  ctx.textBaseline = "bottom";
  ctx.lineJoin = "round";
  ctx.miterLimit = 2;
  ctx.lineWidth = Math.max(2.5, Math.round(fs * 0.15));
  ctx.strokeStyle = "rgba(0, 0, 0, 0.92)";

  for (let i = 0; i < lines.length; i++) {
    const lineY = bottomY - (lines.length - 1 - i) * lineHeight;
    const text = lines[i];
    ctx.strokeText(text, centerX, lineY);
    ctx.fillStyle = "rgba(0, 0, 0, 0.7)";
    ctx.fillText(text, centerX, lineY + 1.5);
    ctx.fillStyle = "#ffffff";
    ctx.fillText(text, centerX, lineY);
  }
}

function sanitizeFileSegment(raw: string): string {
  return (
    raw
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-zA-Z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 40) || "dolap"
  );
}

export function LockerImageModal({
  open,
  onClose,
  account,
  displayName,
  categoryId,
  categoryLabel,
  items,
  onNotify,
}: LockerImageModalProps) {
  const [showNames, setShowNames] = useState(true);
  const [showAccountInfo, setShowAccountInfo] = useState(true);

  const [phase, setPhase] = useState<
    "idle" | "fetching" | "rendering" | "ready" | "error"
  >("idle");
  const [fetchDone, setFetchDone] = useState(0);
  const [fetchTotal, setFetchTotal] = useState(0);
  const [errorText, setErrorText] = useState<string | null>(null);

  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [dimensions, setDimensions] = useState<{ w: number; h: number } | null>(
    null
  );
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);

  // Cache loaded HTMLImageElements (both local `/locker-assets/*` and remote cosmetic icons)
  const loadedImagesRef = useRef<Map<string, HTMLImageElement | null>>(
    new Map()
  );
  const activeRunIdRef = useRef(0);

  const renderCanvas = useCallback(
    async (
      runId: number,
      imgMap: Map<string, HTMLImageElement | null>,
      opts: { showNames: boolean; showAccountInfo: boolean }
    ) => {
      if (runId !== activeRunIdRef.current) return;
      setPhase("rendering");

      // Ensure Burbank.otf is fully loaded before drawing!
      try {
        await Promise.all([
          document.fonts.load(`700 120px ${FONT_FAMILY}`),
          document.fonts.load(`700 42px ${FONT_FAMILY}`),
          document.fonts.ready,
        ]);
      } catch {
        // proceed even if font API reports non-fatal warning
      }
      if (runId !== activeRunIdRef.current) return;

      const total = items.length;
      const { cols, tileSize, padding } = computeLockerGrid(total);
      const rows = Math.max(1, Math.ceil(total / cols));

      const outerPad = 24;
      const headerHeight = 320;
      const gridWidth = cols * (tileSize + padding) - padding;
      const canvasWidth = Math.max(1180, gridWidth + outerPad * 2);
      const gridOffsetX = Math.floor((canvasWidth - gridWidth) / 2);
      const gridHeight = rows * (tileSize + padding) - padding;
      const canvasHeight = headerHeight + gridHeight + outerPad;

      const canvas = document.createElement("canvas");
      canvas.width = canvasWidth;
      canvas.height = canvasHeight;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        setErrorText("Canvas 2D bağlamı başlatılamadı.");
        setPhase("error");
        return;
      }

      // 1. Pure black nexusbot.py canvas background
      ctx.fillStyle = "#000000";
      ctx.fillRect(0, 0, canvasWidth, canvasHeight);

      // 2. Top Header (matching nexusbot.py /dolabım-resim: Category Icon + Huge Count + Category Label)
      const catIconUrl =
        CATEGORY_ICON_ASSETS[categoryId] ?? CATEGORY_ICON_ASSETS.outfit;
      const headerIconImg = imgMap.get(catIconUrl);
      const iconSize = 220;
      const iconX = outerPad + 20;
      const iconY = Math.floor((headerHeight - iconSize) / 2);

      if (headerIconImg && headerIconImg.naturalWidth > 0) {
        const ratio = Math.min(
          iconSize / headerIconImg.naturalWidth,
          iconSize / headerIconImg.naturalHeight
        );
        const dw = headerIconImg.naturalWidth * ratio;
        const dh = headerIconImg.naturalHeight * ratio;
        ctx.drawImage(
          headerIconImg,
          iconX + (iconSize - dw) / 2,
          iconY + (iconSize - dh) / 2,
          dw,
          dh
        );
      }

      const textStartX = iconX + iconSize + 36;
      const rightEdge = canvasWidth - outerPad - 24;
      const avatarSize = 112;
      const avatarX = rightEdge - avatarSize;
      const avatarImg =
        opts.showAccountInfo && account?.avatar_url
          ? imgMap.get(account.avatar_url)
          : null;
      const nameRightX = avatarImg ? avatarX - 24 : rightEdge;
      const headerSpan = Math.max(400, nameRightX - textStartX);
      const leftMaxW = opts.showAccountInfo
        ? Math.max(280, Math.floor(headerSpan * 0.56))
        : Math.max(400, rightEdge - textStartX);

      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.fillStyle = "#ffffff";
      ctx.font = `700 124px ${FONT_FAMILY}`;
      ctx.fillText(total.toLocaleString("tr-TR"), textStartX, 34);

      const catFs = fitSingleLineFontSize(ctx, categoryLabel, leftMaxW, 92, 42);
      ctx.font = `700 ${catFs}px ${FONT_FAMILY}`;
      ctx.fillStyle = "#e6e6ee";
      ctx.fillText(truncateToWidth(ctx, categoryLabel, leftMaxW), textStartX, 170);

      // Optional right-side account avatar + name
      if (opts.showAccountInfo) {
        const avatarY = Math.floor((headerHeight - avatarSize) / 2);

        if (avatarImg && avatarImg.naturalWidth > 0) {
          ctx.save();
          drawRoundedRect(ctx, avatarX, avatarY, avatarSize, avatarSize, 16);
          ctx.clip();
          ctx.fillStyle = "#16161e";
          ctx.fillRect(avatarX, avatarY, avatarSize, avatarSize);
          ctx.drawImage(avatarImg, avatarX, avatarY, avatarSize, avatarSize);
          ctx.restore();
          drawRoundedRect(ctx, avatarX, avatarY, avatarSize, avatarSize, 16);
          ctx.lineWidth = 3;
          ctx.strokeStyle = "rgba(255, 255, 255, 0.22)";
          ctx.stroke();
        }

        const rightMaxW = Math.max(220, Math.floor(headerSpan * 0.39));
        const nameFs = fitSingleLineFontSize(ctx, displayName, rightMaxW, 60, 30);
        ctx.textAlign = "right";
        ctx.textBaseline = "top";
        ctx.fillStyle = "#ffffff";
        ctx.font = `700 ${nameFs}px ${FONT_FAMILY}`;
        ctx.fillText(
          truncateToWidth(ctx, displayName, rightMaxW),
          nameRightX,
          96
        );

        ctx.fillStyle = "#8a8a9e";
        ctx.font = `700 30px ${FONT_FAMILY}`;
        ctx.fillText("NEXUS LAUNCHER", nameRightX, 174);
      }

      // 3. Draw Cosmetic Tiles with authentic rarity backgrounds + overlay.png + Burbank.otf
      const overlayImg = imgMap.get(OVERLAY_ASSET_URL);
      const fallbackBgImg = imgMap.get("/locker-assets/common.png");
      const step = tileSize + padding;

      for (let i = 0; i < total; i++) {
        const item = items[i];
        const col = i % cols;
        const row = Math.floor(i / cols);
        const x = gridOffsetX + col * step;
        const y = headerHeight + row * step;

        // 3a. Rarity / Series background PNG (1:1 from botLobi/assets)
        const bgUrl = `/locker-assets/${item.bg_asset || "common.png"}`;
        const bgImg = imgMap.get(bgUrl) ?? fallbackBgImg;
        if (bgImg && bgImg.naturalWidth > 0) {
          ctx.drawImage(bgImg, x, y, tileSize, tileSize);
        } else {
          ctx.fillStyle = item.rarity_color || "#3a3a44";
          ctx.fillRect(x, y, tileSize, tileSize);
        }

        // 3b. Cosmetic Icon (crisp centered)
        const iconImg = imgMap.get(item.icon_url);
        if (iconImg && iconImg.naturalWidth > 0 && iconImg.naturalHeight > 0) {
          const ratio = Math.min(
            tileSize / iconImg.naturalWidth,
            tileSize / iconImg.naturalHeight
          );
          const dw = iconImg.naturalWidth * ratio;
          const dh = iconImg.naturalHeight * ratio;
          ctx.drawImage(
            iconImg,
            x + (tileSize - dw) / 2,
            y + (tileSize - dh) / 2,
            dw,
            dh
          );
        }

        // 3c. Authentic bottom scrim overlay.png
        if (overlayImg && overlayImg.naturalWidth > 0) {
          ctx.drawImage(overlayImg, x, y, tileSize, tileSize);
        }

        // 3d. Favorite star indicator
        if (item.favorite) {
          const starSize = Math.max(14, Math.round(tileSize * 0.11));
          const starPad = Math.max(8, Math.round(tileSize * 0.05));
          ctx.font = `700 ${starSize}px "Segoe UI Symbol", sans-serif`;
          ctx.textAlign = "right";
          ctx.textBaseline = "top";
          ctx.fillStyle = "rgba(0,0,0,0.7)";
          ctx.fillText("★", x + tileSize - starPad + 1, y + starPad + 1);
          ctx.fillStyle = "#f0a500";
          ctx.fillText("★", x + tileSize - starPad, y + starPad);
        }

        // 3e. Centered item name in Burbank.otf
        if (opts.showNames) {
          drawLockerTileLabel(ctx, item.name, x, y, tileSize);
        }
      }

      if (runId !== activeRunIdRef.current) return;

      const dataUrl = canvas.toDataURL("image/png");
      setPreviewUrl(dataUrl);
      setDimensions({ w: canvasWidth, h: canvasHeight });
      setPhase("ready");
    },
    [account?.avatar_url, categoryId, categoryLabel, displayName, items]
  );

  // Load local rarity/overlay/header assets + fetch remote cosmetic icons via Rust HTTP/2
  const generate = useCallback(async () => {
    if (!open || items.length === 0) return;
    const runId = ++activeRunIdRef.current;
    setErrorText(null);
    setPreviewUrl(null);
    setCopied(false);

    // 1. Collect same-origin bundled local assets (instant, zero network!)
    const localUrls = new Set<string>([
      OVERLAY_ASSET_URL,
      "/locker-assets/common.png",
      CATEGORY_ICON_ASSETS[categoryId] ?? CATEGORY_ICON_ASSETS.outfit,
    ]);
    for (const item of items) {
      localUrls.add(`/locker-assets/${item.bg_asset || "common.png"}`);
    }
    const localToLoad = Array.from(localUrls).filter(
      (u) => !loadedImagesRef.current.has(u)
    );
    if (localToLoad.length > 0) {
      const decodedLocal = await Promise.all(
        localToLoad.map((u) => loadImageElement(u))
      );
      if (runId !== activeRunIdRef.current) return;
      for (let i = 0; i < localToLoad.length; i++) {
        loadedImagesRef.current.set(localToLoad[i], decodedLocal[i]);
      }
    }

    // 2. Collect unique remote URLs not yet cached
    const remoteSet = new Set<string>();
    if (account?.avatar_url) remoteSet.add(account.avatar_url);
    for (const item of items) {
      if (item.icon_url) remoteSet.add(item.icon_url);
    }
    const toFetch = Array.from(remoteSet).filter(
      (u) => !loadedImagesRef.current.has(u)
    );

    if (toFetch.length > 0) {
      setPhase("fetching");
      setFetchTotal(toFetch.length);
      setFetchDone(0);

      const BATCH = 80;
      try {
        for (let i = 0; i < toFetch.length; i += BATCH) {
          if (runId !== activeRunIdRef.current) return;
          const chunk = toFetch.slice(i, i + BATCH);
          const dataUrls = await api.fetchImagesAsDataUrls(chunk);
          if (runId !== activeRunIdRef.current) return;

          const decoded = await Promise.all(
            dataUrls.map((d) =>
              d ? loadImageElement(d) : Promise.resolve(null)
            )
          );
          for (let j = 0; j < chunk.length; j++) {
            loadedImagesRef.current.set(chunk[j], decoded[j]);
          }
          setFetchDone(Math.min(toFetch.length, i + chunk.length));
        }
      } catch (err) {
        if (runId !== activeRunIdRef.current) return;
        setErrorText(errorMessage(err));
        setPhase("error");
        return;
      }
    }

    await renderCanvas(runId, loadedImagesRef.current, {
      showNames,
      showAccountInfo,
    });
  }, [
    open,
    items,
    categoryId,
    account?.avatar_url,
    renderCanvas,
    showNames,
    showAccountInfo,
  ]);

  useEffect(() => {
    if (!open) {
      activeRunIdRef.current += 1;
      return;
    }
    generate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, items, categoryId, categoryLabel, displayName]);

  useEffect(() => {
    if (!open || phase !== "ready") return;
    const runId = ++activeRunIdRef.current;
    renderCanvas(runId, loadedImagesRef.current, {
      showNames,
      showAccountInfo,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showNames, showAccountInfo]);

  if (!open) return null;

  const handleSavePng = async () => {
    if (!previewUrl) return;
    setSaving(true);
    try {
      const defName = `${sanitizeFileSegment(displayName)}_${sanitizeFileSegment(
        categoryLabel
      )}_${items.length}.png`;
      const targetPath = await api.saveImageDialog(defName);
      if (!targetPath) return;
      await api.saveBase64File(targetPath, previewUrl);
      onNotify("success", "Dolap görseli kaydedildi", targetPath);
    } catch (err) {
      onNotify("error", "Görsel kaydedilemedi", errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const handleCopyClipboard = async () => {
    if (!previewUrl) return;
    try {
      const res = await fetch(previewUrl);
      const blob = await res.blob();
      await navigator.clipboard.write([
        new ClipboardItem({ "image/png": blob }),
      ]);
      setCopied(true);
      onNotify(
        "success",
        "Görsel panoya kopyalandı",
        "Discord veya başka bir yere Ctrl+V ile yapıştırabilirsin."
      );
      window.setTimeout(() => setCopied(false), 2200);
    } catch (err) {
      onNotify("error", "Panoya kopyalanamadı", errorMessage(err));
    }
  };

  const pct =
    fetchTotal > 0 ? Math.min(100, Math.round((fetchDone / fetchTotal) * 100)) : 0;

  return (
    <div
      className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-[1060px] max-h-[90vh] rounded-[11px] bg-[#16161b] border border-white/[0.1] flex flex-col overflow-hidden shadow-2xl"
      >
        {/* Modal Header */}
        <div className="px-5 py-3.5 border-b border-white/[0.07] flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-[7px] bg-[#0078f2]/15 border border-[#0078f2]/30 flex items-center justify-center text-[#60a5fa] shrink-0">
              <ImageIcon className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h2 className="text-[15px] font-semibold text-[#f4f4f6] truncate">
                Dolap Görseli — {categoryLabel} (
                {items.length.toLocaleString("tr-TR")})
              </h2>
              <p className="text-[11.5px] text-[#8a8a98] truncate">
                {displayName}
                {dimensions
                  ? ` · ${dimensions.w.toLocaleString("tr-TR")} × ${dimensions.h.toLocaleString("tr-TR")} px PNG`
                  : ""}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-1.5 text-[12px] text-[#c4c4d0] bg-[#101014] border border-white/[0.08] rounded-[6px] px-2.5 h-8 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={showNames}
                onChange={(e) => setShowNames(e.target.checked)}
                className="accent-[#0078f2]"
              />
              İsimleri göster
            </label>

            <label className="flex items-center gap-1.5 text-[12px] text-[#c4c4d0] bg-[#101014] border border-white/[0.08] rounded-[6px] px-2.5 h-8 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={showAccountInfo}
                onChange={(e) => setShowAccountInfo(e.target.checked)}
                className="accent-[#0078f2]"
              />
              Hesap adını göster
            </label>

            <button
              onClick={onClose}
              className="w-8 h-8 rounded-[6px] bg-white/[0.06] hover:bg-white/[0.12] text-[#b4b4c0] hover:text-white flex items-center justify-center"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Preview Body */}
        <div className="flex-1 overflow-auto bg-[#060608] p-5 flex items-center justify-center min-h-[340px]">
          {phase === "fetching" || phase === "rendering" || phase === "idle" ? (
            <div className="w-full max-w-[380px] text-center space-y-3">
              <Loader2 className="w-7 h-7 text-[#0078f2] animate-spin mx-auto" />
              <div className="text-[13.5px] font-medium text-[#e4e4ec]">
                {phase === "fetching"
                  ? `Kozmetik görselleri indiriliyor (${fetchDone} / ${fetchTotal})...`
                  : "Dolap görseli çiziliyor..."}
              </div>
              {phase === "fetching" && fetchTotal > 0 && (
                <div className="space-y-1">
                  <div className="w-full h-1.5 rounded-full bg-white/[0.08] overflow-hidden">
                    <div
                      className="h-full bg-[#0078f2] transition-all duration-200"
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                  <div className="text-[11.5px] text-[#7d7d8a] tabular-nums">
                    %{pct}
                  </div>
                </div>
              )}
            </div>
          ) : phase === "error" ? (
            <div className="text-center space-y-3">
              <p className="text-[13.5px] text-[#e5484d]">
                {errorText ?? "Görsel oluşturulamadı."}
              </p>
              <button
                onClick={generate}
                className="h-8 px-3.5 rounded-[6px] bg-white/[0.08] hover:bg-white/[0.14] text-[12.5px] text-white font-medium inline-flex items-center gap-1.5"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                Tekrar Dene
              </button>
            </div>
          ) : previewUrl ? (
            <img
              src={previewUrl}
              alt={`${displayName} - ${categoryLabel}`}
              className="max-w-full max-h-[68vh] object-contain rounded-[8px] border border-white/[0.08] shadow-2xl"
            />
          ) : null}
        </div>

        {/* Footer Actions */}
        <div className="px-5 py-3.5 border-t border-white/[0.07] bg-[#141419] flex flex-wrap items-center justify-between gap-3">
          <div className="text-[12px] text-[#8a8a98]">
            Açık olan sekme ve filtrelere göre{" "}
            {items.length.toLocaleString("tr-TR")} kozmetik eklendi.
          </div>

          <div className="flex items-center gap-2">
            <button
              disabled={phase !== "ready" || !previewUrl}
              onClick={handleCopyClipboard}
              className="h-9 px-3.5 rounded-[6px] bg-[#1e1e26] hover:bg-[#272732] border border-white/[0.09] text-[#e4e4ec] text-[12.5px] font-medium flex items-center gap-1.5 transition-colors disabled:opacity-45"
            >
              {copied ? (
                <>
                  <Check className="w-4 h-4 text-[#2ecc71]" />
                  Panoya Kopyalandı
                </>
              ) : (
                <>
                  <Copy className="w-4 h-4" />
                  Panoya Kopyala
                </>
              )}
            </button>

            <button
              disabled={phase !== "ready" || !previewUrl || saving}
              onClick={handleSavePng}
              className="h-9 px-4 rounded-[6px] bg-[#0078f2] hover:bg-[#1a88ff] text-white text-[12.5px] font-semibold flex items-center gap-1.5 transition-colors disabled:opacity-45"
            >
              {saving ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  Kaydediliyor...
                </>
              ) : (
                <>
                  <Download className="w-4 h-4" />
                  PNG Olarak Kaydet
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
