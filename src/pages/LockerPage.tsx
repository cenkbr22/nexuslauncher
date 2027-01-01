import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Search,
  RefreshCw,
  ExternalLink,
  Copy,
  Check,
  Star,
  Archive,
  Loader2,
  X,
  SlidersHorizontal,
  Layers,
  Image as ImageIcon,
  Box,
  Music2,
  Footprints,
  Backpack,
  Pickaxe,
} from "lucide-react";
import { api } from "../api";
import { AccountAvatar } from "../components/AccountAvatar";
import { LockerImageModal } from "../components/LockerImageModal";
import { prefetchCosmetic3D } from "../viewer3d/prefetch";
import type {
  AccountSummary,
  Emote3DTarget,
  LockerItem,
  LockerOverview,
  Outfit3DTarget,
} from "../types";
import { errorMessage } from "../utils";

const Cosmetic3DModal = lazy(() => import("../components/Cosmetic3DModal"));

interface LockerPageProps {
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

const CATEGORY_TABS: Array<{ id: string; label: string }> = [
  { id: "all", label: "Tümü" },
  { id: "outfit", label: "Kıyafetler" },
  { id: "backpack", label: "Sırt Süsleri" },
  { id: "pickaxe", label: "Kazmalar" },
  { id: "glider", label: "Planörler" },
  { id: "emote", label: "İfadeler" },
  { id: "wrap", label: "Kaplamalar" },
  { id: "shoes", label: "Kicks" },
  { id: "contrail", label: "Dalış İzleri" },
  { id: "loading", label: "Yükleme" },
  { id: "music", label: "Müzik" },
];

type SortMode = "rarity" | "name" | "newest";

function formatTrDate(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString("tr-TR", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
}

export function LockerPage({
  accounts,
  activeAccount,
  initialAccountId,
  onOpenAddAccount,
  onNotify,
}: LockerPageProps) {
  const [selectedAccountId, setSelectedAccountId] = useState<string>(
    initialAccountId ?? activeAccount?.account_id ?? accounts[0]?.account_id ?? ""
  );
  const cacheRef = useRef<Record<string, LockerOverview>>({});

  useEffect(() => {
    if (
      initialAccountId &&
      accounts.some((a) => a.account_id === initialAccountId)
    ) {
      setSelectedAccountId(initialAccountId);
    }
  }, [initialAccountId, accounts]);

  const [locker, setLocker] = useState<LockerOverview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [category, setCategory] = useState<string>("outfit");
  const [search, setSearch] = useState("");
  const [rarityFilter, setRarityFilter] = useState<string>("all");
  const [sortMode, setSortMode] = useState<SortMode>("rarity");
  const [onlyFavorites, setOnlyFavorites] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [visibleLimit, setVisibleLimit] = useState(120);

  const [selectedItem, setSelectedItem] = useState<LockerItem | null>(null);
  const [viewer3DSession, setViewer3DSession] = useState<{
    outfit: Outfit3DTarget;
    initialEmote?: Emote3DTarget | null;
    initialShoe?: Emote3DTarget | null;
    initialBackpack?: Emote3DTarget | null;
    initialPickaxe?: Emote3DTarget | null;
  } | null>(null);
  const [copiedId, setCopiedId] = useState(false);
  const [fnggLoading, setFnggLoading] = useState<"open" | "copy" | null>(null);
  const [imageModalOpen, setImageModalOpen] = useState(false);

  const prevActiveAccountIdRef = useRef<string | null>(
    activeAccount?.account_id ?? null
  );

  // Sync account whenever global top-right activeAccount switches
  useEffect(() => {
    const nextActiveId = activeAccount?.account_id ?? null;
    if (nextActiveId && nextActiveId !== prevActiveAccountIdRef.current) {
      prevActiveAccountIdRef.current = nextActiveId;
      setSelectedAccountId(nextActiveId);
      setSelectedItem(null);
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

  const loadLocker = useCallback(
    async (accId: string, force = false) => {
      if (!accId) return;
      if (!force && cacheRef.current[accId]) {
        setLocker(cacheRef.current[accId]);
        setError(null);
        return;
      }
      setLoading(true);
      setError(null);
      try {
        const data = await api.getFortniteLocker(accId);
        cacheRef.current[accId] = data;
        setLocker(data);
      } catch (err) {
        const msg = errorMessage(err);
        setError(msg);
        onNotify("error", "Dolap yüklenemedi", msg);
      } finally {
        setLoading(false);
      }
    },
    [onNotify]
  );

  useEffect(() => {
    if (selectedAccountId) {
      loadLocker(selectedAccountId, false);
    }
  }, [selectedAccountId, loadLocker]);

  // Silently pre-warm 3D exporter while browsing Locker so opening 3D view is instant
  useEffect(() => {
    const t = window.setTimeout(() => {
      void api.prewarmViewer3D().catch(() => {});
    }, 350);
    return () => window.clearTimeout(t);
  }, []);

  // Reset pagination when filters change
  useEffect(() => {
    setVisibleLimit(120);
  }, [category, search, rarityFilter, sortMode, onlyFavorites, showArchived, selectedAccountId]);

  const availableRarities = useMemo(() => {
    if (!locker) return [];
    const map = new Map<string, { label: string; rank: number }>();
    for (const item of locker.items) {
      if (!map.has(item.rarity_label)) {
        map.set(item.rarity_label, {
          label: item.rarity_label,
          rank: item.rarity_rank,
        });
      }
    }
    return Array.from(map.values()).sort((a, b) => b.rank - a.rank);
  }, [locker]);

  const filteredItems = useMemo(() => {
    if (!locker) return [];
    const q = search.trim().toLowerCase();
    const list = locker.items.filter((item) => {
      if (category !== "all" && item.category !== category) return false;
      if (onlyFavorites && !item.favorite) return false;
      if (!showArchived && item.archived) return false;
      if (rarityFilter !== "all" && item.rarity_label !== rarityFilter) {
        return false;
      }
      if (q) {
        const match =
          item.name.toLowerCase().includes(q) ||
          item.id.toLowerCase().includes(q) ||
          item.rarity_label.toLowerCase().includes(q);
        if (!match) return false;
      }
      return true;
    });

    if (sortMode === "name") {
      return [...list].sort((a, b) => a.name.localeCompare(b.name, "tr"));
    }
    if (sortMode === "newest") {
      return [...list].sort((a, b) =>
        (b.added ?? "").localeCompare(a.added ?? "")
      );
    }
    return list; // Backend already sorts by rarity_rank DESC, name ASC
  }, [locker, category, search, rarityFilter, sortMode, onlyFavorites, showArchived]);

  const visibleItems = useMemo(
    () => filteredItems.slice(0, visibleLimit),
    [filteredItems, visibleLimit]
  );

  const selectedAccountObj =
    accounts.find((a) => a.account_id === selectedAccountId) ?? activeAccount;

  const isPlayableEmote = useCallback((item: LockerItem) => {
    if (item.category !== "emote") return false;
    if (item.cosmetic_type && item.cosmetic_type.toLowerCase() !== "emote") {
      return false;
    }
    const id = item.id.toLowerCase();
    if (
      id.startsWith("spid_") ||
      id.startsWith("spray_") ||
      id.startsWith("emoji_") ||
      id.startsWith("toy_") ||
      id.startsWith("sticker_") ||
      id.startsWith("emoticon_")
    ) {
      return false;
    }
    const nm = (item.name || "").trim().toLowerCase();
    return Boolean(nm) && nm !== "tbd" && nm !== "null" && nm !== "none";
  }, []);

  const lockerEmotes = useMemo<Emote3DTarget[]>(() => {
    if (!locker) return [];
    return locker.items
      .filter(isPlayableEmote)
      .map((item) => ({
        id: item.id,
        name: item.name,
        rarityColor: item.rarity_color,
        iconUrl: item.icon_url,
      }));
  }, [locker, isPlayableEmote]);

  const lockerShoes = useMemo<Emote3DTarget[]>(() => {
    if (!locker) return [];
    return locker.items
      .filter((item) => item.category === "shoes")
      .map((item) => ({
        id: item.id,
        name: item.name,
        rarityColor: item.rarity_color,
        iconUrl: item.icon_url,
      }));
  }, [locker]);

  const lockerBackpacks = useMemo<Emote3DTarget[]>(() => {
    if (!locker) return [];
    return locker.items
      .filter((item) => item.category === "backpack")
      .map((item) => ({
        id: item.id,
        name: item.name,
        rarityColor: item.rarity_color,
        iconUrl: item.icon_url,
      }));
  }, [locker]);

  const lockerPickaxes = useMemo<Emote3DTarget[]>(() => {
    if (!locker) return [];
    return locker.items
      .filter((item) => item.category === "pickaxe")
      .map((item) => ({
        id: item.id,
        name: item.name,
        rarityColor: item.rarity_color,
        iconUrl: item.icon_url,
      }));
  }, [locker]);

  const previewHostOutfit = useMemo<Outfit3DTarget>(() => {
    const equippedId = selectedAccountObj?.skin_id;
    if (equippedId) {
      const fromLocker = locker?.items.find(
        (it) =>
          it.category === "outfit" &&
          it.id.toLowerCase() === equippedId.toLowerCase()
      );
      if (fromLocker) {
        return {
          id: fromLocker.id,
          name: fromLocker.name,
          rarityColor: fromLocker.rarity_color,
          subtitle: fromLocker.rarity_label,
          iconUrl: fromLocker.icon_url,
        };
      }
      return {
        id: equippedId,
        name: selectedAccountObj?.skin_name || "Aktif Karakter",
        rarityColor: selectedAccountObj?.rarity_color,
        subtitle: "Aktif Karakter",
        iconUrl:
          selectedAccountObj?.avatar_url ||
          selectedAccountObj?.skin_featured_url,
      };
    }
    const firstOutfit = locker?.items.find((it) => it.category === "outfit");
    if (firstOutfit) {
      return {
        id: firstOutfit.id,
        name: firstOutfit.name,
        rarityColor: firstOutfit.rarity_color,
        subtitle: firstOutfit.rarity_label,
        iconUrl: firstOutfit.icon_url,
      };
    }
    return {
      id: "CID_397_Athena_Commando_F_TreasureHunterFashion",
      name: "Aura",
      rarityColor: "#56a0ff",
      subtitle: "Varsayılan Önizleme",
    };
  }, [locker, selectedAccountObj]);

  const open3DForLockerItem = useCallback(
    (item: LockerItem) => {
      if (item.category === "outfit") {
        setViewer3DSession({
          outfit: {
            id: item.id,
            name: item.name,
            rarityColor: item.rarity_color,
            subtitle: item.rarity_label,
            iconUrl: item.icon_url,
          },
          initialEmote: null,
        });
        return;
      }
      if (isPlayableEmote(item)) {
        setViewer3DSession({
          outfit: previewHostOutfit,
          initialEmote: {
            id: item.id,
            name: item.name,
            rarityColor: item.rarity_color,
            iconUrl: item.icon_url,
          },
        });
        return;
      }
      if (item.category === "shoes") {
        setViewer3DSession({
          outfit: previewHostOutfit,
          initialEmote: null,
          initialShoe: {
            id: item.id,
            name: item.name,
            rarityColor: item.rarity_color,
            iconUrl: item.icon_url,
          },
        });
        return;
      }
      if (item.category === "backpack") {
        setViewer3DSession({
          outfit: previewHostOutfit,
          initialEmote: null,
          initialBackpack: {
            id: item.id,
            name: item.name,
            rarityColor: item.rarity_color,
            iconUrl: item.icon_url,
          },
        });
        return;
      }
      if (item.category === "pickaxe") {
        setViewer3DSession({
          outfit: previewHostOutfit,
          initialEmote: null,
          initialPickaxe: {
            id: item.id,
            name: item.name,
            rarityColor: item.rarity_color,
            iconUrl: item.icon_url,
          },
        });
      }
    },
    [isPlayableEmote, previewHostOutfit]
  );

  const handleFortniteGg = async (mode: "open" | "copy") => {
    if (!selectedAccountId) return;
    setFnggLoading(mode);
    try {
      const link = await api.getFortniteGgUrl(selectedAccountId);
      if (mode === "open") {
        await api.openExternalUrl(link.url);
        onNotify(
          "success",
          "Fortnite.GG dolabı açıldı",
          `${link.matched_items} öğe · ${link.matched_bundles} paket eşleşti`
        );
      } else {
        await navigator.clipboard.writeText(link.url);
        onNotify(
          "success",
          "Fortnite.GG bağlantısı kopyalandı",
          `${link.matched_items} öğe · ${link.matched_bundles} paket`
        );
      }
    } catch (err) {
      onNotify("error", "Fortnite.GG linki oluşturulamadı", errorMessage(err));
    } finally {
      setFnggLoading(null);
    }
  };

  if (accounts.length === 0) {
    return (
      <div className="p-4 md:p-8 max-w-[1280px] mx-auto">
        <div className="rounded-[14px] bg-[#14161f] border border-white/[0.08] p-7 md:p-12 text-center">
          <div className="w-14 h-14 rounded-[16px] bg-[#38bdf8]/12 border border-[#38bdf8]/25 flex items-center justify-center mx-auto mb-3.5">
            <svg viewBox="0 0 24 24" className="w-7 h-7" aria-hidden="true">
              <path
                fill="none"
                stroke="#38bdf8"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M9.6 6.4a2.45 2.45 0 1 1 4.1 1.8c-.7.63-1.7 1.15-1.7 2.2v.6"
              />
              <path
                fill="rgba(56,189,248,0.18)"
                stroke="#38bdf8"
                strokeWidth="2.1"
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M12 11 3.7 16.5c-.9.6-.47 2 .62 2h15.36c1.09 0 1.52-1.4.62-2L12 11Z"
              />
            </svg>
          </div>
          <h2 className="text-[16px] font-semibold text-[#f4f4f6]">
            Dolabı görüntülemek için hesap bağlayın
          </h2>
          <p className="text-[13px] text-[#8a8a98] mt-1.5 mb-5 max-w-[340px] mx-auto">
            Kıyafetlerinizi, kazmalarınızı ve tüm kozmetiklerinizi inceleyin veya tek tıkla Fortnite.GG bağlantısı oluşturun.
          </p>
          <button
            onClick={onOpenAddAccount}
            className="h-10 px-5 rounded-[9px] bg-[#f4f4f6] hover:bg-white text-[#0b0c10] text-[13px] font-semibold transition-colors cursor-pointer"
          >
            Epic Hesabı Bağla
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="p-4 md:p-7 space-y-4 md:space-y-5 max-w-[1360px] mx-auto">
      {/* Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-[22px] font-semibold tracking-tight text-[#f4f4f6]">
            Dolap
          </h1>
          <p className="text-[12.5px] text-[#8a8a98] mt-0.5">
            {locker ? (
              <>
                <span className="text-[#d4d4dc] font-medium">
                  {locker.display_name}
                </span>
                {" · "}
                <span className="tabular-nums">
                  {locker.total_count.toLocaleString("tr-TR")} kozmetik
                </span>
                {locker.created_at && (
                  <>
                    {" · "}Hesap kuruluşu: {formatTrDate(locker.created_at)}
                  </>
                )}
              </>
            ) : (
              "Fortnite kozmetik envanteri"
            )}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Account Switcher */}
          {accounts.length > 1 && (
            <div className="flex items-center gap-1.5 bg-[#13141b] border border-white/[0.08] rounded-[7px] px-2 h-8.5">
              {selectedAccountObj && (
                <AccountAvatar account={selectedAccountObj} size="xs" />
              )}
              <select
                value={selectedAccountId}
                onChange={(e) => setSelectedAccountId(e.target.value)}
                className="bg-transparent text-[12px] text-[#e4e6ef] font-medium focus:outline-none pr-1 cursor-pointer"
              >
                {accounts.map((acc) => (
                  <option
                    key={acc.account_id}
                    value={acc.account_id}
                    className="bg-[#13141b] text-[#f4f4f6]"
                  >
                    {acc.display_name}
                  </option>
                ))}
              </select>
            </div>
          )}

          {/* Locker Collage Image Generator */}
          <button
            onClick={() => setImageModalOpen(true)}
            disabled={loading || filteredItems.length === 0}
            title="Aktif sekmedeki kozmetiklerle yüksek çözünürlüklü dolap görseli oluştur"
            className="h-8.5 px-3 rounded-[7px] bg-[#13141b] hover:bg-[#1b1d28] border border-white/[0.09] text-[#e4e6ef] hover:text-white text-[12px] font-medium flex items-center gap-1.5 transition-colors disabled:opacity-45 cursor-pointer"
          >
            <ImageIcon className="w-3.5 h-3.5 text-[#38bdf8]" />
            Resim Oluştur
          </button>

          {/* Fortnite.GG Actions */}
          <button
            onClick={() => handleFortniteGg("copy")}
            disabled={fnggLoading !== null || loading}
            title="Fortnite.GG dolap bağlantısını panoya kopyala"
            className="h-8.5 px-3 rounded-[7px] bg-[#13141b] hover:bg-[#1b1d28] border border-white/[0.09] text-[#d4d6e0] hover:text-white text-[12px] font-medium flex items-center gap-1.5 transition-colors disabled:opacity-45 cursor-pointer"
          >
            {fnggLoading === "copy" ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Copy className="w-3.5 h-3.5 text-[#8d90a0]" />
            )}
            Linki Kopyala
          </button>

          <button
            onClick={() => handleFortniteGg("open")}
            disabled={fnggLoading !== null || loading}
            className="h-8.5 px-3.5 rounded-[7px] bg-[#f4f4f6] hover:bg-white text-[#0b0c10] text-[12px] font-semibold flex items-center gap-1.5 transition-colors disabled:opacity-45 cursor-pointer"
          >
            {fnggLoading === "open" ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <ExternalLink className="w-3.5 h-3.5" />
            )}
            Fortnite.GG&apos;de Aç
          </button>

          <button
            onClick={() => loadLocker(selectedAccountId, true)}
            disabled={loading}
            title="Dolabı yenile"
            className="h-8.5 w-8.5 rounded-[7px] bg-[#13141b] hover:bg-[#1b1d28] border border-white/[0.09] flex items-center justify-center text-[#9a9ca8] hover:text-white transition-colors disabled:opacity-45 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      {/* Integrated Underline Category Tabs */}
      <div className="flex items-center gap-5 overflow-x-auto border-b border-white/[0.065]">
        {CATEGORY_TABS.map((tab) => {
          const count =
            tab.id === "all"
              ? locker?.total_count ?? 0
              : locker?.category_counts[tab.id] ?? 0;
          if (tab.id === "shoes" && count === 0) return null;
          const active = category === tab.id;
          return (
            <button
              key={tab.id}
              onClick={() => setCategory(tab.id)}
              className={`relative pb-2.5 text-[12.5px] font-medium whitespace-nowrap flex items-center gap-1.5 transition-colors cursor-pointer ${
                active
                  ? "text-white"
                  : "text-[#787b8a] hover:text-[#d4d6e0]"
              }`}
            >
              <span>{tab.label}</span>
              {locker && (
                <span
                  className={`text-[11px] tabular-nums ${
                    active ? "text-[#9a9ca8]" : "text-[#5c6070]"
                  }`}
                >
                  {count}
                </span>
              )}
              {active && (
                <span className="absolute inset-x-0 bottom-0 h-[2px] bg-[#f4f4f6] rounded-t-full" />
              )}
            </button>
          );
        })}
      </div>

      {/* Filter & Search Bar */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative flex-1 min-w-[220px]">
          <Search className="w-4 h-4 text-[#656878] absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Kozmetik adı, ID veya seri ara..."
            className="w-full h-8.5 pl-9 pr-8 rounded-[7px] bg-[#13141b] border border-white/[0.08] text-[12.5px] text-[#f4f4f6] placeholder:text-[#5c5f6e] focus:outline-none focus:border-white/[0.24]"
          />
          {search && (
            <button
              onClick={() => setSearch("")}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#6d7080] hover:text-white cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        <select
          value={rarityFilter}
          onChange={(e) => setRarityFilter(e.target.value)}
          className="h-8.5 px-3 rounded-[7px] bg-[#13141b] border border-white/[0.08] text-[12px] text-[#d4d6e0] focus:outline-none focus:border-white/[0.24] cursor-pointer"
        >
          <option value="all" className="bg-[#13141b]">Tüm Nadirlikler</option>
          {availableRarities.map((r) => (
            <option key={r.label} value={r.label} className="bg-[#13141b]">
              {r.label}
            </option>
          ))}
        </select>

        <div className="flex items-center gap-1.5 h-8.5 px-2.5 rounded-[7px] bg-[#13141b] border border-white/[0.08]">
          <SlidersHorizontal className="w-3.5 h-3.5 text-[#787b8a]" />
          <select
            value={sortMode}
            onChange={(e) => setSortMode(e.target.value as SortMode)}
            className="bg-transparent text-[12px] text-[#d4d6e0] focus:outline-none cursor-pointer"
          >
            <option value="rarity" className="bg-[#13141b]">
              Nadirliğe Göre
            </option>
            <option value="name" className="bg-[#13141b]">
              İsme Göre (A-Z)
            </option>
            <option value="newest" className="bg-[#13141b]">
              En Yeni Eklenen
            </option>
          </select>
        </div>

        <button
          onClick={() => setOnlyFavorites((v) => !v)}
          className={`h-8.5 px-3 rounded-[7px] border text-[12px] font-medium flex items-center gap-1.5 transition-colors cursor-pointer ${
            onlyFavorites
              ? "bg-[#f59e0b]/14 border-[#f59e0b]/35 text-[#fcd34d]"
              : "bg-[#13141b] border-white/[0.08] text-[#8d90a0] hover:text-white"
          }`}
        >
          <Star className="w-3.5 h-3.5" />
          Favoriler
        </button>

        <button
          onClick={() => setShowArchived((v) => !v)}
          className={`h-8.5 px-3 rounded-[7px] border text-[12px] font-medium flex items-center gap-1.5 transition-colors cursor-pointer ${
            showArchived
              ? "bg-white/[0.1] border-white/[0.2] text-[#f4f4f6]"
              : "bg-[#13141b] border-white/[0.08] text-[#8d90a0] hover:text-white"
          }`}
        >
          <Archive className="w-3.5 h-3.5" />
          Arşiv
        </button>
      </div>

      {/* Loading / Error / Grid */}
      {loading && !locker ? (
        <div className="rounded-[10px] bg-[#16161b] border border-white/[0.07] p-16 flex flex-col items-center justify-center gap-3">
          <Loader2 className="w-6 h-6 text-[#0078f2] animate-spin" />
          <div className="text-[13px] text-[#9b9ba8]">
            Dolap verileri ve Türkçe kozmetik kataloğu yükleniyor...
          </div>
        </div>
      ) : error && !locker ? (
        <div className="rounded-[10px] bg-[#16161b] border border-[#e5484d]/30 p-8 text-center">
          <p className="text-[13.5px] text-[#e5484d] font-medium">{error}</p>
          <button
            onClick={() => loadLocker(selectedAccountId, true)}
            className="mt-4 h-8 px-3.5 rounded-[6px] bg-white/[0.08] hover:bg-white/[0.12] text-[12.5px] text-white font-medium"
          >
            Tekrar Dene
          </button>
        </div>
      ) : filteredItems.length === 0 ? (
        <div className="rounded-[10px] bg-[#16161b] border border-white/[0.07] p-12 text-center text-[13px] text-[#8a8a98]">
          Seçili filtrelere uyan kozmetik bulunamadı.
        </div>
      ) : (
        <div
          className={
            selectedItem
              ? "xl:grid xl:grid-cols-[minmax(0,1fr)_320px] xl:gap-5 xl:items-start space-y-4 xl:space-y-0"
              : "space-y-4"
          }
        >
          <div className="space-y-3 min-w-0">
            <div className="flex items-center justify-between text-[12px] text-[#7d7d8a]">
              <span>
                Gösterilen:{" "}
                <strong className="text-[#c8c8d2] tabular-nums">
                  {visibleItems.length.toLocaleString("tr-TR")}
                </strong>{" "}
                / {filteredItems.length.toLocaleString("tr-TR")}
              </span>
              {selectedItem && (
                <span className="hidden xl:inline text-[11.5px] text-[#6e6e7c]">
                  İncelemek için başka bir kozmetiğe tıklayın
                </span>
              )}
            </div>

            <div
              className={`grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3 ${
                selectedItem
                  ? "lg:grid-cols-4 xl:grid-cols-5"
                  : "lg:grid-cols-5 xl:grid-cols-6"
              }`}
            >
              {visibleItems.map((item) => {
                const isSelected =
                  selectedItem?.template_id === item.template_id;
                const bgSrc = `/locker-assets/${item.bg_asset || "common.png"}`;
                return (
                  <button
                    key={item.template_id}
                    onClick={() => {
                      setSelectedItem(item);
                      setCopiedId(false);
                    }}
                    className={`group text-left rounded-[8px] bg-[#141418] border overflow-hidden transition-all flex flex-col ${
                      isSelected
                        ? "border-[#0078f2] ring-1 ring-[#0078f2]/70"
                        : "border-white/[0.08] hover:border-white/[0.24]"
                    }`}
                  >
                    <div className="relative aspect-square w-full overflow-hidden bg-[#1a1a22]">
                      {/* Authentic Fortnite rarity / series background texture */}
                      <img
                        src={bgSrc}
                        alt=""
                        loading="lazy"
                        draggable={false}
                        className="absolute inset-0 w-full h-full object-cover pointer-events-none select-none"
                      />

                      {/* Cosmetic icon */}
                      <img
                        src={item.icon_url}
                        alt={item.name}
                        loading="lazy"
                        onError={(e) => {
                          (e.currentTarget as HTMLImageElement).style.opacity =
                            "0.15";
                        }}
                        className="relative z-[1] w-full h-full object-contain group-hover:scale-[1.04] transition-transform duration-150"
                      />

                      {/* Authentic nexusbot.py bottom overlay */}
                      <img
                        src="/locker-assets/overlay.png"
                        alt=""
                        loading="lazy"
                        draggable={false}
                        className="absolute inset-0 z-[2] w-full h-full object-cover pointer-events-none select-none"
                      />

                      {/* Top-right compact badges */}
                      <div className="absolute top-1.5 right-1.5 z-[3] flex items-center gap-1">
                        {item.favorite && (
                          <span
                            title="Favori"
                            className="w-5 h-5 rounded bg-[#101014]/80 flex items-center justify-center"
                          >
                            <Star className="w-3 h-3 text-[#f0a500] fill-[#f0a500]" />
                          </span>
                        )}
                        {item.archived && (
                          <span
                            title="Arşivlenmiş"
                            className="w-5 h-5 rounded bg-[#101014]/80 flex items-center justify-center"
                          >
                            <Archive className="w-3 h-3 text-[#9b9ba8]" />
                          </span>
                        )}
                        {item.variants_count > 1 && (
                          <span
                            title={`${item.variants_count} açık tarz`}
                            className="px-1.5 h-5 rounded bg-[#101014]/80 text-[10px] font-medium text-[#d4d4dc] flex items-center gap-0.5 tabular-nums"
                          >
                            <Layers className="w-2.5 h-2.5 text-[#8a8a98]" />
                            {item.variants_count}
                          </span>
                        )}
                      </div>

                      {/* Centered Fortnite Burbank name with crisp dark gradient scrim */}
                      <div className="absolute inset-x-0 bottom-0 z-[3] px-2 pt-6 pb-1.5 bg-gradient-to-t from-black/85 via-black/45 to-transparent text-center pointer-events-none">
                        <div className="font-locker-heading text-[14.5px] leading-[1.12] tracking-[0.02em] text-white [text-shadow:0_1px_2px_rgba(0,0,0,0.98),0_2px_6px_rgba(0,0,0,0.92)] line-clamp-2 break-words">
                          {item.name}
                        </div>
                      </div>
                    </div>

                    {/* Crisp 2px rarity bar */}
                    <div
                      className="h-[2px] w-full"
                      style={{ backgroundColor: item.rarity_color }}
                    />

                    <div className="px-2.5 py-1.5 bg-[#16161b] flex items-center justify-between gap-2">
                      <span className="text-[11px] text-[#9b9ba8] truncate">
                        {item.rarity_label}
                      </span>
                      {item.added && (
                        <span className="text-[10px] text-[#646472] tabular-nums shrink-0">
                          {formatTrDate(item.added)}
                        </span>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>

            {visibleItems.length < filteredItems.length && (
              <div className="flex justify-center pt-2">
                <button
                  onClick={() => setVisibleLimit((n) => n + 120)}
                  className="h-9 px-5 rounded-[6px] bg-[#1a1a22] hover:bg-[#23232e] border border-white/[0.08] text-[12.5px] font-medium text-[#e4e4ea] transition-colors"
                >
                  Daha Fazla Göster ({filteredItems.length - visibleItems.length}{" "}
                  kaldı)
                </button>
              </div>
            )}
          </div>

          {/* Sticky Right Inspector Panel on wide desktop screens (xl+) */}
          {selectedItem && (
            <aside className="hidden xl:block sticky top-6 rounded-[10px] bg-[#16161b] border border-white/[0.09] overflow-hidden">
              <div className="relative h-60 flex items-center justify-center p-4 overflow-hidden bg-[#191922]">
                <img
                  src={`/locker-assets/${selectedItem.bg_asset || "common.png"}`}
                  alt=""
                  draggable={false}
                  className="absolute inset-0 w-full h-full object-cover pointer-events-none select-none"
                />
                <img
                  src={selectedItem.icon_url}
                  alt={selectedItem.name}
                  className="relative z-[1] max-h-full max-w-full object-contain drop-shadow-[0_12px_24px_rgba(0,0,0,0.65)]"
                />
                <button
                  onClick={() => setSelectedItem(null)}
                  title="İnceleme panelini kapat"
                  className="absolute top-3 right-3 z-[2] w-7 h-7 rounded-[6px] bg-[#101014]/80 hover:bg-[#101014] text-[#9b9ba8] hover:text-white flex items-center justify-center transition-colors"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <div
                className="h-[3px] w-full"
                style={{ backgroundColor: selectedItem.rarity_color }}
              />
              <div className="p-4 space-y-3.5">
                <div>
                  <div className="flex items-start justify-between gap-2">
                    <h3 className="text-[16px] font-semibold text-[#f4f4f6] leading-snug">
                      {selectedItem.name}
                    </h3>
                    <span
                      className="text-[11px] font-medium px-2 py-0.5 rounded bg-white/[0.06] shrink-0"
                      style={{ color: selectedItem.rarity_color }}
                    >
                      {selectedItem.rarity_label}
                    </span>
                  </div>
                  {selectedItem.description && (
                    <p className="text-[12.5px] text-[#9b9ba8] mt-1.5 leading-relaxed">
                      {selectedItem.description}
                    </p>
                  )}
                </div>

                {(selectedItem.favorite || selectedItem.archived) && (
                  <div className="flex flex-wrap gap-1.5">
                    {selectedItem.favorite && (
                      <span className="px-2 py-0.5 rounded bg-[#f0a500]/15 text-[#f0a500] text-[11px] font-medium inline-flex items-center gap-1">
                        <Star className="w-3 h-3 fill-[#f0a500]" />
                        Favori
                      </span>
                    )}
                    {selectedItem.archived && (
                      <span className="px-2 py-0.5 rounded bg-white/[0.07] text-[#b4b4c0] text-[11px] font-medium inline-flex items-center gap-1">
                        <Archive className="w-3 h-3" />
                        Arşivlenmiş
                      </span>
                    )}
                  </div>
                )}

                <div className="grid grid-cols-2 gap-2 text-[12px]">
                  <div className="rounded-[6px] bg-[#101014] border border-white/[0.06] px-3 py-2">
                    <div className="text-[#6e6e7c] text-[11px]">Eklenme</div>
                    <div className="text-[#d4d4dc] font-medium mt-0.5">
                      {formatTrDate(selectedItem.added)}
                    </div>
                  </div>
                  <div className="rounded-[6px] bg-[#101014] border border-white/[0.06] px-3 py-2">
                    <div className="text-[#6e6e7c] text-[11px]">Açık Tarzlar</div>
                    <div className="text-[#d4d4dc] font-medium mt-0.5 tabular-nums">
                      {selectedItem.variants_count > 0
                        ? `${selectedItem.variants_count} tarz`
                        : "Standart"}
                    </div>
                  </div>
                </div>

                {(selectedItem.category === "outfit" ||
                  isPlayableEmote(selectedItem)) && (
                  <button
                    type="button"
                    onMouseEnter={() => {
                      const t =
                        selectedItem.category === "emote"
                          ? "emote"
                          : selectedItem.category === "shoes"
                          ? "shoe"
                          : "outfit";
                      prefetchCosmetic3D(selectedItem.id, t, 80);
                    }}
                    onClick={() => open3DForLockerItem(selectedItem)}
                    className="w-full h-9 rounded-[7px] bg-[#f4f4f6] hover:bg-white text-[#0b0c10] text-[12.5px] font-semibold inline-flex items-center justify-center gap-2 transition-colors cursor-pointer"
                  >
                    {selectedItem.category === "emote" ? (
                      <>
                        <Music2 className="w-4 h-4" />
                        3D İfadeyi Oynat (Sesli)
                      </>
                    ) : (
                      <>
                        <Box className="w-4 h-4" />
                        3D İncele, Tarzlar &amp; İfadeler
                      </>
                    )}
                  </button>
                )}

                <div className="flex items-center justify-between gap-2 rounded-[6px] bg-[#101014] border border-white/[0.06] px-3 py-2">
                  <span className="text-[11px] font-mono text-[#8a8a98] truncate">
                    {selectedItem.id}
                  </span>
                  <button
                    onClick={async () => {
                      await navigator.clipboard.writeText(selectedItem.id);
                      setCopiedId(true);
                      window.setTimeout(() => setCopiedId(false), 1800);
                    }}
                    className="text-[11.5px] text-[#9b9ba8] hover:text-white flex items-center gap-1 shrink-0"
                  >
                    {copiedId ? (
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
                </div>
              </div>
            </aside>
          )}
        </div>
      )}

      {/* Lightweight Cosmetic Detail Modal (narrow viewports < xl) */}
      {selectedItem && (
        <div
          className="xl:hidden fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4"
          onClick={() => setSelectedItem(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-[440px] rounded-[10px] bg-[#16161b] border border-white/[0.1] overflow-hidden shadow-2xl"
          >
            <div className="relative h-56 flex items-center justify-center p-4 overflow-hidden bg-[#191922]">
              <img
                src={`/locker-assets/${selectedItem.bg_asset || "common.png"}`}
                alt=""
                draggable={false}
                className="absolute inset-0 w-full h-full object-cover pointer-events-none select-none"
              />
              <img
                src={selectedItem.icon_url}
                alt={selectedItem.name}
                className="relative z-[1] max-h-full max-w-full object-contain"
              />
              <button
                onClick={() => setSelectedItem(null)}
                className="absolute top-3 right-3 z-[2] w-7 h-7 rounded-[6px] bg-[#101014]/80 hover:bg-[#101014] text-[#9b9ba8] hover:text-white flex items-center justify-center"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div
              className="h-[3px] w-full"
              style={{ backgroundColor: selectedItem.rarity_color }}
            />
            <div className="p-5 space-y-3">
              <div>
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-[17px] font-semibold text-[#f4f4f6]">
                    {selectedItem.name}
                  </h3>
                  <span
                    className="text-[11px] font-medium px-2 py-0.5 rounded bg-white/[0.06]"
                    style={{ color: selectedItem.rarity_color }}
                  >
                    {selectedItem.rarity_label}
                  </span>
                </div>
                {selectedItem.description && (
                  <p className="text-[12.5px] text-[#9b9ba8] mt-1.5 leading-relaxed">
                    {selectedItem.description}
                  </p>
                )}
              </div>

              <div className="grid grid-cols-2 gap-2 pt-1 text-[12px]">
                <div className="rounded-[6px] bg-[#101014] border border-white/[0.06] px-3 py-2">
                  <div className="text-[#6e6e7c] text-[11px]">Eklenme</div>
                  <div className="text-[#d4d4dc] font-medium mt-0.5">
                    {formatTrDate(selectedItem.added)}
                  </div>
                </div>
                <div className="rounded-[6px] bg-[#101014] border border-white/[0.06] px-3 py-2">
                  <div className="text-[#6e6e7c] text-[11px]">Açık Tarzlar</div>
                  <div className="text-[#d4d4dc] font-medium mt-0.5 tabular-nums">
                    {selectedItem.variants_count > 0
                      ? `${selectedItem.variants_count} tarz`
                      : "Standart"}
                  </div>
                </div>
              </div>

              {(selectedItem.category === "outfit" ||
                selectedItem.category === "backpack" ||
                selectedItem.category === "pickaxe" ||
                selectedItem.category === "shoes" ||
                isPlayableEmote(selectedItem)) && (
                <button
                  type="button"
                  onMouseEnter={() => {
                    const t =
                      selectedItem.category === "emote"
                        ? "emote"
                        : selectedItem.category === "pickaxe"
                        ? "pickaxe"
                        : selectedItem.category === "shoes"
                        ? "shoe"
                        : "outfit";
                    prefetchCosmetic3D(selectedItem.id, t, 80);
                  }}
                  onClick={() => open3DForLockerItem(selectedItem)}
                  className="w-full h-9 rounded-[7px] bg-[#f4f4f6] hover:bg-white text-[#0b0c10] text-[12.5px] font-semibold inline-flex items-center justify-center gap-2 transition-colors cursor-pointer"
                >
                  {selectedItem.category === "emote" ? (
                    <>
                      <Music2 className="w-4 h-4" />
                      3D İfadeyi Oynat (Sesli)
                    </>
                  ) : selectedItem.category === "backpack" ? (
                    <>
                      <Backpack className="w-4 h-4" />
                      3D Karakterde Sırtlık Dene
                    </>
                  ) : selectedItem.category === "pickaxe" ? (
                    <>
                      <Pickaxe className="w-4 h-4" />
                      3D Karakterde Kazma Dene
                    </>
                  ) : selectedItem.category === "shoes" ? (
                    <>
                      <Footprints className="w-4 h-4" />
                      3D Karakterde Kicks Dene
                    </>
                  ) : (
                    <>
                      <Box className="w-4 h-4" />
                      3D İncele, Sırtlık, Kazma &amp; İfadeler
                    </>
                  )}
                </button>
              )}

              <div className="flex items-center justify-between gap-2 rounded-[6px] bg-[#101014] border border-white/[0.06] px-3 py-2">
                <span className="text-[11.5px] font-mono text-[#8a8a98] truncate">
                  {selectedItem.id}
                </span>
                <button
                  onClick={async () => {
                    await navigator.clipboard.writeText(selectedItem.id);
                    setCopiedId(true);
                    window.setTimeout(() => setCopiedId(false), 1800);
                  }}
                  className="text-[11.5px] text-[#9b9ba8] hover:text-white flex items-center gap-1 shrink-0"
                >
                  {copiedId ? (
                    <>
                      <Check className="w-3.5 h-3.5 text-[#2ecc71]" />
                      Kopyalandı
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5" />
                      ID Kopyala
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
      {/* Locker Image Generator Modal */}
      <LockerImageModal
        open={imageModalOpen}
        onClose={() => setImageModalOpen(false)}
        account={selectedAccountObj ?? null}
        displayName={locker?.display_name ?? selectedAccountObj?.display_name ?? "Fortnite"}
        categoryId={category}
        categoryLabel={
          CATEGORY_TABS.find((t) => t.id === category)?.label ?? "Dolap"
        }
        items={filteredItems}
        onNotify={onNotify}
      />

      {/* Lazy-Loaded 3D Character Studio Modal */}
      {viewer3DSession && (
        <Suspense fallback={null}>
          <Cosmetic3DModal
            outfits={[viewer3DSession.outfit]}
            emotes={lockerEmotes}
            initialEmote={viewer3DSession.initialEmote ?? null}
            shoes={lockerShoes}
            initialShoe={viewer3DSession.initialShoe ?? null}
            backpacks={lockerBackpacks}
            initialBackpack={viewer3DSession.initialBackpack ?? null}
            pickaxes={lockerPickaxes}
            initialPickaxe={viewer3DSession.initialPickaxe ?? null}
            accountId={selectedAccountId || null}
            onClose={() => setViewer3DSession(null)}
            onNotify={onNotify}
          />
        </Suspense>
      )}
    </div>
  );
}
