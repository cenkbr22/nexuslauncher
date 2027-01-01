import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AlertCircle,
  ArrowRight,
  Box,
  Check,
  CheckCircle2,
  ChevronRight,
  Clock,
  Gift,
  Heart,
  History,
  KeyRound,
  Layers,
  ListFilter,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShoppingBag,
  Sparkles,
  Star,
  Tag,
  Ticket,
  Users,
  X,
} from "lucide-react";
import { api } from "../api";
import { AccountAvatar } from "../components/AccountAvatar";
import {
  findShopMatchForWishlist,
  ShopWishlistPanel,
} from "../components/ShopWishlistPanel";
import { prefetchCosmetic3D } from "../viewer3d/prefetch";
import type {
  AccountSummary,
  Emote3DTarget,
  FriendEntry,
  FriendsSummary,
  Outfit3DTarget,
  RefundOverview,
  RefundablePurchase,
  ShopActionResult,
  ShopCatalogEntry,
  ShopOverview,
  ShopSectionInfo,
  SupporterHistorySummary,
  WishlistItem,
} from "../types";
import { errorMessage, toCachedImageUrl } from "../utils";

const Cosmetic3DModal = lazy(() => import("../components/Cosmetic3DModal"));

function extractOutfitsFromShopEntry(
  entry: ShopCatalogEntry
): Outfit3DTarget[] {
  const out: Outfit3DTarget[] = [];
  const seen = new Set<string>();
  const rarityColor = entry.color_a ?? null;

  const isSingleOutfitType =
    !entry.is_bundle &&
    /kıyafet|outfit|character/i.test(entry.item_type_label || "");

  for (let i = 0; i < entry.item_ids.length; i++) {
    const rawId = (entry.item_ids[i] || "").trim();
    if (!rawId) continue;
    const cleanId = rawId.includes(":") ? rawId.split(":").pop() || rawId : rawId;
    const low = cleanId.toLowerCase();
    const label = entry.item_grant_labels[i] || "";

    const looksLikeOutfitId =
      low.startsWith("cid_") || low.startsWith("character_");
    const looksLikeOutfitLabel = /\((kıyafet|outfit)\)\s*$/i.test(label);

    if (
      looksLikeOutfitId ||
      looksLikeOutfitLabel ||
      (isSingleOutfitType && i === 0)
    ) {
      if (seen.has(low)) continue;
      seen.add(low);
      const cleanName = label
        ? label.replace(/\s*\([^)]*\)\s*$/, "").trim()
        : entry.name;
      out.push({
        id: cleanId,
        name: cleanName || entry.name,
        rarityColor,
        subtitle: entry.series_label ?? entry.item_type_label,
        iconUrl: entry.icon_url ?? entry.display_images[0] ?? null,
      });
    }
  }
  return out;
}

function extractEmotesFromShopEntry(
  entry: ShopCatalogEntry
): Emote3DTarget[] {
  const out: Emote3DTarget[] = [];
  const seen = new Set<string>();
  const rarityColor = entry.color_a ?? null;

  const isSingleEmoteType =
    !entry.is_bundle && /ifade|emote|dance/i.test(entry.item_type_label || "");

  for (let i = 0; i < entry.item_ids.length; i++) {
    const rawId = (entry.item_ids[i] || "").trim();
    if (!rawId) continue;
    const cleanId = rawId.includes(":") ? rawId.split(":").pop() || rawId : rawId;
    const low = cleanId.toLowerCase();
    if (
      low.startsWith("spid_") ||
      low.startsWith("spray_") ||
      low.startsWith("emoji_") ||
      low.startsWith("toy_")
    ) {
      continue;
    }
    const label = entry.item_grant_labels[i] || "";

    const looksLikeEmoteId = low.startsWith("eid_") || low.startsWith("emote_");
    const looksLikeEmoteLabel = /\((ifade|emote)\)\s*$/i.test(label);

    if (
      looksLikeEmoteId ||
      looksLikeEmoteLabel ||
      (isSingleEmoteType && i === 0)
    ) {
      if (seen.has(low)) continue;
      seen.add(low);
      const cleanName = label
        ? label.replace(/\s*\([^)]*\)\s*$/, "").trim()
        : entry.name;
      out.push({
        id: cleanId,
        name: cleanName || entry.name,
        rarityColor,
        iconUrl: entry.icon_url ?? entry.display_images[0] ?? null,
      });
    }
  }
  return out;
}

function extractBackpacksFromShopEntry(
  entry: ShopCatalogEntry
): Emote3DTarget[] {
  const out: Emote3DTarget[] = [];
  const seen = new Set<string>();
  const rarityColor = entry.color_a ?? null;
  const isSingleBpType =
    !entry.is_bundle && /sırt|back ?bling|backpack/i.test(entry.item_type_label || "");

  for (let i = 0; i < entry.item_ids.length; i++) {
    const rawId = (entry.item_ids[i] || "").trim();
    if (!rawId) continue;
    const cleanId = rawId.includes(":") ? rawId.split(":").pop() || rawId : rawId;
    const low = cleanId.toLowerCase();
    const label = entry.item_grant_labels[i] || "";
    const looksLikeBpId =
      low.startsWith("bid_") || low.startsWith("backpack_");
    const looksLikeBpLabel = /\((sırt|back ?bling|backpack)[^)]*\)\s*$/i.test(label);
    if (looksLikeBpId || looksLikeBpLabel || (isSingleBpType && i === 0)) {
      if (seen.has(low)) continue;
      seen.add(low);
      const cleanName = label
        ? label.replace(/\s*\([^)]*\)\s*$/, "").trim()
        : entry.name;
      out.push({
        id: cleanId,
        name: cleanName || entry.name,
        rarityColor,
        iconUrl: entry.icon_url ?? entry.display_images[0] ?? null,
      });
    }
  }
  return out;
}

function extractPickaxesFromShopEntry(
  entry: ShopCatalogEntry
): Emote3DTarget[] {
  const out: Emote3DTarget[] = [];
  const seen = new Set<string>();
  const rarityColor = entry.color_a ?? null;
  const isSinglePxType =
    !entry.is_bundle && /kazma|pickaxe|harvest/i.test(entry.item_type_label || "");

  for (let i = 0; i < entry.item_ids.length; i++) {
    const rawId = (entry.item_ids[i] || "").trim();
    if (!rawId) continue;
    const cleanId = rawId.includes(":") ? rawId.split(":").pop() || rawId : rawId;
    const low = cleanId.toLowerCase();
    const label = entry.item_grant_labels[i] || "";
    const looksLikePxId =
      low.startsWith("pickaxe_id_") || low.startsWith("pickaxe_");
    const looksLikePxLabel = /\((kazma|pickaxe)[^)]*\)\s*$/i.test(label);
    if (looksLikePxId || looksLikePxLabel || (isSinglePxType && i === 0)) {
      if (seen.has(low)) continue;
      seen.add(low);
      const cleanName = label
        ? label.replace(/\s*\([^)]*\)\s*$/, "").trim()
        : entry.name;
      out.push({
        id: cleanId,
        name: cleanName || entry.name,
        rarityColor,
        iconUrl: entry.icon_url ?? entry.display_images[0] ?? null,
      });
    }
  }
  return out;
}

const ICON_SHOP = "https://bot.withsay.com/assets/goldc.webp";
const ICON_GIFT = "https://bot.withsay.com/assets/gift.webp";
const ICON_RETURN = "https://bot.withsay.com/assets/return.webp";

type ShopSubTab = "browse" | "gift" | "refund" | "wishlist";
type BrowseFilter = "all" | "changed" | "bundles" | "unowned" | "giftable";

const SHOP_SNAPSHOT_KEY = "nexus_shop_snapshot_v1";

function getUtcDayKey(ts = Date.now()): string {
  return new Date(ts).toISOString().slice(0, 10);
}

/**
 * Returns true if an entry entered the shop in the current rotation ("Dünden Farklı"):
 * - Checks `in_date` against the latest UTC 00:00 Fortnite shop reset (with small tolerance)
 * - Also checks against the saved previous day's `localStorage` offer_id snapshot
 * - Falls back to `banner_text` containing "yeni" / "new" when no date/snapshot exists
 */
function isEntryDifferentFromYesterday(
  entry: ShopCatalogEntry,
  prevOfferIds: Set<string> | null
): boolean {
  if (prevOfferIds && prevOfferIds.size > 0 && !prevOfferIds.has(entry.offer_id)) {
    return true;
  }
  if (entry.in_date) {
    const inMs = Date.parse(entry.in_date);
    if (!Number.isNaN(inMs)) {
      const now = new Date();
      const todayResetMs = Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth(),
        now.getUTCDate(),
        0,
        0,
        0
      );
      // Anything added since the current rotation started (with 2h grace) or within the last 26h
      if (inMs >= todayResetMs - 2 * 3600_000 || Date.now() - inMs <= 26 * 3600_000) {
        return true;
      }
    }
  }
  if (
    entry.banner_text &&
    (entry.banner_text.toLowerCase().includes("yeni") ||
      entry.banner_text.toLowerCase() === "new")
  ) {
    return true;
  }
  return false;
}

const GIFT_WRAPS: Array<{
  id: string;
  label: string;
  subtitle: string;
  color: string;
  image: string;
}> = [
  {
    id: "GiftBox:gb_default",
    label: "Standart",
    subtitle: "Mor Kurdele",
    color: "#7c3aed",
    image: "/gift-wraps/gb_default.png",
  },
  {
    id: "GiftBox:gb_giftwrap1",
    label: "Kırmızı",
    subtitle: "Altın Kurdele",
    color: "#ef4444",
    image: "/gift-wraps/gb_giftwrap1.png",
  },
  {
    id: "GiftBox:gb_giftwrap2",
    label: "Mavi",
    subtitle: "Kırmızı Kurdele",
    color: "#3b82f6",
    image: "/gift-wraps/gb_giftwrap2.png",
  },
  {
    id: "GiftBox:gb_giftwrap3",
    label: "Mor",
    subtitle: "Yeşil Kurdele",
    color: "#a855f7",
    image: "/gift-wraps/gb_giftwrap3.png",
  },
  {
    id: "GiftBox:gb_giftwrap4",
    label: "Altın",
    subtitle: "Mavi Kurdele",
    color: "#eab308",
    image: "/gift-wraps/gb_giftwrap4.png",
  },
];

function normalizeGiftWrapId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return GIFT_WRAPS[0].id;
  return trimmed.includes(":") ? trimmed : `GiftBox:${trimmed}`;
}

type FriendFilter = "all" | "favorites" | "eligible";

function getFriendshipEligibility(createdAt: string | null): {
  eligible: boolean;
  label: string;
  days: number | null;
} {
  if (!createdAt) {
    return { eligible: true, label: "Hediye uygun", days: null };
  }
  const ts = new Date(createdAt).getTime();
  if (Number.isNaN(ts)) {
    return { eligible: true, label: "Hediye uygun", days: null };
  }
  const elapsedHours = (Date.now() - ts) / 3_600_000;
  if (elapsedHours < 48) {
    const rem = Math.max(1, Math.ceil(48 - elapsedHours));
    return {
      eligible: false,
      label: `48s bekleme · ${rem}s kaldı`,
      days: 0,
    };
  }
  const days = Math.floor(elapsedHours / 24);
  return {
    eligible: true,
    label: days >= 365 ? `${Math.floor(days / 365)}+ yıldır arkadaş` : `${days} gündür arkadaş`,
    days,
  };
}

function FriendSkinAvatar({
  avatarUrl,
  displayName,
  size = "md",
  ringClass = "ring-white/15",
}: {
  avatarUrl: string | null | undefined;
  displayName: string;
  size?: "sm" | "md" | "lg";
  ringClass?: string;
}) {
  const [failed, setFailed] = useState(false);
  const [useDirect, setUseDirect] = useState(false);

  useEffect(() => {
    setFailed(false);
    setUseDirect(false);
  }, [avatarUrl]);

  const sizeCls =
    size === "lg"
      ? "w-14 h-14 text-[20px]"
      : size === "sm"
      ? "w-9 h-9 text-[13px]"
      : "w-12 h-12 text-[17px]";

  const initial = (displayName.trim()[0] || "?").toLocaleUpperCase("tr-TR");

  if (avatarUrl && !failed) {
    const resolvedSrc = useDirect ? avatarUrl : toCachedImageUrl(avatarUrl);
    return (
      <div
        className={`${sizeCls} rounded-[12px] overflow-hidden shrink-0 ring-2 ${ringClass} bg-gradient-to-br from-[#1d3354] to-[#0f1628] relative shadow-md`}
      >
        <img
          src={resolvedSrc}
          alt={displayName}
          loading="lazy"
          decoding="async"
          onError={() => {
            if (!useDirect && resolvedSrc !== avatarUrl) {
              setUseDirect(true);
            } else {
              setFailed(true);
            }
          }}
          className="w-full h-full object-cover"
        />
      </div>
    );
  }

  // Deterministic pleasant accent gradient based on name hash
  let hash = 0;
  for (let i = 0; i < displayName.length; i++) {
    hash = (hash * 31 + displayName.charCodeAt(i)) | 0;
  }
  const palettes = [
    "from-[#2563eb] to-[#1d4ed8]",
    "from-[#7c3aed] to-[#4c1d95]",
    "from-[#0891b2] to-[#155e75]",
    "from-[#059669] to-[#065f46]",
    "from-[#d97706] to-[#92400e]",
    "from-[#db2777] to-[#831843]",
  ];
  const grad = palettes[Math.abs(hash) % palettes.length];

  return (
    <div
      className={`${sizeCls} rounded-[12px] shrink-0 ring-2 ${ringClass} bg-gradient-to-br ${grad} flex items-center justify-center font-black text-white shadow-md select-none`}
    >
      {initial}
    </div>
  );
}

const SERIES_PALETTE: Record<
  string,
  { primary: string; mid: string; bottom: string; border: string }
> = {
  dc: { primary: "#106ef0", mid: "#0a3c8c", bottom: "#05193d", border: "rgba(56,189,248,0.42)" },
  marvel: { primary: "#c9141b", mid: "#70080d", bottom: "#2e0306", border: "rgba(255,77,90,0.42)" },
  starwars: { primary: "#183e7a", mid: "#0b1d42", bottom: "#050d20", border: "rgba(96,165,250,0.4)" },
  icon: { primary: "#22a8ab", mid: "#135263", bottom: "#09212c", border: "rgba(34,211,238,0.42)" },
  gaming: { primary: "#5a32cc", mid: "#301675", bottom: "#17093d", border: "rgba(192,132,252,0.4)" },
  lava: { primary: "#d94600", mid: "#7c1d05", bottom: "#300902", border: "rgba(251,146,60,0.42)" },
  frozen: { primary: "#39a8e8", mid: "#155a96", bottom: "#072647", border: "rgba(125,211,252,0.42)" },
  shadow: { primary: "#525260", mid: "#282832", bottom: "#121218", border: "rgba(203,213,225,0.34)" },
  dark: { primary: "#9333ea", mid: "#4c127d", bottom: "#1f0738", border: "rgba(232,121,249,0.42)" },
  slurp: { primary: "#00c8a8", mid: "#006962", bottom: "#022e2d", border: "rgba(45,212,191,0.42)" },
};

/** Exact fortnite.com/item-shop crisp pure-white circular V-Bucks coin SVG */
function VbucksWhiteIcon({ size = 16 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className="shrink-0 drop-shadow-[0_2px_4px_rgba(0,0,0,0.65)]"
    >
      <circle cx="12" cy="12" r="10.5" fill="#FFFFFF" />
      <circle cx="12" cy="12" r="8.5" stroke="#1E293B" strokeOpacity="0.18" strokeWidth="1.2" />
      <path
        d="M7.6 7.4H10.5L12.1 13.7L13.7 7.4H16.4L13.4 17.2H10.6L7.6 7.4Z"
        fill="#10141F"
      />
    </svg>
  );
}

interface ShopPageProps {
  accounts: AccountSummary[];
  activeAccount: AccountSummary | null;
  initialAccountId?: string | null;
  onOpenAddAccount: () => void;
  onNotify: (
    type: "success" | "error" | "info",
    title: string,
    desc?: string
  ) => void;
}

function formatTrDateTime(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("tr-TR", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatTrDateShort(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString("tr-TR", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
}

function refundRarityGradient(rarity: string): string {
  switch (rarity.toLowerCase()) {
    case "legendary":
      return "from-[#e8871e] to-[#7c3708]";
    case "epic":
      return "from-[#9b4dff] to-[#421380]";
    case "rare":
      return "from-[#2294f2] to-[#0b3e78]";
    case "uncommon":
      return "from-[#39a832] to-[#134715]";
    case "icon":
      return "from-[#22b8ba] to-[#0b4752]";
    case "marvel":
      return "from-[#d41c24] to-[#5e080d]";
    case "dc":
      return "from-[#1870e8] to-[#07265e]";
    case "gaming":
    case "gaminglegends":
      return "from-[#6336d6] to-[#240d5c]";
    case "starwars":
      return "from-[#1d4ed8] to-[#0a1d47]";
    case "dark":
      return "from-[#9333ea] to-[#3b0764]";
    case "slurp":
      return "from-[#06c9a8] to-[#044a42]";
    case "frozen":
      return "from-[#38bdf8] to-[#0c4a6e]";
    case "lava":
      return "from-[#ea580c] to-[#631704]";
    default:
      return "from-[#434a5e] to-[#1c202b]";
  }
}

function formatRemainingTime(iso: string | null): string | null {
  if (!iso) return null;
  const target = new Date(iso).getTime();
  if (Number.isNaN(target)) return null;
  const diffMs = target - Date.now();
  if (diffMs <= 0) return null;
  const totalMins = Math.floor(diffMs / 60_000);
  const hours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (hours >= 24) {
    const days = Math.floor(hours / 24);
    const remH = hours % 24;
    return `${days}g ${remH}s`;
  }
  if (hours > 0) return `${hours}s ${mins}dk`;
  return `${Math.max(1, mins)}dk`;
}

function computePlateStyle(entry: ShopCatalogEntry): {
  plateStyle: React.CSSProperties;
  vignetteStyle?: React.CSSProperties;
} {
  const seriesPal = entry.series ? SERIES_PALETTE[entry.series] : undefined;
  let backgroundImage = "";
  let borderColor: string | undefined;
  let vignetteStyle: React.CSSProperties | undefined;

  if (entry.color_a && (entry.color_c || entry.color_b)) {
    const c1 = entry.color_a;
    const c3 = entry.color_c ?? entry.color_b ?? "#151520";
    const c2 = entry.text_bg_color ?? entry.color_b ?? c3;
    backgroundImage = `linear-gradient(180deg, ${c1} 0%, ${c3} 52%, ${c2} 100%)`;
    if (entry.text_bg_color) {
      vignetteStyle = {
        background: `linear-gradient(0deg, ${entry.text_bg_color}f0 0%, ${entry.text_bg_color}88 55%, transparent 100%)`,
      };
    }
  } else if (seriesPal) {
    backgroundImage = `linear-gradient(180deg, ${seriesPal.primary} 0%, ${seriesPal.mid} 52%, ${seriesPal.bottom} 100%)`;
    borderColor = seriesPal.border;
    vignetteStyle = {
      background: `linear-gradient(0deg, ${seriesPal.bottom} 0%, ${seriesPal.bottom}d9 48%, transparent 100%)`,
    };
  } else if (entry.col_span >= 2) {
    backgroundImage = "linear-gradient(180deg, #372146 0%, #170825 100%)";
  } else {
    backgroundImage = "linear-gradient(180deg, #2b3552 0%, #151828 100%)";
  }

  if (seriesPal) {
    borderColor = seriesPal.border;
  }

  return {
    plateStyle: {
      backgroundImage,
      ...(borderColor ? { borderColor } : {}),
    },
    vignetteStyle,
  };
}

function resolveCardClasses(entry: ShopCatalogEntry, forceCol1 = false): {
  colSpan: number;
  kindClass: string;
  pokeOut: boolean;
} {
  const span = forceCol1 ? 1 : Math.min(4, Math.max(1, entry.col_span || 1));
  const kind = (entry.card_kind || "item").toLowerCase();

  if (span === 4) {
    return { colSpan: 4, kindClass: "fn-card-bundle-4", pokeOut: true };
  }
  if (span === 3) {
    if (kind === "car") {
      return { colSpan: 3, kindClass: "fn-card-car", pokeOut: false };
    }
    return { colSpan: 3, kindClass: "fn-card-bundle-3", pokeOut: true };
  }
  if (span === 2) {
    if (kind === "pickaxe") {
      return { colSpan: 2, kindClass: "fn-card-pickaxe-2", pokeOut: true };
    }
    if (kind === "outfit") {
      return { colSpan: 2, kindClass: "fn-card-outfit-2", pokeOut: true };
    }
    if (kind === "backbling" || kind === "emote" || kind === "shoes" || kind === "wrap") {
      return { colSpan: 2, kindClass: `fn-card-${kind}`, pokeOut: false };
    }
    return { colSpan: 2, kindClass: "fn-card-bundle-2", pokeOut: true };
  }

  switch (kind) {
    case "bundle":
      return { colSpan: 1, kindClass: "fn-card-bundle-1", pokeOut: true };
    case "outfit":
      return { colSpan: 1, kindClass: "fn-card-outfit", pokeOut: true };
    case "pickaxe":
      return { colSpan: 1, kindClass: "fn-card-pickaxe", pokeOut: false };
    case "companion":
      return { colSpan: 1, kindClass: "fn-card-companion", pokeOut: false };
    case "backbling":
      return { colSpan: 1, kindClass: "fn-card-backbling", pokeOut: false };
    case "emote":
      return { colSpan: 1, kindClass: "fn-card-emote", pokeOut: false };
    case "shoes":
      return { colSpan: 1, kindClass: "fn-card-shoes", pokeOut: false };
    case "wrap":
      return { colSpan: 1, kindClass: "fn-card-wrap", pokeOut: false };
    case "glider":
      return { colSpan: 1, kindClass: "fn-card-glider", pokeOut: false };
    case "instrument":
      return { colSpan: 1, kindClass: "fn-card-instrument", pokeOut: false };
    case "jamtrack":
      return { colSpan: 1, kindClass: "fn-card-jamtrack", pokeOut: false };
    case "car":
      return { colSpan: 1, kindClass: "fn-card-car", pokeOut: false };
    case "wheel":
      return { colSpan: 1, kindClass: "fn-card-wheel", pokeOut: false };
    default:
      return { colSpan: 1, kindClass: "fn-card-item", pokeOut: false };
  }
}

// Global synchronized style-carousel clock (matches fortnite.com/item-shop 1:1):
// A single shared interval drives ALL visible multi-style cards at the exact same instant!
const STYLE_CYCLE_MS = 3500;
let sharedStyleTick = 0;
let sharedStyleTimer: number | null = null;
const sharedStyleListeners = new Set<() => void>();

function subscribeStyleClock(listener: () => void): () => void {
  sharedStyleListeners.add(listener);
  if (sharedStyleTimer === null) {
    sharedStyleTimer = window.setInterval(() => {
      if (document.hidden) return;
      sharedStyleTick += 1;
      sharedStyleListeners.forEach((fn) => fn());
    }, STYLE_CYCLE_MS);
  }
  return () => {
    sharedStyleListeners.delete(listener);
    if (sharedStyleListeners.size === 0 && sharedStyleTimer !== null) {
      window.clearInterval(sharedStyleTimer);
      sharedStyleTimer = null;
    }
  };
}

// Shared singleton IntersectionObservers (avoids creating 400+ observer instances):
// 1) Lookahead observer (1400px ahead): triggers eager decode from local Rust cache BEFORE card enters view.
// 2) Visibility observer (160px margin): drives synchronized multi-style clock only for visible cards.
const lookaheadCallbacks = new WeakMap<Element, () => void>();
let sharedLookaheadObserver: IntersectionObserver | null = null;

function observeLookahead(el: Element, onNear: () => void): () => void {
  if (typeof IntersectionObserver === "undefined") {
    onNear();
    return () => {};
  }
  if (!sharedLookaheadObserver) {
    sharedLookaheadObserver = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.isIntersecting) {
            const cb = lookaheadCallbacks.get(e.target);
            if (cb) {
              lookaheadCallbacks.delete(e.target);
              sharedLookaheadObserver?.unobserve(e.target);
              cb();
            }
          }
        }
      },
      {
        rootMargin:
          typeof window !== "undefined" && window.innerWidth < 768
            ? "420px 0px"
            : "1400px 0px",
        threshold: 0.01,
      }
    );
  }
  lookaheadCallbacks.set(el, onNear);
  sharedLookaheadObserver.observe(el);
  return () => {
    lookaheadCallbacks.delete(el);
    sharedLookaheadObserver?.unobserve(el);
  };
}

