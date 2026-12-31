import { useMemo, useState } from "react";
import {
  Heart,
  Loader2,
  Plus,
  Search,
  Sparkles,
  Trash2,
  Check,
  ShoppingBag,
  X,
} from "lucide-react";
import { api } from "../api";
import type { ShopCatalogEntry, WishlistItem } from "../types";
import { errorMessage, toCachedImageUrl } from "../utils";

export function findShopMatchForWishlist(
  item: WishlistItem,
  entries: ShopCatalogEntry[]
): ShopCatalogEntry | null {
  const normId = item.id.trim().toLowerCase();
  const normName = item.name.trim().toLowerCase();
  for (const entry of entries) {
    if (entry.name.trim().toLowerCase() === normName) {
      return entry;
    }
    if (
      entry.item_ids.some((tid) => {
        const lower = tid.toLowerCase();
        const suffix = lower.includes(":") ? lower.split(":")[1] : lower;
        return suffix === normId || lower === normId;
      })
    ) {
      return entry;
    }
    if (
      entry.item_grant_labels.some(
        (lbl) => lbl.trim().toLowerCase() === normName
      )
    ) {
      return entry;
    }
  }
  return null;
}

interface ShopWishlistPanelProps {
  wishlist: WishlistItem[];
  shopEntries: ShopCatalogEntry[];
  onWishlistChange: (next: WishlistItem[]) => void;
  onInspectShopEntry: (entry: ShopCatalogEntry) => void;
  onNotify: (
    type: "success" | "error" | "info",
    title: string,
    description?: string
  ) => void;
}

