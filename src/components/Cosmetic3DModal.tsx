import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  Activity,
  AlertCircle,
  Backpack,
  Box,
  Download,
  Flame,
  FolderSearch,
  Footprints,
  Loader2,
  Moon,
  Music2,
  Palette,
  Pickaxe,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Square,
  Sun,
  Volume1,
  Volume2,
  VolumeX,
  Wind,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { api } from "../api";
import type {
  Emote3DTarget,
  Outfit3DTarget,
  Viewer3DModuleProgressEvent,
  Viewer3DStatus,
} from "../types";
import { errorMessage, formatBytes, formatSpeed, toCachedImageUrl } from "../utils";
import {
  FortniteCharacterStage,
  type ViewerBackdropTheme,
  type ViewerQualityMode,
  type ViewerRenderStats,
} from "../viewer3d/FortniteCharacterStage";
import { resolveSidecarUrl } from "../viewer3d/fortniteShaders";
import type {
  ExportedCosmeticPayload,
  ExportedEmotePayload,
  ExportedLobbyPose,
  ExportedPickaxePayload,
  ExportedVariantChannel,
} from "../viewer3d/types";

export interface Cosmetic3DModalProps {
  outfits: Outfit3DTarget[];
  initialIndex?: number;
  emotes?: Emote3DTarget[];
  initialEmote?: Emote3DTarget | null;
  shoes?: Emote3DTarget[];
  initialShoe?: Emote3DTarget | null;
  backpacks?: Emote3DTarget[];
  initialBackpack?: Emote3DTarget | null;
  pickaxes?: Emote3DTarget[];
  initialPickaxe?: Emote3DTarget | null;
  accountId?: string | null;
  onClose: () => void;
  onNotify?: (
    type: "success" | "error" | "info",
    title: string,
    desc?: string
  ) => void;
}

const CHANNEL_TR_MAP: Record<string, string> = {
  style: "Tarz",
  styles: "Tarz",
  color: "Renk",
  colors: "Renk",
  clothing: "Kıyafet",
  "clothing color": "Kıyafet Rengi",
  headgear: "Başlık",
  hat: "Şapka",
  mask: "Maske",
  glasses: "Gözlük",
  eyewear: "Gözlük",
  hair: "Saç",
  "hair color": "Saç Rengi",
  eyes: "Gözler",
  armor: "Zırh",
  hood: "Kapüşon",
  jacket: "Ceket",
  reactive: "Tepkisel",
  glow: "Parıltı",
  pattern: "Desen",
  material: "Materyal",
  visorglow: "Vizör",
  helmet: "Kask",
  tail: "Kuyruk",
  wings: "Kanat",
  aura: "Aura",
  effect: "Efekt",
  default: "Standart",
  on: "Açık",
  off: "Kapalı",
  yes: "Açık",
  no: "Kapalı",
};

function formatVariantLabel(raw: string): string {
  const trimmed = (raw || "").trim();
  if (!trimmed) return "Tarz";
  const mapped = CHANNEL_TR_MAP[trimmed.toLowerCase()];
  if (mapped) return mapped;
  if (trimmed === trimmed.toUpperCase() && trimmed.length > 2) {
    return trimmed
      .toLowerCase()
      .replace(
        /(^|\s|[-/])([a-zçğıöşü])/g,
        (_m, p1, p2) => `${p1}${p2.toUpperCase()}`
      );
  }
  return trimmed;
}

const EMOTE_VOLUME_STORAGE_KEY = "nexus_3d_emote_volume_v1";
const VFX_ENABLED_STORAGE_KEY = "nexus_3d_vfx_enabled_v1";
const PHYSICS_ENABLED_STORAGE_KEY = "nexus_3d_physics_enabled_v1";
const BACKDROP_THEME_STORAGE_KEY = "nexus_3d_backdrop_theme_v1";
const DEFAULT_EMOTE_VOLUME = 0.4; // Half of previous 0.85 default
let cachedAllEmotesCatalog: Emote3DTarget[] | null = null;
let cachedAllShoesCatalog: Emote3DTarget[] | null = null;
let cachedAllBackpacksCatalog: Emote3DTarget[] | null = null;
let cachedAllPickaxesCatalog: Emote3DTarget[] | null = null;
const cachedOutfitPayloads = new Map<string, ExportedCosmeticPayload>();
const MAX_CACHED_OUTFIT_PAYLOADS = 32;
const cachedEmotePayloads = new Map<string, ExportedEmotePayload>();
const MAX_CACHED_EMOTE_PAYLOADS = 48;
const cachedPickaxePayloads = new Map<string, ExportedPickaxePayload>();
const MAX_CACHED_PICKAXE_PAYLOADS = 32;

function loadSavedBackdropTheme(): ViewerBackdropTheme {
  try {
    const raw = window.localStorage.getItem(BACKDROP_THEME_STORAGE_KEY);
    if (raw === "studio" || raw === "locker") return raw;
  } catch {
    // ignore
  }
  return "locker";
}

function loadSavedVfxEnabled(): boolean {
  try {
    const raw = window.localStorage.getItem(VFX_ENABLED_STORAGE_KEY);
    if (raw === "0" || raw === "false") return false;
  } catch {
    // ignore storage failures
  }
  return true;
}

function loadSavedPhysicsEnabled(): boolean {
  try {
    const raw = window.localStorage.getItem(PHYSICS_ENABLED_STORAGE_KEY);
    if (raw === "0" || raw === "false") return false;
  } catch {
    // ignore storage failures
  }
  return true;
}

function loadSavedEmoteVolume(): number {
  try {
    const raw = window.localStorage.getItem(EMOTE_VOLUME_STORAGE_KEY);
    if (raw !== null) {
      const n = Number(raw);
      if (Number.isFinite(n) && n >= 0 && n <= 1) return n;
    }
  } catch {
    // ignore storage failures
  }
  return DEFAULT_EMOTE_VOLUME;
}

function isStrictPlayableEmoteRecord(
  id: string,
  name: string,
  cosmeticType?: string
): boolean {
  if (cosmeticType && cosmeticType.toLowerCase() !== "emote") return false;
  const lid = id.toLowerCase();
  if (
    !lid ||
    lid.startsWith("spid_") ||
    lid.startsWith("spray_") ||
    lid.startsWith("emoji_") ||
    lid.startsWith("toy_") ||
    lid.startsWith("sticker_") ||
    lid.startsWith("emoticon_") ||
    lid.endsWith("_npc") ||
    lid.endsWith("_random")
  ) {
    return false;
  }
  const nm = (name || "").trim().toLowerCase();
  if (
    !nm ||
    nm === "tbd" ||
    nm === "null" ||
    nm === "none" ||
    nm === "placeholder" ||
    nm.startsWith("eid_")
  ) {
    return false;
  }
  return true;
}