const inViewCallbacks = new WeakMap<Element, (visible: boolean) => void>();
let sharedInViewObserver: IntersectionObserver | null = null;

function observeInView(
  el: Element,
  onChange: (visible: boolean) => void
): () => void {
  if (typeof IntersectionObserver === "undefined") {
    onChange(true);
    return () => {};
  }
  if (!sharedInViewObserver) {
    sharedInViewObserver = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const cb = inViewCallbacks.get(e.target);
          if (cb) cb(e.isIntersecting);
        }
      },
      { rootMargin: "160px 0px", threshold: 0.01 }
    );
  }
  inViewCallbacks.set(el, onChange);
  sharedInViewObserver.observe(el);
  return () => {
    inViewCallbacks.delete(el);
    sharedInViewObserver?.unobserve(el);
  };
}

interface FortniteShopCardProps {
  entry: ShopCatalogEntry;
  mode: "buy" | "gift";
  forceCol1?: boolean;
  priority?: boolean;
  onSelect: (entry: ShopCatalogEntry) => void;
}

const FortniteShopCard = memo(function FortniteShopCard({
  entry,
  mode,
  forceCol1 = false,
  priority = false,
  onSelect,
}: FortniteShopCardProps) {
  const images = useMemo(() => {
    const raw =
      entry.display_images && entry.display_images.length > 0
        ? entry.display_images
        : entry.icon_url
        ? [entry.icon_url]
        : [];
    return raw.slice(0, 6);
  }, [entry.display_images, entry.icon_url]);

  const cardRef = useRef<HTMLDivElement | null>(null);
  const lastVisibleIdxRef = useRef<number>(0);

  const [tickSnapshot, setTickSnapshot] = useState(() => sharedStyleTick);
  const [nearView, setNearView] = useState(priority);
  const [inView, setInView] = useState(priority);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [loadedSet, setLoadedSet] = useState<Set<number>>(() => new Set());
  const [directFallbackSet, setDirectFallbackSet] = useState<Set<number>>(
    () => new Set()
  );
  const [failedSet, setFailedSet] = useState<Set<number>>(() => new Set());

  useEffect(() => {
    lastVisibleIdxRef.current = 0;
    setTickSnapshot(sharedStyleTick);
    setHoverIdx(null);
    setLoadedSet(new Set());
    setDirectFallbackSet(new Set());
    setFailedSet(new Set());
    if (priority) setNearView(true);
  }, [entry.offer_id, priority]);

  // 1) Lookahead observer: eagerly hydrates images 2.5 screens ahead from local Rust RAM/SSD cache
  useEffect(() => {
    if (nearView || !cardRef.current) return;
    return observeLookahead(cardRef.current, () => setNearView(true));
  }, [nearView]);

  // 2) Visibility observer: drives shared global style clock ONLY when multi-style card is near viewport
  useEffect(() => {
    if (images.length <= 1 || !cardRef.current) return;
    return observeInView(cardRef.current, setInView);
  }, [images.length]);

  useEffect(() => {
    if (images.length <= 1 || !inView) return;
    setTickSnapshot(sharedStyleTick);
    return subscribeStyleClock(() => {
      setTickSnapshot(sharedStyleTick);
    });
  }, [images.length, inView]);

  const rawIdx =
    images.length > 1
      ? hoverIdx !== null
        ? hoverIdx % images.length
        : tickSnapshot % images.length
      : 0;
  const desiredIdx = failedSet.has(rawIdx)
    ? Math.max(
        0,
        images.findIndex((_, i) => !failedSet.has(i))
      )
    : rawIdx;

  // Zero-blank crossfade: never hide the current loaded style until the target style has finished decoding!
  let imgIdx = desiredIdx;
  if (loadedSet.has(desiredIdx)) {
    lastVisibleIdxRef.current = desiredIdx;
    imgIdx = desiredIdx;
  } else if (
    loadedSet.has(lastVisibleIdxRef.current) &&
    !failedSet.has(lastVisibleIdxRef.current)
  ) {
    imgIdx = lastVisibleIdxRef.current;
  } else {
    const anyLoaded = images.findIndex(
      (_, i) => loadedSet.has(i) && !failedSet.has(i)
    );
    if (anyLoaded >= 0) {
      lastVisibleIdxRef.current = anyLoaded;
      imgIdx = anyLoaded;
    }
  }

  const hasVisibleLoaded = loadedSet.has(imgIdx);

  const { colSpan, kindClass, pokeOut } = resolveCardClasses(entry, forceCol1);
  const { plateStyle, vignetteStyle } = computePlateStyle(entry);
  const seriesClass = entry.series ? `fn-series-${entry.series}` : "";
  const seriesPillClass = entry.series ? `fn-series-pill-${entry.series}` : "";
  const showOwnedOverlay = mode === "buy" && entry.owned;

  const isNewBanner = Boolean(
    entry.banner_text &&
      (entry.banner_text.toLowerCase().includes("yeni") ||
        entry.banner_text.toLowerCase() === "new")
  );
  const displayPrice =
    mode === "gift" ? entry.gift_price ?? entry.final_price : entry.final_price;
  const displayRegularPrice = Math.max(entry.regular_price, displayPrice);
  const discountAmount = showOwnedOverlay
    ? 0
    : displayRegularPrice > displayPrice
    ? displayRegularPrice - displayPrice
    : 0;
  const secondaryPillText = isNewBanner
    ? "YENİ!"
    : entry.banner_text
    ? entry.banner_text
    : discountAmount > 0
    ? `${discountAmount.toLocaleString("tr-TR")} V-PAPEL İNDİRİM`
    : null;

  const tagPillText = entry.series_label ?? entry.item_type_label;
  const allFailed = images.length === 0 || failedSet.size >= images.length;

  return (
    <div ref={cardRef} className={`fn-catalog-item fn-col-${colSpan}`}>
      <div
        role="button"
        tabIndex={0}
        onClick={() => onSelect(entry)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onSelect(entry);
          }
        }}
        onMouseEnter={() => {
          if (images.length > 1) {
            setHoverIdx((imgIdx + 1) % images.length);
          }
        }}
        onMouseLeave={() => setHoverIdx(null)}
        className={`fn-shop-card fn-col-${colSpan} ${kindClass} ${seriesClass} ${
          showOwnedOverlay ? "is-owned" : ""
        }`}
      >
        {/* 85% Inner Gradient Plate + Series Nebula Aura + Sleek Loading Shimmer */}
        <div className="fn-card-bg-plate" style={plateStyle}>
          {entry.series && (
            <div className={`fn-card-series-effect fn-effect-${entry.series}`} />
          )}
          {!hasVisibleLoaded && !allFailed && (
            <div className="fn-card-shimmer" />
          )}
        </div>

        {/* Top-Left Owned / Partial Bundle Badge */}
        {(showOwnedOverlay ||
          (mode === "buy" &&
            !entry.owned &&
            entry.owned_item_count > 0 &&
            entry.total_item_count > 1)) && (
          <div className="fn-card-badges">
            {showOwnedOverlay ? (
              <div className="fn-card-badge-owned">✓ ZATEN VAR</div>
            ) : (
              <div
                className="fn-card-badge-owned"
                style={{ background: "#f0a500", color: "#101014" }}
              >
                {entry.owned_item_count}/{entry.total_item_count} SAHİP
              </div>
            )}
          </div>
        )}

        {/* Subtle Multi-Style Indicator Dots (top-right inside plate) */}
        {images.length > 1 && (
          <div className="fn-card-style-dots">
            {images.map((_, idx) => (
              <span
                key={idx}
                className={`h-1.5 rounded-full transition-all duration-300 ${
                  idx === imgIdx
                    ? "w-3.5 bg-white shadow"
                    : "w-1.5 bg-white/40"
                }`}
              />
            ))}
          </div>
        )}

        {/* Stacked Multi-Style Artwork Carousel backed by native Rust RAM/SSD shopimg:// cache */}
        <div
          className={`fn-card-media ${
            pokeOut ? "fn-media-poke-out" : "fn-media-framed"
          }`}
        >
          {!allFailed ? (
            nearView ? (
              images.map((rawSrc, idx) => {
                if (failedSet.has(idx)) return null;
                const isNarrow =
                  typeof window !== "undefined" && window.innerWidth < 768;
                // On mobile (esp. 32-bit devices), decode only the active image so scrolling stays silky smooth!
                if (isNarrow && idx !== imgIdx) return null;
                const isActive = idx === imgIdx;
                const isLoaded = loadedSet.has(idx);
                const useDirect = directFallbackSet.has(idx);
                const resolvedSrc = useDirect
                  ? rawSrc
                  : toCachedImageUrl(rawSrc);
                return (
                  <img
                    key={`${entry.offer_id}-${idx}`}
                    src={resolvedSrc}
                    alt={entry.name}
                    loading={priority && idx === 0 ? "eager" : "lazy"}
                    decoding="async"
                    fetchPriority={
                      priority && idx === 0
                        ? "high"
                        : idx === 0
                        ? "auto"
                        : "low"
                    }
                    style={{
                      opacity: isActive && isLoaded ? 1 : 0,
                      zIndex: isActive ? 2 : 1,
                    }}
                    onLoad={() => {
                      setLoadedSet((prev) => {
                        if (prev.has(idx)) return prev;
                        const next = new Set(prev);
                        next.add(idx);
                        return next;
                      });
                    }}
                    onError={() => {
                      if (!useDirect && resolvedSrc !== rawSrc) {
                        setDirectFallbackSet((prev) => {
                          const next = new Set(prev);
                          next.add(idx);
                          return next;
                        });
                      } else {
                        setFailedSet((prev) => {
                          const next = new Set(prev);
                          next.add(idx);
                          return next;
                        });
                      }
                    }}
                    className="fn-card-art"
                  />
                );
              })
            ) : null
          ) : (
            <div className="absolute inset-0 flex items-center justify-center opacity-35">
              <Layers className="w-10 h-10 text-white" />
            </div>
          )}
        </div>

        {/* Bottom Vignette, Skewed Pills, Wide Bold Title, White V-Bucks Coin & Price, Hover Tag Bar */}
        <div className="fn-card-content">
          <div className="fn-card-vignette" style={vignetteStyle} />
          <div className="fn-card-text-wrap">
            {(entry.is_leaving_today || secondaryPillText) && (
              <div className="flex flex-wrap items-center gap-1.5 mb-0.5">
                {entry.is_leaving_today && (
                  <span className="fn-discount-pill fn-pill-leaving">
                    BUGÜN GİDİYOR
                  </span>
                )}
                {secondaryPillText && (
                  <span
                    className={`fn-discount-pill ${
                      isNewBanner ? "fn-pill-new" : ""
                    }`}
                  >
                    {secondaryPillText}
                  </span>
                )}
              </div>
            )}

            {entry.card_kind === "jamtrack" && entry.artist && (
              <div className="text-[12.5px] font-semibold text-[#e2e8f0]/90 truncate leading-tight">
                {entry.artist}
              </div>
            )}

            <div className="fn-card-title" title={entry.name}>
              {entry.name}
            </div>

            {showOwnedOverlay ? (
              <div className="flex items-center gap-1.5 mt-0.5">
                <span className="text-[13px] font-black uppercase tracking-wide text-[#52e08d] drop-shadow-[0_1px_6px_rgba(0,0,0,0.8)]">
                  Sahipsin
                </span>
              </div>
            ) : (
              <div className="flex items-center gap-1.5 mt-0.5">
                <VbucksWhiteIcon size={16} />
                <span className="fn-card-price tabular-nums">
                  {displayPrice.toLocaleString("tr-TR")}
                </span>
                {displayRegularPrice > displayPrice && (
                  <span className="fn-card-old-price tabular-nums">
                    {displayRegularPrice.toLocaleString("tr-TR")}
                  </span>
                )}
              </div>
            )}

            {tagPillText && (
              <div className={`fn-card-tag-pill ${seriesPillClass}`}>
                {tagPillText}
              </div>
            )}
          </div>
        </div>

        {/* Crisp Bottom-Right + Icon */}
        {!showOwnedOverlay && (
          <div className="fn-card-plus">
            {mode === "gift" ? (
              <Gift className="w-4 h-4 stroke-[2.4]" />
            ) : (
              <Plus className="w-5 h-5 stroke-[2.8]" />
            )}
          </div>
        )}
      </div>
    </div>
  );
});