export function ShopWishlistPanel({
  wishlist,
  shopEntries,
  onWishlistChange,
  onInspectShopEntry,
  onNotify,
}: ShopWishlistPanelProps) {
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState<WishlistItem[]>([]);
  const [hasSearched, setHasSearched] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const wishedIdSet = useMemo(
    () => new Set(wishlist.map((w) => w.id.toLowerCase())),
    [wishlist]
  );

  const annotatedWishlist = useMemo(
    () =>
      wishlist.map((item) => ({
        item,
        match: findShopMatchForWishlist(item, shopEntries),
      })),
    [wishlist, shopEntries]
  );

  const liveMatches = annotatedWishlist.filter((x) => x.match !== null);

  const handleSearch = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const q = query.trim();
    if (q.length < 2) {
      onNotify("info", "Aramak için en az 2 karakter yazın");
      return;
    }
    setSearching(true);
    setHasSearched(true);
    try {
      const found = await api.searchFortniteCosmetics(q);
      setResults(found);
    } catch (err) {
      onNotify("error", "Kozmetik araması başarısız", errorMessage(err));
    } finally {
      setSearching(false);
    }
  };

  const handleAdd = async (item: WishlistItem) => {
    setBusyId(item.id);
    try {
      const next = await api.addWishlistItem(item);
      onWishlistChange(next);
      onNotify("success", "İstek listesine eklendi", item.name);
    } catch (err) {
      onNotify("error", "Eklenemedi", errorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleRemove = async (item: WishlistItem) => {
    setBusyId(item.id);
    try {
      const next = await api.removeWishlistItem(item.id);
      onWishlistChange(next);
      onNotify("info", "İstek listesinden çıkarıldı", item.name);
    } catch (err) {
      onNotify("error", "Kaldırılamadı", errorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-5">
      {/* Live Matches Celebration Banner */}
      {liveMatches.length > 0 && (
        <div className="rounded-[12px] bg-gradient-to-r from-[#0e2d22]/90 via-[#122633]/90 to-[#181c2b]/90 border border-[#2ecc71]/40 p-4 space-y-3 shadow-xl">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-[8px] bg-[#2ecc71]/20 border border-[#2ecc71]/40 flex items-center justify-center shrink-0">
              <Sparkles className="w-4 h-4 text-[#4ade80]" />
            </div>
            <div>
              <div className="text-[14px] font-bold text-white">
                İstek Listendeki {liveMatches.length} Kozmetik Bugün Mağazada!
              </div>
              <div className="text-[12px] text-[#a7f3d0]">
                Hemen inceleyip satın alabilir veya arkadaşına hediye edebilirsin.
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
            {liveMatches.map(({ item, match }) => (
              <button
                key={item.id}
                type="button"
                onClick={() => match && onInspectShopEntry(match)}
                className="p-2.5 rounded-[9px] bg-black/35 hover:bg-black/55 border border-[#2ecc71]/35 flex items-center gap-3 text-left transition-colors"
              >
                {item.image_url ? (
                  <img
                    src={toCachedImageUrl(item.image_url)}
                    alt={item.name}
                    className="w-11 h-11 rounded-[7px] object-cover bg-white/[0.06] shrink-0"
                  />
                ) : (
                  <div className="w-11 h-11 rounded-[7px] bg-white/[0.06] flex items-center justify-center shrink-0">
                    <ShoppingBag className="w-4 h-4 text-[#4ade80]" />
                  </div>
                )}
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-bold text-white truncate">
                    {item.name}
                  </div>
                  <div className="text-[11.5px] text-[#4ade80] font-semibold">
                    {match?.final_price.toLocaleString("tr-TR")} V-Papel · Mağazada Gör
                  </div>
                </div>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Search Any Fortnite Cosmetic */}
      <div className="rounded-[12px] bg-[#12141e]/92 backdrop-blur border border-white/[0.1] p-4 space-y-3.5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h3 className="text-[14.5px] font-bold text-white flex items-center gap-2">
              <Heart className="w-4 h-4 text-[#f472b6]" />
              Kozmetik Ara &amp; İstek Listesine Ekle
            </h3>
            <p className="text-[12px] text-white/55 mt-0.5">
              Türkçe veya İngilizce adıyla (örn. Raven, Aura, Travis, Kuzgun) arayıp takip et; mağazaya geldiğinde anında haberin olsun.
            </p>
          </div>
        </div>

        <form onSubmit={handleSearch} className="flex gap-2">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-white/45 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Skin, ifade, kazma veya planör ara..."
              className="w-full h-10 pl-9 pr-8 rounded-[8px] bg-[#0b0d14] border border-white/[0.12] text-[13px] text-white placeholder:text-white/40 focus:outline-none focus:border-[#f472b6]/60"
            />
            {query && (
              <button
                type="button"
                onClick={() => {
                  setQuery("");
                  setResults([]);
                  setHasSearched(false);
                }}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-white/45 hover:text-white"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
          <button
            type="submit"
            disabled={searching || query.trim().length < 2}
            className="h-10 px-5 rounded-[8px] bg-[#ec4899] hover:bg-[#f472b6] disabled:opacity-45 text-white text-[13px] font-bold flex items-center gap-2 transition-colors shrink-0"
          >
            {searching ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Search className="w-4 h-4" />
            )}
            Ara
          </button>
        </form>

        {/* Search Results Grid */}
        {hasSearched && (
          <div className="pt-1">
            {searching ? (
              <div className="py-8 flex items-center justify-center gap-2 text-[12.5px] text-white/60">
                <Loader2 className="w-4 h-4 animate-spin text-[#f472b6]" />
                Fortnite kozmetik kataloğu taranıyor...
              </div>
            ) : results.length === 0 ? (
              <div className="py-6 text-center text-[12.5px] text-white/50">
                &ldquo;{query}&rdquo; ile eşleşen kozmetik bulunamadı.
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-2.5 max-h-[340px] overflow-y-auto pr-1">
                {results.map((res) => {
                  const added = wishedIdSet.has(res.id.toLowerCase());
                  const busy = busyId === res.id;
                  return (
                    <div
                      key={res.id}
                      className="p-2.5 rounded-[9px] bg-[#181b27] border border-white/[0.08] flex items-center gap-2.5"
                    >
                      <div
                        className="w-11 h-11 rounded-[7px] overflow-hidden shrink-0 border border-white/[0.1]"
                        style={{
                          background: `radial-gradient(circle at 50% 35%, ${res.rarity_color}55, #10121a 85%)`,
                        }}
                      >
                        {res.image_url ? (
                          <img
                            src={toCachedImageUrl(res.image_url)}
                            alt={res.name}
                            loading="lazy"
                            className="w-full h-full object-cover"
                          />
                        ) : null}
                      </div>
                      <div className="min-w-0 flex-1">
                        <div
                          className="text-[12.5px] font-semibold text-white truncate"
                          title={res.name}
                        >
                          {res.name}
                        </div>
                        <div className="text-[11px] text-white/55 truncate">
                          {res.item_type} · {res.rarity_label}
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          added ? handleRemove(res) : handleAdd(res)
                        }
                        title={
                          added
                            ? "İstek listesinden çıkar"
                            : "İstek listesine ekle"
                        }
                        className={`w-8 h-8 rounded-[7px] flex items-center justify-center shrink-0 transition-colors ${
                          added
                            ? "bg-[#2ecc71]/20 border border-[#2ecc71]/40 text-[#4ade80] hover:bg-[#e5484d]/20 hover:border-[#e5484d]/40 hover:text-[#fca5a5]"
                            : "bg-white/[0.08] hover:bg-[#ec4899] text-white/80 hover:text-white"
                        }`}
                      >
                        {busy ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : added ? (
                          <Check className="w-3.5 h-3.5" />
                        ) : (
                          <Plus className="w-3.5 h-3.5" />
                        )}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Saved Wishlist Grid */}
      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-[14px] font-bold text-white">
            Takip Edilen Kozmetikler
            <span className="ml-2 text-[12px] font-normal text-white/50 tabular-nums">
              {wishlist.length}
            </span>
          </h3>
        </div>

        {wishlist.length === 0 ? (
          <div className="rounded-[12px] bg-[#12141e]/80 border border-white/[0.08] py-12 px-6 text-center space-y-2">
            <Heart className="w-8 h-8 text-white/20 mx-auto" />
            <div className="text-[13.5px] font-semibold text-white/80">
              İstek listen henüz boş
            </div>
            <p className="text-[12px] text-white/50 max-w-md mx-auto">
              Yukarıdan beklediğin skin veya ifadeleri arayıp ekle; Mağaza
              yenilendiğinde eşleşen ürünler en üstte canlı olarak işaretlenir.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
            {annotatedWishlist.map(({ item, match }) => {
              const busy = busyId === item.id;
              return (
                <div
                  key={item.id}
                  className={`rounded-[10px] p-3 border flex items-center gap-3 transition-colors ${
                    match
                      ? "bg-[#11261f]/85 border-[#2ecc71]/45 shadow-[0_0_20px_rgba(46,204,113,0.12)]"
                      : "bg-[#12141e]/90 border-white/[0.09]"
                  }`}
                >
                  <div
                    className="w-12 h-12 rounded-[8px] overflow-hidden shrink-0 border border-white/[0.12]"
                    style={{
                      background: `radial-gradient(circle at 50% 35%, ${item.rarity_color}55, #10121a 85%)`,
                    }}
                  >
                    {item.image_url ? (
                      <img
                        src={toCachedImageUrl(item.image_url)}
                        alt={item.name}
                        className="w-full h-full object-cover"
                      />
                    ) : null}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div
                      className="text-[13px] font-bold text-white truncate"
                      title={item.name}
                    >
                      {item.name}
                    </div>
                    <div className="text-[11px] text-white/55 truncate">
                      {item.item_type} · {item.rarity_label}
                    </div>
                    {match ? (
                      <button
                        type="button"
                        onClick={() => onInspectShopEntry(match)}
                        className="mt-1 inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#2ecc71]/20 border border-[#2ecc71]/45 text-[10.5px] font-bold text-[#4ade80] hover:bg-[#2ecc71]/30 transition-colors"
                      >
                        <Sparkles className="w-3 h-3" />
                        Mağazada · {match.final_price.toLocaleString("tr-TR")} VP
                      </button>
                    ) : (
                      <div className="mt-1 text-[10.5px] text-white/40">
                        Mağazada bekleniyor...
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => handleRemove(item)}
                    title="İstek listesinden kaldır"
                    className="w-8 h-8 rounded-[7px] hover:bg-[#e5484d]/20 text-white/45 hover:text-[#fca5a5] flex items-center justify-center shrink-0 transition-colors"
                  >
                    {busy ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Trash2 className="w-3.5 h-3.5" />
                    )}
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