export function Cosmetic3DModal({
  outfits,
  initialIndex = 0,
  emotes: passedEmotes,
  initialEmote = null,
  shoes: passedShoes,
  initialShoe = null,
  backpacks: passedBackpacks,
  initialBackpack = null,
  pickaxes: passedPickaxes,
  initialPickaxe = null,
  accountId = null,
  onClose,
  onNotify,
}: Cosmetic3DModalProps) {
  const safeInitialIdx = Math.max(
    0,
    Math.min(initialIndex, Math.max(0, outfits.length - 1))
  );
  const [activeIdx, setActiveIdx] = useState(safeInitialIdx);
  const activeOutfit = outfits[activeIdx] ?? outfits[0];

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stageRef = useRef<FortniteCharacterStage | null>(null);
  const exportReqIdRef = useRef(0);
  const emoteReqIdRef = useRef(0);
  const pickaxeReqIdRef = useRef(0);
  const autoPlayedInitialEmoteRef = useRef(false);
  const autoEquippedInitialPickaxeRef = useRef(false);

  const [status, setStatus] = useState<Viewer3DStatus | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);
  const [installing, setInstalling] = useState(false);
  const [installProgress, setInstallProgress] =
    useState<Viewer3DModuleProgressEvent | null>(null);

  const [modelLoading, setModelLoading] = useState(false);
  const [styleSwitching, setStyleSwitching] = useState(false);
  const [modelError, setModelError] = useState<string | null>(null);
  const [variants, setVariants] = useState<ExportedVariantChannel[]>([]);
  const [selectedByChannel, setSelectedByChannel] = useState<
    Record<string, string>
  >({});
  const [lobbyPose, setLobbyPose] = useState<ExportedLobbyPose | null>(null);
  const [hasRenderedOnce, setHasRenderedOnce] = useState(false);

  // Studio Drawer (Tarzlar + Sırtlık + Kazma + Kicks + İfadeler) & Audio / Quality Controls
  const [drawerOpen, setDrawerOpen] = useState(true);
  const [drawerTab, setDrawerTab] = useState<
    "styles" | "backpacks" | "pickaxes" | "shoes" | "emotes"
  >(
    initialEmote
      ? "emotes"
      : initialPickaxe
      ? "pickaxes"
      : initialBackpack
      ? "backpacks"
      : initialShoe
      ? "shoes"
      : "styles"
  );
  const [equippedBackpack, setEquippedBackpack] = useState<Emote3DTarget | null>(
    initialBackpack ?? null
  );
  const [allCatalogBackpacks, setAllCatalogBackpacks] = useState<Emote3DTarget[]>(
    () => cachedAllBackpacksCatalog ?? []
  );
  const [loadingCatalogBackpacks, setLoadingCatalogBackpacks] = useState(
    () => cachedAllBackpacksCatalog === null
  );
  const [loadedLockerBackpacks, setLoadedLockerBackpacks] = useState<Emote3DTarget[]>([]);
  const [backpackScope, setBackpackScope] = useState<"all" | "owned">("all");
  const [backpackSearch, setBackpackSearch] = useState("");
  const [backpackLimit, setBackpackLimit] = useState(120);

  const [equippedPickaxe, setEquippedPickaxe] = useState<Emote3DTarget | null>(
    null
  );
  const [pickaxeLoadingId, setPickaxeLoadingId] = useState<string | null>(null);
  const [pickaxeIsDualWield, setPickaxeIsDualWield] = useState(false);
  const [allCatalogPickaxes, setAllCatalogPickaxes] = useState<Emote3DTarget[]>(
    () => cachedAllPickaxesCatalog ?? []
  );
  const [loadingCatalogPickaxes, setLoadingCatalogPickaxes] = useState(
    () => cachedAllPickaxesCatalog === null
  );
  const [loadedLockerPickaxes, setLoadedLockerPickaxes] = useState<Emote3DTarget[]>([]);
  const [pickaxeScope, setPickaxeScope] = useState<"all" | "owned">("all");
  const [pickaxeSearch, setPickaxeSearch] = useState("");
  const [pickaxeLimit, setPickaxeLimit] = useState(120);

  const [kicksSupported, setKicksSupported] = useState<boolean>(true);
  const [equippedShoe, setEquippedShoe] = useState<Emote3DTarget | null>(
    initialShoe ?? null
  );
  const [allCatalogShoes, setAllCatalogShoes] = useState<Emote3DTarget[]>(
    () => cachedAllShoesCatalog ?? []
  );
  const [loadingCatalogShoes, setLoadingCatalogShoes] = useState(
    () => cachedAllShoesCatalog === null
  );
  const [loadedLockerShoes, setLoadedLockerShoes] = useState<Emote3DTarget[]>(
    []
  );
  const [shoeScope, setShoeScope] = useState<"all" | "owned">("all");
  const [shoeSearch, setShoeSearch] = useState("");
  const [shoeLimit, setShoeLimit] = useState(120);
  const [qualityMode, setQualityMode] = useState<ViewerQualityMode>("ultra");
  const [backdropTheme, setBackdropTheme] = useState<ViewerBackdropTheme>(() =>
    loadSavedBackdropTheme()
  );
  const [debugOpen, setDebugOpen] = useState(false);
  const [renderStats, setRenderStats] = useState<ViewerRenderStats | null>(null);
  const [vfxEnabled, setVfxEnabled] = useState<boolean>(() =>
    loadSavedVfxEnabled()
  );
  const [physicsEnabled, setPhysicsEnabled] = useState<boolean>(() =>
    loadSavedPhysicsEnabled()
  );
  const [emoteVolume, setEmoteVolume] = useState<number>(() =>
    loadSavedEmoteVolume()
  );
  const [muted, setMuted] = useState(false);

  // Emotes State: Full Fortnite catalog + optional owned Locker subset
  const [allCatalogEmotes, setAllCatalogEmotes] = useState<Emote3DTarget[]>(
    () => cachedAllEmotesCatalog ?? []
  );
  const [loadingCatalogEmotes, setLoadingCatalogEmotes] = useState(
    () => cachedAllEmotesCatalog === null
  );
  const [loadedLockerEmotes, setLoadedLockerEmotes] = useState<Emote3DTarget[]>(
    []
  );
  const [emoteScope, setEmoteScope] = useState<"all" | "owned">("all");
  const [emoteSearch, setEmoteSearch] = useState("");
  const [emoteLimit, setEmoteLimit] = useState(120);
  const [activeEmote, setActiveEmote] = useState<Emote3DTarget | null>(null);
  const [emoteLoadingId, setEmoteLoadingId] = useState<string | null>(null);

  // Fetch full real Fortnite emotes catalog once per session
  useEffect(() => {
    if (cachedAllEmotesCatalog !== null) return;
    let cancelled = false;
    setLoadingCatalogEmotes(true);
    api
      .getAllFortniteEmotes()
      .then((rows) => {
        if (cancelled) return;
        const mapped: Emote3DTarget[] = rows.map((r) => ({
          id: r.id,
          name: r.name,
          rarityColor: r.rarity_color,
          iconUrl: r.icon_url,
        }));
        cachedAllEmotesCatalog = mapped;
        setAllCatalogEmotes(mapped);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoadingCatalogEmotes(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const catalogEmoteIdSet = useMemo(() => {
    const s = new Set<string>();
    for (const e of allCatalogEmotes) s.add(e.id.toLowerCase());
    return s;
  }, [allCatalogEmotes]);

  // Strictly real owned emotes (zero sprays, emoticons, toys, or empty placeholders)
  const ownedEmotes = useMemo(() => {
    const raw =
      passedEmotes && passedEmotes.length > 0
        ? passedEmotes
        : loadedLockerEmotes;
    return raw.filter((e) => {
      if (!isStrictPlayableEmoteRecord(e.id, e.name)) return false;
      if (catalogEmoteIdSet.size > 0) {
        return catalogEmoteIdSet.has(e.id.toLowerCase());
      }
      return true;
    });
  }, [passedEmotes, loadedLockerEmotes, catalogEmoteIdSet]);

  // Active pool: ALL Fortnite emotes by default, or user's owned Locker emotes
  const activeEmotePool = useMemo(() => {
    const base =
      emoteScope === "owned" && ownedEmotes.length > 0
        ? ownedEmotes
        : allCatalogEmotes.length > 0
        ? allCatalogEmotes
        : ownedEmotes;
    if (!initialEmote) return base;
    const exists = base.some(
      (e) => e.id.toLowerCase() === initialEmote.id.toLowerCase()
    );
    return exists ? base : [initialEmote, ...base];
  }, [emoteScope, ownedEmotes, allCatalogEmotes, initialEmote]);

  // Reset visible slice when search or scope changes
  useEffect(() => {
    setEmoteLimit(120);
  }, [emoteSearch, emoteScope]);

  const matchingEmotes = useMemo(() => {
    const q = emoteSearch.trim().toLocaleLowerCase("tr");
    if (!q) return activeEmotePool;
    return activeEmotePool.filter(
      (e) =>
        e.name.toLocaleLowerCase("tr").includes(q) ||
        e.id.toLowerCase().includes(q)
    );
  }, [activeEmotePool, emoteSearch]);

  const visibleEmotes = useMemo(
    () => matchingEmotes.slice(0, emoteLimit),
    [matchingEmotes, emoteLimit]
  );

  // Fetch full real Fortnite Kicks (Shoes) catalog once per session
  useEffect(() => {
    if (cachedAllShoesCatalog !== null) return;
    let cancelled = false;
    setLoadingCatalogShoes(true);
    api
      .getAllFortniteShoes()
      .then((rows) => {
        if (cancelled) return;
        const mapped: Emote3DTarget[] = rows.map((r) => ({
          id: r.id,
          name: r.name,
          rarityColor: r.rarity_color,
          iconUrl: r.icon_url,
        }));
        cachedAllShoesCatalog = mapped;
        setAllCatalogShoes(mapped);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoadingCatalogShoes(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const ownedShoes = useMemo(() => {
    const raw =
      passedShoes && passedShoes.length > 0 ? passedShoes : loadedLockerShoes;
    return raw.filter((s) => Boolean(s.id && s.name));
  }, [passedShoes, loadedLockerShoes]);

  const activeShoePool = useMemo(() => {
    const base =
      shoeScope === "owned" && ownedShoes.length > 0
        ? ownedShoes
        : allCatalogShoes.length > 0
        ? allCatalogShoes
        : ownedShoes;
    if (!initialShoe) return base;
    const exists = base.some(
      (s) => s.id.toLowerCase() === initialShoe.id.toLowerCase()
    );
    return exists ? base : [initialShoe, ...base];
  }, [shoeScope, ownedShoes, allCatalogShoes, initialShoe]);

  useEffect(() => {
    setShoeLimit(120);
  }, [shoeSearch, shoeScope]);

  const matchingShoes = useMemo(() => {
    const q = shoeSearch.trim().toLocaleLowerCase("tr");
    if (!q) return activeShoePool;
    return activeShoePool.filter(
      (s) =>
        s.name.toLocaleLowerCase("tr").includes(q) ||
        s.id.toLowerCase().includes(q)
    );
  }, [activeShoePool, shoeSearch]);

  const visibleShoes = useMemo(
    () => matchingShoes.slice(0, shoeLimit),
    [matchingShoes, shoeLimit]
  );

  // Fetch full real Fortnite Back Blings catalog once per session
  useEffect(() => {
    if (cachedAllBackpacksCatalog !== null) return;
    let cancelled = false;
    setLoadingCatalogBackpacks(true);
    api
      .getAllFortniteBackpacks()
      .then((rows) => {
        if (cancelled) return;
        const mapped: Emote3DTarget[] = rows.map((r) => ({
          id: r.id,
          name: r.name,
          rarityColor: r.rarity_color,
          iconUrl: r.icon_url,
        }));
        cachedAllBackpacksCatalog = mapped;
        setAllCatalogBackpacks(mapped);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoadingCatalogBackpacks(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const ownedBackpacks = useMemo(() => {
    const raw =
      passedBackpacks && passedBackpacks.length > 0
        ? passedBackpacks
        : loadedLockerBackpacks;
    return raw.filter((b) => Boolean(b.id && b.name));
  }, [passedBackpacks, loadedLockerBackpacks]);

  const activeBackpackPool = useMemo(() => {
    const base =
      backpackScope === "owned" && ownedBackpacks.length > 0
        ? ownedBackpacks
        : allCatalogBackpacks.length > 0
        ? allCatalogBackpacks
        : ownedBackpacks;
    if (!initialBackpack) return base;
    const exists = base.some(
      (b) => b.id.toLowerCase() === initialBackpack.id.toLowerCase()
    );
    return exists ? base : [initialBackpack, ...base];
  }, [backpackScope, ownedBackpacks, allCatalogBackpacks, initialBackpack]);

  useEffect(() => {
    setBackpackLimit(120);
  }, [backpackSearch, backpackScope]);

  const matchingBackpacks = useMemo(() => {
    const q = backpackSearch.trim().toLocaleLowerCase("tr");
    if (!q) return activeBackpackPool;
    return activeBackpackPool.filter(
      (b) =>
        b.name.toLocaleLowerCase("tr").includes(q) ||
        b.id.toLowerCase().includes(q)
    );
  }, [activeBackpackPool, backpackSearch]);

  const visibleBackpacks = useMemo(
    () => matchingBackpacks.slice(0, backpackLimit),
    [matchingBackpacks, backpackLimit]
  );

  // Fetch full real Fortnite Pickaxes catalog once per session
  useEffect(() => {
    if (cachedAllPickaxesCatalog !== null) return;
    let cancelled = false;
    setLoadingCatalogPickaxes(true);
    api
      .getAllFortnitePickaxes()
      .then((rows) => {
        if (cancelled) return;
        const mapped: Emote3DTarget[] = rows.map((r) => ({
          id: r.id,
          name: r.name,
          rarityColor: r.rarity_color,
          iconUrl: r.icon_url,
        }));
        cachedAllPickaxesCatalog = mapped;
        setAllCatalogPickaxes(mapped);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoadingCatalogPickaxes(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const ownedPickaxes = useMemo(() => {
    const raw =
      passedPickaxes && passedPickaxes.length > 0
        ? passedPickaxes
        : loadedLockerPickaxes;
    return raw.filter((p) => Boolean(p.id && p.name));
  }, [passedPickaxes, loadedLockerPickaxes]);

  const activePickaxePool = useMemo(() => {
    const base =
      pickaxeScope === "owned" && ownedPickaxes.length > 0
        ? ownedPickaxes
        : allCatalogPickaxes.length > 0
        ? allCatalogPickaxes
        : ownedPickaxes;
    if (!initialPickaxe) return base;
    const exists = base.some(
      (p) => p.id.toLowerCase() === initialPickaxe.id.toLowerCase()
    );
    return exists ? base : [initialPickaxe, ...base];
  }, [pickaxeScope, ownedPickaxes, allCatalogPickaxes, initialPickaxe]);

  useEffect(() => {
    setPickaxeLimit(120);
  }, [pickaxeSearch, pickaxeScope]);

  const matchingPickaxes = useMemo(() => {
    const q = pickaxeSearch.trim().toLocaleLowerCase("tr");
    if (!q) return activePickaxePool;
    return activePickaxePool.filter(
      (p) =>
        p.name.toLocaleLowerCase("tr").includes(q) ||
        p.id.toLowerCase().includes(q)
    );
  }, [activePickaxePool, pickaxeSearch]);

  const visiblePickaxes = useMemo(
    () => matchingPickaxes.slice(0, pickaxeLimit),
    [matchingPickaxes, pickaxeLimit]
  );

  // Lazily fetch user's owned Locker emotes, shoes, backpacks & pickaxes if opened from Shop without props
  useEffect(() => {
    const needEmotes = !(passedEmotes && passedEmotes.length > 0);
    const needShoes = !(passedShoes && passedShoes.length > 0);
    const needBackpacks = !(passedBackpacks && passedBackpacks.length > 0);
    const needPickaxes = !(passedPickaxes && passedPickaxes.length > 0);
    if (!needEmotes && !needShoes && !needBackpacks && !needPickaxes) return;
    if (!accountId) return;
    let cancelled = false;
    api
      .getFortniteLocker(accountId)
      .then((overview) => {
        if (cancelled) return;
        if (needEmotes) {
          const emotesList: Emote3DTarget[] = overview.items
            .filter(
              (it) =>
                it.category === "emote" &&
                isStrictPlayableEmoteRecord(it.id, it.name, it.cosmetic_type)
            )
            .map((it) => ({
              id: it.id,
              name: it.name,
              rarityColor: it.rarity_color,
              iconUrl: it.icon_url,
            }));
          setLoadedLockerEmotes(emotesList);
        }
        if (needShoes) {
          const shoesList: Emote3DTarget[] = overview.items
            .filter((it) => it.category === "shoes")
            .map((it) => ({
              id: it.id,
              name: it.name,
              rarityColor: it.rarity_color,
              iconUrl: it.icon_url,
            }));
          setLoadedLockerShoes(shoesList);
        }
        if (needBackpacks) {
          const bpList: Emote3DTarget[] = overview.items
            .filter((it) => it.category === "backpack")
            .map((it) => ({
              id: it.id,
              name: it.name,
              rarityColor: it.rarity_color,
              iconUrl: it.icon_url,
            }));
          setLoadedLockerBackpacks(bpList);
        }
        if (needPickaxes) {
          const pxList: Emote3DTarget[] = overview.items
            .filter((it) => it.category === "pickaxe")
            .map((it) => ({
              id: it.id,
              name: it.name,
              rarityColor: it.rarity_color,
              iconUrl: it.icon_url,
            }));
          setLoadedLockerPickaxes(pxList);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [passedEmotes, passedShoes, passedBackpacks, passedPickaxes, accountId]);

  // Keyboard ESC (close) & Space (swing equipped pickaxe) handler
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.code === "Space" && equippedPickaxe) {
        const tgt = e.target as HTMLElement | null;
        if (
          tgt &&
          (tgt.tagName === "INPUT" ||
            tgt.tagName === "TEXTAREA" ||
            tgt.isContentEditable)
        ) {
          return;
        }
        e.preventDefault();
        setActiveEmote(null);
        stageRef.current?.swingPickaxe();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, equippedPickaxe]);

  // Listen for 3D module download/extract progress events
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    listen<Viewer3DModuleProgressEvent>("viewer3d-module-progress", (ev) => {
      setInstallProgress(ev.payload);
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      if (unlisten) unlisten();
    };
  }, []);

  // Boot / attach to sidecar on mount, auto-updating Nexus3DModule seamlessly whenever a newer
  // version is published in viewer3d.json on Hugging Face.
  const mountedRef = useRef(true);
  const autoUpdateTriedRef = useRef(false);
  const bootSidecar = useCallback(async () => {
    setBootError(null);
    try {
      const st = await api.ensureViewer3DStarted(activeOutfit?.id ?? null);
      if (!mountedRef.current) {
        void api.setViewer3DModalActive(false).catch(() => {});
        return;
      }
      setStatus(st);

      // Seamless automatic update when a newer Nexus3DModule is available on Hugging Face
      if (
        st.installed &&
        st.fortnite_paks_found &&
        st.update_available &&
        !autoUpdateTriedRef.current
      ) {
        autoUpdateTriedRef.current = true;
        setInstalling(true);
        setInstallProgress({
          phase: "checking",
          downloaded_bytes: 0,
          total_bytes: st.remote_size_bytes ?? 0,
          speed_bps: 0,
          percent: 0,
          message: `3D Modülü güncelleniyor (${st.installed_version ? `v${st.installed_version} → ` : ""}v${st.remote_version ?? "yeni"})...`,
        });
        try {
          await api.installViewer3DModule();
          if (!mountedRef.current) return;
          onNotify?.(
            "success",
            `3D Modülü v${st.remote_version ?? ""} güncellendi`,
            "Yeni grafik ve skin düzeltmeleri aktif."
          );
          const fresh = await api.ensureViewer3DStarted(activeOutfit?.id ?? null);
          if (mountedRef.current) setStatus(fresh);
        } catch (upErr) {
          if (mountedRef.current) {
            setBootError(errorMessage(upErr));
          }
        } finally {
          if (mountedRef.current) setInstalling(false);
        }
      }
    } catch (err) {
      if (mountedRef.current) {
        setBootError(errorMessage(err));
      }
    }
  }, [onNotify]);

  useEffect(() => {
    mountedRef.current = true;
    void bootSidecar();
    return () => {
      mountedRef.current = false;
      void api.setViewer3DModalActive(false).catch(() => {});
    };
  }, [bootSidecar]);

  // Poll sidecar health until ready
  useEffect(() => {
    if (
      !status ||
      !status.installed ||
      status.update_available ||
      !status.fortnite_paks_found
    )
      return;
    if (status.ready || status.phase === "error") return;

    let cancelled = false;
    const timer = window.setInterval(async () => {
      try {
        const next = await api.getViewer3DStatus();
        if (!cancelled) setStatus(next);
      } catch {
        // ignore transient poll hiccup
      }
    }, 80);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [status]);

  const isEngineReady = Boolean(
    status?.installed &&
      !status?.update_available &&
      status?.fortnite_paks_found &&
      status?.ready &&
      status?.base_url
  );

  const shouldMountCanvas = Boolean(
    status?.installed &&
      !status?.update_available &&
      status?.fortnite_paks_found &&
      status?.phase !== "error"
  );

  // Initialize Three.js stage early in parallel with sidecar startup
  useEffect(() => {
    if (!shouldMountCanvas || !canvasRef.current) return;
    const stage = new FortniteCharacterStage(
      canvasRef.current,
      activeOutfit?.rarityColor,
      backdropTheme
    );
    stage.setQualityMode(qualityMode);
    stage.setVfxEnabled(vfxEnabled);
    stage.setPhysicsEnabled(physicsEnabled);
    stage.setAudioVolume(emoteVolume);
    stage.setAudioMuted(muted);
    stageRef.current = stage;
    return () => {
      stage.dispose();
      stageRef.current = null;
    };
    // Intentionally initialize once per stage lifecycle
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shouldMountCanvas]);

  // Sync backdrop color & theme when switching bundle outfits or theme
  useEffect(() => {
    stageRef.current?.setBackdropColor(activeOutfit?.rarityColor);
  }, [activeOutfit?.rarityColor]);

  useEffect(() => {
    stageRef.current?.setBackdropTheme(backdropTheme);
    try {
      window.localStorage.setItem(BACKDROP_THEME_STORAGE_KEY, backdropTheme);
    } catch {
      // ignore
    }
  }, [backdropTheme]);

  // Poll live GPU/physics stats only while Debug HUD is open
  useEffect(() => {
    if (!debugOpen || !isEngineReady || !hasRenderedOnce) {
      setRenderStats(null);
      return;
    }
    const update = () => {
      if (stageRef.current) setRenderStats(stageRef.current.getRenderStats());
    };
    update();
    const timer = window.setInterval(update, 450);
    return () => window.clearInterval(timer);
  }, [debugOpen, isEngineReady, hasRenderedOnce]);

  // Sync quality mode, VFX toggle & audio mute live
  useEffect(() => {
    stageRef.current?.setQualityMode(qualityMode);
  }, [qualityMode]);

  useEffect(() => {
    stageRef.current?.setVfxEnabled(vfxEnabled);
    try {
      window.localStorage.setItem(
        VFX_ENABLED_STORAGE_KEY,
        vfxEnabled ? "1" : "0"
      );
    } catch {
      // ignore
    }
  }, [vfxEnabled]);

  useEffect(() => {
    stageRef.current?.setPhysicsEnabled(physicsEnabled);
    try {
      window.localStorage.setItem(
        PHYSICS_ENABLED_STORAGE_KEY,
        physicsEnabled ? "1" : "0"
      );
    } catch {
      // ignore
    }
  }, [physicsEnabled]);

  useEffect(() => {
    stageRef.current?.setAudioVolume(emoteVolume);
    try {
      window.localStorage.setItem(
        EMOTE_VOLUME_STORAGE_KEY,
        String(Math.round(emoteVolume * 100) / 100)
      );
    } catch {
      // ignore
    }
  }, [emoteVolume]);

  useEffect(() => {
    stageRef.current?.setAudioMuted(muted);
  }, [muted]);

  // Stop emote helper
  const handleStopEmote = useCallback(() => {
    emoteReqIdRef.current++;
    setEmoteLoadingId(null);
    setActiveEmote(null);
    stageRef.current?.stopEmote(true);
  }, []);

  // Trigger an emote (animation + synchronized WebAudio + props)
  const handlePlayEmote = useCallback(
    async (emote: Emote3DTarget) => {
      if (!status?.base_url || !stageRef.current) return;
      // Clicking the currently playing emote toggles back to Lobby Pose
      if (activeEmote && activeEmote.id.toLowerCase() === emote.id.toLowerCase()) {
        handleStopEmote();
        return;
      }

      const reqId = ++emoteReqIdRef.current;
      setEmoteLoadingId(emote.id);
      try {
        const url = `${status.base_url.replace(/\/+$/, "")}/export-cosmetic?id=${encodeURIComponent(
          emote.id
        )}&type=emote`;
        let data = cachedEmotePayloads.get(url);
        if (data) {
          // Promote to MRU
          cachedEmotePayloads.delete(url);
          cachedEmotePayloads.set(url, data);
        } else {
          const res = await fetch(url);
          const fetched = (await res.json()) as ExportedEmotePayload;
          if (reqId !== emoteReqIdRef.current) return;

          if (!res.ok || fetched.error) {
            throw new Error(
              fetched.error || `İfade çıkarılamadı (HTTP ${res.status}).`
            );
          }
          if (cachedEmotePayloads.size >= MAX_CACHED_EMOTE_PAYLOADS) {
            const oldestKey = cachedEmotePayloads.keys().next().value;
            if (oldestKey) cachedEmotePayloads.delete(oldestKey);
          }
          cachedEmotePayloads.set(url, fetched);
          data = fetched;
        }

        await stageRef.current.playEmote(data, status.base_url, () => {
          setActiveEmote((cur) =>
            cur && cur.id.toLowerCase() === emote.id.toLowerCase() ? null : cur
          );
        });
        if (reqId !== emoteReqIdRef.current) return;
        setActiveEmote(emote);
      } catch (err) {
        if (reqId !== emoteReqIdRef.current) return;
        onNotify?.("error", "İfade oynatılamadı", errorMessage(err));
      } finally {
        if (reqId === emoteReqIdRef.current) {
          setEmoteLoadingId(null);
        }
      }
    },
    [status?.base_url, activeEmote, handleStopEmote, onNotify]
  );

  // Export & load outfit (initial, edit style switch, Back Bling, or Kicks equip/unequip)
  const loadOutfitIntoStage = useCallback(
    async (
      outfit: Outfit3DTarget,
      baseUrl: string,
      variantPairs: string[] | null,
      shoeId: string | null = null,
      preserveStageCamera?: boolean,
      backpackId: string | null = null
    ) => {
      const reqId = ++exportReqIdRef.current;
      const isStyleChange = preserveStageCamera ?? variantPairs !== null;
      if (isStyleChange) {
        setStyleSwitching(true);
      } else {
        setModelLoading(true);
        setModelError(null);
      }

      try {
        const varQ =
          variantPairs && variantPairs.length > 0
            ? `&variants=${encodeURIComponent(variantPairs.join(","))}`
            : "";
        const shoeQ = shoeId ? `&shoes=${encodeURIComponent(shoeId)}` : "";
        const bpQ = backpackId
          ? `&backpack=${encodeURIComponent(backpackId)}`
          : "";
        const url = `${baseUrl.replace(/\/+$/, "")}/export-cosmetic?id=${encodeURIComponent(
          outfit.id
        )}&type=outfit${varQ}${shoeQ}${bpQ}`;
        let data = cachedOutfitPayloads.get(url);
        if (!data) {
          const res = await fetch(url);
          const fetched = (await res.json()) as ExportedCosmeticPayload;
          if (reqId !== exportReqIdRef.current) return;

          if (!res.ok || fetched.error) {
            throw new Error(
              fetched.error || `Karakter çıkarılamadı (HTTP ${res.status}).`
            );
          }
          if (!fetched.parts || fetched.parts.length === 0) {
            throw new Error(
              "Bu karakterin 3D modeli şu an şifreli veya oyun dosyalarında bulunamadı."
            );
          }
          if (cachedOutfitPayloads.size >= MAX_CACHED_OUTFIT_PAYLOADS) {
            const oldestKey = cachedOutfitPayloads.keys().next().value;
            if (oldestKey) cachedOutfitPayloads.delete(oldestKey);
          }
          cachedOutfitPayloads.set(url, fetched);
          data = fetched;
        } else {
          // Promote to MRU
          cachedOutfitPayloads.delete(url);
          cachedOutfitPayloads.set(url, data);
          if (reqId !== exportReqIdRef.current) return;
        }

        const stage = stageRef.current;
        if (!stage) return;

        await stage.loadOutfit(data, baseUrl, isStyleChange);
        if (reqId !== exportReqIdRef.current) return;

        setLobbyPose(data.lobbyPose ?? null);
        setKicksSupported(data.kicksSupport?.supported !== false);
        setHasRenderedOnce(true);

        if (!isStyleChange) {
          const chs = Array.isArray(data.variants) ? data.variants : [];
          setVariants(chs);
          const defaults: Record<string, string> = {};
          for (const ch of chs) {
            if (ch.isPreset) continue;
            const defOpt =
              ch.options.find((o) => o.isDefault) ?? ch.options[0];
            if (defOpt) defaults[ch.channelTag] = defOpt.tag;
          }
          setSelectedByChannel(defaults);
          if (initialEmote) {
            setDrawerTab("emotes");
            setDrawerOpen(true);
          } else if (initialPickaxe) {
            setDrawerTab("pickaxes");
            setDrawerOpen(true);
          } else if (initialBackpack) {
            setDrawerTab("backpacks");
            setDrawerOpen(true);
          } else if (initialShoe) {
            setDrawerTab("shoes");
            setDrawerOpen(true);
          } else if (chs.length > 0) {
            setDrawerTab("styles");
            setDrawerOpen(true);
          } else {
            setDrawerTab("emotes");
          }
        }
      } catch (err) {
        if (reqId !== exportReqIdRef.current) return;
        const msg = errorMessage(err);
        if (isStyleChange) {
          onNotify?.("error", "Tarz / Sırtlık / Kicks uygulanamadı", msg);
        } else {
          setModelError(msg);
        }
      } finally {
        if (reqId === exportReqIdRef.current) {
          setModelLoading(false);
          setStyleSwitching(false);
        }
      }
    },
    [initialEmote, initialPickaxe, initialBackpack, initialShoe, onNotify]
  );

  // Trigger outfit load when engine becomes ready or user switches bundle outfit
  useEffect(() => {
    if (!isEngineReady || !status?.base_url || !activeOutfit) return;
    setVariants([]);
    setSelectedByChannel({});
    setLobbyPose(null);
    setEquippedShoe(initialShoe ?? null);
    setEquippedBackpack(initialBackpack ?? null);
    void loadOutfitIntoStage(
      activeOutfit,
      status.base_url,
      null,
      initialShoe?.id ?? null,
      false,
      initialBackpack?.id ?? null
    );
  }, [
    isEngineReady,
    status?.base_url,
    activeOutfit,
    initialShoe,
    initialBackpack,
    loadOutfitIntoStage,
  ]);

  const handleEquipPickaxe = useCallback(
    async (pickaxe: Emote3DTarget | null) => {
      const stage = stageRef.current;
      if (!stage || !status?.base_url) return;
      if (!pickaxe) {
        pickaxeReqIdRef.current++;
        setPickaxeLoadingId(null);
        setEquippedPickaxe(null);
        setPickaxeIsDualWield(false);
        stage.clearPickaxe();
        return;
      }
      const isSame =
        equippedPickaxe &&
        equippedPickaxe.id.toLowerCase() === pickaxe.id.toLowerCase();
      if (isSame) {
        pickaxeReqIdRef.current++;
        setPickaxeLoadingId(null);
        setEquippedPickaxe(null);
        setPickaxeIsDualWield(false);
        stage.clearPickaxe();
        return;
      }

      const reqId = ++pickaxeReqIdRef.current;
      setPickaxeLoadingId(pickaxe.id);
      try {
        const url = `${status.base_url.replace(
          /\/+$/,
          ""
        )}/export-cosmetic?id=${encodeURIComponent(pickaxe.id)}&type=pickaxe`;
        let payload = cachedPickaxePayloads.get(url);
        if (!payload) {
          const res = await fetch(url);
          const fetched = (await res.json()) as ExportedPickaxePayload;
          if (reqId !== pickaxeReqIdRef.current) return;
          if (!res.ok || fetched.error || !fetched.primaryUrl) {
            throw new Error(
              fetched.error || `Kazma yüklenemedi (HTTP ${res.status}).`
            );
          }
          if (cachedPickaxePayloads.size >= MAX_CACHED_PICKAXE_PAYLOADS) {
            const oldest = cachedPickaxePayloads.keys().next().value;
            if (oldest) cachedPickaxePayloads.delete(oldest);
          }
          cachedPickaxePayloads.set(url, fetched);
          payload = fetched;
        }
        await stage.equipPickaxe(payload, status.base_url, {
          playEquipSound: true,
        });
        if (reqId !== pickaxeReqIdRef.current) return;
        setActiveEmote(null);
        setEquippedPickaxe(pickaxe);
        setPickaxeIsDualWield(Boolean(payload.isDualWield));
      } catch (err) {
        if (reqId !== pickaxeReqIdRef.current) return;
        onNotify?.("error", "Kazma takılamadı", errorMessage(err));
      } finally {
        if (reqId === pickaxeReqIdRef.current) {
          setPickaxeLoadingId(null);
        }
      }
    },
    [status?.base_url, equippedPickaxe, onNotify]
  );

  const handleSwingPickaxe = useCallback(() => {
    if (!equippedPickaxe) return;
    setActiveEmote(null);
    stageRef.current?.swingPickaxe();
  }, [equippedPickaxe]);

  // Auto-equip initialPickaxe once the character is on stage
  useEffect(() => {
    if (
      !initialPickaxe ||
      autoEquippedInitialPickaxeRef.current ||
      !hasRenderedOnce ||
      !isEngineReady
    ) {
      return;
    }
    autoEquippedInitialPickaxeRef.current = true;
    void handleEquipPickaxe(initialPickaxe);
  }, [initialPickaxe, hasRenderedOnce, isEngineReady, handleEquipPickaxe]);

  // Auto-play initialEmote once the character is on stage
  useEffect(() => {
    if (
      !initialEmote ||
      autoPlayedInitialEmoteRef.current ||
      !hasRenderedOnce ||
      !isEngineReady
    ) {
      return;
    }
    autoPlayedInitialEmoteRef.current = true;
    void handlePlayEmote(initialEmote);
  }, [initialEmote, hasRenderedOnce, isEngineReady, handlePlayEmote]);

  // Resize canvas cleanly when drawer toggles
  useEffect(() => {
    const t = window.setTimeout(() => stageRef.current?.resize(), 60);
    return () => window.clearTimeout(t);
  }, [drawerOpen, drawerTab]);

  const handleSelectVariant = (channelTag: string, optionTag: string) => {
    if (!status?.base_url || !activeOutfit) return;
    if (selectedByChannel[channelTag] === optionTag) return;
    const chObj = variants.find((c) => c.channelTag === channelTag);
    const optObj = chObj?.options.find((o) => o.tag === optionTag);
    const nextSel: Record<string, string> = {
      ...selectedByChannel,
      [channelTag]: optionTag,
    };
    // Preset channels (e.g. Wrixel "Hero" presets: Lynx, Aura, Drift, Ghoul Trooper, Peely)
    // apply all underlying Base + Upper + Lower + Accessory channels simultaneously!
    if (optObj?.presetEntries && optObj.presetEntries.length > 0) {
      for (const pe of optObj.presetEntries) {
        if (pe.channelTag && pe.optionTag) {
          nextSel[pe.channelTag] = pe.optionTag;
        }
      }
    } else if (!chObj?.isPreset) {
      // Clear preset highlight when user customizes an individual channel manually
      for (const vc of variants) {
        if (vc.isPreset) delete nextSel[vc.channelTag];
      }
    }
    setSelectedByChannel(nextSel);
    const pairs = Object.entries(nextSel)
      .filter(([, tag]) => Boolean(tag))
      .map(([cTag, oTag]) => `${cTag}=${oTag}`);
    void loadOutfitIntoStage(
      activeOutfit,
      status.base_url,
      pairs,
      equippedShoe?.id ?? null,
      true,
      equippedBackpack?.id ?? null
    );
  };

  const handleSelectShoe = (shoe: Emote3DTarget | null) => {
    if (!status?.base_url || !activeOutfit) return;
    const isSame =
      shoe &&
      equippedShoe &&
      shoe.id.toLowerCase() === equippedShoe.id.toLowerCase();
    const nextShoe = isSame ? null : shoe;
    setEquippedShoe(nextShoe);
    const pairs = Object.entries(selectedByChannel)
      .filter(([, tag]) => Boolean(tag))
      .map(([cTag, oTag]) => `${cTag}=${oTag}`);
    void loadOutfitIntoStage(
      activeOutfit,
      status.base_url,
      pairs,
      nextShoe?.id ?? null,
      true,
      equippedBackpack?.id ?? null
    );
  };

  const handleSelectBackpack = (bp: Emote3DTarget | null) => {
    if (!status?.base_url || !activeOutfit) return;
    const isSame =
      bp &&
      equippedBackpack &&
      bp.id.toLowerCase() === equippedBackpack.id.toLowerCase();
    const nextBp = isSame ? null : bp;
    setEquippedBackpack(nextBp);
    const pairs = Object.entries(selectedByChannel)
      .filter(([, tag]) => Boolean(tag))
      .map(([cTag, oTag]) => `${cTag}=${oTag}`);
    void loadOutfitIntoStage(
      activeOutfit,
      status.base_url,
      pairs,
      equippedShoe?.id ?? null,
      true,
      nextBp?.id ?? null
    );
  };

  const handleInstallModule = async () => {
    setInstalling(true);
    setBootError(null);
    setInstallProgress({
      phase: "checking",
      downloaded_bytes: 0,
      total_bytes: 0,
      speed_bps: 0,
      percent: 0,
      message: "3D Önizleme Modülü kontrol ediliyor...",
    });
    try {
      await api.installViewer3DModule();
      onNotify?.("success", "3D Modülü kuruldu", "Karakter yükleniyor...");
      await bootSidecar();
    } catch (err) {
      setBootError(errorMessage(err));
    } finally {
      setInstalling(false);
    }
  };

  const hasDrawerContent =
    variants.length > 0 ||
    activeEmotePool.length > 0 ||
    loadingCatalogEmotes ||
    activeShoePool.length > 0 ||
    loadingCatalogShoes ||
    activeBackpackPool.length > 0 ||
    loadingCatalogBackpacks ||
    activePickaxePool.length > 0 ||
    loadingCatalogPickaxes;
  const showRightDrawer = isEngineReady && hasRenderedOnce && drawerOpen && hasDrawerContent;

  return (
    <div
      className="fixed inset-0 z-[70] bg-black/84 flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-[1160px] h-[min(88vh,760px)] rounded-[12px] bg-[#0d0e13] border border-white/[0.09] shadow-2xl overflow-hidden flex flex-col"
      >
        {/* Minimal Obsidian Studio Header */}
        <header className="h-12 px-4 border-b border-white/[0.065] bg-[#101116] flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <span
              className="w-2.5 h-2.5 rounded-full shrink-0"
              style={{
                backgroundColor: activeOutfit?.rarityColor || "#a1a1aa",
              }}
            />
            <h2 className="text-[14px] font-semibold text-[#f4f4f6] truncate">
              {activeOutfit?.name || "3D Önizleme"}
            </h2>
            {lobbyPose && hasRenderedOnce && !activeEmote && (
              <span className="hidden sm:inline-flex items-center px-2 py-0.5 rounded-[5px] bg-white/[0.05] border border-white/[0.065] text-[10.5px] font-medium text-[#9b9ba8] shrink-0">
                {lobbyPose.isCustomOverride ? "Özel Lobi Pozu" : "Lobi Pozu"}
              </span>
            )}
            {styleSwitching && (
              <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-[5px] bg-white/[0.07] text-[11px] text-[#e4e4ea] shrink-0">
                <Loader2 className="w-3 h-3 animate-spin" />
                Tarz uygulanıyor...
              </span>
            )}
            {emoteLoadingId && (
              <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-[5px] bg-white/[0.07] text-[11px] text-[#e4e4ea] shrink-0">
                <Loader2 className="w-3 h-3 animate-spin" />
                İfade hazırlanıyor...
              </span>
            )}
          </div>

          {/* Multi-outfit switcher when opening a Shop Bundle */}
          {outfits.length > 1 && (
            <div className="hidden md:flex items-center gap-1 bg-[#0b0c10] p-0.5 rounded-[7px] border border-white/[0.065] max-w-[300px] overflow-x-auto">
              {outfits.map((o, idx) => (
                <button
                  key={`${o.id}-${idx}`}
                  type="button"
                  onClick={() => setActiveIdx(idx)}
                  className={`px-2.5 h-7 rounded-[5px] text-[11.5px] font-medium whitespace-nowrap transition-colors ${
                    idx === activeIdx
                      ? "bg-[#f4f4f6] text-[#0b0c10]"
                      : "text-[#9b9ba8] hover:text-white"
                  }`}
                >
                  {o.name}
                </button>
              ))}
            </div>
          )}

          {/* Audio + Quality + Camera + Drawer Controls */}
          <div className="flex items-center gap-1 shrink-0">
            {isEngineReady && hasRenderedOnce && (
              <>
                <div className="flex items-center gap-1.5 h-8 px-2 rounded-[6px] bg-white/[0.03] border border-white/[0.07]">
                  <button
                    type="button"
                    onClick={() => {
                      if (muted || emoteVolume <= 0) {
                        if (emoteVolume <= 0) setEmoteVolume(DEFAULT_EMOTE_VOLUME);
                        setMuted(false);
                      } else {
                        setMuted(true);
                      }
                    }}
                    title={muted || emoteVolume <= 0 ? "Sesi Aç" : "Sesi Kapat"}
                    className={`w-5 h-5 rounded flex items-center justify-center transition-colors ${
                      muted || emoteVolume <= 0
                        ? "text-[#f87171]"
                        : "text-[#b8bac6] hover:text-white"
                    }`}
                  >
                    {muted || emoteVolume <= 0 ? (
                      <VolumeX className="w-3.5 h-3.5" />
                    ) : emoteVolume < 0.5 ? (
                      <Volume1 className="w-3.5 h-3.5" />
                    ) : (
                      <Volume2 className="w-3.5 h-3.5" />
                    )}
                  </button>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    step={1}
                    aria-label="İfade sesi düzeyi"
                    value={muted ? 0 : Math.round(emoteVolume * 100)}
                    onChange={(e) => {
                      const pct = Number(e.target.value);
                      const next = Math.max(0, Math.min(1, pct / 100));
                      if (next <= 0) {
                        setMuted(true);
                      } else {
                        setEmoteVolume(next);
                        if (muted) setMuted(false);
                      }
                    }}
                    className="w-[74px] h-1 rounded-full accent-[#f4f4f6] cursor-pointer"
                  />
                  <span className="text-[10.5px] text-[#8d90a0] tabular-nums w-7 text-right select-none">
                    %{muted ? 0 : Math.round(emoteVolume * 100)}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setPhysicsEnabled((p) => !p)}
                  title={
                    physicsEnabled
                      ? "Saç & kıyafet fiziği açık — tek tıkla kapat"
                      : "Saç & kıyafet fiziği kapalı — tek tıkla aç"
                  }
                  className={`h-8 px-2.5 rounded-[6px] text-[11.5px] font-medium inline-flex items-center gap-1.5 border transition-colors ${
                    physicsEnabled
                      ? "bg-white/[0.08] border-white/[0.14] text-[#f4f4f6]"
                      : "bg-white/[0.02] border-white/[0.06] text-[#727485] hover:text-[#c7c9d4]"
                  }`}
                >
                  <Wind
                    className={`w-3.5 h-3.5 ${
                      physicsEnabled ? "text-[#38bdf8]" : "opacity-45"
                    }`}
                  />
                  <span className={physicsEnabled ? "" : "line-through opacity-75"}>
                    Fizik
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => setVfxEnabled((v) => !v)}
                  title={
                    vfxEnabled
                      ? "Parçacık efektleri açık — tek tıkla kapat"
                      : "Parçacık efektleri kapalı — tek tıkla aç"
                  }
                  className={`h-8 px-2.5 rounded-[6px] text-[11.5px] font-medium inline-flex items-center gap-1.5 border transition-colors ${
                    vfxEnabled
                      ? "bg-white/[0.08] border-white/[0.14] text-[#f4f4f6]"
                      : "bg-white/[0.02] border-white/[0.06] text-[#727485] hover:text-[#c7c9d4]"
                  }`}
                >
                  <Flame
                    className={`w-3.5 h-3.5 ${
                      vfxEnabled ? "text-[#fb923c]" : "opacity-45"
                    }`}
                  />
                  <span className={vfxEnabled ? "" : "line-through opacity-75"}>
                    Efekt
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setBackdropTheme((t) => (t === "locker" ? "studio" : "locker"))
                  }
                  title={
                    backdropTheme === "locker"
                      ? "Fortnite Lobi Arka Planı — Koyu Stüdyo moduna geç"
                      : "Koyu Stüdyo Arka Planı — Fortnite Lobi moduna geç"
                  }
                  className={`h-8 px-2.5 rounded-[6px] text-[11.5px] font-medium inline-flex items-center gap-1.5 border transition-colors ${
                    backdropTheme === "locker"
                      ? "bg-[#0ea5e9]/15 border-[#38bdf8]/35 text-[#7dd3fc]"
                      : "bg-white/[0.03] border-white/[0.07] text-[#9b9ba8] hover:text-white"
                  }`}
                >
                  {backdropTheme === "locker" ? (
                    <Sun className="w-3.5 h-3.5" />
                  ) : (
                    <Moon className="w-3.5 h-3.5" />
                  )}
                  <span>{backdropTheme === "locker" ? "Lobi" : "Stüdyo"}</span>
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setQualityMode((q) => (q === "ultra" ? "balanced" : "ultra"))
                  }
                  title={
                    qualityMode === "ultra"
                      ? "Ultra Grafik (UE5 ACES + 4x MSAA + SMAA + 2K Gölge) — Hafif moda geç"
                      : "Hafif Mod — Ultra grafiğe geç"
                  }
                  className={`h-8 px-2.5 rounded-[6px] text-[11.5px] font-medium inline-flex items-center gap-1.5 border transition-colors ${
                    qualityMode === "ultra"
                      ? "bg-white/[0.08] border-white/[0.14] text-[#f4f4f6]"
                      : "bg-white/[0.03] border-white/[0.07] text-[#9b9ba8] hover:text-white"
                  }`}
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  {qualityMode === "ultra" ? "Ultra" : "Hafif"}
                </button>
                <button
                  type="button"
                  onClick={() => setDebugOpen((v) => !v)}
                  title="Grafik & Fizik Teknik Bilgisi"
                  className={`w-8 h-8 rounded-[6px] border flex items-center justify-center transition-colors ${
                    debugOpen
                      ? "bg-[#22c55e]/15 border-[#22c55e]/35 text-[#86efac]"
                      : "border-transparent text-[#9b9ba8] hover:text-white hover:bg-white/[0.06]"
                  }`}
                >
                  <Activity className="w-3.5 h-3.5" />
                </button>
                <div className="w-px h-4 bg-white/[0.08] mx-1" />
                <button
                  type="button"
                  onClick={() => stageRef.current?.zoomStep(0.84)}
                  title="Yakınlaş"
                  className="w-8 h-8 rounded-[6px] text-[#9b9ba8] hover:text-white hover:bg-white/[0.06] flex items-center justify-center transition-colors"
                >
                  <ZoomIn className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() => stageRef.current?.zoomStep(1.18)}
                  title="Uzaklaş"
                  className="w-8 h-8 rounded-[6px] text-[#9b9ba8] hover:text-white hover:bg-white/[0.06] flex items-center justify-center transition-colors"
                >
                  <ZoomOut className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() => stageRef.current?.resetCamera()}
                  title="Kamerayı sıfırla"
                  className="w-8 h-8 rounded-[6px] text-[#9b9ba8] hover:text-white hover:bg-white/[0.06] flex items-center justify-center transition-colors"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                </button>
                {hasDrawerContent && (
                  <button
                    type="button"
                    onClick={() => setDrawerOpen((v) => !v)}
                    className={`h-8 px-2.5 ml-1 rounded-[6px] text-[12px] font-medium inline-flex items-center gap-1.5 border transition-colors ${
                      drawerOpen
                        ? "bg-white/[0.1] border-white/[0.16] text-white"
                        : "bg-white/[0.04] border-white/[0.07] text-[#a1a1b0] hover:text-white"
                    }`}
                  >
                    {drawerTab === "emotes" ? (
                      <Music2 className="w-3.5 h-3.5" />
                    ) : (
                      <Palette className="w-3.5 h-3.5" />
                    )}
                    {variants.length > 0 ? "Tarz & İfade" : "İfadeler"}
                  </button>
                )}
              </>
            )}
            <button
              type="button"
              onClick={onClose}
              title="Kapat (ESC)"
              className="w-8 h-8 ml-1 rounded-[6px] text-[#9b9ba8] hover:text-white hover:bg-white/[0.08] flex items-center justify-center transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </header>

        {/* Main Studio Body */}
        <div className="flex-1 min-h-0 flex">
          {/* 3D Viewport Area */}
          <div className="relative flex-1 min-w-0 h-full overflow-hidden select-none bg-[#090a0f]">
            {shouldMountCanvas && (
              <canvas
                ref={canvasRef}
                onDoubleClick={() => stageRef.current?.resetCamera()}
                className={`w-full h-full block cursor-grab active:cursor-grabbing ${
                  isEngineReady ? "" : "opacity-0 pointer-events-none"
                }`}
              />
            )}

            {/* Optional Technical Debug Info HUD */}
            {debugOpen && renderStats && (
              <div className="pointer-events-none absolute top-3 left-3 z-20 w-[236px] rounded-[10px] bg-[#0c0d13]/88 backdrop-blur-md border border-white/[0.12] p-3 text-[11px] text-[#d4d6e0] shadow-2xl space-y-2 tabular-nums">
                <div className="flex items-center justify-between border-b border-white/[0.07] pb-1.5">
                  <span className="font-semibold text-white tracking-wide">
                    RENDER & FİZİK
                  </span>
                  <span className="text-[#4ade80] font-semibold">
                    {renderStats.fps} FPS · {renderStats.cpuMs}ms
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-x-2 gap-y-1 text-[10.5px]">
                  <span className="text-[#787b8a]">Tone Map</span>
                  <span className="text-right text-white">
                    {renderStats.quality === "ultra" ? "UE5 ACES" : "ACES"}
                  </span>
                  <span className="text-[#787b8a]">Anti-Alias</span>
                  <span className="text-right text-white">
                    {renderStats.quality === "ultra"
                      ? renderStats.smaaActive
                        ? "4× MSAA + SMAA"
                        : "4× MSAA"
                      : "WebGL AA"}
                  </span>
                  <span className="text-[#787b8a]">Çözünürlük</span>
                  <span className="text-right text-white">
                    {renderStats.width}×{renderStats.height} @{renderStats.dpr}x
                  </span>
                  <span className="text-[#787b8a]">Sahne</span>
                  <span className="text-right text-white">
                    {renderStats.drawCalls} draw ·{" "}
                    {(renderStats.triangles / 1000).toFixed(1)}k tri
                  </span>
                  <span className="text-[#787b8a]">XPBD Fizik</span>
                  <span className="text-right text-[#7dd3fc] font-medium">
                    {renderStats.physicsBones} kemik · {renderStats.physicsColliders} çarpışma
                  </span>
                </div>
              </div>
            )}

            {/* Active Emote Pill (bottom-center) */}
            {isEngineReady && hasRenderedOnce && activeEmote && (
              <div className="absolute bottom-4 left-1/2 -translate-x-1/2 z-10 flex items-center gap-2.5 px-3.5 py-1.5 rounded-full bg-[#101116]/90 border border-white/[0.12] shadow-xl">
                <Music2 className="w-3.5 h-3.5 text-[#4ade80] shrink-0" />
                <span className="text-[12px] font-medium text-[#f4f4f6] max-w-[200px] truncate">
                  {activeEmote.name}
                </span>
                <button
                  type="button"
                  onClick={handleStopEmote}
                  className="h-6 px-2.5 rounded-full bg-white/[0.1] hover:bg-white/[0.18] text-[11px] font-medium text-white inline-flex items-center gap-1 transition-colors"
                >
                  <Square className="w-2.5 h-2.5 fill-current" />
                  Lobi Pozu
                </button>
              </div>
            )}

            {/* Equipped Pickaxe Swing Bar (bottom-center) */}
            {isEngineReady &&
              hasRenderedOnce &&
              !activeEmote &&
              equippedPickaxe && (
                <div className="absolute bottom-4 left-1/2 -translate-x-1/2 z-10 flex items-center gap-2 px-3 py-1.5 rounded-full bg-[#101116]/92 border border-white/[0.14] shadow-xl backdrop-blur-md">
                  <Pickaxe className="w-3.5 h-3.5 text-[#38bdf8] shrink-0" />
                  <span className="text-[12px] font-medium text-[#f4f4f6] max-w-[165px] truncate">
                    {equippedPickaxe.name}
                  </span>
                  {pickaxeIsDualWield && (
                    <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-sky-500/20 text-sky-300 border border-sky-400/30">
                      Çift El
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={handleSwingPickaxe}
                    className="h-7 px-3 rounded-full bg-[#38bdf8] hover:bg-[#7dd3fc] active:scale-95 text-[#08111c] text-[11.5px] font-bold inline-flex items-center gap-1.5 transition-all shadow"
                    title="Kazmayı salla (Boşluk tuşu)"
                  >
                    <Pickaxe className="w-3.5 h-3.5" />
                    Salla
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleEquipPickaxe(null)}
                    className="w-6 h-6 rounded-full bg-white/[0.08] hover:bg-white/[0.18] text-[#c4c4d0] hover:text-white inline-flex items-center justify-center transition-colors"
                    title="Kazmayı çıkar"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
              )}

            {/* Quiet bottom-left interaction hint */}
            {isEngineReady &&
              hasRenderedOnce &&
              !modelError &&
              !activeEmote &&
              !equippedPickaxe && (
              <div className="pointer-events-none absolute bottom-3 left-4 text-[11px] text-white/40 tracking-wide">
                Sürükle: 360° Döndür · Tekerlek: Yakınlaş · Sağ Tık: Kaydır · Çift Tık: Sıfırla
              </div>
            )}

            {/* State 1: Missing Fortnite Installation */}
            {status && !status.fortnite_paks_found && (
              <div className="absolute inset-0 flex items-center justify-center p-6">
                <div className="w-full max-w-[400px] rounded-[10px] bg-[#13141b] border border-white/[0.08] p-6 text-center space-y-3">
                  <div className="w-11 h-11 mx-auto rounded-[9px] bg-white/[0.05] border border-white/[0.08] flex items-center justify-center text-[#a1a1b0]">
                    <FolderSearch className="w-5 h-5" />
                  </div>
                  <h3 className="text-[15px] font-semibold text-[#f4f4f6]">
                    Fortnite Kurulumu Bulunamadı
                  </h3>
                  <p className="text-[12.5px] text-[#9b9ba8] leading-relaxed">
                    3D önizleme, karakter modellerini ve ifadeleri doğrudan bilgisayarındaki Fortnite dosyalarından okur. Fortnite başka bir klasördeyse Ayarlar üzerinden konumunu gösterebilirsin.
                  </p>
                </div>
              </div>
            )}

            {/* State 2: Optional 3D Module Not Installed Yet OR Auto-Updating to Newer Build */}
            {status &&
              status.fortnite_paks_found &&
              (!status.installed || status.update_available) && (
              <div className="absolute inset-0 flex items-center justify-center p-6">
                <div className="w-full max-w-[420px] rounded-[10px] bg-[#13141b] border border-white/[0.08] p-6 space-y-4">
                  <div className="flex items-start gap-3.5">
                    <div className="w-10 h-10 rounded-[8px] bg-white/[0.06] border border-white/[0.08] flex items-center justify-center text-[#f4f4f6] shrink-0">
                      <Box className="w-5 h-5" />
                    </div>
                    <div className="min-w-0">
                      <h3 className="text-[15px] font-semibold text-[#f4f4f6]">
                        {status.installed && status.update_available
                          ? `3D Modülü Güncelleniyor (v${status.remote_version ?? "yeni"})`
                          : "3D Önizleme Modülü Gerekli"}
                      </h3>
                      <p className="text-[12.5px] text-[#9b9ba8] mt-1 leading-relaxed">
                        {status.installed && status.update_available
                          ? `Yeni skin ve materyal düzeltmeleri için 3D motoru güncelleniyor (${status.installed_version ? `v${status.installed_version} → ` : ""}v${status.remote_version ?? ""}).`
                          : "Ana kurulumu hafif tutmak için 3D model ve ses çözücü tek seferlik indirilir (~51 MB). Kullanılmadığında arka planda sıfır RAM harcar."}
                      </p>
                    </div>
                  </div>

                  {installing && installProgress && (
                    <div className="space-y-1.5 rounded-[8px] bg-[#0c0d11] border border-white/[0.06] p-3">
                      <div className="flex items-center justify-between text-[11.5px]">
                        <span className="text-[#d4d4dc] truncate">
                          {installProgress.message}
                        </span>
                        <span className="text-[#9b9ba8] tabular-nums shrink-0 ml-2">
                          %{installProgress.percent}
                        </span>
                      </div>
                      <div className="h-1.5 rounded-full bg-white/[0.08] overflow-hidden">
                        <div
                          className="h-full bg-[#f4f4f6] transition-all duration-150"
                          style={{ width: `${installProgress.percent}%` }}
                        />
                      </div>
                      {installProgress.total_bytes > 0 && (
                        <div className="flex items-center justify-between text-[11px] text-[#7c7c8a] tabular-nums">
                          <span>
                            {formatBytes(installProgress.downloaded_bytes)} /{" "}
                            {formatBytes(installProgress.total_bytes)}
                          </span>
                          {installProgress.speed_bps > 0 && (
                            <span>{formatSpeed(installProgress.speed_bps)}</span>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  {bootError && (
                    <div className="rounded-[7px] bg-[#ef4444]/10 border border-[#ef4444]/25 px-3 py-2 text-[12px] text-[#fca5a5]">
                      {bootError}
                    </div>
                  )}

                  <button
                    type="button"
                    disabled={installing}
                    onClick={handleInstallModule}
                    className="w-full h-9 rounded-[7px] bg-[#f4f4f6] hover:bg-white disabled:opacity-60 text-[#0b0c10] text-[12.5px] font-semibold inline-flex items-center justify-center gap-2 transition-colors"
                  >
                    {installing ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" />
                        {status.installed ? "Güncelleniyor..." : "Kuruluyor..."}
                      </>
                    ) : (
                      <>
                        <Download className="w-4 h-4" />
                        {status.installed
                          ? "3D Modülü Güncelle ve Başlat"
                          : "3D Modülü İndir ve Başlat"}
                      </>
                    )}
                  </button>
                </div>
              </div>
            )}

            {/* State 3: Sidecar Booting OR Exporting Character */}
            {((!status && !bootError) ||
              (status?.installed &&
                !status.update_available &&
                status.fortnite_paks_found &&
                !status.ready &&
                status.phase !== "error") ||
              (isEngineReady && modelLoading && !hasRenderedOnce)) && (
              <div className="absolute inset-0 flex items-center justify-center p-6">
                <div className="flex flex-col items-center gap-3 text-center max-w-[340px]">
                  <Loader2 className="w-7 h-7 text-[#f4f4f6] animate-spin" />
                  <div className="text-[13.5px] font-medium text-[#f4f4f6]">
                    {!status
                      ? "3D motoru başlatılıyor..."
                      : !status.ready
                      ? status.message || "Fortnite dosyaları hazırlanıyor..."
                      : `${activeOutfit?.name || "Karakter"} hazırlanıyor...`}
                  </div>
                  {status && !status.ready && (
                    <div className="text-[11.5px] text-[#7c7c8a]">
                      İlk açılış ~8 saniye sürer, sonraki karakterler ve ifadeler anında açılır.
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* State 4: Error */}
            {(bootError ||
              status?.phase === "error" ||
              (isEngineReady && modelError)) && (
              <div className="absolute inset-0 flex items-center justify-center p-6">
                <div className="w-full max-w-[400px] rounded-[10px] bg-[#13141b] border border-white/[0.08] p-5 text-center space-y-3">
                  <AlertCircle className="w-7 h-7 text-[#f87171] mx-auto" />
                  <div className="text-[14px] font-semibold text-[#f4f4f6]">
                    3D Model Yüklenemedi
                  </div>
                  <p className="text-[12px] text-[#9b9ba8] leading-relaxed">
                    {modelError || status?.error || bootError}
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      if (isEngineReady && status?.base_url && activeOutfit) {
                        void loadOutfitIntoStage(
                          activeOutfit,
                          status.base_url,
                          null
                        );
                      } else {
                        void bootSidecar();
                      }
                    }}
                    className="h-8 px-4 rounded-[6px] bg-white/[0.08] hover:bg-white/[0.14] text-[#f4f4f6] text-[12px] font-medium inline-flex items-center gap-1.5 transition-colors"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    Tekrar Dene
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Right Studio Drawer: Edit Styles + Back Blings + Pickaxes + Kicks + Locker Emotes */}
          {showRightDrawer && (
            <aside className="w-[330px] shrink-0 border-l border-white/[0.065] bg-[#101116] flex flex-col min-h-0">
              {/* Drawer Tabs */}
              <div className="p-2 border-b border-white/[0.06] flex items-center gap-1 bg-[#0d0e13]">
                {variants.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setDrawerTab("styles")}
                    title="Tarz"
                    className={`flex-1 h-8 rounded-[6px] text-[11px] font-medium inline-flex items-center justify-center gap-1 transition-colors px-1 ${
                      drawerTab === "styles"
                        ? "bg-[#f4f4f6] text-[#0b0c10]"
                        : "text-[#9b9ba8] hover:text-white hover:bg-white/[0.05]"
                    }`}
                  >
                    <Palette className="w-3.5 h-3.5 shrink-0" />
                    <span className="truncate">Tarz</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setDrawerTab("backpacks")}
                  title="Sırtlık"
                  className={`flex-1 h-8 rounded-[6px] text-[11px] font-medium inline-flex items-center justify-center gap-1 transition-colors px-1 ${
                    drawerTab === "backpacks"
                      ? "bg-[#f4f4f6] text-[#0b0c10]"
                      : "text-[#9b9ba8] hover:text-white hover:bg-white/[0.05]"
                  }`}
                >
                  <Backpack className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">Sırtlık</span>
                  {equippedBackpack && (
                    <span className="w-1.5 h-1.5 rounded-full bg-[#4ade80] shrink-0" />
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => setDrawerTab("pickaxes")}
                  title="Kazma"
                  className={`flex-1 h-8 rounded-[6px] text-[11px] font-medium inline-flex items-center justify-center gap-1 transition-colors px-1 ${
                    drawerTab === "pickaxes"
                      ? "bg-[#f4f4f6] text-[#0b0c10]"
                      : "text-[#9b9ba8] hover:text-white hover:bg-white/[0.05]"
                  }`}
                >
                  <Pickaxe className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">Kazma</span>
                  {equippedPickaxe && (
                    <span className="w-1.5 h-1.5 rounded-full bg-[#38bdf8] shrink-0" />
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => setDrawerTab("shoes")}
                  title="Kicks"
                  className={`flex-1 h-8 rounded-[6px] text-[11px] font-medium inline-flex items-center justify-center gap-1 transition-colors px-1 ${
                    drawerTab === "shoes"
                      ? "bg-[#f4f4f6] text-[#0b0c10]"
                      : "text-[#9b9ba8] hover:text-white hover:bg-white/[0.05]"
                  }`}
                >
                  <Footprints className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">Kicks</span>
                  {equippedShoe && (
                    <span className="w-1.5 h-1.5 rounded-full bg-[#4ade80] shrink-0" />
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => setDrawerTab("emotes")}
                  title="İfade"
                  className={`flex-1 h-8 rounded-[6px] text-[11px] font-medium inline-flex items-center justify-center gap-1 transition-colors px-1 ${
                    drawerTab === "emotes" ||
                    (drawerTab === "styles" && variants.length === 0)
                      ? "bg-[#f4f4f6] text-[#0b0c10]"
                      : "text-[#9b9ba8] hover:text-white hover:bg-white/[0.05]"
                  }`}
                >
                  <Music2 className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">İfade</span>
                </button>
              </div>

              {/* Styles Tab Content */}
              {drawerTab === "styles" && variants.length > 0 ? (
                <div className="flex-1 overflow-y-auto p-3.5 space-y-4">
                  {variants.map((ch) => {
                    const activeTag = selectedByChannel[ch.channelTag];
                    const isColorPalette =
                      ch.options.length >= 6 &&
                      ch.options.every((o) => !o.previewUrl && Boolean(o.swatchColor));
                    const activeOpt = ch.options.find((o) => o.tag === activeTag);
                    return (
                      <div key={ch.channelTag} className="space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11px] font-semibold uppercase tracking-wider text-[#7c7c8a] truncate">
                            {formatVariantLabel(ch.channelName)}
                          </span>
                          {isColorPalette && activeOpt && (
                            <span className="text-[10px] font-medium text-[#a8a8b6] truncate max-w-[125px]">
                              {formatVariantLabel(activeOpt.name)}
                            </span>
                          )}
                        </div>
                        {isColorPalette ? (
                          <div className="grid grid-cols-6 gap-1.5">
                            {ch.options.map((opt) => {
                              const isActive = opt.tag === activeTag;
                              return (
                                <button
                                  key={opt.tag}
                                  type="button"
                                  disabled={styleSwitching}
                                  onClick={() =>
                                    handleSelectVariant(ch.channelTag, opt.tag)
                                  }
                                  title={formatVariantLabel(opt.name)}
                                  className={`group relative h-8 rounded-[7px] border transition-all flex items-center justify-center ${
                                    isActive
                                      ? "border-white ring-1 ring-white/80 scale-[1.04]"
                                      : "border-white/[0.12] hover:border-white/45 hover:scale-[1.03]"
                                  }`}
                                  style={{ backgroundColor: opt.swatchColor || "#3a3b48" }}
                                >
                                  {isActive && (
                                    <span className="w-2 h-2 rounded-full bg-white shadow-[0_0_4px_rgba(0,0,0,0.85)]" />
                                  )}
                                </button>
                              );
                            })}
                          </div>
                        ) : (
                          <div className="grid grid-cols-2 gap-1.5">
                            {ch.options.map((opt) => {
                              const isActive = opt.tag === activeTag;
                              const thumbUrl = status?.base_url
                                ? resolveSidecarUrl(
                                    status.base_url,
                                    opt.previewUrl
                                  )
                                : null;
                              return (
                                <button
                                  key={opt.tag}
                                  type="button"
                                  disabled={styleSwitching}
                                  onClick={() =>
                                    handleSelectVariant(ch.channelTag, opt.tag)
                                  }
                                  title={formatVariantLabel(opt.name)}
                                  className={`group rounded-[8px] border text-left transition-colors overflow-hidden ${
                                    isActive
                                      ? "bg-white/[0.11] border-white/60 text-white"
                                      : "bg-[#15161e] border-white/[0.065] hover:border-white/[0.18] text-[#c4c4d0] hover:text-white"
                                  }`}
                                >
                                  {thumbUrl ? (
                                    <div className="aspect-square w-full bg-[#0d0e13] flex items-center justify-center p-1.5 overflow-hidden">
                                      <img
                                        src={thumbUrl}
                                        alt={opt.name}
                                        loading="lazy"
                                        className="w-full h-full object-contain group-hover:scale-105 transition-transform duration-150"
                                      />
                                    </div>
                                  ) : null}
                                  <div className="px-2 py-1.5 text-[11px] font-medium leading-tight truncate flex items-center gap-1.5">
                                    {!thumbUrl && opt.swatchColor && (
                                      <span
                                        className="w-3 h-3 rounded-full shrink-0 border border-white/25"
                                        style={{ backgroundColor: opt.swatchColor }}
                                      />
                                    )}
                                    <span className="truncate">
                                      {formatVariantLabel(opt.name)}
                                    </span>
                                  </div>
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : drawerTab === "backpacks" ? (
                /* Back Blings (Sırtlıklar) Tab Content */
                <div className="flex-1 min-h-0 flex flex-col">
                  <div className="p-3 pb-2 space-y-2 border-b border-white/[0.05]">
                    {ownedBackpacks.length > 0 && allCatalogBackpacks.length > 0 && (
                      <div className="grid grid-cols-2 gap-1 p-0.5 rounded-[7px] bg-[#0b0c10] border border-white/[0.065]">
                        <button
                          type="button"
                          onClick={() => setBackpackScope("all")}
                          className={`h-7 rounded-[5px] text-[11px] font-medium transition-colors ${
                            backpackScope === "all"
                              ? "bg-white/[0.12] text-white"
                              : "text-[#8d90a0] hover:text-[#d4d4dc]"
                          }`}
                        >
                          Tümü ({allCatalogBackpacks.length})
                        </button>
                        <button
                          type="button"
                          onClick={() => setBackpackScope("owned")}
                          className={`h-7 rounded-[5px] text-[11px] font-medium transition-colors ${
                            backpackScope === "owned"
                              ? "bg-white/[0.12] text-white"
                              : "text-[#8d90a0] hover:text-[#d4d4dc]"
                          }`}
                        >
                          Dolabım ({ownedBackpacks.length})
                        </button>
                      </div>
                    )}
                    <div className="relative">
                      <Search className="w-3.5 h-3.5 text-[#7c7c8a] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input
                        type="text"
                        value={backpackSearch}
                        onChange={(e) => setBackpackSearch(e.target.value)}
                        placeholder={
                          backpackScope === "owned"
                            ? "Dolabındaki sırtlıklarda ara..."
                            : "Oyundaki tüm sırtlıklarda ara..."
                        }
                        className="w-full h-8 pl-8 pr-7 rounded-[6px] bg-[#0b0c10] border border-white/[0.08] text-[12px] text-white placeholder:text-[#666977] focus:outline-none focus:border-white/25"
                      />
                      {backpackSearch && (
                        <button
                          type="button"
                          onClick={() => setBackpackSearch("")}
                          className="absolute right-2 top-1/2 -translate-y-1/2 text-[#7c7c8a] hover:text-white"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                    {equippedBackpack && (
                      <button
                        type="button"
                        disabled={styleSwitching}
                        onClick={() => handleSelectBackpack(null)}
                        className="w-full h-7 rounded-[6px] bg-white/[0.06] hover:bg-white/[0.11] border border-white/[0.08] text-[11.5px] font-medium text-[#e4e4ea] inline-flex items-center justify-center gap-1.5 transition-colors"
                      >
                        <X className="w-3 h-3" />
                        Sırtlığı Çıkar
                      </button>
                    )}
                  </div>

                  <div className="flex-1 overflow-y-auto p-3 space-y-2.5">
                    {loadingCatalogBackpacks && activeBackpackPool.length === 0 ? (
                      <div className="py-10 flex flex-col items-center gap-2 text-[#8a8a98] text-[12px]">
                        <Loader2 className="w-5 h-5 animate-spin" />
                        Tüm Fortnite sırtlıkları yükleniyor...
                      </div>
                    ) : visibleBackpacks.length === 0 ? (
                      <div className="py-10 text-center text-[12px] text-[#7c7c8a]">
                        {backpackSearch.trim()
                          ? "Aramayla eşleşen sırtlık yok."
                          : "Sırtlık bulunamadı."}
                      </div>
                    ) : (
                      <>
                        <div className="grid grid-cols-2 gap-1.5">
                          {visibleBackpacks.map((bp) => {
                            const isWorn =
                              equippedBackpack?.id.toLowerCase() ===
                              bp.id.toLowerCase();
                            return (
                              <button
                                key={bp.id}
                                type="button"
                                disabled={styleSwitching}
                                onClick={() => handleSelectBackpack(bp)}
                                title={bp.name}
                                className={`group relative rounded-[8px] border text-left transition-colors overflow-hidden ${
                                  isWorn
                                    ? "bg-white/[0.12] border-white/60 text-white"
                                    : "bg-[#15161e] border-white/[0.065] hover:border-white/[0.18] text-[#c4c4d0] hover:text-white"
                                }`}
                                style={
                                  !isWorn && bp.rarityColor
                                    ? { borderBottomColor: bp.rarityColor, borderBottomWidth: 2 }
                                    : undefined
                                }
                              >
                                <div className="relative aspect-square w-full bg-[#0d0e13] flex items-center justify-center p-2 overflow-hidden">
                                  {bp.iconUrl ? (
                                    <img
                                      src={toCachedImageUrl(bp.iconUrl)}
                                      alt={bp.name}
                                      loading="lazy"
                                      className="w-full h-full object-contain group-hover:scale-105 transition-transform duration-150"
                                    />
                                  ) : (
                                    <Backpack className="w-6 h-6 text-white/25" />
                                  )}
                                  {isWorn && (
                                    <span className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-[#4ade80]" />
                                  )}
                                </div>
                                <div className="px-2 py-1.5 text-[11px] font-medium leading-tight truncate">
                                  {bp.name}
                                </div>
                              </button>
                            );
                          })}
                        </div>
                        {visibleBackpacks.length < matchingBackpacks.length && (
                          <button
                            type="button"
                            onClick={() => setBackpackLimit((n) => n + 120)}
                            className="w-full h-8 rounded-[7px] bg-white/[0.05] hover:bg-white/[0.1] border border-white/[0.07] text-[11.5px] font-medium text-[#d4d4dc] transition-colors"
                          >
                            Daha Fazla Göster (
                            {(
                              matchingBackpacks.length - visibleBackpacks.length
                            ).toLocaleString("tr-TR")}{" "}
                            kaldı)
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              ) : drawerTab === "pickaxes" ? (
                /* Pickaxes (Kazmalar) Tab Content */
                <div className="flex-1 min-h-0 flex flex-col">
                  <div className="p-3 pb-2 space-y-2 border-b border-white/[0.05]">
                    {ownedPickaxes.length > 0 && allCatalogPickaxes.length > 0 && (
                      <div className="grid grid-cols-2 gap-1 p-0.5 rounded-[7px] bg-[#0b0c10] border border-white/[0.065]">
                        <button
                          type="button"
                          onClick={() => setPickaxeScope("all")}
                          className={`h-7 rounded-[5px] text-[11px] font-medium transition-colors ${
                            pickaxeScope === "all"
                              ? "bg-white/[0.12] text-white"
                              : "text-[#8d90a0] hover:text-[#d4d4dc]"
                          }`}
                        >
                          Tümü ({allCatalogPickaxes.length})
                        </button>
                        <button
                          type="button"
                          onClick={() => setPickaxeScope("owned")}
                          className={`h-7 rounded-[5px] text-[11px] font-medium transition-colors ${
                            pickaxeScope === "owned"
                              ? "bg-white/[0.12] text-white"
                              : "text-[#8d90a0] hover:text-[#d4d4dc]"
                          }`}
                        >
                          Dolabım ({ownedPickaxes.length})
                        </button>
                      </div>
                    )}
                    <div className="relative">
                      <Search className="w-3.5 h-3.5 text-[#7c7c8a] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input
                        type="text"
                        value={pickaxeSearch}
                        onChange={(e) => setPickaxeSearch(e.target.value)}
                        placeholder={
                          pickaxeScope === "owned"
                            ? "Dolabındaki kazmalarda ara..."
                            : "Oyundaki tüm kazmalarda ara..."
                        }
                        className="w-full h-8 pl-8 pr-7 rounded-[6px] bg-[#0b0c10] border border-white/[0.08] text-[12px] text-white placeholder:text-[#666977] focus:outline-none focus:border-white/25"
                      />
                      {pickaxeSearch && (
                        <button
                          type="button"
                          onClick={() => setPickaxeSearch("")}
                          className="absolute right-2 top-1/2 -translate-y-1/2 text-[#7c7c8a] hover:text-white"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                    {equippedPickaxe && (
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={handleSwingPickaxe}
                          className="flex-1 h-7 rounded-[6px] bg-[#38bdf8] hover:bg-[#7dd3fc] text-[#08111c] text-[11.5px] font-bold inline-flex items-center justify-center gap-1.5 transition-colors"
                        >
                          <Pickaxe className="w-3 h-3" />
                          Salla (Boşluk)
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleEquipPickaxe(null)}
                          className="h-7 px-2.5 rounded-[6px] bg-white/[0.06] hover:bg-white/[0.11] border border-white/[0.08] text-[11.5px] font-medium text-[#e4e4ea] inline-flex items-center justify-center gap-1 transition-colors"
                        >
                          <X className="w-3 h-3" />
                          Çıkar
                        </button>
                      </div>
                    )}
                  </div>

                  <div className="flex-1 overflow-y-auto p-3 space-y-2.5">
                    {loadingCatalogPickaxes && activePickaxePool.length === 0 ? (
                      <div className="py-10 flex flex-col items-center gap-2 text-[#8a8a98] text-[12px]">
                        <Loader2 className="w-5 h-5 animate-spin" />
                        Tüm Fortnite kazmaları yükleniyor...
                      </div>
                    ) : visiblePickaxes.length === 0 ? (
                      <div className="py-10 text-center text-[12px] text-[#7c7c8a]">
                        {pickaxeSearch.trim()
                          ? "Aramayla eşleşen kazma yok."
                          : "Kazma bulunamadı."}
                      </div>
                    ) : (
                      <>
                        <div className="grid grid-cols-2 gap-1.5">
                          {visiblePickaxes.map((px) => {
                            const isWorn =
                              equippedPickaxe?.id.toLowerCase() ===
                              px.id.toLowerCase();
                            const isLoading = pickaxeLoadingId === px.id;
                            return (
                              <button
                                key={px.id}
                                type="button"
                                disabled={isLoading}
                                onClick={() => void handleEquipPickaxe(px)}
                                title={px.name}
                                className={`group relative rounded-[8px] border text-left transition-colors overflow-hidden ${
                                  isWorn
                                    ? "bg-white/[0.12] border-[#38bdf8]/75 text-white"
                                    : "bg-[#15161e] border-white/[0.065] hover:border-white/[0.18] text-[#c4c4d0] hover:text-white"
                                }`}
                                style={
                                  !isWorn && px.rarityColor
                                    ? { borderBottomColor: px.rarityColor, borderBottomWidth: 2 }
                                    : undefined
                                }
                              >
                                <div className="relative aspect-square w-full bg-[#0d0e13] flex items-center justify-center p-2 overflow-hidden">
                                  {px.iconUrl ? (
                                    <img
                                      src={toCachedImageUrl(px.iconUrl)}
                                      alt={px.name}
                                      loading="lazy"
                                      className="w-full h-full object-contain group-hover:scale-105 transition-transform duration-150"
                                    />
                                  ) : (
                                    <Pickaxe className="w-6 h-6 text-white/25" />
                                  )}
                                  {isLoading ? (
                                    <div className="absolute inset-0 bg-black/55 flex items-center justify-center">
                                      <Loader2 className="w-4 h-4 text-white animate-spin" />
                                    </div>
                                  ) : (
                                    isWorn && (
                                      <span className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-[#38bdf8]" />
                                    )
                                  )}
                                </div>
                                <div className="px-2 py-1.5 text-[11px] font-medium leading-tight truncate">
                                  {px.name}
                                </div>
                              </button>
                            );
                          })}
                        </div>
                        {visiblePickaxes.length < matchingPickaxes.length && (
                          <button
                            type="button"
                            onClick={() => setPickaxeLimit((n) => n + 120)}
                            className="w-full h-8 rounded-[7px] bg-white/[0.05] hover:bg-white/[0.1] border border-white/[0.07] text-[11.5px] font-medium text-[#d4d4dc] transition-colors"
                          >
                            Daha Fazla Göster (
                            {(
                              matchingPickaxes.length - visiblePickaxes.length
                            ).toLocaleString("tr-TR")}{" "}
                            kaldı)
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              ) : drawerTab === "shoes" ? (
                /* Kicks (Ayakkabılar) Tab Content */
                <div className="flex-1 min-h-0 flex flex-col">
                  <div className="p-3 pb-2 space-y-2 border-b border-white/[0.05]">
                    {!kicksSupported && (
                      <div className="px-2.5 py-2 rounded-[6px] bg-amber-500/10 border border-amber-400/25 text-[11px] text-amber-200 leading-snug">
                        Bu kostümde Fortnite'ın orijinal Kicks uyum verisi yok; bazı ayakkabılar tam oturmayabilir.
                      </div>
                    )}
                    {ownedShoes.length > 0 && allCatalogShoes.length > 0 && (
                      <div className="grid grid-cols-2 gap-1 p-0.5 rounded-[7px] bg-[#0b0c10] border border-white/[0.065]">
                        <button
                          type="button"
                          onClick={() => setShoeScope("all")}
                          className={`h-7 rounded-[5px] text-[11px] font-medium transition-colors ${
                            shoeScope === "all"
                              ? "bg-white/[0.12] text-white"
                              : "text-[#8d90a0] hover:text-[#d4d4dc]"
                          }`}
                        >
                          Tümü ({allCatalogShoes.length})
                        </button>
                        <button
                          type="button"
                          onClick={() => setShoeScope("owned")}
                          className={`h-7 rounded-[5px] text-[11px] font-medium transition-colors ${
                            shoeScope === "owned"
                              ? "bg-white/[0.12] text-white"
                              : "text-[#8d90a0] hover:text-[#d4d4dc]"
                          }`}
                        >
                          Dolabım ({ownedShoes.length})
                        </button>
                      </div>
                    )}
                    <div className="relative">
                      <Search className="w-3.5 h-3.5 text-[#7c7c8a] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input
                        type="text"
                        value={shoeSearch}
                        onChange={(e) => setShoeSearch(e.target.value)}
                        placeholder={
                          shoeScope === "owned"
                            ? "Dolabındaki Kicks'lerde ara..."
                            : "Oyundaki tüm Kicks'lerde ara..."
                        }
                        className="w-full h-8 pl-8 pr-7 rounded-[6px] bg-[#0b0c10] border border-white/[0.08] focus:border-white/[0.22] outline-none text-[12px] text-[#f4f4f6] placeholder:text-[#6e6e7c]"
                      />
                      {shoeSearch && (
                        <button
                          type="button"
                          onClick={() => setShoeSearch("")}
                          className="absolute right-2 top-1/2 -translate-y-1/2 text-[#7c7c8a] hover:text-white"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                    {equippedShoe && (
                      <button
                        type="button"
                        disabled={styleSwitching}
                        onClick={() => handleSelectShoe(null)}
                        className="w-full h-7 rounded-[6px] bg-white/[0.06] hover:bg-white/[0.11] border border-white/[0.08] text-[11.5px] font-medium text-[#e4e4ea] inline-flex items-center justify-center gap-1.5 transition-colors"
                      >
                        <X className="w-3 h-3" />
                        Ayakkabıyı Çıkar
                      </button>
                    )}
                  </div>

                  <div className="flex-1 overflow-y-auto p-3 space-y-2.5">
                    {loadingCatalogShoes && activeShoePool.length === 0 ? (
                      <div className="py-10 flex flex-col items-center gap-2 text-[#8a8a98] text-[12px]">
                        <Loader2 className="w-5 h-5 animate-spin" />
                        Tüm Fortnite Kicks yükleniyor...
                      </div>
                    ) : visibleShoes.length === 0 ? (
                      <div className="py-10 text-center text-[12px] text-[#7c7c8a]">
                        {shoeSearch.trim()
                          ? "Aramayla eşleşen ayakkabı yok."
                          : "Ayakkabı bulunamadı."}
                      </div>
                    ) : (
                      <>
                        <div className="grid grid-cols-2 gap-1.5">
                          {visibleShoes.map((sh) => {
                            const isWorn =
                              equippedShoe?.id.toLowerCase() ===
                              sh.id.toLowerCase();
                            return (
                              <button
                                key={sh.id}
                                type="button"
                                disabled={styleSwitching}
                                onClick={() => handleSelectShoe(sh)}
                                title={sh.name}
                                className={`group relative rounded-[8px] border text-left transition-colors overflow-hidden ${
                                  isWorn
                                    ? "bg-white/[0.12] border-white/60 text-white"
                                    : "bg-[#15161e] border-white/[0.065] hover:border-white/[0.18] text-[#c4c4d0] hover:text-white"
                                }`}
                              >
                                <div className="relative aspect-square w-full bg-[#0d0e13] flex items-center justify-center p-2 overflow-hidden">
                                  {sh.iconUrl ? (
                                    <img
                                      src={toCachedImageUrl(sh.iconUrl)}
                                      alt={sh.name}
                                      loading="lazy"
                                      className="w-full h-full object-contain group-hover:scale-105 transition-transform duration-150"
                                    />
                                  ) : (
                                    <Footprints className="w-6 h-6 text-white/25" />
                                  )}
                                  {isWorn && (
                                    <span className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-[#4ade80]" />
                                  )}
                                </div>
                                <div className="px-2 py-1.5 text-[11px] font-medium leading-tight truncate">
                                  {sh.name}
                                </div>
                              </button>
                            );
                          })}
                        </div>
                        {visibleShoes.length < matchingShoes.length && (
                          <button
                            type="button"
                            onClick={() => setShoeLimit((n) => n + 120)}
                            className="w-full h-8 rounded-[7px] bg-white/[0.05] hover:bg-white/[0.1] border border-white/[0.07] text-[11.5px] font-medium text-[#d4d4dc] transition-colors"
                          >
                            Daha Fazla Göster (
                            {(
                              matchingShoes.length - visibleShoes.length
                            ).toLocaleString("tr-TR")}{" "}
                            kaldı)
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              ) : (
                /* Emotes Tab Content */
                <div className="flex-1 min-h-0 flex flex-col">
                  <div className="p-3 pb-2 space-y-2 border-b border-white/[0.05]">
                    {ownedEmotes.length > 0 && allCatalogEmotes.length > 0 && (
                      <div className="grid grid-cols-2 gap-1 p-0.5 rounded-[7px] bg-[#0b0c10] border border-white/[0.065]">
                        <button
                          type="button"
                          onClick={() => setEmoteScope("all")}
                          className={`h-7 rounded-[5px] text-[11px] font-medium transition-colors ${
                            emoteScope === "all"
                              ? "bg-white/[0.12] text-white"
                              : "text-[#8d90a0] hover:text-[#d4d4dc]"
                          }`}
                        >
                          Tüm İfadeler
                        </button>
                        <button
                          type="button"
                          onClick={() => setEmoteScope("owned")}
                          className={`h-7 rounded-[5px] text-[11px] font-medium transition-colors ${
                            emoteScope === "owned"
                              ? "bg-white/[0.12] text-white"
                              : "text-[#8d90a0] hover:text-[#d4d4dc]"
                          }`}
                        >
                          Dolabım ({ownedEmotes.length})
                        </button>
                      </div>
                    )}
                    <div className="relative">
                      <Search className="w-3.5 h-3.5 text-[#7c7c8a] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input
                        type="text"
                        value={emoteSearch}
                        onChange={(e) => setEmoteSearch(e.target.value)}
                        placeholder={
                          emoteScope === "owned"
                            ? "Dolabındaki ifadelerde ara..."
                            : "Oyundaki tüm ifadelerde ara..."
                        }
                        className="w-full h-8 pl-8 pr-7 rounded-[6px] bg-[#0b0c10] border border-white/[0.08] focus:border-white/[0.22] outline-none text-[12px] text-[#f4f4f6] placeholder:text-[#6e6e7c]"
                      />
                      {emoteSearch && (
                        <button
                          type="button"
                          onClick={() => setEmoteSearch("")}
                          className="absolute right-2 top-1/2 -translate-y-1/2 text-[#7c7c8a] hover:text-white"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                    {activeEmote && (
                      <button
                        type="button"
                        onClick={handleStopEmote}
                        className="w-full h-7 rounded-[6px] bg-white/[0.06] hover:bg-white/[0.11] border border-white/[0.08] text-[11.5px] font-medium text-[#e4e4ea] inline-flex items-center justify-center gap-1.5 transition-colors"
                      >
                        <Square className="w-2.5 h-2.5 fill-current" />
                        Lobi Pozuna Dön
                      </button>
                    )}
                  </div>

                  <div className="flex-1 overflow-y-auto p-3 space-y-2.5">
                    {loadingCatalogEmotes && activeEmotePool.length === 0 ? (
                      <div className="py-10 flex flex-col items-center gap-2 text-[#8a8a98] text-[12px]">
                        <Loader2 className="w-5 h-5 animate-spin" />
                        Tüm Fortnite ifadeleri yükleniyor...
                      </div>
                    ) : visibleEmotes.length === 0 ? (
                      <div className="py-10 text-center text-[12px] text-[#7c7c8a]">
                        {emoteSearch.trim()
                          ? "Aramayla eşleşen ifade yok."
                          : "İfade bulunamadı."}
                      </div>
                    ) : (
                      <>
                        <div className="grid grid-cols-2 gap-1.5">
                          {visibleEmotes.map((em) => {
                            const isPlaying =
                              activeEmote?.id.toLowerCase() ===
                              em.id.toLowerCase();
                            const isLoading = emoteLoadingId === em.id;
                            return (
                              <button
                                key={em.id}
                                type="button"
                                disabled={Boolean(emoteLoadingId)}
                                onClick={() => void handlePlayEmote(em)}
                                title={em.name}
                                className={`group relative rounded-[8px] border text-left transition-colors overflow-hidden ${
                                  isPlaying
                                    ? "bg-white/[0.12] border-white/60 text-white"
                                    : "bg-[#15161e] border-white/[0.065] hover:border-white/[0.18] text-[#c4c4d0] hover:text-white"
                                }`}
                              >
                                <div className="relative aspect-square w-full bg-[#0d0e13] flex items-center justify-center p-2 overflow-hidden">
                                  {em.iconUrl ? (
                                    <img
                                      src={toCachedImageUrl(em.iconUrl)}
                                      alt={em.name}
                                      loading="lazy"
                                      className="w-full h-full object-contain group-hover:scale-105 transition-transform duration-150"
                                    />
                                  ) : (
                                    <Music2 className="w-6 h-6 text-white/25" />
                                  )}
                                  {isLoading && (
                                    <div className="absolute inset-0 bg-black/60 flex items-center justify-center">
                                      <Loader2 className="w-5 h-5 text-white animate-spin" />
                                    </div>
                                  )}
                                  {isPlaying && !isLoading && (
                                    <span className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-[#4ade80]" />
                                  )}
                                </div>
                                <div className="px-2 py-1.5 text-[11px] font-medium leading-tight truncate">
                                  {em.name}
                                </div>
                              </button>
                            );
                          })}
                        </div>
                        {visibleEmotes.length < matchingEmotes.length && (
                          <button
                            type="button"
                            onClick={() => setEmoteLimit((n) => n + 120)}
                            className="w-full h-8 rounded-[7px] bg-white/[0.05] hover:bg-white/[0.1] border border-white/[0.07] text-[11.5px] font-medium text-[#d4d4dc] transition-colors"
                          >
                            Daha Fazla Göster (
                            {(
                              matchingEmotes.length - visibleEmotes.length
                            ).toLocaleString("tr-TR")}{" "}
                            kaldı)
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              )}
            </aside>
          )}
        </div>
      </div>
    </div>
  );
}

export default Cosmetic3DModal;