export function ShopPage({
  accounts,
  activeAccount,
  initialAccountId,
  onOpenAddAccount,
  onNotify,
}: ShopPageProps) {
  const [selectedAccountId, setSelectedAccountId] = useState<string>(
    initialAccountId ?? activeAccount?.account_id ?? accounts[0]?.account_id ?? ""
  );
  const [subTab, setSubTab] = useState<ShopSubTab>("browse");
  const [wishlist, setWishlist] = useState<WishlistItem[]>([]);

  useEffect(() => {
    api
      .getWishlist()
      .then(setWishlist)
      .catch(() => {});
    const t = window.setTimeout(() => {
      void api.prewarmViewer3D().catch(() => {});
    }, 350);
    return () => window.clearTimeout(t);
  }, []);

  const shopCacheRef = useRef<Record<string, ShopOverview>>({});
  const friendsCacheRef = useRef<Record<string, FriendsSummary>>({});
  const refundCacheRef = useRef<Record<string, RefundOverview>>({});

  const [shop, setShop] = useState<ShopOverview | null>(null);
  const [shopLoading, setShopLoading] = useState(false);
  const [shopError, setShopError] = useState<string | null>(null);

  // Ambient section backdrop URL & active scroll-spy section ID
  const [ambientBgUrl, setAmbientBgUrl] = useState<string | null>(null);
  const [activeSpySectionId, setActiveSpySectionId] = useState<string>("");
  const [railMenuOpen, setRailMenuOpen] = useState(false);

  // Browse filters
  const [search, setSearch] = useState("");
  const [browseFilter, setBrowseFilter] = useState<BrowseFilter>("all");
  const [selectedSectionId, setSelectedSectionId] = useState<string>("all");

  // Friends & Gift state
  const [friendsSummary, setFriendsSummary] = useState<FriendsSummary | null>(null);
  const [friendsLoading, setFriendsLoading] = useState(false);
  const [friendSearch, setFriendSearch] = useState("");
  const [friendFilter, setFriendFilter] = useState<FriendFilter>("all");
  const [showManualIdInput, setShowManualIdInput] = useState(false);
  const [selectedFriend, setSelectedFriend] = useState<FriendEntry | null>(null);
  const [manualReceiverId, setManualReceiverId] = useState("");
  const [giftWrap, setGiftWrap] = useState<string>(GIFT_WRAPS[0].id);
  const [useCustomGiftWrap, setUseCustomGiftWrap] = useState(false);
  const [customGiftWrapId, setCustomGiftWrapId] = useState("");
  const [giftMessage, setGiftMessage] = useState("");
  const [giftItemSearch, setGiftItemSearch] = useState("");
  const [giftItemFilter, setGiftItemFilter] = useState<"all" | "bundles">("all");

  // SAC "ufukhan" Support Checkbox (persisted preference + Supporter DB history)
  const [supportUfukhan, setSupportUfukhan] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem("nexus_support_ufukhan");
      return saved === null ? true : saved === "1";
    } catch {
      return true;
    }
  });
  const [supporterHistory, setSupporterHistory] =
    useState<SupporterHistorySummary | null>(null);
  const [showHistoryModal, setShowHistoryModal] = useState(false);
  const [discordIdInput, setDiscordIdInput] = useState("");
  const [savingDiscordId, setSavingDiscordId] = useState(false);

  const toggleSupportUfukhan = useCallback((checked: boolean) => {
    setSupportUfukhan(checked);
    try {
      window.localStorage.setItem("nexus_support_ufukhan", checked ? "1" : "0");
    } catch {
      // ignore storage errors
    }
  }, []);

  const loadSupporterHistory = useCallback(async () => {
    try {
      const summary = await api.getSupporterHistory();
      setSupporterHistory(summary);
      setDiscordIdInput(summary.discord_user_id ?? "");
    } catch {
      // non-fatal
    }
  }, []);

  const handleSaveDiscordId = async () => {
    setSavingDiscordId(true);
    try {
      const saved = await api.setSupporterDiscordId(discordIdInput.trim() || null);
      setDiscordIdInput(saved ?? "");
      await loadSupporterHistory();
      onNotify(
        "success",
        saved ? "Discord ID kaydedildi" : "Discord ID temizlendi",
        saved
          ? `Ufukhan desteklerin ${saved} ID'si ile sunucu veritabanına işlenecek.`
          : "bot.withsay.com'da bağlı hesap varsa otomatik eşleşir."
      );
    } catch (err) {
      onNotify("error", "Discord ID kaydedilemedi", errorMessage(err));
    } finally {
      setSavingDiscordId(false);
    }
  };

  // Refund state
  const [refundOverview, setRefundOverview] = useState<RefundOverview | null>(null);
  const [refundLoading, setRefundLoading] = useState(false);
  const [refundError, setRefundError] = useState<string | null>(null);
  const [refundViewTab, setRefundViewTab] = useState<"refundable" | "expired">("refundable");
  const [refundUseTicketOverride, setRefundUseTicketOverride] = useState(false);

  // Action Modals
  const [buyModalEntry, setBuyModalEntry] = useState<ShopCatalogEntry | null>(null);
  const [buyModalImgIdx, setBuyModalImgIdx] = useState(0);
  const [viewer3DState, setViewer3DState] = useState<{
    outfits: Outfit3DTarget[];
    initialIndex: number;
    initialEmote?: Emote3DTarget | null;
    initialBackpack?: Emote3DTarget | null;
    initialPickaxe?: Emote3DTarget | null;
  } | null>(null);
  const [buyOverridePrice, setBuyOverridePrice] = useState<number | null>(null);
  const [buySubmitting, setBuySubmitting] = useState(false);
  const [buyResult, setBuyResult] = useState<ShopActionResult | null>(null);

  const [giftModalEntry, setGiftModalEntry] = useState<ShopCatalogEntry | null>(null);
  const [giftModalImgIdx, setGiftModalImgIdx] = useState(0);
  const [giftOverridePrice, setGiftOverridePrice] = useState<number | null>(null);
  const [giftSubmitting, setGiftSubmitting] = useState(false);
  const [giftResult, setGiftResult] = useState<ShopActionResult | null>(null);

  const [refundModalPurchase, setRefundModalPurchase] =
    useState<RefundablePurchase | null>(null);
  const [refundSubmitting, setRefundSubmitting] = useState(false);
  const [refundResult, setRefundResult] = useState<ShopActionResult | null>(null);

  const prevActiveAccountIdRef = useRef<string | null>(
    activeAccount?.account_id ?? null
  );
  const shopReqIdRef = useRef(0);
  const friendsReqIdRef = useRef(0);
  const refundReqIdRef = useRef(0);

  useEffect(() => {
    if (
      initialAccountId &&
      accounts.some((a) => a.account_id === initialAccountId)
    ) {
      setSelectedAccountId(initialAccountId);
    }
  }, [initialAccountId, accounts]);

  // Immediately follow top-right global activeAccount switches!
  useEffect(() => {
    const nextActiveId = activeAccount?.account_id ?? null;
    if (nextActiveId && nextActiveId !== prevActiveAccountIdRef.current) {
      prevActiveAccountIdRef.current = nextActiveId;
      setSelectedAccountId(nextActiveId);
      setBuyModalEntry(null);
      setGiftModalEntry(null);
      setRefundModalPurchase(null);
      setSelectedFriend(null);
      return;
    }
    if (!selectedAccountId && nextActiveId) {
      setSelectedAccountId(nextActiveId);
    } else if (
      selectedAccountId &&
      accounts.length > 0 &&
      !accounts.some((a) => a.account_id === selectedAccountId)
    ) {
      setSelectedAccountId(nextActiveId ?? accounts[0].account_id);
    }
  }, [accounts, activeAccount, selectedAccountId]);

  const selectedAccountObj =
    accounts.find((a) => a.account_id === selectedAccountId) ?? activeAccount;
  const shopMatchesAccount = Boolean(shop && shop.account_id === selectedAccountId);

  const loadShop = useCallback(
    async (accId: string, force = false) => {
      if (!accId) return;
      const reqId = ++shopReqIdRef.current;
      if (!force && shopCacheRef.current[accId]) {
        const cached = shopCacheRef.current[accId];
        setShop(cached);
        setShopError(null);
        setShopLoading(false);
        const firstBg = cached.sections.find((s) => s.background_url)?.background_url ?? null;
        if (firstBg) setAmbientBgUrl(firstBg);
        return;
      }
      setShopLoading(true);
      setShopError(null);
      try {
        const data = await api.getItemShop(accId);
        shopCacheRef.current[accId] = data;
        if (reqId !== shopReqIdRef.current) return;
        setShop(data);
        const firstBg = data.sections.find((s) => s.background_url)?.background_url ?? null;
        setAmbientBgUrl(firstBg);
      } catch (err) {
        if (reqId !== shopReqIdRef.current) return;
        const msg = errorMessage(err);
        setShopError(msg);
        onNotify("error", "Mağaza yüklenemedi", msg);
      } finally {
        if (reqId === shopReqIdRef.current) {
          setShopLoading(false);
        }
      }
    },
    [onNotify]
  );

  const loadFriends = useCallback(
    async (accId: string, force = false) => {
      if (!accId) return;
      const reqId = ++friendsReqIdRef.current;
      if (!force && friendsCacheRef.current[accId]) {
        setFriendsSummary(friendsCacheRef.current[accId]);
        setFriendsLoading(false);
        return;
      }
      setFriendsLoading(true);
      try {
        const data = await api.getFriendsList(accId);
        friendsCacheRef.current[accId] = data;
        if (reqId !== friendsReqIdRef.current) return;
        setFriendsSummary(data);
      } catch (err) {
        if (reqId !== friendsReqIdRef.current) return;
        onNotify("error", "Arkadaş listesi alınamadı", errorMessage(err));
      } finally {
        if (reqId === friendsReqIdRef.current) {
          setFriendsLoading(false);
        }
      }
    },
    [onNotify]
  );

  const loadRefunds = useCallback(
    async (accId: string, force = false) => {
      if (!accId) return;
      const reqId = ++refundReqIdRef.current;
      if (!force && refundCacheRef.current[accId]) {
        setRefundOverview(refundCacheRef.current[accId]);
        setRefundError(null);
        setRefundLoading(false);
        return;
      }
      setRefundLoading(true);
      setRefundError(null);
      try {
        const data = await api.getRefundablePurchases(accId);
        refundCacheRef.current[accId] = data;
        if (reqId !== refundReqIdRef.current) return;
        setRefundOverview(data);
      } catch (err) {
        if (reqId !== refundReqIdRef.current) return;
        const msg = errorMessage(err);
        setRefundError(msg);
        onNotify("error", "İade geçmişi alınamadı", msg);
      } finally {
        if (reqId === refundReqIdRef.current) {
          setRefundLoading(false);
        }
      }
    },
    [onNotify]
  );

  useEffect(() => {
    if (!selectedAccountId) return;
    setSelectedFriend(null);
    loadShop(selectedAccountId, false);
    loadSupporterHistory();
    if (subTab === "gift") {
      loadFriends(selectedAccountId, false);
    } else if (subTab === "refund") {
      loadRefunds(selectedAccountId, false);
    }
  }, [selectedAccountId, subTab, loadShop, loadFriends, loadRefunds, loadSupporterHistory]);

  const prevShopOfferIds = useMemo(() => {
    if (!shop || shop.entries.length === 0) return null;
    try {
      const todayKey = getUtcDayKey();
      const raw = localStorage.getItem(SHOP_SNAPSHOT_KEY);
      const parsed = raw
        ? (JSON.parse(raw) as {
            todayKey?: string;
            todayIds?: string[];
            prevKey?: string;
            prevIds?: string[];
          })
        : null;

      let prevIds: string[] = [];
      if (parsed?.todayKey && parsed.todayKey !== todayKey && Array.isArray(parsed.todayIds)) {
        // Day rolled over: yesterday's snapshot becomes prevIds
        prevIds = parsed.todayIds;
        localStorage.setItem(
          SHOP_SNAPSHOT_KEY,
          JSON.stringify({
            todayKey,
            todayIds: shop.entries.map((e) => e.offer_id),
            prevKey: parsed.todayKey,
            prevIds,
          })
        );
      } else {
        if (Array.isArray(parsed?.prevIds)) {
          prevIds = parsed.prevIds;
        }
        if (!parsed?.todayKey || parsed.todayKey !== todayKey) {
          localStorage.setItem(
            SHOP_SNAPSHOT_KEY,
            JSON.stringify({
              todayKey,
              todayIds: shop.entries.map((e) => e.offer_id),
              prevKey: parsed?.prevKey,
              prevIds,
            })
          );
        }
      }
      return prevIds.length > 0 ? new Set(prevIds) : null;
    } catch {
      return null;
    }
  }, [shop]);

  const changedTodayCount = useMemo(() => {
    if (!shop) return 0;
    return shop.entries.filter((e) => isEntryDifferentFromYesterday(e, prevShopOfferIds)).length;
  }, [shop, prevShopOfferIds]);

  const filteredBrowseEntries = useMemo(() => {
    if (!shop) return [];
    const q = search.trim().toLowerCase();
    return shop.entries.filter((entry) => {
      if (selectedSectionId !== "all" && entry.section_id !== selectedSectionId) {
        return false;
      }
      if (
        browseFilter === "changed" &&
        !isEntryDifferentFromYesterday(entry, prevShopOfferIds)
      ) {
        return false;
      }
      if (browseFilter === "bundles" && !entry.is_bundle) return false;
      if (browseFilter === "unowned" && entry.owned) return false;
      if (browseFilter === "giftable" && !entry.giftable) return false;
      if (q) {
        const hay = `${entry.name} ${entry.section_name} ${entry.item_type_label} ${entry.artist ?? ""} ${entry.series_label ?? ""} ${entry.item_grant_labels.join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [shop, search, browseFilter, selectedSectionId, prevShopOfferIds]);

  const groupedSections = useMemo(() => {
    if (!shop) return [];
    const bySec = new Map<string, ShopCatalogEntry[]>();
    for (const entry of filteredBrowseEntries) {
      const list = bySec.get(entry.section_id) ?? [];
      list.push(entry);
      bySec.set(entry.section_id, list);
    }

    const secMetaMap = new Map<string, ShopSectionInfo>(
      shop.sections.map((s) => [s.id, s])
    );
    const result: Array<ShopSectionInfo & { entries: ShopCatalogEntry[] }> = [];

    for (const [secId, entries] of bySec.entries()) {
      const meta = secMetaMap.get(secId);
      result.push({
        id: secId,
        name: meta?.name ?? entries[0]?.section_name ?? "Mağaza",
        subtitle: meta?.subtitle ?? null,
        background_url: meta?.background_url ?? entries[0]?.section_bg_url ?? null,
        billboard_bg: meta?.billboard_bg ?? null,
        billboard_fg: meta?.billboard_fg ?? null,
        billboard_logo: meta?.billboard_logo ?? null,
        billboard_subtitle: meta?.billboard_subtitle ?? null,
        rank: meta?.rank ?? entries[0]?.section_rank ?? 0,
        item_count: entries.length,
        entries,
      });
    }

    result.sort((a, b) => b.rank - a.rank || a.name.localeCompare(b.name, "tr"));
    return result;
  }, [shop, filteredBrowseEntries]);

  const giftableEntries = useMemo(() => {
    if (!shop) return [];
    const q = giftItemSearch.trim().toLowerCase();
    return shop.entries.filter((e) => {
      if (!e.giftable) return false;
      if (giftItemFilter === "bundles" && !e.is_bundle) return false;
      if (!q) return true;
      const hay = `${e.name} ${e.section_name} ${e.item_type_label} ${e.artist ?? ""} ${e.series_label ?? ""} ${e.item_grant_labels.join(" ")}`.toLowerCase();
      return hay.includes(q);
    });
  }, [shop, giftItemSearch, giftItemFilter]);

  const groupedGiftSections = useMemo(() => {
    if (!shop) return [];
    const bySec = new Map<string, ShopCatalogEntry[]>();
    for (const entry of giftableEntries) {
      const list = bySec.get(entry.section_id) ?? [];
      list.push(entry);
      bySec.set(entry.section_id, list);
    }
    const secMetaMap = new Map<string, ShopSectionInfo>(
      shop.sections.map((s) => [s.id, s])
    );
    const result: Array<ShopSectionInfo & { entries: ShopCatalogEntry[] }> = [];
    for (const [secId, entries] of bySec.entries()) {
      const meta = secMetaMap.get(secId);
      result.push({
        id: secId,
        name: meta?.name ?? entries[0]?.section_name ?? "Mağaza",
        subtitle: meta?.subtitle ?? null,
        background_url: meta?.background_url ?? entries[0]?.section_bg_url ?? null,
        billboard_bg: meta?.billboard_bg ?? null,
        billboard_fg: meta?.billboard_fg ?? null,
        billboard_logo: meta?.billboard_logo ?? null,
        billboard_subtitle: meta?.billboard_subtitle ?? null,
        rank: meta?.rank ?? entries[0]?.section_rank ?? 0,
        item_count: entries.length,
        entries,
      });
    }
    result.sort((a, b) => b.rank - a.rank || a.name.localeCompare(b.name, "tr"));
    return result;
  }, [shop, giftableEntries]);

  const filteredFriends = useMemo(() => {
    const list = friendsSummary?.friends ?? [];
    const q = friendSearch.trim().toLowerCase();
    return list.filter((f) => {
      if (friendFilter === "favorites" && !f.favorite) return false;
      if (friendFilter === "eligible" && !getFriendshipEligibility(f.created_at).eligible) {
        return false;
      }
      if (!q) return true;
      return (
        f.display_name.toLowerCase().includes(q) ||
        f.alias.toLowerCase().includes(q) ||
        f.account_id.toLowerCase().includes(q)
      );
    });
  }, [friendsSummary, friendSearch, friendFilter]);

  const effectiveReceiverId =
    selectedFriend?.account_id ?? manualReceiverId.trim();
  const effectiveReceiverName =
    selectedFriend?.display_name ??
    (manualReceiverId.trim() ? `ID: ${manualReceiverId.trim()}` : "");

  // Active sections for the left dot-rail & scroll-spy (works in BOTH Browse & Gift Step 2!)
  const activeRailSections = useMemo(() => {
    if (subTab === "browse") return groupedSections;
    if (subTab === "gift" && effectiveReceiverId) return groupedGiftSections;
    return [];
  }, [subTab, groupedSections, groupedGiftSections, effectiveReceiverId]);

  // Live Scroll-Spy for Left Dot Rail + Vibrant Epic Ambient Section Background
  useEffect(() => {
    if (activeRailSections.length === 0) return;
    setActiveSpySectionId(activeRailSections[0].id);
    const firstWithBg = activeRailSections.find((s) => s.background_url)?.background_url;
    if (firstWithBg) setAmbientBgUrl(firstWithBg);

    const els = Array.from(
      document.querySelectorAll<HTMLElement>("[data-shop-sec-id]")
    );
    if (els.length === 0) return;

    const obs = new IntersectionObserver(
      (obsEntries) => {
        for (const oe of obsEntries) {
          if (oe.isIntersecting) {
            const sid = oe.target.getAttribute("data-shop-sec-id");
            const bg = oe.target.getAttribute("data-shop-sec-bg");
            if (sid) setActiveSpySectionId(sid);
            if (bg) setAmbientBgUrl(bg);
            break;
          }
        }
      },
      { rootMargin: "-15% 0px -65% 0px", threshold: 0 }
    );
    els.forEach((el) => obs.observe(el));
    return () => obs.disconnect();
  }, [activeRailSections]);

  const scrollToSection = (secId: string) => {
    setSelectedSectionId("all");
    setRailMenuOpen(false);
    window.setTimeout(() => {
      const el = document.getElementById(`shop-sec-${secId}`);
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    }, 30);
  };

  const handleRefreshActive = () => {
    if (!selectedAccountId) return;
    if (subTab === "browse") {
      loadShop(selectedAccountId, true);
    } else if (subTab === "gift") {
      loadShop(selectedAccountId, true);
      loadFriends(selectedAccountId, true);
    } else {
      loadRefunds(selectedAccountId, true);
    }
  };

  const openBuyModal = useCallback((entry: ShopCatalogEntry) => {
    setBuyModalEntry(entry);
    setBuyModalImgIdx(0);
    setBuyOverridePrice(null);
    setBuyResult(null);
  }, []);

  const openGiftModal = useCallback((entry: ShopCatalogEntry) => {
    setGiftModalEntry(entry);
    setGiftModalImgIdx(0);
    setGiftOverridePrice(null);
    setGiftResult(null);
  }, []);

  const handleConfirmBuy = async (priceToUse?: number) => {
    if (!buyModalEntry || !selectedAccountId) return;
    const expectedPrice =
      priceToUse ?? buyOverridePrice ?? buyModalEntry.final_price;
    setBuySubmitting(true);
    setBuyResult(null);
    try {
      const res = await api.purchaseShopItem({
        offerId: buyModalEntry.offer_id,
        expectedPrice,
        accountId: selectedAccountId,
        supportUfukhan,
        itemName: buyModalEntry.name,
        itemImage: buyModalEntry.display_images[0] ?? buyModalEntry.icon_url,
      });
      setBuyResult(res);
      if (res.success) {
        onNotify(
          "success",
          "Satın alma tamamlandı!",
          `${buyModalEntry.name} (${expectedPrice.toLocaleString("tr-TR")} V-Papel)${
            res.sac_changed || supportUfukhan ? " · SAC: ufukhan" : ""
          }`
        );
        delete refundCacheRef.current[selectedAccountId];
        loadShop(selectedAccountId, true);
        loadSupporterHistory();
      } else if (res.actual_price !== null && res.actual_price !== expectedPrice) {
        setBuyOverridePrice(res.actual_price);
      }
    } catch (err) {
      setBuyResult({
        success: false,
        message: errorMessage(err),
        actual_price: null,
        error_code: null,
        sac_changed: false,
        purchase_id: null,
        synced_remote: false,
      });
    } finally {
      setBuySubmitting(false);
    }
  };

  const jumpToGiftEntry = (entry: ShopCatalogEntry) => {
    setBuyModalEntry(null);
    if (!entry.giftable) {
      onNotify("info", "Bu öğe hediye edilemez", entry.name);
      return;
    }
    setSubTab("gift");
    if (selectedAccountId) {
      loadFriends(selectedAccountId, false);
    }
    if (effectiveReceiverId) {
      setGiftModalEntry(entry);
      setGiftModalImgIdx(0);
      setGiftOverridePrice(null);
      setGiftResult(null);
    } else {
      setGiftItemSearch(entry.name);
      onNotify("info", "Önce hediye göndereceğin arkadaşı seç", entry.name);
    }
  };

  const handleConfirmGift = async (priceToUse?: number) => {
    if (!giftModalEntry || !selectedAccountId || !effectiveReceiverId) return;
    const expectedPrice =
      priceToUse ??
      giftOverridePrice ??
      giftModalEntry.gift_price ??
      giftModalEntry.final_price;
    setGiftSubmitting(true);
    setGiftResult(null);
    try {
      const effectiveGiftWrap =
        useCustomGiftWrap && customGiftWrapId.trim()
          ? normalizeGiftWrapId(customGiftWrapId)
          : giftWrap;
      const res = await api.giftShopItem({
        offerId: giftModalEntry.offer_id,
        expectedPrice,
        receiverAccountId: effectiveReceiverId,
        receiverDisplayName: effectiveReceiverName,
        personalMessage: giftMessage.trim() || undefined,
        giftWrapTemplateId: effectiveGiftWrap,
        accountId: selectedAccountId,
        supportUfukhan,
        itemName: giftModalEntry.name,
        itemImage: giftModalEntry.display_images[0] ?? giftModalEntry.icon_url,
      });
      setGiftResult(res);
      if (res.success) {
        onNotify(
          "success",
          "Hediye gönderildi!",
          `${giftModalEntry.name} → ${effectiveReceiverName}${
            res.sac_changed || supportUfukhan ? " · SAC: ufukhan" : ""
          }`
        );
        loadShop(selectedAccountId, true);
        loadSupporterHistory();
      } else if (res.actual_price !== null && res.actual_price !== expectedPrice) {
        setGiftOverridePrice(res.actual_price);
      }
    } catch (err) {
      setGiftResult({
        success: false,
        message: errorMessage(err),
        actual_price: null,
        error_code: null,
        sac_changed: false,
        purchase_id: null,
        synced_remote: false,
      });
    } finally {
      setGiftSubmitting(false);
    }
  };

  const handleConfirmRefund = async (forceTicket = false) => {
    if (!refundModalPurchase || !selectedAccountId) return;
    const useQuickReturn =
      !forceTicket &&
      !refundUseTicketOverride &&
      refundModalPurchase.can_quick_return;
    setRefundSubmitting(true);
    setRefundResult(null);
    try {
      const res = await api.refundShopPurchase({
        purchaseId: refundModalPurchase.purchase_id,
        quickReturn: useQuickReturn,
        accountId: selectedAccountId,
      });
      setRefundResult(res);
      if (res.success) {
        onNotify(
          "success",
          "İade tamamlandı!",
          `${refundModalPurchase.total_mtx_paid.toLocaleString("tr-TR")} V-Papel hesabına geri yüklendi.`
        );
        loadRefunds(selectedAccountId, true);
        loadShop(selectedAccountId, true);
      } else if (
        useQuickReturn &&
        (res.message.toLowerCase().includes("hızlı iade") ||
          res.message.toLowerCase().includes("bilet"))
      ) {
        setRefundUseTicketOverride(true);
      }
    } catch (err) {
      setRefundResult({
        success: false,
        message: errorMessage(err),
        actual_price: null,
        error_code: null,
        sac_changed: false,
        purchase_id: null,
        synced_remote: false,
      });
    } finally {
      setRefundSubmitting(false);
    }
  };

  if (accounts.length === 0) {
    return (
      <div className="p-8 max-w-[1280px] mx-auto">
        <div className="rounded-[12px] bg-[#16161b] border border-white/[0.07] p-12 text-center">
          <img
            src={ICON_SHOP}
            alt="Mağaza"
            className="w-12 h-12 object-contain mx-auto mb-3 opacity-90"
          />
          <h2 className="text-[17px] font-semibold text-[#f4f4f6]">
            İçerik Mağazası için Epic hesabı bağlayın
          </h2>
          <p className="text-[13px] text-[#8a8a98] mt-1 mb-5">
            Canlı Fortnite mağazasını inceleyin, satın alın, arkadaşlarınıza hediye gönderin ve iade işlemlerinizi tek yerden yönetin.
          </p>
          <button
            onClick={onOpenAddAccount}
            className="h-9 px-4 rounded-[6px] bg-[#0078f2] hover:bg-[#1a88ff] text-white text-[13px] font-semibold transition-colors"
          >
            Epic Hesabı Bağla
          </button>
        </div>
      </div>
    );
  }

  const expiryText = formatRemainingTime(shop?.expiration ?? null);
  const isBusy =
    (subTab === "browse" && shopLoading) ||
    (subTab === "gift" && (shopLoading || friendsLoading)) ||
    (subTab === "refund" && refundLoading);

  return (
    <div className="relative min-h-full">
      {/* Vibrant Full-Bleed Epic Section Background Backdrop (1:1 Image 2!) */}
      {ambientBgUrl && subTab !== "refund" && (
        <div
          className="pointer-events-none fixed inset-0 z-0 overflow-hidden"
          style={{
            left: "var(--sidebar-offset, 216px)",
            top: "var(--topbar-offset, 40px)",
          }}
        >
          <img
            src={toCachedImageUrl(ambientBgUrl)}
            alt=""
            decoding="async"
            className="w-full h-full object-cover opacity-50 scale-[1.03] transition-all duration-700"
          />
          <div className="absolute inset-0 bg-gradient-to-b from-[#0b0e17]/55 via-[#0b0e17]/45 to-[#101014]/92" />
        </div>
      )}

      {/* Left Floating Vertical Section-Dot Rail (Works in Browse & Gift Shop!) */}
      {activeRailSections.length > 1 && (
        <aside
          className={`fn-left-dot-rail ${railMenuOpen ? "is-open" : ""}`}
          onMouseLeave={() => setRailMenuOpen(false)}
        >
          <button
            type="button"
            title="Bölümler"
            onClick={() => setRailMenuOpen((v) => !v)}
            className="fn-left-filter-btn"
          >
            <ListFilter className="w-4 h-4 stroke-[2.4]" />
          </button>

          <div className="fn-left-dots-capsule">
            {activeRailSections.map((sec) => {
              const isAct = activeSpySectionId === sec.id;
              return (
                <button
                  key={sec.id}
                  type="button"
                  title={sec.name}
                  onClick={() => scrollToSection(sec.id)}
                  className={`fn-left-dot ${isAct ? "is-active" : ""}`}
                />
              );
            })}
          </div>

          {/* Hover / Click Expandable Section Quick-Jump List */}
          <div className="fn-left-menu-card">
            <div className="flex items-center justify-between px-2 pb-2 mb-2 border-b border-white/[0.1]">
              <span className="text-[11px] font-black italic uppercase tracking-wider text-white/60">
                MAĞAZA BÖLÜMLERİ
              </span>
              <span className="text-[11px] text-white/45 tabular-nums">
                {activeRailSections.length}
              </span>
            </div>
            <div className="overflow-y-auto space-y-0.5 pr-1">
              {activeRailSections.map((sec) => {
                const isAct = activeSpySectionId === sec.id;
                return (
                  <button
                    key={sec.id}
                    type="button"
                    onClick={() => scrollToSection(sec.id)}
                    className={`w-full px-2.5 py-1.5 rounded-[7px] text-left text-[12.5px] font-bold flex items-center justify-between gap-2 transition-colors ${
                      isAct
                        ? "bg-white text-[#0d1018]"
                        : "text-white/80 hover:text-white hover:bg-white/[0.1]"
                    }`}
                  >
                    <span className="truncate">{sec.name}</span>
                    <span
                      className={`text-[10.5px] tabular-nums ${
                        isAct ? "text-[#0d1018]/70" : "text-white/45"
                      }`}
                    >
                      {sec.entries.length}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </aside>
      )}

      <div
        className={`relative z-[1] py-4 sm:py-7 pr-3.5 sm:pr-7 space-y-5 max-w-[1440px] mx-auto ${
          activeRailSections.length > 1 ? "pl-3.5 sm:pl-7 lg:pl-16" : "pl-3.5 sm:pl-7"
        }`}
      >
        {/* Top Bar */}
        <div className="flex flex-wrap items-center justify-between gap-3 sm:gap-4">
          <div className="flex items-center gap-2.5 sm:gap-3">
            <img
              src={ICON_SHOP}
              alt="Mağaza"
              className="w-7 h-7 sm:w-9 sm:h-9 object-contain drop-shadow"
            />
            <div>
              <h1 className="font-black italic text-[19px] sm:text-[24px] leading-none tracking-tight text-white uppercase drop-shadow">
                İÇERİK MAĞAZASI
              </h1>
              <p className="text-[12px] text-white/75 mt-1 flex flex-wrap items-center gap-1.5 drop-shadow">
                {shop ? (
                  <>
                    <span className="text-white font-semibold">
                      {selectedAccountObj?.display_name ?? shop.display_name}
                    </span>
                    <span>·</span>
                    <span className="tabular-nums">
                      {shop.total_entries.toLocaleString("tr-TR")} teklif
                    </span>
                    {expiryText && (
                      <>
                        <span>·</span>
                        <span className="inline-flex items-center gap-1">
                          <Clock className="w-3 h-3" />
                          Yenilenme: {expiryText}
                        </span>
                      </>
                    )}
                  </>
                ) : (
                  "Canlı Fortnite Mağazası"
                )}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {(shop || shopLoading) && (
              <div className="h-9 px-3 rounded-[8px] bg-[#0e111a]/85 backdrop-blur border border-white/[0.14] flex items-center gap-2 shadow">
                <VbucksWhiteIcon size={17} />
                {shopMatchesAccount && shop ? (
                  <span className="text-[14.5px] font-black text-white tabular-nums">
                    {shop.vbucks_balance.toLocaleString("tr-TR")}
                  </span>
                ) : (
                  <Loader2 className="w-3.5 h-3.5 text-white/70 animate-spin" />
                )}
              </div>
            )}

            {shopMatchesAccount && shop?.creator_code && (
              <div
                title="İçerik Üreticisi Destekleme (SAC)"
                className="h-9 px-2.5 rounded-[8px] bg-[#0e111a]/85 backdrop-blur border border-white/[0.14] flex items-center gap-1.5 text-[12px] text-white/80 shadow"
              >
                <Tag className="w-3.5 h-3.5 text-[#38bdf8]" />
                <span className="text-white/55">SAC:</span>
                <span className="font-bold text-white">{shop.creator_code}</span>
              </div>
            )}

            <div className="flex items-center gap-1.5 bg-[#0e111a]/85 backdrop-blur border border-white/[0.14] rounded-[8px] px-2 h-9 shadow">
              {selectedAccountObj && (
                <AccountAvatar account={selectedAccountObj} size="xs" />
              )}
              <select
                value={selectedAccountId}
                onChange={(e) => setSelectedAccountId(e.target.value)}
                className="bg-transparent text-[12.5px] text-white font-semibold focus:outline-none pr-1 cursor-pointer"
              >
                {accounts.map((acc) => (
                  <option
                    key={acc.account_id}
                    value={acc.account_id}
                    className="bg-[#16161b] text-[#f4f4f6]"
                  >
                    {acc.display_name}
                  </option>
                ))}
              </select>
            </div>

            <button
              onClick={handleRefreshActive}
              disabled={isBusy}
              title="Mağazayı yenile"
              className="h-9 w-9 rounded-[8px] bg-[#0e111a]/85 hover:bg-[#1a1f2e] border border-white/[0.14] flex items-center justify-center text-white/80 hover:text-white transition-colors disabled:opacity-50 shadow"
            >
              <RefreshCw className={`w-4 h-4 ${isBusy ? "animate-spin" : ""}`} />
            </button>
          </div>
        </div>

        {/* Sub-Tabs + Compact Search/Filter Bar */}
        <div className="flex flex-wrap items-center justify-between gap-2.5 sm:gap-3 border-b border-white/[0.12] pb-3">
          <div className="flex items-center gap-1.5 overflow-x-auto max-w-full pb-0.5 sm:pb-0 sm:flex-wrap">
            <button
              onClick={() => setSubTab("browse")}
              className={`h-8 sm:h-9 px-3 sm:px-4 rounded-[8px] text-[12px] sm:text-[13px] font-bold flex items-center gap-1.5 sm:gap-2 whitespace-nowrap shrink-0 transition-all ${
                subTab === "browse"
                  ? "bg-white text-[#0f1118] shadow-md"
                  : "bg-[#0e111a]/80 text-white/75 hover:text-white hover:bg-white/[0.12] border border-white/[0.1]"
              }`}
            >
              <img src={ICON_SHOP} alt="" className="w-3.5 h-3.5 sm:w-4 sm:h-4 object-contain" />
              <span>Mağaza</span>
            </button>

            <button
              onClick={() => setSubTab("gift")}
              className={`h-8 sm:h-9 px-3 sm:px-4 rounded-[8px] text-[12px] sm:text-[13px] font-bold flex items-center gap-1.5 sm:gap-2 whitespace-nowrap shrink-0 transition-all ${
                subTab === "gift"
                  ? "bg-white text-[#0f1118] shadow-md"
                  : "bg-[#0e111a]/80 text-white/75 hover:text-white hover:bg-white/[0.12] border border-white/[0.1]"
              }`}
            >
              <img src={ICON_GIFT} alt="" className="w-3.5 h-3.5 sm:w-4 sm:h-4 object-contain" />
              <span>Hediye</span>
            </button>

            <button
              onClick={() => setSubTab("refund")}
              className={`h-8 sm:h-9 px-3 sm:px-4 rounded-[8px] text-[12px] sm:text-[13px] font-bold flex items-center gap-1.5 sm:gap-2 whitespace-nowrap shrink-0 transition-all ${
                subTab === "refund"
                  ? "bg-white text-[#0f1118] shadow-md"
                  : "bg-[#0e111a]/80 text-white/75 hover:text-white hover:bg-white/[0.12] border border-white/[0.1]"
              }`}
            >
              <img src={ICON_RETURN} alt="" className="w-3.5 h-3.5 sm:w-4 sm:h-4 object-contain" />
              <span>İade</span>
              {refundOverview && (
                <span
                  className={`px-1.5 py-0.5 rounded text-[10.5px] tabular-nums ${
                    subTab === "refund"
                      ? "bg-black/15 text-[#0f1118]"
                      : "bg-white/[0.12] text-white"
                  }`}
                >
                  {refundOverview.refund_credits} bilet
                </span>
              )}
            </button>

            {(() => {
              const liveWishCount = shop
                ? wishlist.filter(
                    (w) => findShopMatchForWishlist(w, shop.entries) !== null
                  ).length
                : 0;
              return (
                <button
                  onClick={() => setSubTab("wishlist")}
                  className={`h-8 sm:h-9 px-3 sm:px-4 rounded-[8px] text-[12px] sm:text-[13px] font-bold flex items-center gap-1.5 sm:gap-2 whitespace-nowrap shrink-0 transition-all ${
                    subTab === "wishlist"
                      ? "bg-white text-[#0f1118] shadow-md"
                      : "bg-[#0e111a]/80 text-white/75 hover:text-white hover:bg-white/[0.12] border border-white/[0.1]"
                  }`}
                >
                  <Heart
                    className={`w-4 h-4 ${
                      liveWishCount > 0
                        ? "text-[#ec4899] fill-[#ec4899]"
                        : subTab === "wishlist"
                        ? "text-[#ec4899]"
                        : "text-[#f472b6]"
                    }`}
                  />
                  <span>İstek Listesi</span>
                  {liveWishCount > 0 ? (
                    <span className="px-1.5 py-0.5 rounded text-[10.5px] font-extrabold tabular-nums bg-[#2ecc71] text-[#08150f] animate-pulse">
                      {liveWishCount} mağazada!
                    </span>
                  ) : wishlist.length > 0 ? (
                    <span
                      className={`px-1.5 py-0.5 rounded text-[10.5px] tabular-nums ${
                        subTab === "wishlist"
                          ? "bg-black/15 text-[#0f1118]"
                          : "bg-white/[0.12] text-white"
                      }`}
                    >
                      {wishlist.length}
                    </span>
                  ) : null}
                </button>
              );
            })()}
          </div>

          {subTab === "browse" && (
            <div className="flex flex-wrap items-center gap-2 flex-1 justify-end min-w-[260px]">
              <div className="relative w-full sm:w-[270px]">
                <Search className="w-4 h-4 text-white/50 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Öğe, paket veya bölüm ara..."
                  className="w-full h-9 pl-9 pr-8 rounded-[8px] bg-[#0e111a]/85 backdrop-blur border border-white/[0.14] text-[13px] text-white placeholder:text-white/45 focus:outline-none focus:border-white/50"
                />
                {search && (
                  <button
                    onClick={() => setSearch("")}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-white/55 hover:text-white"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1 bg-[#0e111a]/85 backdrop-blur border border-white/[0.14] rounded-[8px] p-1">
                {(
                  [
                    { id: "all", label: "Tümü" },
                    {
                      id: "changed",
                      label:
                        changedTodayCount > 0
                          ? `Dünden Farklı (${changedTodayCount})`
                          : "Dünden Farklı",
                    },
                    { id: "bundles", label: "Paketler" },
                    { id: "unowned", label: "Almadıklarım" },
                  ] as const
                ).map((f) => (
                  <button
                    key={f.id}
                    onClick={() => setBrowseFilter(f.id)}
                    className={`h-7 px-2.5 rounded-[6px] text-[12px] font-semibold transition-colors whitespace-nowrap ${
                      browseFilter === f.id
                        ? "bg-white text-[#0f1118]"
                        : f.id === "changed"
                        ? "text-[#38bdf8] hover:text-white"
                        : "text-white/75 hover:text-white"
                    }`}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* ═══════════════════ SUB-TAB 1: FORTNITE.COM/SHOP BROWSE ═══════════════════ */}
        {subTab === "browse" && (
          <div className="space-y-4">
            {shop &&
              (() => {
                const matched = wishlist
                  .map((w) => ({
                    item: w,
                    entry: findShopMatchForWishlist(w, shop.entries),
                  }))
                  .filter(
                    (x): x is { item: WishlistItem; entry: ShopCatalogEntry } =>
                      x.entry !== null
                  );
                if (matched.length === 0) return null;
                return (
                  <div className="rounded-[11px] bg-gradient-to-r from-[#0d2c20]/92 via-[#122634]/92 to-[#171b2a]/92 border border-[#2ecc71]/40 px-4 py-3 flex flex-wrap items-center justify-between gap-3 shadow-lg">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <Sparkles className="w-4 h-4 text-[#4ade80] shrink-0" />
                      <div className="text-[13px] font-bold text-white">
                        İstek listendeki{" "}
                        <span className="text-[#4ade80]">
                          {matched.length} ürün
                        </span>{" "}
                        bugün mağazada:{" "}
                        <span className="font-semibold text-white/85">
                          {matched
                            .slice(0, 3)
                            .map((m) => m.item.name)
                            .join(", ")}
                          {matched.length > 3 ? ` +${matched.length - 3}` : ""}
                        </span>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {matched.length === 1 && (
                        <button
                          type="button"
                          onClick={() => openBuyModal(matched[0].entry)}
                          className="h-8 px-3.5 rounded-[7px] bg-[#2ecc71] hover:bg-[#38d97c] text-[#08150f] text-[12px] font-bold transition-colors"
                        >
                          İncele
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setSubTab("wishlist")}
                        className="h-8 px-3 rounded-[7px] bg-white/[0.1] hover:bg-white/[0.16] text-white text-[12px] font-semibold transition-colors"
                      >
                        Listeyi Aç
                      </button>
                    </div>
                  </div>
                );
              })()}
            {shopLoading && !shop ? (
              <div className="rounded-[12px] bg-[#0e111a]/85 backdrop-blur border border-white/[0.1] p-16 flex flex-col items-center justify-center gap-3">
                <Loader2 className="w-7 h-7 text-white animate-spin" />
                <div className="text-[13.5px] font-medium text-white/80">
                  Fortnite İçerik Mağazası yükleniyor...
                </div>
              </div>
            ) : shopError && !shop ? (
              <div className="rounded-[12px] bg-[#0e111a]/90 border border-[#e5484d]/40 p-8 text-center">
                <p className="text-[13.5px] text-[#f87171] font-medium">
                  {shopError}
                </p>
                <button
                  onClick={() => loadShop(selectedAccountId, true)}
                  className="mt-4 h-8 px-4 rounded-[6px] bg-white/[0.12] hover:bg-white/[0.2] text-[12.5px] text-white font-semibold"
                >
                  Tekrar Dene
                </button>
              </div>
            ) : groupedSections.length === 0 ? (
              <div className="rounded-[12px] bg-[#0e111a]/85 border border-white/[0.1] p-12 text-center text-[13.5px] text-white/70">
                Aramanıza veya filtrelere uyan mağaza teklifi bulunamadı.
              </div>
            ) : (
              <div className="space-y-12 pt-1">
                {groupedSections.map((sec, secIdx) => (
                  <section
                    key={sec.id}
                    id={`shop-sec-${sec.id}`}
                    className="fn-shop-section space-y-4"
                    data-shop-sec-id={sec.id}
                    data-shop-sec-bg={sec.background_url ?? ""}
                  >
                    {/* Section Title Header (exact Image 2 italic bold uppercase!) */}
                    <div>
                      <h2 className="fn-section-title">
                        {sec.name.toLocaleUpperCase("tr-TR")}
                      </h2>
                      {sec.subtitle && (
                        <div className="fn-section-subtitle">{sec.subtitle}</div>
                      )}
                    </div>

                    {/* Authentic 4-Column Fortnite Bento Grid (Bundles, Outfits, Accessories, Jam Tracks) */}
                    <div className="fn-shop-grid">
                      {sec.entries.map((entry) => (
                        <FortniteShopCard
                          key={entry.offer_id}
                          entry={entry}
                          mode="buy"
                          priority={secIdx < 2}
                          onSelect={openBuyModal}
                        />
                      ))}
                    </div>
                  </section>
                ))}
              </div>
            )}
          </div>
        )}

        {/* ═══════════════════ SUB-TAB 2: GIFT STUDIO (2-STEP ADAPTIVE FLOW) ═══════════════════ */}
        {subTab === "gift" && (
          <div className="space-y-5">
            {!effectiveReceiverId ? (
              /* ──── STEP 1: VISUAL FRIEND AVATAR PICKER ──── */
              <div className="space-y-4">
                {/* Studio Hero Header */}
                <div className="rounded-[14px] bg-[#0e111a]/90 backdrop-blur-md border border-white/[0.12] p-5 shadow-xl space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-4">
                    <div className="flex items-center gap-3.5">
                      <div className="w-11 h-11 rounded-[12px] bg-gradient-to-br from-[#0078f2]/30 to-[#a855f7]/25 border border-white/[0.12] flex items-center justify-center shrink-0">
                        <img
                          src={ICON_GIFT}
                          alt="Hediye"
                          className="w-7 h-7 object-contain"
                        />
                      </div>
                      <div>
                        <h2 className="text-[19px] font-black text-white tracking-tight">
                          Kime Hediye Göndermek İstiyorsun?
                        </h2>
                        <p className="text-[12.5px] text-white/65 mt-0.5">
                          Alıcı arkadaşını seç — ardından tam ekran mağazadan istediğin kostüm veya paketi tek tıkla gönder.
                        </p>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      {shop && (
                        <div
                          title="Son 24 saatteki günlük hediye limiti (Epic limiti: günde 5 hediye)"
                          className={`h-9 px-3 rounded-[9px] border flex items-center gap-2 text-[12px] font-bold tabular-nums ${
                            !shop.allowed_to_send_gifts ||
                            shop.gifts_remaining_today <= 0
                              ? "bg-[#e5484d]/15 border-[#e5484d]/40 text-[#fca5a5]"
                              : shop.gifts_remaining_today <= 2
                              ? "bg-[#f59e0b]/15 border-[#f59e0b]/40 text-[#fcd34d]"
                              : "bg-[#2ecc71]/15 border-[#2ecc71]/35 text-[#6ee7b7]"
                          }`}
                        >
                          <Gift className="w-3.5 h-3.5" />
                          <span>
                            {!shop.allowed_to_send_gifts
                              ? "Hediye Kapalı (2FA)"
                              : `Günlük Hak: ${shop.gifts_remaining_today} / 5`}
                          </span>
                        </div>
                      )}

                      <button
                        type="button"
                        onClick={() => setShowHistoryModal(true)}
                        className="h-9 px-3 rounded-[9px] bg-[#a855f7]/15 hover:bg-[#a855f7]/25 border border-[#a855f7]/35 text-[#e9d5ff] text-[12px] font-bold flex items-center gap-1.5 transition-colors"
                      >
                        <History className="w-3.5 h-3.5 text-[#c084fc]" />
                        <span>Destek &amp; Geçmiş</span>
                        {supporterHistory &&
                          supporterHistory.total_ufukhan_vbucks > 0 && (
                            <span className="px-1.5 py-0.5 rounded bg-[#a855f7]/35 text-white text-[10.5px] tabular-nums">
                              {supporterHistory.total_ufukhan_vbucks.toLocaleString(
                                "tr-TR"
                              )}{" "}
                              VP
                            </span>
                          )}
                      </button>

                      <button
                        type="button"
                        onClick={() => setShowManualIdInput((v) => !v)}
                        className={`h-9 px-3 rounded-[9px] border text-[12px] font-semibold flex items-center gap-1.5 transition-colors ${
                          showManualIdInput
                            ? "bg-white text-[#0e111a] border-white"
                            : "bg-white/[0.06] hover:bg-white/[0.12] border-white/[0.12] text-white/80"
                        }`}
                      >
                        <KeyRound className="w-3.5 h-3.5" />
                        <span>Manuel ID</span>
                      </button>
                    </div>
                  </div>

                  {/* Search + Filter Controls */}
                  <div className="flex flex-wrap items-center gap-2.5">
                    <div className="relative flex-1 min-w-[230px]">
                      <Search className="w-4 h-4 text-white/45 absolute left-3 top-1/2 -translate-y-1/2" />
                      <input
                        type="text"
                        value={friendSearch}
                        onChange={(e) => setFriendSearch(e.target.value)}
                        placeholder="Arkadaş adı, takma ad veya Epic ID ara..."
                        className="w-full h-10 pl-9 pr-9 rounded-[9px] bg-black/45 border border-white/[0.12] text-[13px] text-white placeholder:text-white/40 focus:outline-none focus:border-[#38bdf8]/70"
                      />
                      {friendSearch && (
                        <button
                          type="button"
                          onClick={() => setFriendSearch("")}
                          className="absolute right-2.5 top-1/2 -translate-y-1/2 text-white/50 hover:text-white"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>

                    <div className="flex items-center gap-1 bg-black/45 border border-white/[0.1] rounded-[9px] p-1">
                      {(
                        [
                          {
                            id: "all",
                            label: `Tümü (${friendsSummary?.friends.length ?? 0})`,
                          },
                          { id: "favorites", label: "Favoriler" },
                          { id: "eligible", label: "48s+ Uygun" },
                        ] as const
                      ).map((tab) => (
                        <button
                          key={tab.id}
                          type="button"
                          onClick={() => setFriendFilter(tab.id)}
                          className={`h-8 px-3 rounded-[6px] text-[12px] font-semibold transition-colors ${
                            friendFilter === tab.id
                              ? "bg-white text-[#0e111a]"
                              : "text-white/70 hover:text-white"
                          }`}
                        >
                          {tab.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Optional Manual Account ID Input Bar */}
                  {showManualIdInput && (
                    <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-white/[0.08]">
                      <input
                        type="text"
                        value={manualReceiverId}
                        onChange={(e) => {
                          setManualReceiverId(e.target.value);
                          if (e.target.value.trim()) setSelectedFriend(null);
                        }}
                        placeholder="32 karakterlik Epic Hesap ID yapıştırın..."
                        className="flex-1 min-w-[240px] h-9 px-3 rounded-[8px] bg-black/50 border border-white/[0.12] text-[12.5px] font-mono text-white placeholder:text-white/35 focus:outline-none focus:border-[#38bdf8]"
                      />
                      <span className="text-[11.5px] text-white/50">
                        Not: Alıcıyla en az 48 saattir arkadaş olmanız gerekir.
                      </span>
                    </div>
                  )}
                </div>

                {/* Visual Friend Skin Card Gallery */}
                {friendsLoading && !friendsSummary ? (
                  <div className="rounded-[14px] bg-[#0e111a]/85 backdrop-blur border border-white/[0.1] p-16 flex flex-col items-center justify-center gap-3">
                    <Loader2 className="w-7 h-7 text-[#38bdf8] animate-spin" />
                    <div className="text-[13.5px] font-semibold text-white/80">
                      Arkadaş listesi ve Fortnite kostümleri yükleniyor...
                    </div>
                  </div>
                ) : filteredFriends.length === 0 ? (
                  <div className="rounded-[14px] bg-[#0e111a]/85 backdrop-blur border border-white/[0.1] p-14 text-center space-y-2">
                    <Users className="w-8 h-8 text-white/30 mx-auto" />
                    <div className="text-[14.5px] font-bold text-white/80">
                      {friendSearch
                        ? "Aramanıza uyan arkadaş bulunamadı"
                        : "Arkadaş listesi boş görünüyor"}
                    </div>
                    <p className="text-[12.5px] text-white/50">
                      Üstteki yenile butonunu kullanabilir veya Manuel ID ile alıcı girebilirsiniz.
                    </p>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
                    {filteredFriends.map((friend) => {
                      const elig = getFriendshipEligibility(friend.created_at);
                      return (
                        <button
                          key={friend.account_id}
                          type="button"
                          onClick={() => {
                            setSelectedFriend(friend);
                            setManualReceiverId("");
                          }}
                          className="group relative rounded-[12px] bg-[#0f131f]/90 hover:bg-[#161c2e] backdrop-blur border border-white/[0.09] hover:border-[#38bdf8]/65 p-3.5 text-left flex items-center gap-3.5 transition-all duration-150 hover:-translate-y-0.5 shadow-lg hover:shadow-[0_10px_28px_rgba(0,120,242,0.22)]"
                        >
                          <div className="relative shrink-0">
                            <FriendSkinAvatar
                              avatarUrl={friend.avatar_url}
                              displayName={friend.display_name}
                              size="md"
                              ringClass="ring-white/15 group-hover:ring-[#38bdf8]/80 transition-all"
                            />
                            {friend.favorite && (
                              <span
                                title="Favori Arkadaş"
                                className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-[#f59e0b] text-[#0e111a] flex items-center justify-center shadow"
                              >
                                <Star className="w-3 h-3 fill-current" />
                              </span>
                            )}
                          </div>

                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="text-[14px] font-extrabold text-white truncate group-hover:text-[#7dd3fc] transition-colors">
                              {friend.display_name}
                            </div>
                            {friend.alias ? (
                              <div className="text-[11.5px] text-white/60 truncate">
                                {friend.alias}
                              </div>
                            ) : null}
                            <div className="flex items-center gap-1.5">
                              <span
                                className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                                  elig.eligible ? "bg-[#2ecc71]" : "bg-[#f59e0b]"
                                }`}
                              />
                              <span
                                className={`text-[11px] font-semibold truncate ${
                                  elig.eligible
                                    ? "text-white/55"
                                    : "text-[#fcd34d]"
                                }`}
                              >
                                {elig.label}
                              </span>
                            </div>
                          </div>

                          <div className="w-7 h-7 rounded-full bg-white/[0.06] group-hover:bg-[#0078f2] text-white/50 group-hover:text-white flex items-center justify-center shrink-0 transition-colors">
                            <ChevronRight className="w-4 h-4" />
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : (
              /* ──── STEP 2: FULL-WIDTH SECTIONED FORTNITE GIFT SHOP ──── */
              <div className="space-y-5">
                {/* Sticky Sleek Recipient + Wrap + Note + Search Command Bar */}
                <div className="sticky top-3 z-20 rounded-[14px] bg-[#0d1019]/94 backdrop-blur-xl border border-white/[0.15] p-3.5 shadow-[0_14px_38px_rgba(0,0,0,0.55)] space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    {/* Selected Recipient Pill with Skin Avatar */}
                    <div className="flex items-center gap-3 min-w-0">
                      <FriendSkinAvatar
                        avatarUrl={selectedFriend?.avatar_url}
                        displayName={effectiveReceiverName}
                        size="sm"
                        ringClass="ring-[#2ecc71]/80"
                      />
                      <div className="min-w-0">
                        <div className="text-[10px] font-extrabold uppercase tracking-wider text-[#52e08d] leading-none">
                          SEÇİLİ ALICI
                        </div>
                        <div className="text-[15px] font-black text-white truncate leading-tight mt-0.5">
                          {effectiveReceiverName}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedFriend(null);
                          setManualReceiverId("");
                        }}
                        className="h-8 px-3 rounded-[8px] bg-white/[0.09] hover:bg-white/[0.18] border border-white/[0.12] text-[12px] font-bold text-white transition-colors shrink-0"
                      >
                        Değiştir
                      </button>
                    </div>

                    {/* Right Side: Gift Quota + History + Shop Search */}
                    <div className="flex flex-wrap items-center gap-2 flex-1 justify-end min-w-[260px]">
                      {shop && (
                        <span
                          className={`h-8 px-2.5 rounded-[7px] border text-[11.5px] font-bold inline-flex items-center gap-1.5 tabular-nums ${
                            shop.gifts_remaining_today <= 0 ||
                            !shop.allowed_to_send_gifts
                              ? "bg-[#e5484d]/15 border-[#e5484d]/40 text-[#fca5a5]"
                              : "bg-[#2ecc71]/15 border-[#2ecc71]/35 text-[#6ee7b7]"
                          }`}
                        >
                          <Gift className="w-3.5 h-3.5" />
                          {shop.gifts_remaining_today}/5
                        </span>
                      )}

                      <button
                        type="button"
                        onClick={() => setShowHistoryModal(true)}
                        title="Gönderilen Hediyeler ve Ufukhan Destek Geçmişi"
                        className="h-8 px-2.5 rounded-[7px] bg-[#a855f7]/15 hover:bg-[#a855f7]/25 border border-[#a855f7]/35 text-[#e9d5ff] text-[11.5px] font-bold inline-flex items-center gap-1.5 transition-colors"
                      >
                        <History className="w-3.5 h-3.5" />
                        Geçmiş
                      </button>

                      <div className="relative w-full sm:w-[240px]">
                        <Search className="w-3.5 h-3.5 text-white/45 absolute left-3 top-1/2 -translate-y-1/2" />
                        <input
                          type="text"
                          value={giftItemSearch}
                          onChange={(e) => setGiftItemSearch(e.target.value)}
                          placeholder="Hediye edilecek öğe ara..."
                          className="w-full h-8 pl-8 pr-7 rounded-[7px] bg-black/50 border border-white/[0.12] text-[12.5px] text-white placeholder:text-white/40 focus:outline-none focus:border-white/50"
                        />
                        {giftItemSearch && (
                          <button
                            type="button"
                            onClick={() => setGiftItemSearch("")}
                            className="absolute right-2 top-1/2 -translate-y-1/2 text-white/50 hover:text-white"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        )}
                      </div>

                      <div className="flex items-center gap-1 bg-black/45 border border-white/[0.1] rounded-[7px] p-0.5">
                        {(
                          [
                            { id: "all", label: "Tümü" },
                            { id: "bundles", label: "Paketler" },
                          ] as const
                        ).map((f) => (
                          <button
                            key={f.id}
                            type="button"
                            onClick={() => setGiftItemFilter(f.id)}
                            className={`h-7 px-2.5 rounded-[5px] text-[11.5px] font-semibold transition-colors ${
                              giftItemFilter === f.id
                                ? "bg-white text-[#0e111a]"
                                : "text-white/70 hover:text-white"
                            }`}
                          >
                            {f.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>

                  {/* Quick Gift Wrap (3D Box Previews + Optional Custom ID) + Personal Note Row */}
                  <div className="space-y-2 pt-2.5 border-t border-white/[0.08]">
                    <div className="flex flex-wrap items-center gap-3">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="text-[11px] font-semibold text-white/55 mr-0.5">
                          Paket:
                        </span>
                        {GIFT_WRAPS.map((wrap) => {
                          const active =
                            !useCustomGiftWrap && giftWrap === wrap.id;
                          return (
                            <button
                              key={wrap.id}
                              type="button"
                              onClick={() => {
                                setUseCustomGiftWrap(false);
                                setGiftWrap(wrap.id);
                              }}
                              title={`${wrap.label} (${wrap.subtitle}) · ${wrap.id}`}
                              className={`relative w-9 h-9 rounded-[8px] p-1 flex items-center justify-center transition-all border ${
                                active
                                  ? "bg-white/[0.14] border-white shadow-[0_0_12px_rgba(255,255,255,0.28)] scale-105"
                                  : "bg-black/35 border-white/[0.08] opacity-75 hover:opacity-100 hover:border-white/30"
                              }`}
                            >
                              <img
                                src={wrap.image}
                                alt={wrap.label}
                                draggable={false}
                                className="w-full h-full object-contain drop-shadow"
                              />
                              {active && (
                                <span
                                  className="absolute -top-1 -right-1 w-3.5 h-3.5 rounded-full flex items-center justify-center shadow"
                                  style={{ backgroundColor: wrap.color }}
                                >
                                  <Check className="w-2.5 h-2.5 text-white stroke-[3]" />
                                </span>
                              )}
                            </button>
                          );
                        })}

                        <button
                          type="button"
                          onClick={() => setUseCustomGiftWrap((v) => !v)}
                          title="Özel GiftBox şablon ID'si gir (ör. GiftBox:gb_...)"
                          className={`h-9 px-2.5 rounded-[8px] border text-[11px] font-bold transition-all inline-flex items-center gap-1 ${
                            useCustomGiftWrap
                              ? "bg-[#38bdf8]/18 border-[#38bdf8]/65 text-[#7dd3fc]"
                              : "bg-black/35 border-white/[0.09] text-white/60 hover:text-white hover:border-white/25"
                          }`}
                        >
                          <Tag className="w-3 h-3" />
                          Özel ID
                        </button>
                      </div>

                      <div className="flex-1 min-w-[200px] flex items-center gap-2">
                        <input
                          type="text"
                          maxLength={100}
                          value={giftMessage}
                          onChange={(e) => setGiftMessage(e.target.value)}
                          placeholder="İsteğe bağlı hediye notu (ör. İyi oyunlar!)"
                          className="flex-1 h-8 px-2.5 rounded-[7px] bg-black/40 border border-white/[0.09] text-[12px] text-white placeholder:text-white/35 focus:outline-none focus:border-white/40"
                        />
                        <span className="text-[11px] text-white/45 tabular-nums shrink-0">
                          {giftableEntries.length} teklif
                        </span>
                      </div>
                    </div>

                    {useCustomGiftWrap && (
                      <div className="flex flex-wrap items-center gap-2">
                        <input
                          type="text"
                          value={customGiftWrapId}
                          onChange={(e) => setCustomGiftWrapId(e.target.value)}
                          placeholder="GiftBox:gb_giftwrap3 veya özel etkinlik ID (ör. GiftBox:gb_...)"
                          className="flex-1 min-w-[260px] h-8 px-2.5 rounded-[7px] bg-black/50 border border-[#38bdf8]/40 text-[12px] font-mono text-white placeholder:text-white/35 focus:outline-none focus:border-[#38bdf8]"
                        />
                        <span className="text-[11px] text-white/45">
                          Yalnızca Epic sunucusunun o an izin verdiği GiftBox ID&apos;leri kabul edilir.
                        </span>
                      </div>
                    )}
                  </div>
                </div>

                {/* Full-Width Authentic Sectioned Fortnite Bento Grid */}
                {shopLoading && !shop ? (
                  <div className="rounded-[12px] bg-[#0e111a]/85 border border-white/[0.1] p-14 flex flex-col items-center gap-2.5">
                    <Loader2 className="w-6 h-6 text-white animate-spin" />
                    <span className="text-[13px] text-white/75">
                      Hediye edilebilir öğeler yükleniyor...
                    </span>
                  </div>
                ) : groupedGiftSections.length === 0 ? (
                  <div className="rounded-[12px] bg-[#0e111a]/85 border border-white/[0.1] p-12 text-center text-[13px] text-white/65">
                    Aramanıza uyan hediye edilebilir teklif bulunamadı.
                  </div>
                ) : (
                  <div className="space-y-12 pt-1">
                    {groupedGiftSections.map((sec, secIdx) => (
                      <section
                        key={sec.id}
                        id={`shop-sec-${sec.id}`}
                        className="fn-shop-section space-y-4"
                        data-shop-sec-id={sec.id}
                        data-shop-sec-bg={sec.background_url ?? ""}
                      >
                        <div>
                          <h2 className="fn-section-title">
                            {sec.name.toLocaleUpperCase("tr-TR")}
                          </h2>
                          {sec.subtitle && (
                            <div className="fn-section-subtitle">
                              {sec.subtitle}
                            </div>
                          )}
                        </div>
                        <div className="fn-shop-grid">
                          {sec.entries.map((entry) => (
                            <FortniteShopCard
                              key={entry.offer_id}
                              entry={entry}
                              mode="gift"
                              priority={secIdx < 2}
                              onSelect={openGiftModal}
                            />
                          ))}
                        </div>
                      </section>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* ═══════════════════ SUB-TAB 3: REFUNDS (REDESIGNED) ═══════════════════ */}
        {subTab === "refund" && (
          <div className="space-y-4">
            {refundLoading && !refundOverview ? (
              <div className="rounded-[12px] bg-[#141620] border border-white/[0.08] p-16 flex flex-col items-center gap-3">
                <Loader2 className="w-7 h-7 text-[#0078f2] animate-spin" />
                <div className="text-[13.5px] font-medium text-white/75">
                  Satın alım geçmişi ve Türkçe kozmetik verileri yükleniyor...
                </div>
              </div>
            ) : refundError && !refundOverview ? (
              <div className="rounded-[12px] bg-[#141620] border border-[#e5484d]/35 p-8 text-center">
                <p className="text-[13.5px] text-[#f87171] font-medium">
                  {refundError}
                </p>
                <button
                  onClick={() => loadRefunds(selectedAccountId, true)}
                  className="mt-4 h-9 px-4 rounded-[8px] bg-white/[0.1] hover:bg-white/[0.16] text-[12.5px] text-white font-semibold"
                >
                  Tekrar Dene
                </button>
              </div>
            ) : refundOverview ? (
              <>
                {/* 3 Accurate KPI Cards */}
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
                  <div className="rounded-[12px] bg-[#13151f] border border-white/[0.09] p-4 flex items-center justify-between gap-3">
                    <div>
                      <div className="text-[11.5px] font-semibold text-white/55">
                        Kalan İade Bileti
                      </div>
                      <div className="flex items-baseline gap-1.5 mt-0.5">
                        <span className="text-[26px] font-black text-white tabular-nums leading-none">
                          {refundOverview.refund_credits}
                        </span>
                        <span className="text-[14px] font-semibold text-white/40">
                          / 3
                        </span>
                      </div>
                      {/* Visual 3-ticket bar */}
                      <div className="flex items-center gap-1.5 mt-2">
                        {[0, 1, 2].map((i) => (
                          <span
                            key={i}
                            className={`h-1.5 w-7 rounded-full ${
                              i < refundOverview.refund_credits
                                ? "bg-[#38bdf8] shadow-[0_0_8px_rgba(56,189,248,0.65)]"
                                : "bg-white/[0.1]"
                            }`}
                          />
                        ))}
                      </div>
                    </div>
                    <div className="w-11 h-11 rounded-[10px] bg-[#0078f2]/18 border border-[#0078f2]/30 flex items-center justify-center text-[#60a5fa] shrink-0">
                      <Ticket className="w-5 h-5" />
                    </div>
                  </div>

                  <div className="rounded-[12px] bg-[#13151f] border border-white/[0.09] p-4 flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="text-[11.5px] font-semibold text-white/55">
                        Sonraki Bilet Yenileme
                      </div>
                      <div className="text-[18px] font-black text-white mt-1 truncate">
                        {refundOverview.refund_credits >= 3
                          ? "Maksimum (3/3 Dolu)"
                          : refundOverview.next_ticket_date
                          ? formatTrDateShort(refundOverview.next_ticket_date)
                          : "365 günde +1 bilet"}
                      </div>
                      <div className="text-[11px] text-white/45 mt-1 tabular-nums">
                        {refundOverview.refunds_used > 0
                          ? `Tüm zamanlar: ${refundOverview.refunds_used.toLocaleString("tr-TR")} iade/iptal`
                          : "Her 365 günde 1 bilet yenilenir"}
                      </div>
                    </div>
                    <div className="w-11 h-11 rounded-[10px] bg-white/[0.06] border border-white/[0.08] flex items-center justify-center text-white/70 shrink-0">
                      <Clock className="w-5 h-5" />
                    </div>
                  </div>

                  <div className="rounded-[12px] bg-[#13151f] border border-white/[0.09] p-4 flex items-center justify-between gap-3">
                    <div>
                      <div className="text-[11.5px] font-semibold text-white/55">
                        İade Edilebilir Alım (Son 30 Gün)
                      </div>
                      <div className="text-[26px] font-black text-[#52e08d] tabular-nums leading-none mt-1">
                        {refundOverview.purchases.length}
                      </div>
                      <div className="text-[11px] text-white/45 mt-1.5 tabular-nums">
                        {refundOverview.expired_purchases.length} süresi dolmuş geçmiş alım
                      </div>
                    </div>
                    <div className="w-11 h-11 rounded-[10px] bg-[#2ecc71]/15 border border-[#2ecc71]/30 flex items-center justify-center shrink-0">
                      <img
                        src={ICON_RETURN}
                        alt=""
                        className="w-5 h-5 object-contain"
                      />
                    </div>
                  </div>
                </div>

                {/* Info Strip + View Toggle */}
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-[11px] bg-[#12141e] border border-white/[0.08] px-4 py-3">
                  <div className="text-[12px] text-white/65 leading-relaxed flex-1 min-w-[260px]">
                    Son 24 saat içinde alınan ve oyunda kullanılmamış öğeler{" "}
                    <span className="text-[#52e08d] font-bold">
                      Ücretsiz Hızlı İade
                    </span>{" "}
                    ile bilet harcamadan, son 30 gün içindeki diğer uygun alımlar{" "}
                    <span className="text-[#fcd34d] font-bold">
                      1 İade Bileti
                    </span>{" "}
                    ile geri verilebilir. 30 günü geçen alımlar Epic kuralları gereği iade edilemez.
                  </div>

                  <div className="flex items-center gap-1 bg-black/40 border border-white/[0.09] rounded-[8px] p-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => setRefundViewTab("refundable")}
                      className={`h-8 px-3 rounded-[6px] text-[12px] font-bold transition-colors ${
                        refundViewTab === "refundable"
                          ? "bg-white text-[#0e111a]"
                          : "text-white/70 hover:text-white"
                      }`}
                    >
                      İade Edilebilir ({refundOverview.purchases.length})
                    </button>
                    <button
                      type="button"
                      onClick={() => setRefundViewTab("expired")}
                      className={`h-8 px-3 rounded-[6px] text-[12px] font-bold transition-colors ${
                        refundViewTab === "expired"
                          ? "bg-white text-[#0e111a]"
                          : "text-white/70 hover:text-white"
                      }`}
                    >
                      Süresi Dolmuş ({refundOverview.expired_purchases.length})
                    </button>
                  </div>
                </div>

                {(() => {
                  const activeList =
                    refundViewTab === "refundable"
                      ? refundOverview.purchases
                      : refundOverview.expired_purchases;

                  if (activeList.length === 0) {
                    return (
                      <div className="rounded-[12px] bg-[#13151f] border border-white/[0.08] p-14 text-center space-y-2">
                        <img
                          src={ICON_RETURN}
                          alt=""
                          className="w-11 h-11 object-contain mx-auto opacity-65"
                        />
                        <div className="text-[15px] font-bold text-white">
                          {refundViewTab === "refundable"
                            ? "İade edilebilir satın alım bulunmuyor"
                            : "Süresi dolmuş geçmiş alım bulunamadı"}
                        </div>
                        <p className="text-[12.5px] text-white/55 max-w-[440px] mx-auto">
                          {refundViewTab === "refundable"
                            ? "Son 30 gün içinde V-Papel ile yapılmış uygun bir mağaza alımı yok. Daha eski alımları görmek için 'Süresi Dolmuş' sekmesine geçebilirsin."
                            : "Bu hesapta 30 günden eski kayıtlı mağaza alımı görünmüyor."}
                        </p>
                        {refundViewTab === "refundable" &&
                          refundOverview.expired_purchases.length > 0 && (
                            <button
                              type="button"
                              onClick={() => setRefundViewTab("expired")}
                              className="mt-2 h-8 px-3.5 rounded-[7px] bg-white/[0.08] hover:bg-white/[0.14] text-[12px] font-semibold text-white transition-colors"
                            >
                              Süresi Dolmuş Alımları Gör (
                              {refundOverview.expired_purchases.length})
                            </button>
                          )}
                      </div>
                    );
                  }

                  return (
                    <div className="space-y-3">
                      {activeList.map((p) => {
                        const undoLeft = p.can_quick_return
                          ? formatRemainingTime(p.undo_timeout)
                          : null;
                        const deadlineLeft = p.is_within_30_days
                          ? formatRemainingTime(p.refund_deadline)
                          : null;
                        const isFreeTicketless =
                          p.can_quick_return || p.free_refund_eligible;
                        const canClickRefund =
                          p.is_refundable &&
                          (isFreeTicketless || refundOverview.refund_credits > 0);
                        const rarityGrad = refundRarityGradient(p.primary_rarity);

                        return (
                          <div
                            key={p.purchase_id}
                            className={`rounded-[12px] bg-[#13151f] border p-4 flex flex-col md:flex-row md:items-center justify-between gap-4 transition-colors ${
                              p.is_refundable
                                ? "border-white/[0.1] hover:border-white/[0.2]"
                                : "border-white/[0.06] opacity-80"
                            }`}
                          >
                            {/* Left: Cosmetic Thumbnail + Turkish Title & Bundle Item Chips */}
                            <div className="flex items-start gap-3.5 min-w-0 flex-1">
                              <div
                                className={`relative w-16 h-16 rounded-[11px] bg-gradient-to-br ${rarityGrad} border border-white/[0.18] overflow-hidden shrink-0 flex items-center justify-center shadow-lg`}
                              >
                                {p.primary_icon_url ? (
                                  <img
                                    src={p.primary_icon_url}
                                    alt={p.title}
                                    loading="lazy"
                                    className="w-full h-full object-cover"
                                  />
                                ) : (
                                  <Layers className="w-6 h-6 text-white/40" />
                                )}
                                {p.items.length > 1 && (
                                  <span className="absolute bottom-0.5 right-0.5 px-1.5 py-0.2 rounded bg-black/80 text-[10px] font-black text-white">
                                    +{p.items.length - 1}
                                  </span>
                                )}
                              </div>

                              <div className="min-w-0 flex-1 space-y-1.5">
                                <div className="flex flex-wrap items-center gap-2">
                                  <h3 className="text-[15px] font-extrabold text-white leading-snug truncate max-w-full">
                                    {p.title}
                                  </h3>

                                  {p.can_quick_return ? (
                                    <span className="px-2 py-0.5 rounded-[5px] bg-[#2ecc71]/18 border border-[#2ecc71]/40 text-[#6ee7b7] text-[11px] font-bold">
                                      Ücretsiz Hızlı İade
                                      {undoLeft ? ` · ${undoLeft} kaldı` : ""}
                                    </span>
                                  ) : p.free_refund_eligible ? (
                                    <span className="px-2 py-0.5 rounded-[5px] bg-[#06b6d4]/18 border border-[#06b6d4]/40 text-[#67e8f9] text-[11px] font-bold">
                                      Ücretsiz İade Hakkı
                                    </span>
                                  ) : p.is_refundable ? (
                                    <span className="px-2 py-0.5 rounded-[5px] bg-[#f59e0b]/15 border border-[#f59e0b]/40 text-[#fcd34d] text-[11px] font-bold">
                                      1 İade Bileti
                                      {deadlineLeft ? ` · ${deadlineLeft} kaldı` : ""}
                                    </span>
                                  ) : (
                                    <span className="px-2 py-0.5 rounded-[5px] bg-white/[0.07] border border-white/[0.1] text-white/55 text-[11px] font-semibold">
                                      Süresi Doldu (30 gün geçti)
                                    </span>
                                  )}

                                  {p.mtx_affiliate && (
                                    <span className="px-2 py-0.5 rounded-[5px] bg-[#a855f7]/18 border border-[#a855f7]/35 text-[#e9d5ff] text-[10.5px] font-bold">
                                      SAC: {p.mtx_affiliate}
                                    </span>
                                  )}
                                </div>

                                {/* Individual Resolved Turkish Cosmetic Chips */}
                                {p.items.length > 0 && (
                                  <div className="flex flex-wrap gap-1.5">
                                    {p.items.slice(0, 6).map((it, idx) => (
                                      <span
                                        key={`${it.template_id}-${idx}`}
                                        className="inline-flex items-center gap-1.5 pl-1 pr-2 py-0.5 rounded-[6px] bg-black/40 border border-white/[0.07] text-[11.5px] text-white/80"
                                      >
                                        {it.icon_url && (
                                          <img
                                            src={it.icon_url}
                                            alt=""
                                            loading="lazy"
                                            className="w-4 h-4 rounded-[3px] object-cover shrink-0"
                                          />
                                        )}
                                        <span className="font-semibold text-white/90">
                                          {it.name}
                                        </span>
                                        <span className="text-white/45 text-[10.5px]">
                                          {it.type_label}
                                        </span>
                                      </span>
                                    ))}
                                    {p.items.length > 6 && (
                                      <span className="px-2 py-0.5 rounded-[6px] bg-black/35 border border-white/[0.06] text-[11px] text-white/50">
                                        +{p.items.length - 6} öğe daha
                                      </span>
                                    )}
                                  </div>
                                )}

                                <div className="flex flex-wrap items-center gap-3 text-[11.5px] text-white/45">
                                  <span>
                                    Alım Tarihi: {formatTrDateTime(p.purchase_date)}
                                  </span>
                                  <span className="font-mono text-[10.5px] text-white/30">
                                    #{p.purchase_id.slice(0, 12)}
                                  </span>
                                </div>
                              </div>
                            </div>

                            {/* Right: Price + Refund Action */}
                            <div className="flex items-center justify-end gap-3 shrink-0 pt-2 md:pt-0 border-t md:border-t-0 border-white/[0.06]">
                              <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-[8px] bg-[#0c0d14] border border-white/[0.08]">
                                <VbucksWhiteIcon size={16} />
                                <span className="text-[15.5px] font-black text-white tabular-nums">
                                  {p.total_mtx_paid.toLocaleString("tr-TR")}
                                </span>
                              </div>

                              {p.is_refundable ? (
                                <button
                                  disabled={!canClickRefund}
                                  title={
                                    !canClickRefund
                                      ? "İade biletiniz kalmamış"
                                      : undefined
                                  }
                                  onClick={() => {
                                    setRefundModalPurchase(p);
                                    setRefundUseTicketOverride(false);
                                    setRefundResult(null);
                                  }}
                                  className={`h-9 px-4 rounded-[8px] text-[12.5px] font-bold flex items-center gap-1.5 transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
                                    isFreeTicketless
                                      ? "bg-[#2ecc71] hover:bg-[#38d97c] text-[#09140e]"
                                      : "bg-[#e5484d] hover:bg-[#f0585d] text-white"
                                  }`}
                                >
                                  <RotateCcw className="w-3.5 h-3.5" />
                                  {p.can_quick_return
                                    ? "Ücretsiz İade"
                                    : p.free_refund_eligible
                                    ? "Ücretsiz İade"
                                    : "Biletle İade"}
                                </button>
                              ) : (
                                <div className="h-9 px-3.5 rounded-[8px] bg-white/[0.05] border border-white/[0.08] text-white/45 text-[12px] font-semibold flex items-center">
                                  İade Kapalı
                                </div>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  );
                })()}
              </>
            ) : null}
          </div>
        )}

        {/* ═══════════════════ SUB-TAB 4: COSMETIC WISHLIST ═══════════════════ */}
        {subTab === "wishlist" && (
          <ShopWishlistPanel
            wishlist={wishlist}
            shopEntries={shop?.entries ?? []}
            onWishlistChange={setWishlist}
            onInspectShopEntry={openBuyModal}
            onNotify={onNotify}
          />
        )}
      </div>

      {/* ═══════════════════ MODAL: ITEM DETAIL & BUY ═══════════════════ */}
      {buyModalEntry && shop && (
        <div
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => !buySubmitting && setBuyModalEntry(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-[540px] rounded-[14px] bg-[#14141c] border border-white/[0.14] overflow-hidden shadow-2xl"
          >
            {(() => {
              const { plateStyle } = computePlateStyle(buyModalEntry);
              const modalImgs =
                buyModalEntry.display_images.length > 0
                  ? buyModalEntry.display_images
                  : buyModalEntry.icon_url
                  ? [buyModalEntry.icon_url]
                  : [];
              const activeModalImg = modalImgs[buyModalImgIdx] ?? modalImgs[0];
              return (
                <div
                  className="relative h-64 flex items-center justify-center overflow-hidden"
                  style={plateStyle}
                >
                  {buyModalEntry.series && (
                    <div
                      className={`fn-card-series-effect fn-effect-${buyModalEntry.series}`}
                    />
                  )}
                  {activeModalImg ? (
                    <img
                      src={toCachedImageUrl(activeModalImg)}
                      alt={buyModalEntry.name}
                      decoding="async"
                      className="relative z-[2] max-h-[96%] max-w-[92%] object-contain drop-shadow-[0_14px_28px_rgba(0,0,0,0.65)] transition-all duration-300"
                    />
                  ) : (
                    <Layers className="w-12 h-12 text-white/30" />
                  )}
                  <div className="absolute inset-x-0 bottom-0 h-20 bg-gradient-to-t from-[#14141c] to-transparent z-[3]" />
                  <button
                    disabled={buySubmitting}
                    onClick={() => setBuyModalEntry(null)}
                    className="absolute top-3 right-3 z-10 w-8 h-8 rounded-full bg-black/60 hover:bg-black text-white/80 hover:text-white flex items-center justify-center"
                  >
                    <X className="w-4 h-4" />
                  </button>
                  {buyModalEntry.owned && (
                    <span className="absolute top-3 left-3 z-10 fn-card-badge-owned">
                      ✓ ZATEN VAR
                    </span>
                  )}
                  {(() => {
                    const shopOutfits =
                      extractOutfitsFromShopEntry(buyModalEntry);
                    const shopEmotes =
                      extractEmotesFromShopEntry(buyModalEntry);
                    const shopBackpacks =
                      extractBackpacksFromShopEntry(buyModalEntry);
                    const shopPickaxes =
                      extractPickaxesFromShopEntry(buyModalEntry);
                    if (
                      shopOutfits.length === 0 &&
                      shopEmotes.length === 0 &&
                      shopBackpacks.length === 0 &&
                      shopPickaxes.length === 0
                    )
                      return null;
                    const fallbackHost: Outfit3DTarget = {
                      id:
                        selectedAccountObj?.skin_id ||
                        "CID_397_Athena_Commando_F_TreasureHunterFashion",
                      name: selectedAccountObj?.skin_name || "Aura",
                      rarityColor:
                        selectedAccountObj?.rarity_color ||
                        buyModalEntry.color_a ||
                        "#38bdf8",
                    };
                    return (
                      <button
                        type="button"
                        onMouseEnter={() => {
                          if (shopOutfits[0]) {
                            prefetchCosmetic3D(shopOutfits[0].id, "outfit", 80);
                          }
                          if (shopEmotes[0]) {
                            prefetchCosmetic3D(shopEmotes[0].id, "emote", 120);
                          }
                          if (shopPickaxes[0]) {
                            prefetchCosmetic3D(shopPickaxes[0].id, "pickaxe", 120);
                          }
                        }}
                        onClick={() => {
                          if (shopOutfits.length > 0) {
                            setViewer3DState({
                              outfits: shopOutfits,
                              initialIndex: 0,
                              initialEmote: shopEmotes[0] ?? null,
                              initialBackpack: shopBackpacks[0] ?? null,
                              initialPickaxe: shopPickaxes[0] ?? null,
                            });
                          } else {
                            setViewer3DState({
                              outfits: [fallbackHost],
                              initialIndex: 0,
                              initialEmote: shopEmotes[0] ?? null,
                              initialBackpack: shopBackpacks[0] ?? null,
                              initialPickaxe: shopPickaxes[0] ?? null,
                            });
                          }
                        }}
                        title="3D olarak incele"
                        className="absolute bottom-3 right-3 z-10 h-8 px-3 rounded-[7px] bg-[#f4f4f6] hover:bg-white text-[#0b0c10] text-[12px] font-semibold inline-flex items-center gap-1.5 shadow-lg transition-colors"
                      >
                        <Box className="w-3.5 h-3.5" />
                        {shopOutfits.length > 1
                          ? `3D İncele (${shopOutfits.length})`
                          : shopOutfits.length === 0 && shopEmotes.length > 0
                          ? "3D İfade (Sesli)"
                          : shopOutfits.length === 0 && shopPickaxes.length > 0
                          ? "3D Kazma Dene"
                          : shopOutfits.length === 0 && shopBackpacks.length > 0
                          ? "3D Sırtlık Dene"
                          : "3D İncele"}
                      </button>
                    );
                  })()}
                  {modalImgs.length > 1 && (
                    <div className="absolute bottom-3 left-1/2 -translate-x-1/2 z-10 flex items-center gap-1.5 bg-black/55 backdrop-blur px-2.5 py-1 rounded-full">
                      {modalImgs.map((_, idx) => (
                        <button
                          key={idx}
                          type="button"
                          onClick={() => setBuyModalImgIdx(idx)}
                          className={`h-2 rounded-full transition-all ${
                            idx === buyModalImgIdx
                              ? "w-5 bg-white"
                              : "w-2 bg-white/40 hover:bg-white/75"
                          }`}
                        />
                      ))}
                    </div>
                  )}
                </div>
              );
            })()}

            <div className="p-5 pt-2 space-y-4">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[11.5px] font-bold uppercase tracking-wider text-[#94a3b8]">
                    {buyModalEntry.section_name}
                    {buyModalEntry.series_label
                      ? ` · ${buyModalEntry.series_label}`
                      : ` · ${buyModalEntry.item_type_label}`}
                  </div>
                  <h3 className="text-[21px] font-black text-white leading-tight mt-0.5">
                    {buyModalEntry.name}
                  </h3>
                  {buyModalEntry.artist && (
                    <div className="text-[13px] text-[#cbd5e1] mt-0.5">
                      Sanatçı: {buyModalEntry.artist}
                    </div>
                  )}
                  {buyModalEntry.description && (
                    <p className="text-[12.5px] text-[#9b9bac] mt-1 leading-relaxed">
                      {buyModalEntry.description}
                    </p>
                  )}
                </div>
                {(() => {
                  const rawId =
                    buyModalEntry.item_ids[0]?.split(":").pop() ||
                    buyModalEntry.offer_id;
                  const existingWish = wishlist.find(
                    (w) =>
                      w.id.toLowerCase() === rawId.toLowerCase() ||
                      w.name.trim().toLowerCase() ===
                        buyModalEntry.name.trim().toLowerCase()
                  );
                  return (
                    <button
                      type="button"
                      onClick={async () => {
                        try {
                          if (existingWish) {
                            const next = await api.removeWishlistItem(
                              existingWish.id
                            );
                            setWishlist(next);
                            onNotify(
                              "info",
                              "İstek listesinden çıkarıldı",
                              buyModalEntry.name
                            );
                          } else {
                            const next = await api.addWishlistItem({
                              id: rawId,
                              name: buyModalEntry.name,
                              item_type: buyModalEntry.item_type_label,
                              rarity_label:
                                buyModalEntry.series_label ?? "Mağaza",
                              rarity_color:
                                buyModalEntry.color_a ?? "#38bdf8",
                              image_url:
                                buyModalEntry.icon_url ??
                                buyModalEntry.display_images[0] ??
                                null,
                              added_at: new Date().toISOString(),
                            });
                            setWishlist(next);
                            onNotify(
                              "success",
                              "İstek listesine eklendi",
                              buyModalEntry.name
                            );
                          }
                        } catch (err) {
                          onNotify(
                            "error",
                            "İstek listesi güncellenemedi",
                            errorMessage(err)
                          );
                        }
                      }}
                      title={
                        existingWish
                          ? "İstek listesinden çıkar"
                          : "İstek listesine ekle"
                      }
                      className={`w-9 h-9 rounded-[8px] border flex items-center justify-center shrink-0 transition-colors ${
                        existingWish
                          ? "bg-[#ec4899]/20 border-[#ec4899]/50 text-[#f472b6]"
                          : "bg-white/[0.06] hover:bg-white/[0.12] border-white/[0.1] text-white/70 hover:text-[#f472b6]"
                      }`}
                    >
                      <Heart
                        className={`w-4 h-4 ${
                          existingWish ? "fill-current" : ""
                        }`}
                      />
                    </button>
                  );
                })()}
              </div>

              {buyModalEntry.item_grant_labels.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-[11.5px] font-semibold text-[#8a8a9c]">
                    İçindekiler ({buyModalEntry.item_grant_labels.length})
                  </div>
                  <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto">
                    {(() => {
                      const shopOutfits =
                        extractOutfitsFromShopEntry(buyModalEntry);
                      const shopEmotes =
                        extractEmotesFromShopEntry(buyModalEntry);
                      const fallbackHost: Outfit3DTarget = {
                        id:
                          selectedAccountObj?.skin_id ||
                          "CID_397_Athena_Commando_F_TreasureHunterFashion",
                        name: selectedAccountObj?.skin_name || "Aura",
                        rarityColor:
                          selectedAccountObj?.rarity_color ||
                          buyModalEntry.color_a ||
                          "#38bdf8",
                      };
                      return buyModalEntry.item_grant_labels.map((lbl, i) => {
                        const rawId = (buyModalEntry.item_ids[i] || "")
                          .split(":")
                          .pop()
                          ?.toLowerCase();
                        const outfitMatchIdx = rawId
                          ? shopOutfits.findIndex(
                              (o) => o.id.toLowerCase() === rawId
                            )
                          : -1;
                        const emoteMatch = rawId
                          ? shopEmotes.find(
                              (em) => em.id.toLowerCase() === rawId
                            )
                          : undefined;
                        if (outfitMatchIdx >= 0) {
                          return (
                            <button
                              key={`${lbl}-${i}`}
                              type="button"
                              onClick={() =>
                                setViewer3DState({
                                  outfits: shopOutfits,
                                  initialIndex: outfitMatchIdx,
                                  initialEmote: null,
                                })
                              }
                              title="Bu karakteri 3D incele"
                              className="px-2 py-0.5 rounded bg-white/[0.08] hover:bg-white/[0.15] border border-white/[0.14] text-[11.5px] text-white inline-flex items-center gap-1 transition-colors"
                            >
                              <Box className="w-3 h-3 opacity-80" />
                              {lbl}
                            </button>
                          );
                        }
                        if (emoteMatch) {
                          return (
                            <button
                              key={`${lbl}-${i}`}
                              type="button"
                              onClick={() =>
                                setViewer3DState({
                                  outfits:
                                    shopOutfits.length > 0
                                      ? shopOutfits
                                      : [fallbackHost],
                                  initialIndex: 0,
                                  initialEmote: emoteMatch,
                                })
                              }
                              title="Bu ifadeyi 3D sesli oynat"
                              className="px-2 py-0.5 rounded bg-white/[0.08] hover:bg-white/[0.15] border border-white/[0.14] text-[11.5px] text-white inline-flex items-center gap-1 transition-colors"
                            >
                              <Box className="w-3 h-3 opacity-80" />
                              {lbl}
                            </button>
                          );
                        }
                        return (
                          <span
                            key={`${lbl}-${i}`}
                            className="px-2 py-0.5 rounded bg-[#0e0e14] border border-white/[0.08] text-[11.5px] text-[#d8d8e4]"
                          >
                            {lbl}
                          </span>
                        );
                      });
                    })()}
                  </div>
                </div>
              )}

              {(() => {
                const effectivePrice =
                  buyOverridePrice ?? buyModalEntry.final_price;
                const giftCost =
                  buyModalEntry.gift_price ?? buyModalEntry.final_price;
                const balanceReady = shopMatchesAccount;
                const remaining = shop.vbucks_balance - effectivePrice;
                const insufficient = balanceReady && remaining < 0;
                return (
                  <div className="rounded-[9px] bg-[#0e0e14] border border-white/[0.08] p-3.5 space-y-2 text-[12.5px]">
                    <div className="flex items-center justify-between">
                      <span className="text-[#8a8a9c]">Hesap</span>
                      <span className="font-semibold text-white">
                        {selectedAccountObj?.display_name ?? shop.display_name}
                      </span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-[#8a8a9c]">Mevcut Bakiye</span>
                      {balanceReady ? (
                        <span className="font-bold text-white tabular-nums inline-flex items-center gap-1.5">
                          <VbucksWhiteIcon size={14} />
                          {shop.vbucks_balance.toLocaleString("tr-TR")}
                        </span>
                      ) : (
                        <span className="text-white/60 inline-flex items-center gap-1.5">
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          Yükleniyor...
                        </span>
                      )}
                    </div>
                    {buyModalEntry.owned ? (
                      <>
                        <div className="flex items-center justify-between">
                          <span className="text-[#8a8a9c]">Durum</span>
                          <span className="font-bold text-[#52e08d]">
                            ✓ Hesabında zaten var
                          </span>
                        </div>
                        {buyModalEntry.giftable && (
                          <div className="pt-2 border-t border-white/[0.06] flex items-center justify-between">
                            <span className="text-[#8a8a9c]">Hediye Fiyatı</span>
                            <span className="font-black text-[#60a5fa] tabular-nums inline-flex items-center gap-1.5">
                              <VbucksWhiteIcon size={14} />
                              {giftCost.toLocaleString("tr-TR")}
                            </span>
                          </div>
                        )}
                      </>
                    ) : (
                      <>
                        <div className="flex items-center justify-between">
                          <span className="text-[#8a8a9c]">Fiyat</span>
                          <span className="font-black text-[#60a5fa] tabular-nums inline-flex items-center gap-1.5">
                            <VbucksWhiteIcon size={14} />
                            {effectivePrice.toLocaleString("tr-TR")}
                          </span>
                        </div>
                        <div className="pt-2 border-t border-white/[0.06] flex items-center justify-between">
                          <span className="text-[#8a8a9c]">İşlem Sonrası</span>
                          {!balanceReady ? (
                            <span className="text-white/50">Bakiye kontrol ediliyor...</span>
                          ) : (
                            <span
                              className={`font-bold tabular-nums ${
                                insufficient ? "text-[#e5484d]" : "text-[#52e08d]"
                              }`}
                            >
                              {insufficient
                                ? `Yetersiz (${Math.abs(remaining).toLocaleString("tr-TR")} eksik)`
                                : `${remaining.toLocaleString("tr-TR")} V-Papel`}
                            </span>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                );
              })()}

              {/* Ufukhan'ı Destekle (SAC) Prompt Card */}
              {!buyModalEntry.owned && !buyResult?.success && (
                <label
                  className={`flex items-center gap-3 p-3 rounded-[10px] border cursor-pointer transition-all select-none ${
                    supportUfukhan
                      ? "bg-gradient-to-r from-[#facc15]/12 via-[#a855f7]/12 to-transparent border-[#facc15]/45"
                      : "bg-[#0e0e14] border-white/[0.08] hover:border-white/[0.18]"
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={supportUfukhan}
                    onChange={(e) => toggleSupportUfukhan(e.target.checked)}
                    className="w-4 h-4 rounded accent-[#facc15] cursor-pointer shrink-0"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="text-[13px] font-bold text-white">
                        Ufukhan&apos;ı Destekle
                      </span>
                      <span className="px-1.5 py-0.5 rounded bg-[#facc15]/20 text-[#fde047] text-[10px] font-black tracking-wide uppercase">
                        SAC: ufukhan
                      </span>
                    </div>
                    <div className="text-[11.5px] text-white/60 mt-0.5">
                      Alımdan önce içerik üreticisi kodunu &ldquo;ufukhan&rdquo; olarak ayarlar ve destek veritabanına kaydeder.
                    </div>
                  </div>
                  <Heart
                    className={`w-4 h-4 shrink-0 transition-colors ${
                      supportUfukhan
                        ? "text-[#c084fc] fill-[#c084fc]"
                        : "text-white/25"
                    }`}
                  />
                </label>
              )}

              {buyResult && (
                <div
                  className={`rounded-[10px] p-3.5 text-[12.5px] space-y-2 border ${
                    buyResult.success
                      ? "bg-[#2ecc71]/12 border-[#2ecc71]/35 text-[#75e8a3]"
                      : "bg-[#e5484d]/12 border-[#e5484d]/35 text-[#f28b8f]"
                  }`}
                >
                  <div className="flex items-start gap-2">
                    {buyResult.success ? (
                      <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
                    ) : (
                      <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                    )}
                    <span className="font-semibold">{buyResult.message}</span>
                  </div>
                  {buyResult.success &&
                    (buyResult.sac_changed || supportUfukhan) && (
                      <div className="rounded-[8px] bg-[#a855f7]/18 border border-[#a855f7]/40 px-3 py-2 flex items-center gap-2.5 text-[#f3e8ff]">
                        <Heart className="w-4 h-4 text-[#c084fc] fill-[#c084fc] shrink-0" />
                        <div className="text-[11.5px] leading-snug">
                          <div className="font-bold text-white">
                            İçerik Üreticisi: ufukhan
                          </div>
                          <div className="text-white/75">
                            Desteğin için teşekkürler! SAC kodu ayarlandı ve destek kaydı işlendi.
                          </div>
                        </div>
                      </div>
                    )}
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                {buyModalEntry.giftable ? (
                  <button
                    disabled={buySubmitting}
                    onClick={() => jumpToGiftEntry(buyModalEntry)}
                    className="h-9 px-3.5 rounded-[7px] bg-white/[0.08] hover:bg-white/[0.14] text-[12.5px] font-semibold text-white flex items-center gap-1.5 transition-colors"
                  >
                    <Gift className="w-4 h-4 text-[#60a5fa]" />
                    Hediye Gönder
                  </button>
                ) : (
                  <span />
                )}

                <div className="flex items-center gap-2">
                  <button
                    disabled={buySubmitting}
                    onClick={() => setBuyModalEntry(null)}
                    className="h-9 px-4 rounded-[7px] bg-white/[0.07] hover:bg-white/[0.12] text-[13px] font-semibold text-[#e4e4ee]"
                  >
                    {buyResult?.success ? "Kapat" : "Vazgeç"}
                  </button>

                  {!buyModalEntry.owned && !buyResult?.success && (
                    <button
                      disabled={
                        buySubmitting ||
                        !shopMatchesAccount ||
                        shop.vbucks_balance <
                          (buyOverridePrice ?? buyModalEntry.final_price)
                      }
                      onClick={() => handleConfirmBuy()}
                      className="h-9 px-4 rounded-[7px] bg-[#0078f2] hover:bg-[#1a88ff] text-white text-[13px] font-bold flex items-center gap-1.5 disabled:opacity-45 disabled:cursor-not-allowed"
                    >
                      {buySubmitting ? (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin" />
                          Satın Alınıyor...
                        </>
                      ) : buyOverridePrice !== null ? (
                        <>
                          <ShoppingBag className="w-4 h-4" />
                          Yeni Fiyatla Al (
                          {buyOverridePrice.toLocaleString("tr-TR")})
                        </>
                      ) : (
                        <>
                          <ShoppingBag className="w-4 h-4" />
                          Satın Al
                        </>
                      )}
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ═══════════════════ MODAL: GIFT CONFIRMATION & SAC SUPPORT ═══════════════════ */}
      {giftModalEntry && shop && (
        <div
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => !giftSubmitting && setGiftModalEntry(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-[500px] rounded-[16px] bg-[#14141c] border border-white/[0.14] overflow-hidden shadow-2xl"
          >
            {giftResult?.success ? (
              /* ──── CELEBRATION SUCCESS SCREEN (Matches Website!) ──── */
              <div className="p-6 text-center space-y-5">
                <div className="relative mx-auto w-16 h-16 flex items-center justify-center">
                  <div className="absolute inset-0 rounded-full bg-[#2ecc71]/25 blur-xl" />
                  <div className="relative w-16 h-16 rounded-full bg-gradient-to-br from-[#2ecc71] to-[#10b981] flex items-center justify-center shadow-[0_0_28px_rgba(46,204,113,0.55)]">
                    <Check className="w-8 h-8 text-white stroke-[3]" />
                  </div>
                </div>

                <div>
                  <h3 className="text-[22px] font-black italic uppercase tracking-tight text-white">
                    HEDİYE GÖNDERİLDİ!
                  </h3>
                  <p className="text-[12.5px] text-white/60 mt-0.5">
                    Hediye paketi alıcının Fortnite hesabına iletildi.
                  </p>
                </div>

                <div className="rounded-[12px] bg-[#0e0f17] border border-white/[0.09] p-4 space-y-3 text-left">
                  <div className="flex items-center gap-3">
                    {(giftModalEntry.display_images[0] ??
                      giftModalEntry.icon_url) && (
                      <img
                        src={
                          giftModalEntry.display_images[0] ??
                          giftModalEntry.icon_url ??
                          ""
                        }
                        alt={giftModalEntry.name}
                        className="w-14 h-14 rounded-[10px] object-contain bg-white/[0.05] p-1 shrink-0"
                      />
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="text-[14.5px] font-extrabold text-white truncate">
                        {giftModalEntry.name}
                      </div>
                      <div className="flex items-center gap-1.5 mt-1">
                        <VbucksWhiteIcon size={15} />
                        <span className="text-[14px] font-black text-white tabular-nums">
                          {(
                            giftResult.actual_price ??
                            giftOverridePrice ??
                            giftModalEntry.gift_price ??
                            giftModalEntry.final_price
                          ).toLocaleString("tr-TR")}
                        </span>
                      </div>
                    </div>
                  </div>

                  <div className="border-t border-white/[0.07] pt-3 flex items-center justify-between gap-2">
                    <span className="text-[12px] text-white/55">
                      Alıcı Arkadaş
                    </span>
                    <div className="flex items-center gap-2 min-w-0">
                      <FriendSkinAvatar
                        avatarUrl={selectedFriend?.avatar_url}
                        displayName={effectiveReceiverName}
                        size="sm"
                        ringClass="ring-[#2ecc71]/70"
                      />
                      <span className="text-[13.5px] font-extrabold text-[#52e08d] truncate">
                        {effectiveReceiverName}
                      </span>
                    </div>
                  </div>
                </div>

                {(giftResult.sac_changed || supportUfukhan) && (
                  <div className="rounded-[12px] bg-gradient-to-r from-[#a855f7]/22 via-[#7c3aed]/15 to-[#facc15]/12 border border-[#c084fc]/40 p-3.5 flex items-center gap-3 text-left">
                    <div className="w-10 h-10 rounded-full bg-[#a855f7]/25 flex items-center justify-center shrink-0">
                      <Heart className="w-5 h-5 text-[#d8b4fe] fill-[#c084fc]" />
                    </div>
                    <div className="min-w-0">
                      <div className="text-[13px] font-extrabold text-white">
                        İçerik Üreticisi: ufukhan
                      </div>
                      <div className="text-[11.5px] text-white/75 leading-snug mt-0.5">
                        {giftResult.synced_remote
                          ? 'Desteğin için teşekkürler! SAC kodu "ufukhan" olarak ayarlandı ve sunucu destek veritabanına + Discord kanalına işlendi.'
                          : 'Desteğin için teşekkürler! SAC kodu "ufukhan" olarak ayarlandı ve yerel destek geçmişine kaydedildi.'}
                      </div>
                    </div>
                  </div>
                )}

                <button
                  type="button"
                  onClick={() => setGiftModalEntry(null)}
                  className="w-full h-10 rounded-[9px] bg-[#0078f2] hover:bg-[#1a88ff] text-white text-[13.5px] font-black uppercase tracking-wide transition-colors"
                >
                  HARİKA! (KAPAT)
                </button>
              </div>
            ) : (
              /* ──── CONFIRMATION VIEW ──── */
              <>
                {(() => {
                  const { plateStyle } = computePlateStyle(giftModalEntry);
                  const modalImgs =
                    giftModalEntry.display_images.length > 0
                      ? giftModalEntry.display_images
                      : giftModalEntry.icon_url
                      ? [giftModalEntry.icon_url]
                      : [];
                  const activeImg = modalImgs[giftModalImgIdx] ?? modalImgs[0];
                  return (
                    <div
                      className="relative h-52 flex items-center justify-center overflow-hidden"
                      style={plateStyle}
                    >
                      {giftModalEntry.series && (
                        <div
                          className={`fn-card-series-effect fn-effect-${giftModalEntry.series}`}
                        />
                      )}
                      {activeImg && (
                        <img
                          src={toCachedImageUrl(activeImg)}
                          alt={giftModalEntry.name}
                          decoding="async"
                          className="relative z-[2] max-h-[94%] max-w-[90%] object-contain drop-shadow-[0_12px_26px_rgba(0,0,0,0.68)]"
                        />
                      )}
                      <div className="absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t from-[#14141c] to-transparent z-[3]" />
                      <button
                        disabled={giftSubmitting}
                        onClick={() => setGiftModalEntry(null)}
                        className="absolute top-3 right-3 z-10 w-8 h-8 rounded-full bg-black/60 hover:bg-black text-white/80 hover:text-white flex items-center justify-center"
                      >
                        <X className="w-4 h-4" />
                      </button>
                      {modalImgs.length > 1 && (
                        <div className="absolute bottom-2.5 left-1/2 -translate-x-1/2 z-10 flex items-center gap-1.5 bg-black/55 backdrop-blur px-2.5 py-1 rounded-full">
                          {modalImgs.map((_, idx) => (
                            <button
                              key={idx}
                              type="button"
                              onClick={() => setGiftModalImgIdx(idx)}
                              className={`h-1.5 rounded-full transition-all ${
                                idx === giftModalImgIdx
                                  ? "w-4 bg-white"
                                  : "w-1.5 bg-white/40 hover:bg-white/75"
                              }`}
                            />
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })()}

                <div className="p-5 pt-2 space-y-4">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="text-[11px] font-bold text-[#60a5fa] uppercase tracking-wider">
                        Hediye Gönderimi · {giftModalEntry.section_name}
                      </div>
                      <h3 className="text-[20px] font-black text-white leading-tight mt-0.5 truncate">
                        {giftModalEntry.name}
                      </h3>
                    </div>
                    <div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-[8px] bg-[#0e0e14] border border-white/[0.1] shrink-0">
                      <VbucksWhiteIcon size={16} />
                      <span className="text-[15px] font-black text-white tabular-nums">
                        {(
                          giftOverridePrice ??
                          giftModalEntry.gift_price ??
                          giftModalEntry.final_price
                        ).toLocaleString("tr-TR")}
                      </span>
                    </div>
                  </div>

                  {/* Sender -> Receiver Visual Transfer Card */}
                  <div className="rounded-[10px] bg-[#0e0e14] border border-white/[0.08] p-3 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2.5 min-w-0 flex-1">
                      {selectedAccountObj && (
                        <AccountAvatar account={selectedAccountObj} size="sm" />
                      )}
                      <div className="min-w-0">
                        <div className="text-[10px] text-white/45 uppercase font-bold">
                          Gönderen
                        </div>
                        <div className="text-[12.5px] font-bold text-white truncate">
                          {selectedAccountObj?.display_name ?? shop.display_name}
                        </div>
                      </div>
                    </div>

                    <div className="w-7 h-7 rounded-full bg-[#0078f2]/20 border border-[#0078f2]/40 flex items-center justify-center text-[#60a5fa] shrink-0">
                      <ArrowRight className="w-3.5 h-3.5" />
                    </div>

                    <div className="flex items-center gap-2.5 min-w-0 flex-1 justify-end text-right">
                      <div className="min-w-0">
                        <div className="text-[10px] text-[#52e08d] uppercase font-bold">
                          Alıcı
                        </div>
                        <div className="text-[12.5px] font-extrabold text-white truncate">
                          {effectiveReceiverName}
                        </div>
                      </div>
                      <FriendSkinAvatar
                        avatarUrl={selectedFriend?.avatar_url}
                        displayName={effectiveReceiverName}
                        size="sm"
                        ringClass="ring-[#2ecc71]/70"
                      />
                    </div>
                  </div>

                  {/* Inline Editable Wrap + Message + Remaining Balance */}
                  {(() => {
                    const effectivePrice =
                      giftOverridePrice ??
                      giftModalEntry.gift_price ??
                      giftModalEntry.final_price;
                    const remaining = shop.vbucks_balance - effectivePrice;
                    return (
                      <div className="rounded-[10px] bg-[#0e0e14] border border-white/[0.08] p-3 space-y-2.5 text-[12px]">
                        <div className="space-y-2">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-white/60 font-semibold">
                              Hediye Paketi
                            </span>
                            <button
                              type="button"
                              onClick={() => setUseCustomGiftWrap((v) => !v)}
                              className={`h-6 px-2 rounded-[6px] border text-[10.5px] font-bold transition-colors inline-flex items-center gap-1 ${
                                useCustomGiftWrap
                                  ? "bg-[#38bdf8]/18 border-[#38bdf8]/60 text-[#7dd3fc]"
                                  : "bg-white/[0.04] border-white/[0.08] text-white/55 hover:text-white"
                              }`}
                            >
                              <Tag className="w-2.5 h-2.5" />
                              {useCustomGiftWrap ? "Özel ID Açık" : "Özel GiftBox ID"}
                            </button>
                          </div>

                          <div className="grid grid-cols-5 gap-1.5">
                            {GIFT_WRAPS.map((w) => {
                              const act =
                                !useCustomGiftWrap && giftWrap === w.id;
                              return (
                                <button
                                  key={w.id}
                                  type="button"
                                  title={`${w.label} (${w.subtitle}) · ${w.id}`}
                                  onClick={() => {
                                    setUseCustomGiftWrap(false);
                                    setGiftWrap(w.id);
                                  }}
                                  className={`group relative rounded-[9px] p-1.5 flex flex-col items-center gap-1 border transition-all ${
                                    act
                                      ? "bg-white/[0.11] border-white shadow-[0_0_14px_rgba(255,255,255,0.2)]"
                                      : "bg-black/35 border-white/[0.07] opacity-75 hover:opacity-100 hover:border-white/25"
                                  }`}
                                >
                                  <img
                                    src={w.image}
                                    alt={w.label}
                                    draggable={false}
                                    className="w-10 h-10 object-contain drop-shadow group-hover:scale-105 transition-transform"
                                  />
                                  <span
                                    className={`text-[10.5px] font-bold leading-none ${
                                      act ? "text-white" : "text-white/65"
                                    }`}
                                  >
                                    {w.label}
                                  </span>
                                  {act && (
                                    <span
                                      className="absolute top-1 right-1 w-3.5 h-3.5 rounded-full flex items-center justify-center shadow"
                                      style={{ backgroundColor: w.color }}
                                    >
                                      <Check className="w-2.5 h-2.5 text-white stroke-[3]" />
                                    </span>
                                  )}
                                </button>
                              );
                            })}
                          </div>

                          {useCustomGiftWrap && (
                            <div className="space-y-1">
                              <input
                                type="text"
                                value={customGiftWrapId}
                                onChange={(e) =>
                                  setCustomGiftWrapId(e.target.value)
                                }
                                placeholder="Özel şablon ID (ör. GiftBox:gb_giftwrap3)"
                                className="w-full h-8 px-2.5 rounded-[7px] bg-black/55 border border-[#38bdf8]/45 text-[11.5px] font-mono text-white placeholder:text-white/35 focus:outline-none focus:border-[#38bdf8]"
                              />
                              <div className="text-[10.5px] text-white/45 leading-snug">
                                Gönderilecek ID:{" "}
                                <span className="font-mono text-[#7dd3fc]">
                                  {customGiftWrapId.trim()
                                    ? normalizeGiftWrapId(customGiftWrapId)
                                    : giftWrap}
                                </span>{" "}
                                · Epic yalnızca izin verdiği paketleri kabul eder.
                              </div>
                            </div>
                          )}
                        </div>

                        <input
                          type="text"
                          maxLength={100}
                          value={giftMessage}
                          onChange={(e) => setGiftMessage(e.target.value)}
                          placeholder="Hediye notu (isteğe bağlı)..."
                          className="w-full h-8 px-2.5 rounded-[7px] bg-black/45 border border-white/[0.09] text-[12px] text-white placeholder:text-white/35 focus:outline-none focus:border-white/40"
                        />

                        <div className="pt-2 border-t border-white/[0.06] flex items-center justify-between">
                          <span className="text-white/55">
                            Mevcut / İşlem Sonrası
                          </span>
                          {!shopMatchesAccount ? (
                            <span className="text-white/55 inline-flex items-center gap-1.5">
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              Bakiye yükleniyor...
                            </span>
                          ) : (
                            <span
                              className={`font-bold tabular-nums ${
                                remaining < 0 ? "text-[#e5484d]" : "text-[#52e08d]"
                              }`}
                            >
                              {shop.vbucks_balance.toLocaleString("tr-TR")} →{" "}
                              {remaining < 0
                                ? `Yetersiz (${Math.abs(remaining).toLocaleString("tr-TR")} eksik)`
                                : `${remaining.toLocaleString("tr-TR")} V-Papel`}
                            </span>
                          )}
                        </div>
                      </div>
                    );
                  })()}

                  {/* Ufukhan'ı Destekle (SAC) Prompt Card (1:1 Website Flow!) */}
                  <label
                    className={`flex items-center gap-3 p-3.5 rounded-[11px] border cursor-pointer transition-all select-none ${
                      supportUfukhan
                        ? "bg-gradient-to-r from-[#facc15]/14 via-[#a855f7]/14 to-transparent border-[#facc15]/50 shadow-[0_0_20px_rgba(168,85,247,0.16)]"
                        : "bg-[#0e0e14] border-white/[0.09] hover:border-white/[0.2]"
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={supportUfukhan}
                      onChange={(e) => toggleSupportUfukhan(e.target.checked)}
                      className="w-[18px] h-[18px] rounded accent-[#facc15] cursor-pointer shrink-0"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[13.5px] font-extrabold text-white">
                          Ufukhan&apos;ı Destekle
                        </span>
                        <span className="px-1.5 py-0.5 rounded bg-[#facc15]/20 text-[#fde047] text-[10px] font-black tracking-wide uppercase">
                          SAC: ufukhan
                        </span>
                        {shop.creator_code?.toLowerCase() === "ufukhan" && (
                          <span className="text-[10.5px] font-bold text-[#52e08d]">
                            ✓ Zaten aktif
                          </span>
                        )}
                      </div>
                      <div className="text-[11.5px] text-white/65 mt-0.5 leading-snug">
                        Hediye göndermeden önce SAC kodunu &ldquo;ufukhan&rdquo; olarak ayarlar ve destek veritabanına işler.
                      </div>
                    </div>
                    <Sparkles
                      className={`w-4 h-4 shrink-0 transition-colors ${
                        supportUfukhan ? "text-[#facc15]" : "text-white/25"
                      }`}
                    />
                  </label>

                  {giftResult && !giftResult.success && (
                    <div className="rounded-[9px] p-3 text-[12.5px] flex items-start gap-2 border bg-[#e5484d]/12 border-[#e5484d]/35 text-[#f28b8f]">
                      <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                      <span>{giftResult.message}</span>
                    </div>
                  )}

                  <div className="flex items-center justify-end gap-2 pt-0.5">
                    <button
                      disabled={giftSubmitting}
                      onClick={() => setGiftModalEntry(null)}
                      className="h-9 px-4 rounded-[8px] bg-white/[0.07] hover:bg-white/[0.12] text-[13px] font-semibold text-[#e4e4ee]"
                    >
                      Vazgeç
                    </button>
                    <button
                      disabled={
                        giftSubmitting ||
                        !shopMatchesAccount ||
                        shop.vbucks_balance <
                          (giftOverridePrice ??
                            giftModalEntry.gift_price ??
                            giftModalEntry.final_price)
                      }
                      onClick={() => handleConfirmGift()}
                      className="h-9 px-5 rounded-[8px] bg-[#0078f2] hover:bg-[#1a88ff] text-white text-[13px] font-bold flex items-center gap-1.5 disabled:opacity-45 disabled:cursor-not-allowed shadow-lg"
                    >
                      {giftSubmitting ? (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin" />
                          {supportUfukhan
                            ? "SAC Ayarlanıyor & Gönderiliyor..."
                            : "Gönderiliyor..."}
                        </>
                      ) : giftOverridePrice !== null ? (
                        <>
                          <Gift className="w-4 h-4" />
                          Yeni Fiyatla Gönder (
                          {giftOverridePrice.toLocaleString("tr-TR")})
                        </>
                      ) : (
                        <>
                          <Gift className="w-4 h-4" />
                          Hediyeyi Gönder
                        </>
                      )}
                    </button>
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* ═══════════════════ MODAL: SUPPORTER & GIFT DATABASE HISTORY ═══════════════════ */}
      {showHistoryModal && (
        <div
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setShowHistoryModal(false)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-[620px] max-h-[82vh] rounded-[16px] bg-[#14141c] border border-white/[0.14] flex flex-col overflow-hidden shadow-2xl"
          >
            <div className="p-5 border-b border-white/[0.08] flex items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-[10px] bg-[#a855f7]/20 border border-[#a855f7]/40 flex items-center justify-center">
                  <Heart className="w-5 h-5 text-[#c084fc] fill-[#c084fc]" />
                </div>
                <div>
                  <h3 className="text-[16px] font-black text-white">
                    Ufukhan Destek &amp; Hediye Veritabanı
                  </h3>
                  <p className="text-[12px] text-white/55">
                    Launcher üzerinden kaydedilen SAC destekleri ve gönderilen hediyeler
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowHistoryModal(false)}
                className="w-8 h-8 rounded-full bg-white/[0.06] hover:bg-white/[0.14] text-white/75 flex items-center justify-center"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* KPI Strip */}
            <div className="grid grid-cols-3 gap-3 p-4 pb-3 border-b border-white/[0.06] bg-[#101018]">
              <div className="rounded-[10px] bg-[#161724] border border-[#a855f7]/30 p-3">
                <div className="text-[11px] text-white/55">
                  Toplam Ufukhan Desteği
                </div>
                <div className="text-[18px] font-black text-[#e9d5ff] tabular-nums flex items-center gap-1.5 mt-0.5">
                  <VbucksWhiteIcon size={15} />
                  {(
                    supporterHistory?.total_ufukhan_vbucks ?? 0
                  ).toLocaleString("tr-TR")}
                </div>
              </div>
              <div className="rounded-[10px] bg-[#161724] border border-white/[0.08] p-3">
                <div className="text-[11px] text-white/55">
                  Destekli İşlem
                </div>
                <div className="text-[18px] font-black text-white tabular-nums mt-0.5">
                  {supporterHistory?.total_ufukhan_count ?? 0}
                </div>
              </div>
              <div className="rounded-[10px] bg-[#161724] border border-white/[0.08] p-3">
                <div className="text-[11px] text-white/55">
                  Gönderilen Hediye
                </div>
                <div className="text-[18px] font-black text-[#52e08d] tabular-nums mt-0.5">
                  {supporterHistory?.total_gifts_sent ?? 0}
                </div>
              </div>
            </div>

            {/* Optional Discord ID Sync Strip */}
            <div className="px-4 py-3 border-b border-white/[0.06] bg-[#12131d] flex flex-wrap items-center gap-2">
              <div className="min-w-[200px] flex-1">
                <div className="text-[11.5px] font-bold text-white/85">
                  Discord ID (Sunucu Veritabanı &amp; Webhook Eşleştirme)
                </div>
                <div className="text-[10.5px] text-white/50">
                  Epic hesabın bot.withsay.com&apos;da bağlıysa otomatik bulunur; değilse 18 haneli Discord ID&apos;ni girebilirsin.
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  value={discordIdInput}
                  onChange={(e) => setDiscordIdInput(e.target.value)}
                  placeholder="ör. 857044705896300615"
                  className="w-[195px] h-8 px-2.5 rounded-[7px] bg-black/50 border border-white/[0.12] text-[12px] font-mono text-white placeholder:text-white/35 focus:outline-none focus:border-[#a855f7]"
                />
                <button
                  type="button"
                  disabled={savingDiscordId}
                  onClick={handleSaveDiscordId}
                  className="h-8 px-3 rounded-[7px] bg-[#a855f7] hover:bg-[#9333ea] text-white text-[12px] font-bold disabled:opacity-50"
                >
                  {savingDiscordId ? "..." : "Kaydet"}
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-4 space-y-2">
              {!supporterHistory || supporterHistory.transactions.length === 0 ? (
                <div className="py-12 text-center text-[13px] text-white/50">
                  Henüz kayıtlı hediye veya Ufukhan destek işlemi bulunmuyor.
                </div>
              ) : (
                supporterHistory.transactions.map((tx) => (
                  <div
                    key={tx.purchase_id}
                    className="rounded-[10px] bg-[#0e0f17] border border-white/[0.08] p-3 flex items-center gap-3"
                  >
                    {tx.item_image ? (
                      <img
                        src={tx.item_image}
                        alt={tx.item_name}
                        className="w-11 h-11 rounded-[8px] object-contain bg-white/[0.05] p-0.5 shrink-0"
                      />
                    ) : (
                      <div className="w-11 h-11 rounded-[8px] bg-white/[0.06] flex items-center justify-center shrink-0">
                        <Gift className="w-5 h-5 text-white/40" />
                      </div>
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[13px] font-bold text-white truncate">
                          {tx.item_name}
                        </span>
                        <span className="px-1.5 py-0.5 rounded bg-white/[0.08] text-[10px] font-bold text-white/75 uppercase">
                          {tx.kind === "gift" ? "Hediye" : "Satın Alım"}
                        </span>
                        {tx.supported_ufukhan && (
                          <span className="px-1.5 py-0.5 rounded bg-[#a855f7]/25 border border-[#a855f7]/45 text-[10px] font-extrabold text-[#e9d5ff]">
                            💜 SAC: ufukhan
                          </span>
                        )}
                        {tx.synced_remote && (
                          <span className="px-1.5 py-0.5 rounded bg-[#2ecc71]/20 border border-[#2ecc71]/40 text-[10px] font-bold text-[#6ee7b7]">
                            ✓ Sunucu DB
                          </span>
                        )}
                      </div>
                      <div className="text-[11.5px] text-white/55 mt-0.5 truncate">
                        {tx.sender_display_name}
                        {tx.receiver_display_name
                          ? ` → ${tx.receiver_display_name}`
                          : ""}{" "}
                        · {formatTrDateTime(tx.created_at)}
                      </div>
                    </div>
                    <div className="flex items-center gap-1 font-black text-[13.5px] text-white tabular-nums shrink-0">
                      <VbucksWhiteIcon size={14} />
                      {tx.total_mtx_paid.toLocaleString("tr-TR")}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* ═══════════════════ MODAL: REFUND CONFIRMATION ═══════════════════ */}
      {refundModalPurchase && refundOverview && (
        <div
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => !refundSubmitting && setRefundModalPurchase(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-[460px] rounded-[14px] bg-[#14141c] border border-white/[0.14] p-5 space-y-4 shadow-2xl"
          >
            {(() => {
              const useQuick =
                !refundUseTicketOverride && refundModalPurchase.can_quick_return;
              const isFree = useQuick || refundModalPurchase.free_refund_eligible;
              const rarityGrad = refundRarityGradient(
                refundModalPurchase.primary_rarity
              );
              return (
                <>
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-3">
                      <div
                        className={`w-12 h-12 rounded-[10px] bg-gradient-to-br ${rarityGrad} border border-white/[0.16] overflow-hidden shrink-0 flex items-center justify-center`}
                      >
                        {refundModalPurchase.primary_icon_url ? (
                          <img
                            src={refundModalPurchase.primary_icon_url}
                            alt={refundModalPurchase.title}
                            className="w-full h-full object-cover"
                          />
                        ) : (
                          <img
                            src={ICON_RETURN}
                            alt=""
                            className="w-6 h-6 object-contain"
                          />
                        )}
                      </div>
                      <div className="min-w-0">
                        <h3 className="text-[16px] font-black text-white leading-tight">
                          {useQuick
                            ? "Ücretsiz Hızlı İade Onayı"
                            : refundModalPurchase.free_refund_eligible
                            ? "Ücretsiz İade Onayı"
                            : "İade Bileti Kullanım Onayı"}
                        </h3>
                        <p className="text-[12px] text-white/55 truncate mt-0.5">
                          {refundOverview.display_name} ·{" "}
                          {formatTrDateTime(refundModalPurchase.purchase_date)}
                        </p>
                      </div>
                    </div>
                    <button
                      disabled={refundSubmitting}
                      onClick={() => setRefundModalPurchase(null)}
                      className="text-white/55 hover:text-white"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>

                  <div className="rounded-[10px] bg-[#0e0e14] border border-white/[0.08] p-3.5 space-y-2.5 text-[12.5px]">
                    <div className="text-white font-extrabold text-[14px]">
                      {refundModalPurchase.title}
                    </div>
                    {refundModalPurchase.items.length > 0 && (
                      <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto">
                        {refundModalPurchase.items.map((it, idx) => (
                          <span
                            key={`${it.template_id}-${idx}`}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-white/[0.05] border border-white/[0.07] text-[11px] text-white/80"
                          >
                            {it.icon_url && (
                              <img
                                src={it.icon_url}
                                alt=""
                                className="w-3.5 h-3.5 rounded-[2px] object-cover"
                              />
                            )}
                            {it.name}
                          </span>
                        ))}
                      </div>
                    )}
                    <div className="flex items-center justify-between pt-2 border-t border-white/[0.06]">
                      <span className="text-white/55">İade Edilecek Tutar</span>
                      <span className="font-black text-[#52e08d] tabular-nums inline-flex items-center gap-1.5">
                        <VbucksWhiteIcon size={14} />+
                        {refundModalPurchase.total_mtx_paid.toLocaleString("tr-TR")}{" "}
                        V-Papel
                      </span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-white/55">İade Yöntemi</span>
                      <span
                        className={
                          isFree
                            ? "text-[#52e08d] font-bold"
                            : "text-[#fcd34d] font-bold"
                        }
                      >
                        {isFree
                          ? "Bilet Harcanmaz (Ücretsiz)"
                          : `1 İade Bileti (${refundOverview.refund_credits} → ${Math.max(0, refundOverview.refund_credits - 1)})`}
                      </span>
                    </div>
                  </div>

                  {refundResult && (
                    <div
                      className={`rounded-[9px] p-3 text-[12.5px] flex items-start gap-2 border ${
                        refundResult.success
                          ? "bg-[#2ecc71]/12 border-[#2ecc71]/35 text-[#75e8a3]"
                          : "bg-[#e5484d]/12 border-[#e5484d]/35 text-[#f28b8f]"
                      }`}
                    >
                      {refundResult.success ? (
                        <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
                      ) : (
                        <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                      )}
                      <span>{refundResult.message}</span>
                    </div>
                  )}

                  <div className="flex items-center justify-end gap-2">
                    <button
                      disabled={refundSubmitting}
                      onClick={() => setRefundModalPurchase(null)}
                      className="h-9 px-4 rounded-[8px] bg-white/[0.07] hover:bg-white/[0.12] text-[13px] font-semibold text-[#e4e4ee]"
                    >
                      {refundResult?.success ? "Kapat" : "Vazgeç"}
                    </button>
                    {!refundResult?.success && (
                      <button
                        disabled={
                          refundSubmitting ||
                          (!isFree && refundOverview.refund_credits <= 0)
                        }
                        onClick={() => handleConfirmRefund(!useQuick)}
                        className={`h-9 px-4 rounded-[8px] text-[13px] font-bold flex items-center gap-1.5 disabled:opacity-45 disabled:cursor-not-allowed ${
                          isFree
                            ? "bg-[#2ecc71] hover:bg-[#38d97c] text-[#09140e]"
                            : "bg-[#e5484d] hover:bg-[#f0585d] text-white"
                        }`}
                      >
                        {refundSubmitting ? (
                          <>
                            <Loader2 className="w-4 h-4 animate-spin" />
                            İade Ediliyor...
                          </>
                        ) : (
                          <>
                            <RotateCcw className="w-4 h-4" />
                            {refundUseTicketOverride
                              ? "İade Biletiyle Onayla"
                              : "İadeyi Onayla"}
                          </>
                        )}
                      </button>
                    )}
                  </div>
                </>
              );
            })()}
          </div>
        </div>
      )}

      {/* Lazy-Loaded 3D Character Studio Modal */}
      {viewer3DState && (
        <Suspense fallback={null}>
          <Cosmetic3DModal
            outfits={viewer3DState.outfits}
            initialIndex={viewer3DState.initialIndex}
            initialEmote={viewer3DState.initialEmote ?? null}
            initialBackpack={viewer3DState.initialBackpack ?? null}
            initialPickaxe={viewer3DState.initialPickaxe ?? null}
            accountId={selectedAccountId || null}
            onClose={() => setViewer3DState(null)}
            onNotify={onNotify}
          />
        </Suspense>
      )}
    </div>
  );
}
