import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  RefreshCw,
  Loader2,
  ShieldCheck,
  ShieldAlert,
  UserPlus,
  UserMinus,
  Check,
  X,
  Pencil,
  Gift,
  Tag,
  Ticket,
  Compass,
  Search,
  Star,
  Snowflake,
  Lock,
  KeyRound,
  Plus,
  ChevronDown,
  ChevronUp,
} from "lucide-react";
import { api } from "../api";
import { AccountAvatar } from "../components/AccountAvatar";
import { CustomStatusPanel } from "../components/CustomStatusPanel";
import { LiveMatchCard } from "../components/LiveMatchCard";
import { StwPowerBadge, StwPowerHeroCard } from "../components/StwPowerBadge";
import type {
  AccountSummary,
  BanStatusInfo,
  BulkVbucksSummary,
  BulkWinterfestEntry,
  EpicUserSearchResult,
  FortniteAccountOverview,
  FortniteMatchInfo,
  FortnitePresenceEntry,
  FriendEntry,
  FriendsSummary,
  RankedTrackInfo,
  RedeemCodeResult,
  RewardsAndCrewSummary,
  StwProfile,
  WinterfestCardStatus,
  WinterfestOverview,
} from "../types";
import { errorMessage } from "../utils";

interface FortniteHubPageProps {
  accounts: AccountSummary[];
  activeAccount: AccountSummary | null;
  initialAccountId?: string | null;
  initialSubTab?: "overview" | "winterfest" | "status" | "friends" | "tools" | "stw" | null;
  customStatuses: FortnitePresenceEntry[];
  onCustomStatusesChange: (next: FortnitePresenceEntry[]) => void;
  onOpenAddAccount: () => void;
  onNotify: (
    type: "success" | "error" | "info",
    title: string,
    desc?: string
  ) => void;
}

type HubTab = "overview" | "winterfest" | "status" | "friends" | "tools" | "stw";
type FriendsSubTab = "friends" | "incoming" | "outgoing";

const MATCH_POLL_INTERVAL_MS = 5000;
const VBUCKS_ICON_URL = "https://bot.withsay.com/assets/vbucks.png";

// Module-level last-known snapshot so re-entering the Fortnite tab shows balances
// immediately at 0ms while fresh live V-Bucks are fetched automatically in the background.
let lastBulkVbucksSnapshot: BulkVbucksSummary | null = null;

function formatDateTr(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString("tr-TR", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
}

function formatDateTimeTr(iso: string | null): string {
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

function rankDotColor(division: number): string {
  if (division >= 17) return "bg-[#c084fc]"; // Unreal
  if (division >= 16) return "bg-[#f87171]"; // Champion
  if (division >= 15) return "bg-[#cbd5e1]"; // Elite
  if (division >= 12) return "bg-[#38bdf8]"; // Diamond
  if (division >= 9) return "bg-[#2dd4bf]"; // Platinum
  if (division >= 6) return "bg-[#f59e0b]"; // Gold
  if (division >= 3) return "bg-[#9ca3af]"; // Silver
  return "bg-[#d97706]"; // Bronze
}

export function FortniteHubPage({
  accounts,
  activeAccount,
  initialAccountId,
  initialSubTab,
  customStatuses,
  onCustomStatusesChange,
  onOpenAddAccount,
  onNotify,
}: FortniteHubPageProps) {
  const [selectedAccountId, setSelectedAccountId] = useState<string>(
    initialAccountId ?? activeAccount?.account_id ?? accounts[0]?.account_id ?? ""
  );
  const [subTab, setSubTab] = useState<HubTab>(initialSubTab ?? "overview");
  const [seasonsOpen, setSeasonsOpen] = useState(false);

  useEffect(() => {
    if (initialSubTab) {
      setSubTab(initialSubTab);
    }
  }, [initialSubTab]);

  useEffect(() => {
    if (
      initialAccountId &&
      accounts.some((a) => a.account_id === initialAccountId)
    ) {
      setSelectedAccountId(initialAccountId);
    }
  }, [initialAccountId, accounts]);

  // Live Match Info state
  const [matchInfoByAccount, setMatchInfoByAccount] = useState<
    Record<string, FortniteMatchInfo>
  >({});
  const [matchInitialLoading, setMatchInitialLoading] = useState(false);
  const [matchRefreshing, setMatchRefreshing] = useState(false);
  const [matchError, setMatchError] = useState<string | null>(null);
  const [matchAutoRefresh, setMatchAutoRefresh] = useState(true);
  const matchInFlightRef = useRef(false);
  const matchReqSeqRef = useRef(0);
  const selectedAccountIdRef = useRef(selectedAccountId);
  const lastFocusRefreshRef = useRef(0);

  useEffect(() => {
    selectedAccountIdRef.current = selectedAccountId;
  }, [selectedAccountId]);

  // Overview state
  const overviewCacheRef = useRef<Record<string, FortniteAccountOverview>>({});
  const [overview, setOverview] = useState<FortniteAccountOverview | null>(null);
  const [overviewLoading, setOverviewLoading] = useState(false);

  // Bulk V-Bucks state (initialized from last snapshot, auto-refreshed on every tab open)
  const [bulkVbucks, setBulkVbucks] = useState<BulkVbucksSummary | null>(
    () => lastBulkVbucksSnapshot
  );
  const [bulkLoading, setBulkLoading] = useState(false);
  const bulkInFlightRef = useRef(false);

  // Friends state
  const friendsCacheRef = useRef<Record<string, FriendsSummary>>({});
  const [friendsData, setFriendsData] = useState<FriendsSummary | null>(null);
  const [friendsLoading, setFriendsLoading] = useState(false);
  const [friendsFilter, setFriendsFilter] = useState<FriendsSubTab>("friends");
  const [friendsSearch, setFriendsSearch] = useState("");
  const [addFriendInput, setAddFriendInput] = useState("");
  const [addingFriend, setAddingFriend] = useState(false);
  const [userSearchResults, setUserSearchResults] = useState<EpicUserSearchResult[]>([]);
  const [userSearchLoading, setUserSearchLoading] = useState(false);
  const [userSearchOpen, setUserSearchOpen] = useState(false);
  const [userSearchActiveIdx, setUserSearchActiveIdx] = useState(-1);
  const [addingSuggestedId, setAddingSuggestedId] = useState<string | null>(null);
  const userSearchBoxRef = useRef<HTMLDivElement | null>(null);
  const userSearchSeqRef = useRef(0);
  const [busyFriendId, setBusyFriendId] = useState<string | null>(null);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [editingFriend, setEditingFriend] = useState<FriendEntry | null>(null);
  const [editAlias, setEditAlias] = useState("");
  const [editNote, setEditNote] = useState("");
  const [savingMeta, setSavingMeta] = useState(false);

  // Tools state
  const [sacInput, setSacInput] = useState("");
  const [savingSac, setSavingSac] = useState(false);
  const [redeemInput, setRedeemInput] = useState("");
  const [redeeming, setRedeeming] = useState(false);
  const [redeemResult, setRedeemResult] = useState<RedeemCodeResult | null>(null);
  const [checkingBan, setCheckingBan] = useState(false);
  const [liveBan, setLiveBan] = useState<BanStatusInfo | null>(null);
  const [giftTab, setGiftTab] = useState<"sent" | "received">("sent");

  // STW state
  const stwCacheRef = useRef<Record<string, StwProfile>>({});
  const stwInFlightRef = useRef<Map<string, Promise<StwProfile>>>(new Map());
  const [stwByAccount, setStwByAccount] = useState<Record<string, StwProfile>>(
    {}
  );
  const [stwData, setStwData] = useState<StwProfile | null>(null);
  const [stwLoading, setStwLoading] = useState(false);

  // Epic Rewards & Crew state
  const rewardsCrewCacheRef = useRef<Record<string, RewardsAndCrewSummary>>({});
  const [rewardsCrew, setRewardsCrew] = useState<RewardsAndCrewSummary | null>(
    null
  );
  const [rewardsCrewLoading, setRewardsCrewLoading] = useState(false);

  // Winterfest state
  const winterfestCacheRef = useRef<Record<string, WinterfestOverview>>({});
  const [winterfest, setWinterfest] = useState<WinterfestOverview | null>(null);
  const [winterfestLoading, setWinterfestLoading] = useState(false);
  const [claimingNodeId, setClaimingNodeId] = useState<string | null>(null);
  const [bulkWinterfest, setBulkWinterfest] = useState<
    BulkWinterfestEntry[] | null
  >(null);
  const [bulkWinterfestLoading, setBulkWinterfestLoading] = useState(false);

  const prevActiveAccountIdRef = useRef<string | null>(
    activeAccount?.account_id ?? null
  );

  useEffect(() => {
    const nextActiveId = activeAccount?.account_id ?? null;
    if (nextActiveId && nextActiveId !== prevActiveAccountIdRef.current) {
      prevActiveAccountIdRef.current = nextActiveId;
      setSelectedAccountId(nextActiveId);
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

  useEffect(() => {
    if (!editingFriend) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setEditingFriend(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editingFriend]);

  // Live Match Info fetcher
  const loadMatchInfo = useCallback(
    async (
      accId: string,
      opts?: { showInitialLoader?: boolean; manual?: boolean }
    ) => {
      if (!accId) return;
      if (matchInFlightRef.current && !opts?.manual) return;
      matchInFlightRef.current = true;
      const reqId = ++matchReqSeqRef.current;

      if (opts?.showInitialLoader) {
        setMatchInitialLoading(true);
      }
      setMatchRefreshing(true);

      try {
        const info = await api.getFortniteMatchInfo(accId);
        if (
          reqId !== matchReqSeqRef.current ||
          selectedAccountIdRef.current !== accId
        ) {
          return;
        }
        setMatchInfoByAccount((prev) => ({ ...prev, [accId]: info }));
        setMatchError(null);
      } catch (err) {
        if (
          reqId !== matchReqSeqRef.current ||
          selectedAccountIdRef.current !== accId
        ) {
          return;
        }
        setMatchError(errorMessage(err));
      } finally {
        if (reqId === matchReqSeqRef.current) {
          matchInFlightRef.current = false;
          setMatchInitialLoading(false);
          setMatchRefreshing(false);
        }
      }
    },
    []
  );

  // Immediate refresh when entering Fortnite tab or switching account
  useEffect(() => {
    if (!selectedAccountId) return;
    setMatchError(null);
    const hasCached = Boolean(matchInfoByAccount[selectedAccountId]);
    loadMatchInfo(selectedAccountId, {
      showInitialLoader: !hasCached,
      manual: true,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedAccountId, loadMatchInfo]);

  // Refresh when returning to Genel Bakış sub-tab
  useEffect(() => {
    if (!selectedAccountId || subTab !== "overview") return;
    loadMatchInfo(selectedAccountId, { showInitialLoader: false });
  }, [subTab, selectedAccountId, loadMatchInfo]);

  // 5-second periodic polling while Fortnite tab is open & visible
  useEffect(() => {
    if (!selectedAccountId || !matchAutoRefresh) return;

    const timer = window.setInterval(() => {
      if (document.hidden) return;
      loadMatchInfo(selectedAccountId, { showInitialLoader: false });
    }, MATCH_POLL_INTERVAL_MS);

    const handleVisibilityOrFocus = () => {
      if (document.hidden) return;
      const now = Date.now();
      if (now - lastFocusRefreshRef.current < 2500) return;
      lastFocusRefreshRef.current = now;
      loadMatchInfo(selectedAccountId, { showInitialLoader: false });
    };

    document.addEventListener("visibilitychange", handleVisibilityOrFocus);
    window.addEventListener("focus", handleVisibilityOrFocus);

    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", handleVisibilityOrFocus);
      window.removeEventListener("focus", handleVisibilityOrFocus);
    };
  }, [selectedAccountId, matchAutoRefresh, loadMatchInfo]);

  const loadOverview = useCallback(
    async (accId: string, force = false) => {
      if (!accId) return;
      if (!force && overviewCacheRef.current[accId]) {
        const cached = overviewCacheRef.current[accId];
        setOverview(cached);
        setSacInput(cached.sac_code ?? "");
        setLiveBan(cached.ban_status);
        return;
      }
      setOverviewLoading(true);
      try {
        const data = await api.getFortniteOverview(accId);
        overviewCacheRef.current[accId] = data;
        if (selectedAccountIdRef.current === accId) {
          setOverview(data);
          setSacInput(data.sac_code ?? "");
          setLiveBan(data.ban_status);
        }
      } catch (err) {
        onNotify("error", "Hesap özeti yüklenemedi", errorMessage(err));
      } finally {
        setOverviewLoading(false);
      }
    },
    [onNotify]
  );

  const loadBulkVbucks = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (accounts.length === 0 || bulkInFlightRef.current) return;
      bulkInFlightRef.current = true;
      setBulkLoading(true);
      try {
        const res = await api.getBulkVbucks();
        lastBulkVbucksSnapshot = res;
        setBulkVbucks(res);
      } catch (err) {
        if (!opts?.silent) {
          onNotify("error", "Toplu V-Papel sorgulanamadı", errorMessage(err));
        }
      } finally {
        bulkInFlightRef.current = false;
        setBulkLoading(false);
      }
    },
    [accounts.length, onNotify]
  );

  // Automatically fetch fresh V-Bucks for all accounts every time the Fortnite tab opens or accounts change
  const accountsIdentityKey = useMemo(
    () => accounts.map((a) => `${a.account_id}:${a.session_valid ? 1 : 0}`).join("|"),
    [accounts]
  );

  useEffect(() => {
    if (accounts.length === 0) {
      setBulkVbucks(null);
      return;
    }
    void loadBulkVbucks({ silent: true });
  }, [accountsIdentityKey, accounts.length, loadBulkVbucks]);

  const loadFriends = useCallback(
    async (accId: string, force = false) => {
      if (!accId) return;
      if (!force && friendsCacheRef.current[accId]) {
        setFriendsData(friendsCacheRef.current[accId]);
        return;
      }
      setFriendsLoading(true);
      try {
        const data = await api.getFriendsList(accId);
        friendsCacheRef.current[accId] = data;
        if (selectedAccountIdRef.current === accId) {
          setFriendsData(data);
        }
      } catch (err) {
        onNotify("error", "Arkadaş listesi alınamadı", errorMessage(err));
      } finally {
        setFriendsLoading(false);
      }
    },
    [onNotify]
  );

  const loadStw = useCallback(
    async (accId: string, force = false, opts?: { silent?: boolean }) => {
      if (!accId) return;
      if (!force && stwCacheRef.current[accId]) {
        if (selectedAccountIdRef.current === accId) {
          setStwData(stwCacheRef.current[accId]);
        }
        return;
      }
      if (!opts?.silent) {
        setStwLoading(true);
      }
      let promise = !force ? stwInFlightRef.current.get(accId) : undefined;
      if (!promise) {
        promise = api.getStwProfile(accId);
        stwInFlightRef.current.set(accId, promise);
      }
      try {
        const data = await promise;
        stwCacheRef.current[accId] = data;
        setStwByAccount((prev) => ({ ...prev, [accId]: data }));
        if (selectedAccountIdRef.current === accId) {
          setStwData(data);
        }
      } catch (err) {
        if (!opts?.silent) {
          onNotify("error", "STW profili alınamadı", errorMessage(err));
        }
      } finally {
        if (stwInFlightRef.current.get(accId) === promise) {
          stwInFlightRef.current.delete(accId);
        }
        if (!opts?.silent) {
          setStwLoading(false);
        }
      }
    },
    [onNotify]
  );

  const loadRewardsCrew = useCallback(async (accId: string, force = false) => {
    if (!accId) return;
    if (!force && rewardsCrewCacheRef.current[accId]) {
      setRewardsCrew(rewardsCrewCacheRef.current[accId]);
      return;
    }
    setRewardsCrewLoading(true);
    try {
      const data = await api.getRewardsAndCrew(accId);
      rewardsCrewCacheRef.current[accId] = data;
      if (selectedAccountIdRef.current === accId) {
        setRewardsCrew(data);
      }
    } catch {
      if (selectedAccountIdRef.current === accId) {
        setRewardsCrew(null);
      }
    } finally {
      setRewardsCrewLoading(false);
    }
  }, []);

  const loadWinterfest = useCallback(
    async (accId: string, force = false) => {
      if (!accId) return;
      if (!force && winterfestCacheRef.current[accId]) {
        setWinterfest(winterfestCacheRef.current[accId]);
        return;
      }
      setWinterfestLoading(true);
      try {
        const data = await api.getWinterfestOverview(accId);
        winterfestCacheRef.current[accId] = data;
        if (selectedAccountIdRef.current === accId) {
          setWinterfest(data);
        }
      } catch (err) {
        onNotify("error", "Kış Festivali verisi alınamadı", errorMessage(err));
      } finally {
        setWinterfestLoading(false);
      }
    },
    [onNotify]
  );

  useEffect(() => {
    if (!selectedAccountId) return;
    setRedeemResult(null);
    setConfirmRemoveId(null);
    const cachedOv = overviewCacheRef.current[selectedAccountId];
    setSacInput(cachedOv?.sac_code ?? "");
    setLiveBan(cachedOv?.ban_status ?? null);
    if (stwCacheRef.current[selectedAccountId]) {
      setStwData(stwCacheRef.current[selectedAccountId]);
    }
    if (subTab === "overview") {
      loadOverview(selectedAccountId, false);
      loadRewardsCrew(selectedAccountId, false);
      loadStw(selectedAccountId, false, { silent: true });
    } else if (subTab === "tools") {
      loadOverview(selectedAccountId, false);
      loadStw(selectedAccountId, false, { silent: true });
    } else if (subTab === "winterfest") {
      loadWinterfest(selectedAccountId, false);
      loadStw(selectedAccountId, false, { silent: true });
    } else if (subTab === "friends") {
      loadFriends(selectedAccountId, false);
      loadStw(selectedAccountId, false, { silent: true });
    } else if (subTab === "stw") {
      loadStw(selectedAccountId, false);
    }
  }, [
    selectedAccountId,
    subTab,
    loadOverview,
    loadRewardsCrew,
    loadWinterfest,
    loadFriends,
    loadStw,
  ]);

  // Quietly warm STW Power Level pills for accounts in the left account rail
  useEffect(() => {
    if (accounts.length === 0) return;
    let cancelled = false;
    const candidates = accounts
      .filter(
        (a) =>
          a.session_valid &&
          a.account_id !== selectedAccountId &&
          !stwCacheRef.current[a.account_id]
      )
      .slice(0, 8);
    if (candidates.length === 0) return;

    (async () => {
      for (let i = 0; i < candidates.length; i += 3) {
        if (cancelled) return;
        const batch = candidates.slice(i, i + 3);
        await Promise.allSettled(
          batch.map((a) => loadStw(a.account_id, false, { silent: true }))
        );
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [accounts, selectedAccountId, loadStw]);

  const handleRefreshActive = () => {
    if (!selectedAccountId) return;
    loadMatchInfo(selectedAccountId, { showInitialLoader: false, manual: true });
    void loadBulkVbucks({ silent: true });
    if (subTab === "overview") {
      loadOverview(selectedAccountId, true);
      loadRewardsCrew(selectedAccountId, true);
      loadStw(selectedAccountId, true, { silent: true });
    } else if (subTab === "tools") {
      loadOverview(selectedAccountId, true);
    } else if (subTab === "winterfest") {
      loadWinterfest(selectedAccountId, true);
    } else if (subTab === "friends") {
      loadFriends(selectedAccountId, true);
    } else if (subTab === "stw") {
      loadStw(selectedAccountId, true);
    }
  };

  const handleClaimWinterfestCard = async (card: WinterfestCardStatus) => {
    if (!selectedAccountId || !winterfest?.graph_guid) return;
    setClaimingNodeId(card.node_id);
    try {
      const updated = await api.claimWinterfestNode({
        accountId: selectedAccountId,
        nodeId: card.node_id,
        graphGuid: winterfest.graph_guid,
      });
      winterfestCacheRef.current[selectedAccountId] = updated;
      setWinterfest(updated);
      onNotify("success", "Hediye açıldı!", `${card.code} · ${card.name}`);
    } catch (err) {
      onNotify("error", "Hediye açılamadı", errorMessage(err));
    } finally {
      setClaimingNodeId(null);
    }
  };

  const handleBulkWinterfest = async () => {
    setBulkWinterfestLoading(true);
    try {
      const rows = await api.claimWinterfestBulk();
      setBulkWinterfest(rows);
      const totalOpened = rows.reduce((acc, r) => acc + r.claimed_now.length, 0);
      onNotify(
        "success",
        "Toplu Kış Festivali tamamlandı",
        totalOpened > 0
          ? `${rows.length} hesap tarandı, toplam ${totalOpened} hediye açıldı.`
          : `${rows.length} hesap tarandı, açılacak yeni anahtar yok.`
      );
      if (selectedAccountId) {
        loadWinterfest(selectedAccountId, true);
      }
    } catch (err) {
      onNotify("error", "Toplu açma başarısız", errorMessage(err));
    } finally {
      setBulkWinterfestLoading(false);
    }
  };

  const handleSaveSac = async (codeOverride?: string) => {
    if (!selectedAccountId) return;
    const code = codeOverride !== undefined ? codeOverride : sacInput.trim();
    setSavingSac(true);
    try {
      const saved = await api.setCreatorCode(code, selectedAccountId);
      setSacInput(saved);
      onNotify(
        "success",
        saved
          ? `Üretici kodu '${saved}' olarak ayarlandı`
          : "Üretici kodu kaldırıldı"
      );
      loadOverview(selectedAccountId, true);
    } catch (err) {
      onNotify("error", "SAC kodu ayarlanamadı", errorMessage(err));
    } finally {
      setSavingSac(false);
    }
  };

  const handleRedeemCode = async () => {
    if (!selectedAccountId || !redeemInput.trim()) return;
    setRedeeming(true);
    setRedeemResult(null);
    try {
      const res = await api.redeemEpicCode(
        redeemInput.trim(),
        selectedAccountId
      );
      setRedeemResult(res);
      setRedeemInput("");
      onNotify("success", "Kod kullanıldı!", res.title);
    } catch (err) {
      onNotify("error", "Kod kullanılamadı", errorMessage(err));
    } finally {
      setRedeeming(false);
    }
  };

  const handleCheckBan = async () => {
    if (!selectedAccountId) return;
    setCheckingBan(true);
    try {
      const res = await api.checkBanStatus(selectedAccountId);
      setLiveBan(res);
      onNotify(
        res.is_banned ? "error" : "success",
        res.is_banned ? "Hesapta yasaklama tespit edildi" : "Hesap temiz"
      );
    } catch (err) {
      onNotify("error", "Ban kontrolü yapılamadı", errorMessage(err));
    } finally {
      setCheckingBan(false);
    }
  };

  useEffect(() => {
    const q = addFriendInput.trim();
    if (!selectedAccountId || q.length < 2) {
      userSearchSeqRef.current += 1;
      setUserSearchResults([]);
      setUserSearchLoading(false);
      setUserSearchActiveIdx(-1);
      return;
    }

    const seq = ++userSearchSeqRef.current;
    setUserSearchLoading(true);
    const timer = window.setTimeout(async () => {
      try {
        const res = await api.searchEpicUsers(q, selectedAccountId);
        if (userSearchSeqRef.current !== seq) return;
        setUserSearchResults(res);
        setUserSearchActiveIdx(res.length > 0 ? 0 : -1);
      } catch {
        if (userSearchSeqRef.current !== seq) return;
        setUserSearchResults([]);
        setUserSearchActiveIdx(-1);
      } finally {
        if (userSearchSeqRef.current === seq) {
          setUserSearchLoading(false);
        }
      }
    }, 240);

    return () => window.clearTimeout(timer);
  }, [addFriendInput, selectedAccountId]);

  useEffect(() => {
    if (!userSearchOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (
        userSearchBoxRef.current &&
        !userSearchBoxRef.current.contains(e.target as Node)
      ) {
        setUserSearchOpen(false);
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    return () => document.removeEventListener("mousedown", onMouseDown);
  }, [userSearchOpen]);

  const handleAddFriend = async (overrideTarget?: { id: string; displayName: string }) => {
    const query = overrideTarget ? overrideTarget.id : addFriendInput.trim();
    if (!selectedAccountId || !query) return;
    if (overrideTarget) {
      setAddingSuggestedId(overrideTarget.id);
    } else {
      setAddingFriend(true);
    }
    try {
      const targetName = await api.addFriend(query, selectedAccountId);
      setAddFriendInput("");
      setUserSearchResults([]);
      setUserSearchOpen(false);
      setUserSearchActiveIdx(-1);
      onNotify(
        "success",
        "İstek gönderildi",
        overrideTarget ? overrideTarget.displayName : targetName
      );
      loadFriends(selectedAccountId, true);
    } catch (err) {
      onNotify("error", "Arkadaş eklenemedi", errorMessage(err));
    } finally {
      if (overrideTarget) {
        setAddingSuggestedId(null);
      } else {
        setAddingFriend(false);
      }
    }
  };

  const handleAcceptFriend = async (friend: FriendEntry) => {
    if (!selectedAccountId) return;
    setBusyFriendId(friend.account_id);
    try {
      await api.addFriend(friend.account_id, selectedAccountId);
      onNotify("success", "İstek kabul edildi", friend.display_name);
      loadFriends(selectedAccountId, true);
    } catch (err) {
      onNotify("error", "İstek kabul edilemedi", errorMessage(err));
    } finally {
      setBusyFriendId(null);
    }
  };

  const handleRemoveFriend = async (friend: FriendEntry) => {
    if (!selectedAccountId) return;
    setBusyFriendId(friend.account_id);
    try {
      await api.removeFriend(friend.account_id, selectedAccountId);
      setConfirmRemoveId(null);
      onNotify(
        "info",
        friend.status === "friend" ? "Arkadaş silindi" : "İstek kaldırıldı",
        friend.display_name
      );
      loadFriends(selectedAccountId, true);
    } catch (err) {
      onNotify("error", "İşlem başarısız", errorMessage(err));
    } finally {
      setBusyFriendId(null);
    }
  };

  const handleSaveFriendMeta = async () => {
    if (!selectedAccountId || !editingFriend) return;
    setSavingMeta(true);
    try {
      await api.updateFriendMeta({
        accountId: selectedAccountId,
        targetAccountId: editingFriend.account_id,
        alias: editAlias,
        note: editNote,
      });
      setEditingFriend(null);
      onNotify("success", "Bilgiler güncellendi");
      loadFriends(selectedAccountId, true);
    } catch (err) {
      onNotify("error", "Güncellenemedi", errorMessage(err));
    } finally {
      setSavingMeta(false);
    }
  };

  const visibleFriends = useMemo(() => {
    if (!friendsData || friendsData.account_id !== selectedAccountId) return [];
    const source =
      friendsFilter === "friends"
        ? friendsData.friends
        : friendsFilter === "incoming"
        ? friendsData.incoming
        : friendsData.outgoing;
    const q = friendsSearch.trim().toLowerCase();
    if (!q) return source;
    return source.filter(
      (f) =>
        f.display_name.toLowerCase().includes(q) ||
        f.alias.toLowerCase().includes(q) ||
        f.note.toLowerCase().includes(q)
    );
  }, [friendsData, selectedAccountId, friendsFilter, friendsSearch]);

  const bulkVbucksByAcc = useMemo(() => {
    const map: Record<string, number> = {};
    if (bulkVbucks) {
      for (const row of bulkVbucks.accounts) {
        if (!row.error) map[row.account_id] = row.total;
      }
    }
    return map;
  }, [bulkVbucks]);

  const totalVbucksDisplay = useMemo(() => {
    let sum = 0;
    let known = 0;
    for (const acc of accounts) {
      const ovVal =
        overview && overview.account_id === acc.account_id
          ? overview.vbucks.total
          : overviewCacheRef.current[acc.account_id]?.vbucks.total;
      const val = bulkVbucksByAcc[acc.account_id] ?? ovVal;
      if (val !== undefined) {
        sum += val;
        known++;
      }
    }
    if (known > 0) return sum;
    return bulkVbucks ? bulkVbucks.total_vbucks : null;
  }, [accounts, bulkVbucks, bulkVbucksByAcc, overview]);

  const selectedAccountObj =
    accounts.find((a) => a.account_id === selectedAccountId) ?? activeAccount;
  const selectedMatchInfo = selectedAccountId
    ? matchInfoByAccount[selectedAccountId] ?? null
    : null;
  const currentOverview =
    overview && overview.account_id === selectedAccountId ? overview : null;
  const currentRewardsCrew =
    rewardsCrew && rewardsCrew.account_id === selectedAccountId
      ? rewardsCrew
      : null;
  const currentWinterfest =
    winterfest && winterfest.account_id === selectedAccountId
      ? winterfest
      : null;
  const currentFriends =
    friendsData && friendsData.account_id === selectedAccountId
      ? friendsData
      : null;
  const currentStw =
    (selectedAccountId ? stwByAccount[selectedAccountId] ?? null : null) ??
    (stwData && stwData.account_id === selectedAccountId ? stwData : null);
  const rankedTracks: RankedTrackInfo[] = currentOverview?.ranked_tracks ?? [];

  const isBusy =
    overviewLoading ||
    rewardsCrewLoading ||
    winterfestLoading ||
    friendsLoading ||
    stwLoading;

  // ── Empty State ────────────────────────────────────────────────────────────
  if (accounts.length === 0) {
    return (
      <div className="h-full flex items-center justify-center p-8 bg-[#0c0d11]">
        <div className="max-w-[380px] w-full text-center space-y-5">
          <div className="mx-auto w-11 h-11 rounded-[11px] bg-[#13141b] border border-white/[0.08] flex items-center justify-center text-[#d4d6e0]">
            <Compass className="w-5 h-5" />
          </div>
          <div className="space-y-1.5">
            <h1 className="text-[20px] font-semibold tracking-[-0.02em] text-[#f4f4f6]">
              Fortnite
            </h1>
            <p className="text-[13px] text-[#787b8a]">
              Devam etmek için bir Epic Games hesabı bağlayın.
            </p>
          </div>
          <button
            type="button"
            onClick={onOpenAddAccount}
            className="inline-flex items-center gap-2 h-9.5 px-5 rounded-[8px] bg-[#f4f4f6] hover:bg-white text-[#0b0c10] text-[13px] font-semibold transition-colors cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            Epic Hesabı Bağla
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col md:flex-row min-h-0 overflow-hidden bg-[#0c0d11]">
      {/* ── MOBILE HORIZONTAL ACCOUNT BAR (<768px) ──────────────────────────── */}
      <div className="md:hidden shrink-0 border-b border-white/[0.06] bg-[#101116] px-3 py-2.5 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <img
              src={VBUCKS_ICON_URL}
              alt="V-Papel"
              className="w-4 h-4 object-contain shrink-0"
            />
            <span className="text-[11.5px] font-medium text-[#9fb3cc] truncate">
              Toplam:
            </span>
            <span className="text-[12.5px] font-bold text-white tabular-nums">
              {totalVbucksDisplay !== null
                ? totalVbucksDisplay.toLocaleString("tr-TR")
                : "—"}
            </span>
            <button
              type="button"
              onClick={() => void loadBulkVbucks()}
              disabled={bulkLoading}
              className="w-6 h-6 rounded-[6px] text-[#7892b0] hover:text-white flex items-center justify-center"
            >
              <RefreshCw
                className={`w-3 h-3 ${
                  bulkLoading ? "animate-spin text-[#38bdf8]" : ""
                }`}
              />
            </button>
          </div>
          <button
            type="button"
            onClick={onOpenAddAccount}
            className="h-7 px-2.5 rounded-[7px] bg-white/[0.07] text-[#e4e6ef] text-[11px] font-semibold inline-flex items-center gap-1 shrink-0"
          >
            <Plus className="w-3 h-3" />
            Ekle
          </button>
        </div>
        <div className="flex items-center gap-2 overflow-x-auto pb-0.5">
          {accounts.map((acc) => {
            const selected = acc.account_id === selectedAccountId;
            const liveOvVal =
              overview && overview.account_id === acc.account_id
                ? overview.vbucks.total
                : overviewCacheRef.current[acc.account_id]?.vbucks.total;
            const vbCount = bulkVbucksByAcc[acc.account_id] ?? liveOvVal;
            return (
              <button
                key={acc.account_id}
                type="button"
                onClick={() => setSelectedAccountId(acc.account_id)}
                className={`shrink-0 flex items-center gap-2 pl-1.5 pr-2.5 py-1.5 rounded-[10px] border transition-colors ${
                  selected
                    ? "bg-[#38bdf8]/15 border-[#38bdf8]/45 text-white"
                    : "bg-[#151720] border-white/[0.08] text-[#b4b7c5]"
                }`}
              >
                <AccountAvatar account={acc} size="xs" />
                <div className="text-left leading-tight">
                  <div className="text-[11.5px] font-semibold max-w-[96px] truncate">
                    {acc.display_name}
                  </div>
                  <div className="text-[10px] text-[#8ab4d8] tabular-nums">
                    {!acc.session_valid
                      ? "Oturum doldu"
                      : vbCount !== undefined
                      ? `${vbCount.toLocaleString("tr-TR")} V-P`
                      : "—"}
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* ── LEFT ACCOUNT RAIL (Desktop ≥768px) ──────────────────────────────── */}
      <aside className="hidden md:flex w-[242px] xl:w-[258px] shrink-0 border-r border-white/[0.06] bg-[#101116] flex-col min-h-0">
        <div className="h-[52px] shrink-0 px-4 border-b border-white/[0.06] flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="text-[13px] font-semibold text-[#f4f4f6]">
              Hesaplar
            </span>
            <span className="text-[11px] text-[#6d7080] tabular-nums">
              {accounts.length}
            </span>
          </div>
          <button
            type="button"
            onClick={onOpenAddAccount}
            title="Hesap ekle"
            className="h-7 px-2 rounded-[6px] bg-white/[0.06] hover:bg-[#f4f4f6] text-[#d4d6e0] hover:text-[#0b0c10] text-[11.5px] font-medium flex items-center gap-1 transition-colors cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            Ekle
          </button>
        </div>

        {/* Top Rectangular Total V-Bucks Summary Bar */}
        <div className="px-2.5 pt-2.5 pb-1 shrink-0">
          <div className="w-full rounded-[8px] bg-gradient-to-r from-[#0ea5e9]/[0.13] via-[#151a28] to-[#131520] border border-[#38bdf8]/[0.22] px-3 py-2 flex items-center justify-between gap-2 shadow-[0_2px_10px_rgba(0,0,0,0.22)]">
            <div className="flex items-center gap-2 min-w-0">
              <img
                src={VBUCKS_ICON_URL}
                alt="V-Papel"
                className="w-4 h-4 object-contain shrink-0 drop-shadow-[0_0_6px_rgba(56,189,248,0.45)]"
              />
              <span className="text-[11px] font-medium text-[#9fb3cc] truncate">
                Toplam V-Papel
              </span>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              {totalVbucksDisplay !== null ? (
                <span className="text-[13.5px] font-bold text-white tracking-[-0.015em] tabular-nums">
                  {totalVbucksDisplay.toLocaleString("tr-TR")}
                </span>
              ) : bulkLoading ? (
                <span className="h-3.5 w-11 rounded bg-white/[0.08] animate-pulse inline-block" />
              ) : (
                <span className="text-[12px] text-[#6d7080] tabular-nums">—</span>
              )}
              <button
                type="button"
                onClick={() => void loadBulkVbucks()}
                disabled={bulkLoading}
                title="Tüm hesapların V-Papel bakiyesini yenile"
                className="w-5 h-5 rounded-[5px] text-[#7892b0] hover:text-white hover:bg-white/[0.08] flex items-center justify-center transition-colors disabled:opacity-45 cursor-pointer"
              >
                <RefreshCw
                  className={`w-3 h-3 ${
                    bulkLoading ? "animate-spin text-[#38bdf8]" : ""
                  }`}
                />
              </button>
            </div>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-2 space-y-1">
          {accounts.map((acc) => {
            const selected = acc.account_id === selectedAccountId;
            const mInfo = matchInfoByAccount[acc.account_id];
            const cachedOv = overviewCacheRef.current[acc.account_id];
            const cachedStw = stwByAccount[acc.account_id];
            const liveOvVal =
              overview && overview.account_id === acc.account_id
                ? overview.vbucks.total
                : cachedOv?.vbucks.total;
            const vbCount = bulkVbucksByAcc[acc.account_id] ?? liveOvVal;

            const dotClass = !acc.session_valid
              ? "bg-[#ef4444]"
              : mInfo?.in_match
              ? mInfo.started
                ? "bg-[#22c55e] animate-pulse"
                : "bg-[#f59e0b]"
              : "bg-[#5a5d6d]";

            return (
              <button
                key={acc.account_id}
                type="button"
                onClick={() => setSelectedAccountId(acc.account_id)}
                className={`w-full text-left relative px-2.5 py-2.5 rounded-[8px] cursor-pointer transition-colors ${
                  selected ? "bg-white/[0.075]" : "hover:bg-white/[0.035]"
                }`}
              >
                {selected && (
                  <span className="absolute left-0 top-2 bottom-2 w-[2.5px] rounded-r-full bg-[#f4f4f6]" />
                )}

                <div className="flex items-start gap-2.5">
                  <div className="relative shrink-0 mt-0.5">
                    <AccountAvatar account={acc} size="sm" />
                    <span
                      className={`absolute -bottom-0.5 -right-0.5 w-2 h-2 rounded-full ring-2 ring-[#101116] ${dotClass}`}
                    />
                  </div>

                  <div className="flex-1 min-w-0 space-y-0.5">
                    <div className="flex items-center justify-between gap-1.5 min-w-0">
                      <div
                        className={`text-[12.5px] font-semibold truncate leading-tight ${
                          selected ? "text-white" : "text-[#d0d2de]"
                        }`}
                      >
                        {acc.display_name}
                      </div>
                      {cachedStw?.has_access && cachedStw.power && (
                        <StwPowerBadge power={cachedStw.power} size="xs" />
                      )}
                    </div>

                    {/* V-Bucks row (always visible; sits cleanly above active match mode) */}
                    <div className="flex items-center gap-1 text-[11px] tabular-nums leading-tight">
                      {!acc.session_valid ? (
                        <span className="text-[#fca5a5] font-medium">
                          Oturum doldu
                        </span>
                      ) : vbCount !== undefined ? (
                        <>
                          <img
                            src={VBUCKS_ICON_URL}
                            alt=""
                            className="w-3.5 h-3.5 object-contain shrink-0 opacity-95"
                          />
                          <span
                            className={`font-medium truncate ${
                              selected ? "text-[#bae6fd]" : "text-[#94a3b8]"
                            }`}
                          >
                            {vbCount.toLocaleString("tr-TR")} V-Papel
                          </span>
                        </>
                      ) : bulkLoading ? (
                        <span className="inline-block h-2.5 w-14 rounded bg-white/[0.06] animate-pulse my-0.5" />
                      ) : (
                        <span className="text-[#5c6070]">— V-Papel</span>
                      )}
                    </div>

                    {/* Live Game / Match Mode row (when in-match, sits right below V-Bucks) */}
                    {acc.session_valid && mInfo?.in_match && (
                      <div className="flex items-center gap-1.5 pt-0.5 min-w-0">
                        <span
                          className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                            mInfo.started
                              ? "bg-[#22c55e] animate-pulse"
                              : "bg-[#f59e0b]"
                          }`}
                        />
                        <span
                          className={`text-[10.5px] font-medium truncate leading-tight ${
                            mInfo.started ? "text-[#86efac]" : "text-[#fcd34d]"
                          }`}
                        >
                          {mInfo.title || mInfo.playlist_id}
                        </span>
                      </div>
                    )}
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      </aside>

      {/* ── RIGHT WORKSPACE ─────────────────────────────────────────────────── */}
      <div className="flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden">
        {/* Minimal Unified Header + Tabs */}
        <header className="shrink-0 px-3.5 md:px-7 pt-3 md:pt-4 border-b border-white/[0.06] bg-[#101117]">
          <div className="flex items-center justify-between gap-2 md:gap-3 pb-3">
            <div className="flex items-center gap-2 md:gap-3 min-w-0">
              {selectedAccountObj && (
                <AccountAvatar account={selectedAccountObj} size="sm" />
              )}
              <h1 className="text-[16px] font-semibold tracking-[-0.015em] text-[#f4f4f6] truncate">
                {selectedAccountObj?.display_name ?? "Fortnite"}
              </h1>

              {currentStw?.has_access && currentStw.power && (
                <StwPowerBadge
                  power={currentStw.power}
                  size="md"
                  onClick={() => setSubTab("stw")}
                />
              )}

              {selectedMatchInfo?.in_match && (
                <button
                  type="button"
                  onClick={() => setSubTab("overview")}
                  className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-medium border cursor-pointer ${
                    selectedMatchInfo.started
                      ? "bg-[#22c55e]/10 text-[#86efac] border-[#22c55e]/25"
                      : "bg-[#f59e0b]/10 text-[#fcd34d] border-[#f59e0b]/25"
                  }`}
                >
                  <span
                    className={`w-1.5 h-1.5 rounded-full animate-pulse ${
                      selectedMatchInfo.started ? "bg-[#22c55e]" : "bg-[#f59e0b]"
                    }`}
                  />
                  <span className="truncate max-w-[180px]">
                    {selectedMatchInfo.title || selectedMatchInfo.playlist_id}
                  </span>
                </button>
              )}
            </div>

            <button
              type="button"
              onClick={handleRefreshActive}
              disabled={isBusy}
              title="Yenile"
              className="h-8 px-3 rounded-[7px] bg-white/[0.04] hover:bg-white/[0.09] border border-white/[0.07] text-[12px] text-[#c8cad6] hover:text-white font-medium flex items-center gap-1.5 transition-colors disabled:opacity-45 cursor-pointer"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${
                  isBusy || matchRefreshing ? "animate-spin" : ""
                }`}
              />
              <span>Yenile</span>
            </button>
          </div>

          <nav className="flex items-center gap-4 md:gap-6 -mb-px overflow-x-auto">
            {(
              [
                {
                  id: "overview",
                  label: "Genel Bakış",
                  liveDot: Boolean(selectedMatchInfo?.in_match),
                },
                {
                  id: "winterfest",
                  label: "Kış Festivali",
                  badge:
                    currentWinterfest?.active &&
                    currentWinterfest.remaining_keys > 0
                      ? currentWinterfest.remaining_keys
                      : undefined,
                },
                {
                  id: "status",
                  label: "Özel Durum",
                  liveDot: customStatuses.some((s) => s.state === "active"),
                  badge: customStatuses.length > 0 ? customStatuses.length : undefined,
                },
                {
                  id: "friends",
                  label: "Arkadaşlar",
                  badge: currentFriends?.incoming.length,
                },
                { id: "tools", label: "Araçlar" },
                { id: "stw", label: "Dünyayı Kurtar" },
              ] as Array<{
                id: HubTab;
                label: string;
                badge?: number;
                liveDot?: boolean;
              }>
            ).map((t) => {
              const active = subTab === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setSubTab(t.id)}
                  className={`relative pb-3 text-[13px] font-medium flex items-center gap-2 whitespace-nowrap transition-colors cursor-pointer ${
                    active
                      ? "text-white"
                      : "text-[#787b8a] hover:text-[#d4d6e0]"
                  }`}
                >
                  <span>{t.label}</span>
                  {t.liveDot && (
                    <span
                      className={`w-1.5 h-1.5 rounded-full ${
                        selectedMatchInfo?.started
                          ? "bg-[#22c55e] animate-pulse"
                          : "bg-[#f59e0b]"
                      }`}
                    />
                  )}
                  {t.badge !== undefined && t.badge > 0 && (
                    <span className="px-1.5 py-0.5 rounded-[5px] bg-white/[0.09] text-[#f4f4f6] text-[10.5px] font-semibold tabular-nums">
                      {t.badge}
                    </span>
                  )}
                  {active && (
                    <span className="absolute inset-x-0 bottom-0 h-[2px] bg-[#f4f4f6] rounded-t-full" />
                  )}
                </button>
              );
            })}
          </nav>
        </header>

        {/* Airy Scrollable Workspace */}
        <div className="flex-1 overflow-y-auto px-3.5 md:px-7 py-4 md:py-6">
          <div className="max-w-[1120px] space-y-5">
            {/* ═══════════════════════════════════════════════════════════════
                TAB 1: GENEL BAKIŞ (SADE, FERAH, SIFIR GÖZ YORMA)
               ═══════════════════════════════════════════════════════════════ */}
            {subTab === "overview" && (
              <div className="space-y-5">
                {/* 1. Canlı Maç Bilgileri */}
                <LiveMatchCard
                  account={selectedAccountObj}
                  matchInfo={selectedMatchInfo}
                  initialLoading={matchInitialLoading}
                  refreshing={matchRefreshing}
                  error={matchError}
                  autoRefresh={matchAutoRefresh}
                  onToggleAutoRefresh={() => setMatchAutoRefresh((v) => !v)}
                  onRefreshNow={() =>
                    selectedAccountId &&
                    loadMatchInfo(selectedAccountId, {
                      showInitialLoader: false,
                      manual: true,
                    })
                  }
                />

                {overviewLoading && !currentOverview ? (
                  <div className="rounded-[12px] bg-[#13141b] border border-white/[0.065] py-12 flex items-center justify-center gap-2.5 text-[13px] text-[#787b8a]">
                    <Loader2 className="w-4 h-4 animate-spin text-[#d4d6e0]" />
                    Yükleniyor...
                  </div>
                ) : currentOverview ? (
                  <>
                    {/* 2. Single Unified 4-Column Stat Bar (no crown clutter, no duplicate cards) */}
                    <section className="rounded-[12px] bg-[#13141b] border border-white/[0.065] grid grid-cols-2 lg:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-white/[0.06]">
                      {/* V-Bucks */}
                      <div className="px-5 py-4">
                        <div className="text-[11.5px] text-[#6d7080]">
                          V-Papel
                        </div>
                        <div className="text-[24px] font-semibold tracking-[-0.02em] text-[#f4f4f6] tabular-nums mt-1">
                          {currentOverview.vbucks.total.toLocaleString("tr-TR")}
                        </div>
                        <div className="text-[11px] text-[#5c6070] mt-1">
                          {currentOverview.vbucks.platform}
                        </div>
                      </div>

                      {/* Season Level */}
                      <div className="px-5 py-4">
                        <div className="text-[11.5px] text-[#6d7080]">
                          Sezon Seviyesi
                        </div>
                        <div className="flex items-center gap-2 mt-1">
                          <span className="text-[24px] font-semibold tracking-[-0.02em] text-[#f4f4f6] tabular-nums">
                            {currentOverview.br.season_level}
                          </span>
                          {currentOverview.br.book_purchased && (
                            <span className="text-[10.5px] font-medium px-1.5 py-0.5 rounded bg-[#22c55e]/10 text-[#86efac]">
                              Bilet
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-[#5c6070] tabular-nums mt-1">
                          Hesap Sv.{" "}
                          {currentOverview.br.account_level.toLocaleString("tr-TR")}
                        </div>
                      </div>

                      {/* Epic Rewards */}
                      <div className="px-5 py-4">
                        <div className="text-[11.5px] text-[#6d7080]">
                          Epic Ödülleri
                        </div>
                        {currentRewardsCrew && !currentRewardsCrew.rewards.error ? (
                          <>
                            <div className="text-[24px] font-semibold tracking-[-0.02em] text-[#f4f4f6] tabular-nums mt-1">
                              {currentRewardsCrew.rewards.available.toLocaleString(
                                "tr-TR",
                                {
                                  minimumFractionDigits: 2,
                                  maximumFractionDigits: 2,
                                }
                              )}
                              <span className="text-[12px] font-normal text-[#787b8a] ml-1">
                                {currentRewardsCrew.rewards.currency}
                              </span>
                            </div>
                            <div className="text-[11px] text-[#5c6070] tabular-nums mt-1">
                              {currentRewardsCrew.rewards.pending > 0
                                ? `+${currentRewardsCrew.rewards.pending.toFixed(
                                    2
                                  )} bekleyen`
                                : "Kullanılabilir"}
                            </div>
                          </>
                        ) : (
                          <div className="text-[14px] text-[#5c6070] mt-2">
                            {rewardsCrewLoading ? "..." : "—"}
                          </div>
                        )}
                      </div>

                      {/* Fortnite Crew */}
                      <div className="px-5 py-4">
                        <div className="text-[11.5px] text-[#6d7080]">
                          Fortnite Tayfa
                        </div>
                        {currentRewardsCrew ? (
                          <>
                            <div
                              className={`text-[20px] font-semibold tracking-[-0.02em] mt-1.5 ${
                                currentRewardsCrew.crew.is_active
                                  ? "text-[#86efac]"
                                  : "text-[#8d90a0]"
                              }`}
                            >
                              {currentRewardsCrew.crew.is_active
                                ? "Aktif"
                                : "Aktif Değil"}
                            </div>
                            <div className="text-[11px] text-[#5c6070] tabular-nums mt-1 truncate">
                              {currentRewardsCrew.crew.is_active &&
                              currentRewardsCrew.crew.end_date
                                ? `${formatDateTr(
                                    currentRewardsCrew.crew.end_date
                                  )} · ${currentRewardsCrew.crew.streak_months} ay`
                                : currentRewardsCrew.crew.has_history
                                ? `Toplam ${currentRewardsCrew.crew.total_months_owned} ay`
                                : "Abonelik yok"}
                            </div>
                          </>
                        ) : (
                          <div className="text-[14px] text-[#5c6070] mt-2">
                            {rewardsCrewLoading ? "..." : "—"}
                          </div>
                        )}
                      </div>
                    </section>

                    {/* 3. Compact Ranked Strip (only shown if player has ranked progress) */}
                    {rankedTracks.length > 0 && (
                      <section className="flex flex-wrap items-center gap-2">
                        {rankedTracks.map((tr) => (
                          <div
                            key={tr.ranking_type}
                            className="h-9 px-3.5 rounded-[9px] bg-[#13141b] border border-white/[0.065] inline-flex items-center gap-2.5 text-[12px]"
                          >
                            <span
                              className={`w-2 h-2 rounded-full shrink-0 ${rankDotColor(
                                tr.division
                              )}`}
                            />
                            <span className="text-[#787b8a]">
                              {tr.mode_label}
                            </span>
                            <span className="font-semibold text-[#f4f4f6]">
                              {tr.division_name}
                            </span>
                            <span className="text-[11px] text-[#6d7080] tabular-nums">
                              {tr.leaderboard_rank
                                ? `#${tr.leaderboard_rank.toLocaleString("tr-TR")}`
                                : `%${tr.progress_pct}`}
                            </span>
                          </div>
                        ))}
                      </section>
                    )}

                    {/* 4. Multi-Account V-Bucks (Quiet until scanned) */}
                    {accounts.length > 1 && (
                      <section className="rounded-[12px] bg-[#13141b] border border-white/[0.065] overflow-hidden">
                        <div className="px-5 py-3.5 flex items-center justify-between gap-3">
                          <div className="flex items-center gap-2.5">
                            <span className="text-[13.5px] font-semibold text-[#f4f4f6]">
                              Tüm Hesaplar V-Papel
                            </span>
                            {bulkVbucks && (
                              <span className="text-[13px] font-semibold text-[#38bdf8] tabular-nums">
                                {bulkVbucks.total_vbucks.toLocaleString("tr-TR")}
                              </span>
                            )}
                          </div>
                          <button
                            type="button"
                            onClick={() => void loadBulkVbucks()}
                            disabled={bulkLoading}
                            className="h-7.5 px-3 rounded-[7px] bg-[#f4f4f6] hover:bg-white text-[#0b0c10] text-[12px] font-semibold flex items-center gap-1.5 transition-colors disabled:opacity-45 cursor-pointer"
                          >
                            {bulkLoading && (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            )}
                            {bulkVbucks ? "Tekrar Tara" : "Hesapları Tara"}
                          </button>
                        </div>

                        {bulkVbucks && (
                          <div className="divide-y divide-white/[0.05] border-t border-white/[0.06]">
                            {bulkVbucks.accounts.map((row) => {
                              const pct =
                                bulkVbucks.total_vbucks > 0
                                  ? Math.round(
                                      (row.total / bulkVbucks.total_vbucks) * 100
                                    )
                                  : 0;
                              return (
                                <div
                                  key={row.account_id}
                                  className="px-5 py-2.5 flex items-center justify-between gap-4"
                                >
                                  <div className="flex items-center gap-2.5 min-w-0">
                                    {row.avatar_url ? (
                                      <img
                                        src={row.avatar_url}
                                        alt={row.display_name}
                                        className="w-6.5 h-6.5 rounded-[5px] object-cover bg-[#1b1d26]"
                                      />
                                    ) : (
                                      <div className="w-6.5 h-6.5 rounded-[5px] bg-[#20222e] flex items-center justify-center text-[10.5px] font-semibold text-[#c8cad6]">
                                        {row.display_name
                                          .slice(0, 1)
                                          .toUpperCase()}
                                      </div>
                                    )}
                                    <span className="text-[13px] font-medium text-[#e4e6ef] truncate">
                                      {row.display_name}
                                    </span>
                                    {row.error && (
                                      <span className="text-[11px] text-[#fca5a5] truncate">
                                        {row.error}
                                      </span>
                                    )}
                                  </div>
                                  <div className="flex items-center gap-3 shrink-0 tabular-nums">
                                    <div className="hidden sm:block w-24 h-1 rounded-full bg-white/[0.06] overflow-hidden">
                                      <div
                                        className="h-full rounded-full bg-[#38bdf8]"
                                        style={{
                                          width: `${Math.max(
                                            pct,
                                            row.total > 0 ? 3 : 0
                                          )}%`,
                                        }}
                                      />
                                    </div>
                                    <span className="text-[13px] font-semibold text-[#f4f4f6] min-w-[70px] text-right">
                                      {row.total.toLocaleString("tr-TR")}
                                    </span>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </section>
                    )}

                    {/* 5. Collapsible Season History (Hidden by default for clean calm overview) */}
                    {currentOverview.br.past_seasons.length > 0 && (
                      <section className="rounded-[12px] bg-[#13141b] border border-white/[0.065] overflow-hidden">
                        <button
                          type="button"
                          onClick={() => setSeasonsOpen((v) => !v)}
                          className="w-full px-5 py-3.5 flex items-center justify-between text-left hover:bg-white/[0.02] transition-colors cursor-pointer"
                        >
                          <div className="flex items-center gap-2.5">
                            <span className="text-[13.5px] font-semibold text-[#f4f4f6]">
                              Sezon Geçmişi
                            </span>
                            <span className="text-[11.5px] text-[#6d7080] tabular-nums">
                              {currentOverview.br.past_seasons.length} sezon
                            </span>
                          </div>
                          <div className="flex items-center gap-2.5 text-[11.5px] text-[#6d7080]">
                            <span className="hidden sm:inline">
                              Kuruluş: {formatDateTr(currentOverview.br.created_at)}
                            </span>
                            {seasonsOpen ? (
                              <ChevronUp className="w-4 h-4" />
                            ) : (
                              <ChevronDown className="w-4 h-4" />
                            )}
                          </div>
                        </button>

                        {seasonsOpen && (
                          <div className="border-t border-white/[0.06] overflow-x-auto">
                            <table className="w-full text-left text-[12.5px]">
                              <thead className="bg-[#0e0f14] text-[#6d7080] text-[11px]">
                                <tr>
                                  <th className="px-5 py-2.5 font-medium">
                                    Sezon
                                  </th>
                                  <th className="px-5 py-2.5 font-medium">
                                    Seviye
                                  </th>
                                  <th className="px-5 py-2.5 font-medium">
                                    Galibiyet
                                  </th>
                                  <th className="px-5 py-2.5 font-medium">
                                    Savaş Bileti
                                  </th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-white/[0.05]">
                                {currentOverview.br.past_seasons.map((s) => (
                                  <tr
                                    key={s.season_number}
                                    className="hover:bg-white/[0.02]"
                                  >
                                    <td className="px-5 py-2.5 font-medium text-[#e4e6ef] tabular-nums">
                                      Sezon {s.season_number}
                                    </td>
                                    <td className="px-5 py-2.5 text-[#b4b7c5] tabular-nums">
                                      Sv. {s.season_level}
                                    </td>
                                    <td className="px-5 py-2.5 text-[#b4b7c5] tabular-nums">
                                      {s.num_wins.toLocaleString("tr-TR")}
                                    </td>
                                    <td className="px-5 py-2.5">
                                      <span
                                        className={`text-[11.5px] font-medium ${
                                          s.purchased_vip
                                            ? "text-[#86efac]"
                                            : "text-[#5c6070]"
                                        }`}
                                      >
                                        {s.purchased_vip ? "Sahip" : "—"}
                                      </span>
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        )}
                      </section>
                    )}
                  </>
                ) : null}
              </div>
            )}

            {/* ═══════════════════════════════════════════════════════════════
                TAB 2: KIŞ FESTİVALİ
               ═══════════════════════════════════════════════════════════════ */}
            {subTab === "winterfest" && (
              <div className="space-y-4">
                <section className="rounded-[12px] bg-[#13141b] border border-white/[0.065] px-5 py-4 flex flex-wrap items-center justify-between gap-4">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px]">
                    <span className="font-semibold text-[#f4f4f6] inline-flex items-center gap-2">
                      <Snowflake className="w-4 h-4 text-[#38bdf8]" />
                      Kış Festivali 2026
                    </span>
                    {currentWinterfest?.active && (
                      <>
                        <span className="text-white/15">·</span>
                        <span className="inline-flex items-center gap-1 text-[#fcd34d] font-medium tabular-nums">
                          <KeyRound className="w-3.5 h-3.5" />
                          {currentWinterfest.remaining_keys} anahtar
                        </span>
                        <span className="text-white/15">·</span>
                        <span className="text-[#8d90a0] tabular-nums">
                          {currentWinterfest.claimed_count} /{" "}
                          {currentWinterfest.max_keys}
                        </span>
                      </>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={handleBulkWinterfest}
                    disabled={bulkWinterfestLoading}
                    className="h-8 px-3.5 rounded-[7px] bg-[#f4f4f6] hover:bg-white disabled:opacity-45 text-[#0b0c10] text-[12px] font-semibold flex items-center gap-1.5 transition-colors cursor-pointer"
                  >
                    {bulkWinterfestLoading ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Gift className="w-3.5 h-3.5" />
                    )}
                    Toplu Aç ({accounts.length})
                  </button>
                </section>

                {bulkWinterfest && (
                  <section className="rounded-[12px] bg-[#13141b] border border-white/[0.065] overflow-hidden">
                    <div className="px-5 py-3 border-b border-white/[0.06] flex items-center justify-between text-[12.5px]">
                      <span className="font-semibold text-[#f4f4f6]">
                        Sonuçlar
                      </span>
                      <button
                        type="button"
                        onClick={() => setBulkWinterfest(null)}
                        className="text-[#787b8a] hover:text-white cursor-pointer"
                      >
                        Kapat
                      </button>
                    </div>
                    <div className="divide-y divide-white/[0.05]">
                      {bulkWinterfest.map((row) => (
                        <div
                          key={row.account_id}
                          className="px-5 py-2.5 flex items-center justify-between gap-3 text-[12.5px]"
                        >
                          <span className="font-medium text-[#e4e6ef] truncate">
                            {row.display_name}
                          </span>
                          <span
                            className={`text-[12px] ${
                              row.error
                                ? "text-[#fca5a5]"
                                : row.claimed_now.length > 0
                                ? "text-[#86efac]"
                                : "text-[#787b8a]"
                            }`}
                          >
                            {row.summary}
                          </span>
                        </div>
                      ))}
                    </div>
                  </section>
                )}

                {winterfestLoading && !currentWinterfest ? (
                  <div className="rounded-[12px] bg-[#13141b] border border-white/[0.065] py-12 flex items-center justify-center gap-2 text-[13px] text-[#787b8a]">
                    <Loader2 className="w-4 h-4 animate-spin text-[#d4d6e0]" />
                    Yükleniyor...
                  </div>
                ) : currentWinterfest && !currentWinterfest.active ? (
                  <div className="rounded-[12px] bg-[#13141b] border border-white/[0.065] py-10 px-6 text-center text-[13px] text-[#787b8a]">
                    {currentWinterfest.error ||
                      "Aktif Kış Festivali etkinliği bulunamadı."}
                  </div>
                ) : currentWinterfest ? (
                  <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-5 gap-3">
                    {currentWinterfest.cards.map((card) => {
                      const isClaiming = claimingNodeId === card.node_id;
                      return (
                        <div
                          key={card.node_id}
                          className={`rounded-[10px] bg-[#13141b] border overflow-hidden flex flex-col ${
                            card.claimed
                              ? "border-[#22c55e]/25"
                              : card.can_claim
                              ? "border-white/[0.15]"
                              : "border-white/[0.065]"
                          }`}
                        >
                          <div className="relative aspect-square bg-[#0e0f14] flex items-center justify-center p-3.5 border-b border-white/[0.05]">
                            <img
                              src={card.icon_url}
                              alt={card.name}
                              loading="lazy"
                              className={`w-full h-full object-contain ${
                                card.locked ? "opacity-35 grayscale" : ""
                              }`}
                            />
                            <span className="absolute top-2 left-2 px-1.5 py-0.5 rounded bg-[#0c0d11]/90 text-[10px] font-mono text-[#a8abb8]">
                              {card.code}
                            </span>
                            {card.claimed && (
                              <span className="absolute top-2 right-2 w-5 h-5 rounded-full bg-[#22c55e] text-[#0b0c10] flex items-center justify-center">
                                <Check className="w-3 h-3 stroke-[2.6]" />
                              </span>
                            )}
                          </div>

                          <div className="p-3 flex-1 flex flex-col justify-between gap-2.5">
                            <div className="text-[12.5px] font-medium text-[#f4f4f6] truncate">
                              {card.name}
                            </div>

                            {card.claimed ? (
                              <div className="h-7 rounded-[6px] bg-[#22c55e]/10 text-[#86efac] text-[11px] font-medium flex items-center justify-center">
                                Alındı
                              </div>
                            ) : card.locked ? (
                              <div className="h-7 rounded-[6px] bg-[#0e0f14] text-[#606474] text-[11px] flex items-center justify-center gap-1">
                                <Lock className="w-3 h-3" />
                                {card.req_claimed} gerekli
                              </div>
                            ) : card.can_claim ? (
                              <button
                                type="button"
                                onClick={() => handleClaimWinterfestCard(card)}
                                disabled={claimingNodeId !== null}
                                className="h-7 rounded-[6px] bg-[#f4f4f6] hover:bg-white disabled:opacity-45 text-[#0b0c10] text-[11.5px] font-semibold flex items-center justify-center gap-1 cursor-pointer"
                              >
                                {isClaiming && (
                                  <Loader2 className="w-3 h-3 animate-spin" />
                                )}
                                Aç
                              </button>
                            ) : (
                              <div className="h-7 rounded-[6px] bg-[#0e0f14] text-[#5c6070] text-[11px] flex items-center justify-center">
                                Anahtar yok
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            )}

            {/* ═══════════════════════════════════════════════════════════════
                TAB 2.5: FORTNITE ÖZEL DURUM (EOS STOMP)
               ═══════════════════════════════════════════════════════════════ */}
            {subTab === "status" && (
              <CustomStatusPanel
                accounts={accounts}
                selectedAccountId={selectedAccountId}
                onSelectAccount={(id) => setSelectedAccountId(id)}
                statuses={customStatuses}
                onStatusesChange={onCustomStatusesChange}
                onNotify={onNotify}
              />
            )}

            {/* ═══════════════════════════════════════════════════════════════
                TAB 3: ARKADAŞLAR
               ═══════════════════════════════════════════════════════════════ */}
            {subTab === "friends" && (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2.5">
                  <div className="inline-flex items-center p-0.5 rounded-[8px] bg-[#13141b] border border-white/[0.065]">
                    {(
                      [
                        {
                          id: "friends",
                          label: "Arkadaşlar",
                          count: currentFriends?.friends.length ?? 0,
                        },
                        {
                          id: "incoming",
                          label: "Gelen",
                          count: currentFriends?.incoming.length ?? 0,
                        },
                        {
                          id: "outgoing",
                          label: "Giden",
                          count: currentFriends?.outgoing.length ?? 0,
                        },
                      ] as Array<{
                        id: FriendsSubTab;
                        label: string;
                        count: number;
                      }>
                    ).map((tab) => {
                      const active = friendsFilter === tab.id;
                      return (
                        <button
                          key={tab.id}
                          type="button"
                          onClick={() => setFriendsFilter(tab.id)}
                          className={`h-7.5 px-3 rounded-[6px] text-[12px] font-medium flex items-center gap-1.5 transition-colors cursor-pointer ${
                            active
                              ? "bg-white/[0.1] text-white"
                              : "text-[#787b8a] hover:text-[#d4d6e0]"
                          }`}
                        >
                          <span>{tab.label}</span>
                          <span className="text-[11px] tabular-nums text-[#787b8a]">
                            {tab.count}
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  <div className="flex flex-wrap items-center gap-2 flex-1 justify-end">
                    <div className="relative w-48">
                      <Search className="w-3.5 h-3.5 text-[#606474] absolute left-2.5 top-1/2 -translate-y-1/2" />
                      <input
                        type="text"
                        value={friendsSearch}
                        onChange={(e) => setFriendsSearch(e.target.value)}
                        placeholder="Ara..."
                        className="w-full h-8.5 pl-8 pr-3 rounded-[7px] bg-[#13141b] border border-white/[0.08] text-[12px] text-[#f4f4f6] placeholder:text-[#5c6070] focus:outline-none focus:border-white/[0.22]"
                      />
                    </div>

                    <div ref={userSearchBoxRef} className="relative flex items-center gap-1.5">
                      <div className="relative w-56">
                        <input
                          type="text"
                          value={addFriendInput}
                          onFocus={() => {
                            if (addFriendInput.trim().length >= 2) {
                              setUserSearchOpen(true);
                            }
                          }}
                          onChange={(e) => {
                            const val = e.target.value;
                            setAddFriendInput(val);
                            setUserSearchOpen(val.trim().length >= 2);
                          }}
                          onKeyDown={(e) => {
                            if (e.key === "Escape") {
                              setUserSearchOpen(false);
                              return;
                            }
                            if (userSearchOpen && userSearchResults.length > 0) {
                              if (e.key === "ArrowDown") {
                                e.preventDefault();
                                setUserSearchActiveIdx((prev) =>
                                  prev < userSearchResults.length - 1 ? prev + 1 : 0
                                );
                                return;
                              }
                              if (e.key === "ArrowUp") {
                                e.preventDefault();
                                setUserSearchActiveIdx((prev) =>
                                  prev > 0 ? prev - 1 : userSearchResults.length - 1
                                );
                                return;
                              }
                              if (e.key === "Enter" && userSearchActiveIdx >= 0) {
                                const picked = userSearchResults[userSearchActiveIdx];
                                if (picked) {
                                  e.preventDefault();
                                  const isAlreadyFriend = currentFriends?.friends.some(
                                    (f) => f.account_id === picked.account_id
                                  );
                                  const isAlreadyOutgoing = currentFriends?.outgoing.some(
                                    (f) => f.account_id === picked.account_id
                                  );
                                  if (!isAlreadyFriend && !isAlreadyOutgoing) {
                                    handleAddFriend({
                                      id: picked.account_id,
                                      displayName: picked.display_name,
                                    });
                                  }
                                  return;
                                }
                              }
                            }
                            if (e.key === "Enter") handleAddFriend();
                          }}
                          placeholder="Epic kullanıcı adı ara ve ekle..."
                          className="w-full h-8.5 pl-3 pr-7 rounded-[7px] bg-[#13141b] border border-white/[0.08] text-[12px] text-[#f4f4f6] placeholder:text-[#5c6070] focus:outline-none focus:border-white/[0.24]"
                        />
                        {userSearchLoading ? (
                          <Loader2 className="w-3.5 h-3.5 text-[#787b8a] animate-spin absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                        ) : addFriendInput ? (
                          <button
                            type="button"
                            onClick={() => {
                              setAddFriendInput("");
                              setUserSearchResults([]);
                              setUserSearchOpen(false);
                            }}
                            className="absolute right-2 top-1/2 -translate-y-1/2 text-[#6a6e7e] hover:text-white cursor-pointer"
                            title="Temizle"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        ) : null}

                        {userSearchOpen && addFriendInput.trim().length >= 2 && (
                          <div className="absolute right-0 top-full mt-1.5 w-[310px] max-w-[calc(100vw-2rem)] z-40 rounded-[10px] bg-[#13141b] border border-white/[0.11] shadow-[0_18px_44px_rgba(0,0,0,0.62)] overflow-hidden">
                            <div className="px-3 py-1.5 border-b border-white/[0.06] flex items-center justify-between text-[10.5px] font-medium text-[#787b8a] bg-[#0f1016]">
                              <span>Epic Kullanıcıları</span>
                              {userSearchLoading ? (
                                <span className="inline-flex items-center gap-1 text-[#9ca0b0]">
                                  <Loader2 className="w-3 h-3 animate-spin" />
                                  Aranıyor...
                                </span>
                              ) : (
                                <span className="tabular-nums">
                                  {userSearchResults.length} sonuç
                                </span>
                              )}
                            </div>

                            {userSearchResults.length === 0 && !userSearchLoading ? (
                              <div className="px-3 py-4 text-center text-[11.5px] text-[#6d7080]">
                                "{addFriendInput.trim()}" ile eşleşen Epic hesabı bulunamadı.
                              </div>
                            ) : (
                              <div className="max-h-[268px] overflow-y-auto divide-y divide-white/[0.04]">
                                {userSearchResults.map((u, idx) => {
                                  const isAlreadyFriend = currentFriends?.friends.some(
                                    (f) => f.account_id === u.account_id
                                  );
                                  const isAlreadyOutgoing = currentFriends?.outgoing.some(
                                    (f) => f.account_id === u.account_id
                                  );
                                  const isIncoming = currentFriends?.incoming.some(
                                    (f) => f.account_id === u.account_id
                                  );
                                  const isRowBusy = addingSuggestedId === u.account_id;
                                  const isActive = idx === userSearchActiveIdx;
                                  const qTrim = addFriendInput.trim();
                                  const matchPos = u.display_name
                                    .toLowerCase()
                                    .indexOf(qTrim.toLowerCase());

                                  return (
                                    <div
                                      key={u.account_id}
                                      onMouseEnter={() => setUserSearchActiveIdx(idx)}
                                      onMouseDown={(e) => {
                                        e.preventDefault();
                                        if (isAlreadyFriend || isAlreadyOutgoing || isRowBusy) {
                                          return;
                                        }
                                        handleAddFriend({
                                          id: u.account_id,
                                          displayName: u.display_name,
                                        });
                                      }}
                                      className={`px-3 py-2 flex items-center justify-between gap-2.5 transition-colors ${
                                        isAlreadyFriend || isAlreadyOutgoing
                                          ? "opacity-70 cursor-default"
                                          : "cursor-pointer"
                                      } ${
                                        isActive
                                          ? "bg-white/[0.07]"
                                          : "hover:bg-white/[0.04]"
                                      }`}
                                    >
                                      <div className="flex items-center gap-2.5 min-w-0">
                                        {u.avatar_url ? (
                                          <img
                                            src={u.avatar_url}
                                            alt={u.display_name}
                                            loading="lazy"
                                            className="w-7 h-7 rounded-[6px] object-cover bg-[#1b1d26] shrink-0"
                                          />
                                        ) : (
                                          <div className="w-7 h-7 rounded-[6px] bg-[#20222e] flex items-center justify-center text-[11px] font-semibold text-[#c8cad6] shrink-0">
                                            {u.display_name.slice(0, 1).toUpperCase()}
                                          </div>
                                        )}

                                        <div className="min-w-0">
                                          <div className="text-[12.5px] text-[#cfd2dc] truncate leading-tight">
                                            {matchPos >= 0 ? (
                                              <>
                                                {u.display_name.slice(0, matchPos)}
                                                <span className="text-white font-semibold">
                                                  {u.display_name.slice(
                                                    matchPos,
                                                    matchPos + qTrim.length
                                                  )}
                                                </span>
                                                {u.display_name.slice(matchPos + qTrim.length)}
                                              </>
                                            ) : (
                                              <span className="text-white font-medium">
                                                {u.display_name}
                                              </span>
                                            )}
                                          </div>
                                          <div className="flex items-center gap-1.5 mt-0.5 text-[10px] text-[#787b8a]">
                                            {u.match_type === "exact" && (
                                              <span className="text-[#86efac]">Tam eşleşme</span>
                                            )}
                                            {u.epic_mutual && (
                                              <span className="text-[#93c5fd]">Ortak arkadaş</span>
                                            )}
                                            {u.match_type !== "exact" && !u.epic_mutual && (
                                              <span>Epic Games</span>
                                            )}
                                          </div>
                                        </div>
                                      </div>

                                      <div className="shrink-0">
                                        {isAlreadyFriend ? (
                                          <span className="px-2 py-0.5 rounded bg-emerald-500/12 border border-emerald-500/25 text-emerald-300 text-[10.5px] font-medium">
                                            Arkadaş
                                          </span>
                                        ) : isAlreadyOutgoing ? (
                                          <span className="px-2 py-0.5 rounded bg-amber-500/12 border border-amber-500/25 text-amber-300 text-[10.5px] font-medium">
                                            İstek yollandı
                                          </span>
                                        ) : isIncoming ? (
                                          <span className="px-2 py-1 rounded-[6px] bg-sky-500/15 border border-sky-500/30 text-sky-300 text-[10.5px] font-semibold inline-flex items-center gap-1">
                                            {isRowBusy ? (
                                              <Loader2 className="w-3 h-3 animate-spin" />
                                            ) : (
                                              <Check className="w-3 h-3" />
                                            )}
                                            Kabul Et
                                          </span>
                                        ) : (
                                          <span className="px-2 py-1 rounded-[6px] bg-white/[0.08] hover:bg-white/[0.14] text-[#f4f4f6] text-[10.5px] font-semibold inline-flex items-center gap-1">
                                            {isRowBusy ? (
                                              <Loader2 className="w-3 h-3 animate-spin" />
                                            ) : (
                                              <UserPlus className="w-3 h-3" />
                                            )}
                                            Ekle
                                          </span>
                                        )}
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        )}
                      </div>

                      <button
                        type="button"
                        onClick={() => handleAddFriend()}
                        disabled={addingFriend || !addFriendInput.trim()}
                        className="h-8.5 px-3 rounded-[7px] bg-[#f4f4f6] hover:bg-white text-[#0b0c10] text-[12px] font-semibold flex items-center gap-1.5 disabled:opacity-40 cursor-pointer"
                      >
                        {addingFriend ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <UserPlus className="w-3.5 h-3.5" />
                        )}
                        Ekle
                      </button>
                    </div>
                  </div>
                </div>

                {friendsLoading && !currentFriends ? (
                  <div className="rounded-[12px] bg-[#13141b] border border-white/[0.065] py-12 flex items-center justify-center gap-2 text-[13px] text-[#787b8a]">
                    <Loader2 className="w-4 h-4 animate-spin text-[#d4d6e0]" />
                    Yükleniyor...
                  </div>
                ) : visibleFriends.length === 0 ? (
                  <div className="rounded-[12px] bg-[#13141b] border border-white/[0.065] py-10 text-center text-[13px] text-[#6d7080]">
                    Kayıt bulunamadı.
                  </div>
                ) : (
                  <div className="rounded-[12px] bg-[#13141b] border border-white/[0.065] divide-y divide-white/[0.05]">
                    {visibleFriends.map((f) => {
                      const busy = busyFriendId === f.account_id;
                      const confirming = confirmRemoveId === f.account_id;
                      return (
                        <div
                          key={f.account_id}
                          className="px-4 py-2.5 flex items-center justify-between gap-3 hover:bg-white/[0.02]"
                        >
                          <div className="flex items-center gap-3 min-w-0">
                            {f.avatar_url ? (
                              <img
                                src={f.avatar_url}
                                alt={f.display_name}
                                loading="lazy"
                                className="w-8 h-8 rounded-[6px] object-cover bg-[#1b1d26] shrink-0"
                              />
                            ) : (
                              <div className="w-8 h-8 rounded-[6px] bg-[#20222e] flex items-center justify-center text-[11.5px] font-semibold text-[#c8cad6] shrink-0">
                                {f.display_name.slice(0, 1).toUpperCase()}
                              </div>
                            )}

                            <div className="min-w-0">
                              <div className="flex items-center gap-2">
                                <span className="text-[13px] font-medium text-[#f4f4f6] truncate">
                                  {f.display_name}
                                </span>
                                {f.favorite && (
                                  <Star className="w-3 h-3 text-[#f59e0b] fill-[#f59e0b] shrink-0" />
                                )}
                                {f.alias && (
                                  <span className="text-[11px] px-1.5 py-0.5 rounded bg-white/[0.06] text-[#b4b7c5] truncate max-w-[140px]">
                                    {f.alias}
                                  </span>
                                )}
                              </div>
                              {f.note && (
                                <div className="text-[11px] text-[#787b8a] truncate mt-0.5">
                                  {f.note}
                                </div>
                              )}
                            </div>
                          </div>

                          <div className="flex items-center gap-1.5 shrink-0">
                            {f.status === "incoming" && (
                              <>
                                <button
                                  type="button"
                                  onClick={() => handleAcceptFriend(f)}
                                  disabled={busy}
                                  className="h-7 px-2.5 rounded-[6px] bg-[#f4f4f6] hover:bg-white text-[#0b0c10] text-[11.5px] font-semibold cursor-pointer"
                                >
                                  Kabul
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleRemoveFriend(f)}
                                  disabled={busy}
                                  className="h-7 px-2.5 rounded-[6px] bg-white/[0.05] hover:bg-[#ef4444]/15 text-[#9a9ca8] hover:text-[#fca5a5] text-[11.5px] cursor-pointer"
                                >
                                  Reddet
                                </button>
                              </>
                            )}

                            {f.status === "outgoing" && (
                              <button
                                type="button"
                                onClick={() => handleRemoveFriend(f)}
                                disabled={busy}
                                className="h-7 px-2.5 rounded-[6px] bg-white/[0.05] hover:bg-[#ef4444]/15 text-[#9a9ca8] hover:text-[#fca5a5] text-[11.5px] cursor-pointer"
                              >
                                İptal
                              </button>
                            )}

                            {f.status === "friend" && (
                              <>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setEditingFriend(f);
                                    setEditAlias(f.alias);
                                    setEditNote(f.note);
                                  }}
                                  title="Düzenle"
                                  className="h-7 w-7 rounded-[6px] hover:bg-white/[0.08] text-[#787b8a] hover:text-white flex items-center justify-center cursor-pointer"
                                >
                                  <Pencil className="w-3.5 h-3.5" />
                                </button>

                                {confirming ? (
                                  <div className="flex items-center gap-1">
                                    <button
                                      type="button"
                                      onClick={() => handleRemoveFriend(f)}
                                      disabled={busy}
                                      className="h-7 px-2.5 rounded-[6px] bg-[#ef4444] text-white text-[11.5px] font-semibold cursor-pointer"
                                    >
                                      Sil
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setConfirmRemoveId(null)}
                                      className="h-7 w-7 rounded-[6px] bg-white/[0.06] text-[#9a9ca8] flex items-center justify-center cursor-pointer"
                                    >
                                      <X className="w-3.5 h-3.5" />
                                    </button>
                                  </div>
                                ) : (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setConfirmRemoveId(f.account_id)
                                    }
                                    title="Çıkar"
                                    className="h-7 w-7 rounded-[6px] hover:bg-[#ef4444]/15 text-[#787b8a] hover:text-[#fca5a5] flex items-center justify-center cursor-pointer"
                                  >
                                    <UserMinus className="w-3.5 h-3.5" />
                                  </button>
                                )}
                              </>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {/* ═══════════════════════════════════════════════════════════════
                TAB 4: ARAÇLAR (SAC · KOD · BAN · HEDİYELER)
               ═══════════════════════════════════════════════════════════════ */}
            {subTab === "tools" && (
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                {/* SAC */}
                <section className="rounded-[12px] bg-[#13141b] border border-white/[0.065] p-5 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="text-[13.5px] font-semibold text-[#f4f4f6] flex items-center gap-2">
                      <Tag className="w-4 h-4 text-[#8d90a0]" />
                      Üretici Kodu (SAC)
                    </h2>
                    {currentOverview?.sac_code && (
                      <span className="text-[11px] px-2 py-0.5 rounded bg-white/[0.06] text-[#e4e6ef] font-medium">
                        {currentOverview.sac_code}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={sacInput}
                      onChange={(e) => setSacInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") handleSaveSac();
                      }}
                      placeholder="Üretici kodu..."
                      className="flex-1 h-9 px-3 rounded-[7px] bg-[#0e0f14] border border-white/[0.08] text-[12.5px] text-[#f4f4f6] placeholder:text-[#5c6070] focus:outline-none focus:border-white/[0.22]"
                    />
                    <button
                      type="button"
                      onClick={() => handleSaveSac()}
                      disabled={savingSac}
                      className="h-9 px-4 rounded-[7px] bg-[#f4f4f6] hover:bg-white text-[#0b0c10] text-[12px] font-semibold disabled:opacity-45 cursor-pointer"
                    >
                      {savingSac ? "..." : "Kaydet"}
                    </button>
                    {currentOverview?.sac_code && (
                      <button
                        type="button"
                        onClick={() => handleSaveSac("")}
                        disabled={savingSac}
                        className="h-9 px-3 rounded-[7px] bg-white/[0.05] hover:bg-white/[0.1] text-[#b4b7c5] text-[12px] cursor-pointer"
                      >
                        Kaldır
                      </button>
                    )}
                  </div>
                </section>

                {/* Redeem Code */}
                <section className="rounded-[12px] bg-[#13141b] border border-white/[0.065] p-5 space-y-3">
                  <h2 className="text-[13.5px] font-semibold text-[#f4f4f6] flex items-center gap-2">
                    <Ticket className="w-4 h-4 text-[#8d90a0]" />
                    Kod Kullan
                  </h2>
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={redeemInput}
                      onChange={(e) => setRedeemInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") handleRedeemCode();
                      }}
                      placeholder="XXXXX-XXXXX-XXXXX-XXXXX"
                      className="flex-1 h-9 px-3 rounded-[7px] bg-[#0e0f14] border border-white/[0.08] text-[12.5px] font-mono text-[#f4f4f6] placeholder:text-[#5c6070] focus:outline-none focus:border-white/[0.22]"
                    />
                    <button
                      type="button"
                      onClick={handleRedeemCode}
                      disabled={redeeming || !redeemInput.trim()}
                      className="h-9 px-4 rounded-[7px] bg-[#f4f4f6] hover:bg-white text-[#0b0c10] text-[12px] font-semibold disabled:opacity-40 cursor-pointer"
                    >
                      {redeeming ? "..." : "Kullan"}
                    </button>
                  </div>
                  {redeemResult && (
                    <div className="rounded-[8px] bg-[#22c55e]/10 border border-[#22c55e]/25 px-3 py-2 text-[12px] text-[#86efac]">
                      {redeemResult.title}
                    </div>
                  )}
                </section>

                {/* Ban Check */}
                <section className="rounded-[12px] bg-[#13141b] border border-white/[0.065] p-5 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="text-[13.5px] font-semibold text-[#f4f4f6] flex items-center gap-2">
                      {liveBan?.is_banned ? (
                        <ShieldAlert className="w-4 h-4 text-[#ef4444]" />
                      ) : (
                        <ShieldCheck className="w-4 h-4 text-[#22c55e]" />
                      )}
                      Yasaklama Durumu
                    </h2>
                    <button
                      type="button"
                      onClick={handleCheckBan}
                      disabled={checkingBan}
                      className="h-7.5 px-2.5 rounded-[6px] bg-white/[0.05] hover:bg-white/[0.1] text-[11.5px] text-[#d4d6e0] flex items-center gap-1.5 cursor-pointer"
                    >
                      <RefreshCw
                        className={`w-3 h-3 ${checkingBan ? "animate-spin" : ""}`}
                      />
                      Sorgula
                    </button>
                  </div>

                  {liveBan ? (
                    liveBan.is_banned ? (
                      <div className="rounded-[8px] bg-[#ef4444]/10 border border-[#ef4444]/25 p-3 text-[12px] space-y-1">
                        <div className="font-semibold text-[#fca5a5]">
                          Aktif yasaklama tespit edildi
                        </div>
                        {liveBan.ban_reasons.length > 0 && (
                          <div className="text-[#d4d6e0]">
                            {liveBan.ban_reasons.join(", ")}
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="rounded-[8px] bg-[#22c55e]/8 border border-[#22c55e]/20 px-3.5 py-2.5 text-[12px] flex items-center justify-between">
                        <span className="text-[#86efac] font-medium">
                          Hesap temiz
                        </span>
                        <span className="text-[#6d7080] tabular-nums">
                          Geçmiş: {liveBan.ban_count}
                        </span>
                      </div>
                    )
                  ) : (
                    <div className="text-[12px] text-[#6d7080]">—</div>
                  )}
                </section>

                {/* Gift History */}
                <section className="rounded-[12px] bg-[#13141b] border border-white/[0.065] p-5 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="text-[13.5px] font-semibold text-[#f4f4f6] flex items-center gap-2">
                      <Gift className="w-4 h-4 text-[#8d90a0]" />
                      Hediyeler
                    </h2>
                    {currentOverview && (
                      <div className="inline-flex items-center p-0.5 rounded-[6px] bg-[#0e0f14] border border-white/[0.06]">
                        <button
                          type="button"
                          onClick={() => setGiftTab("sent")}
                          className={`h-6.5 px-2.5 rounded-[5px] text-[11px] font-medium cursor-pointer ${
                            giftTab === "sent"
                              ? "bg-white/[0.1] text-white"
                              : "text-[#787b8a]"
                          }`}
                        >
                          Giden ({currentOverview.gifts.num_sent})
                        </button>
                        <button
                          type="button"
                          onClick={() => setGiftTab("received")}
                          className={`h-6.5 px-2.5 rounded-[5px] text-[11px] font-medium cursor-pointer ${
                            giftTab === "received"
                              ? "bg-white/[0.1] text-white"
                              : "text-[#787b8a]"
                          }`}
                        >
                          Gelen ({currentOverview.gifts.num_received})
                        </button>
                      </div>
                    )}
                  </div>

                  {currentOverview && (() => {
                    const list =
                      giftTab === "sent"
                        ? currentOverview.gifts.sent_records
                        : currentOverview.gifts.received_records;
                    if (list.length === 0) {
                      return (
                        <div className="text-[12px] text-[#6d7080] py-3 text-center">
                          Kayıt yok
                        </div>
                      );
                    }
                    return (
                      <div className="max-h-48 overflow-y-auto divide-y divide-white/[0.05] rounded-[8px] border border-white/[0.06] bg-[#0e0f14]">
                        {list.map((g, idx) => (
                          <div
                            key={`${g.account_id}_${idx}`}
                            className="px-3.5 py-2 flex items-center justify-between gap-2 text-[12px]"
                          >
                            <span className="text-[#e4e6ef] truncate">
                              {g.display_name}
                            </span>
                            <span className="text-[#6d7080] tabular-nums shrink-0 text-[11px]">
                              {formatDateTimeTr(g.date)}
                            </span>
                          </div>
                        ))}
                      </div>
                    );
                  })()}
                </section>
              </div>
            )}

            {/* ═══════════════════════════════════════════════════════════════
                TAB 5: DÜNYAYI KURTAR (STW)
               ═══════════════════════════════════════════════════════════════ */}
            {subTab === "stw" && (
              <div className="space-y-4">
                {stwLoading && !currentStw ? (
                  <div className="rounded-[12px] bg-[#13141b] border border-white/[0.065] py-12 flex items-center justify-center gap-2 text-[13px] text-[#787b8a]">
                    <Loader2 className="w-4 h-4 animate-spin text-[#d4d6e0]" />
                    Yükleniyor...
                  </div>
                ) : currentStw ? (
                  <>
                    {/* STW Power Level Hero Breakdown */}
                    {currentStw.has_access && currentStw.power && (
                      <StwPowerHeroCard
                        power={currentStw.power}
                        commanderLevel={currentStw.commander_level}
                      />
                    )}

                    {/* Unified STW Summary Bar */}
                    <section className="rounded-[12px] bg-[#13141b] border border-white/[0.065] grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 divide-y sm:divide-y-0 sm:divide-x divide-white/[0.06]">
                      <div className="px-4 py-3.5">
                        <div className="text-[11px] text-[#6d7080]">Kurucu</div>
                        <div
                          className={`text-[15px] font-semibold mt-1 ${
                            currentStw.is_founder
                              ? "text-[#86efac]"
                              : "text-[#787b8a]"
                          }`}
                        >
                          {currentStw.is_founder ? "Evet" : "Hayır"}
                        </div>
                      </div>
                      <div className="px-4 py-3.5">
                        <div className="text-[11px] text-[#6d7080]">Komutan</div>
                        <div className="text-[17px] font-semibold text-[#f4f4f6] tabular-nums mt-0.5">
                          Sv. {currentStw.commander_level}
                        </div>
                      </div>
                      <div className="px-4 py-3.5">
                        <div className="text-[11px] text-[#6d7080]">Giriş</div>
                        <div className="text-[17px] font-semibold text-[#f4f4f6] tabular-nums mt-0.5">
                          {currentStw.days_logged} gün
                        </div>
                      </div>
                      <div className="px-4 py-3.5">
                        <div className="text-[11px] text-[#6d7080]">
                          Koleksiyon
                        </div>
                        <div className="text-[17px] font-semibold text-[#f4f4f6] tabular-nums mt-0.5">
                          Sv. {currentStw.collection_book_level}
                        </div>
                      </div>
                      <div className="px-4 py-3.5">
                        <div className="text-[11px] text-[#6d7080]">Bölge</div>
                        <div className="text-[17px] font-semibold text-[#f4f4f6] tabular-nums mt-0.5">
                          {currentStw.zones_completed.toLocaleString("tr-TR")}
                        </div>
                      </div>
                      <div className="px-4 py-3.5">
                        <div className="text-[11px] text-[#6d7080]">
                          Cephanelik
                        </div>
                        <div className="text-[17px] font-semibold text-[#f4f4f6] tabular-nums mt-0.5">
                          {currentStw.armory_count.toLocaleString("tr-TR")}
                        </div>
                      </div>
                    </section>

                    {/* F.O.R.T. */}
                    <section className="rounded-[12px] bg-[#13141b] border border-white/[0.065] p-5 space-y-3.5">
                      <div className="flex items-center justify-between gap-2">
                        <h2 className="text-[13.5px] font-semibold text-[#f4f4f6]">
                          F.O.R.T.
                        </h2>
                        <span className="text-[11.5px] text-[#6d7080] tabular-nums">
                          Araştırma Puanı:{" "}
                          <span className="text-[#c8cad6]">
                            {currentStw.research_points.toLocaleString("tr-TR")}
                          </span>
                        </span>
                      </div>

                      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                        {[
                          {
                            label: "Dayanıklılık",
                            val: currentStw.fort_fortitude,
                            res: currentStw.research_fortitude,
                          },
                          {
                            label: "Saldırı",
                            val: currentStw.fort_offense,
                            res: currentStw.research_offense,
                          },
                          {
                            label: "Direnç",
                            val: currentStw.fort_resistance,
                            res: currentStw.research_resistance,
                          },
                          {
                            label: "Teknoloji",
                            val: currentStw.fort_technology,
                            res: currentStw.research_technology,
                          },
                        ].map((s) => {
                          const resPct = Math.min(
                            100,
                            Math.round((s.res / 120) * 100)
                          );
                          return (
                            <div
                              key={s.label}
                              className="rounded-[8px] bg-[#0e0f14] border border-white/[0.055] px-3.5 py-3 space-y-2"
                            >
                              <div className="flex items-center justify-between text-[11px] text-[#6d7080]">
                                <span>{s.label}</span>
                                <span className="tabular-nums">
                                  Sv. {s.res}
                                </span>
                              </div>
                              <div className="text-[19px] font-semibold text-[#f4f4f6] tabular-nums">
                                {s.val.toLocaleString("tr-TR")}
                              </div>
                              <div className="w-full h-1 rounded-full bg-white/[0.06] overflow-hidden">
                                <div
                                  className={`h-full rounded-full ${
                                    resPct >= 100
                                      ? "bg-[#22c55e]"
                                      : "bg-[#38bdf8]"
                                  }`}
                                  style={{ width: `${resPct}%` }}
                                />
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </section>

                    {/* Banner Challenges + Founder Editions */}
                    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                      <section className="rounded-[12px] bg-[#13141b] border border-white/[0.065] p-5 space-y-3">
                        <h2 className="text-[13.5px] font-semibold text-[#f4f4f6]">
                          Sancak Görevleri
                        </h2>
                        <div className="space-y-2.5">
                          {currentStw.banner_challenges.map((c) => {
                            const pct = Math.min(
                              100,
                              Math.round(
                                (c.current / Math.max(1, c.target)) * 100
                              )
                            );
                            return (
                              <div key={c.id} className="space-y-1">
                                <div className="flex items-center justify-between text-[12px]">
                                  <span className="text-[#d4d6e0]">
                                    {c.name}
                                  </span>
                                  <span className="text-[#787b8a] tabular-nums text-[11px]">
                                    %{pct}
                                  </span>
                                </div>
                                <div className="w-full h-1 rounded-full bg-white/[0.06] overflow-hidden">
                                  <div
                                    className={`h-full rounded-full ${
                                      pct >= 100
                                        ? "bg-[#22c55e]"
                                        : "bg-[#38bdf8]"
                                    }`}
                                    style={{ width: `${pct}%` }}
                                  />
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </section>

                      <section className="rounded-[12px] bg-[#13141b] border border-white/[0.065] p-5 space-y-3">
                        <h2 className="text-[13.5px] font-semibold text-[#f4f4f6]">
                          Kurucu Paketleri
                        </h2>
                        <div className="divide-y divide-white/[0.05] rounded-[8px] border border-white/[0.055] bg-[#0e0f14]">
                          {currentStw.founder_editions.map((ed) => (
                            <div
                              key={ed.id}
                              className="px-3.5 py-2.5 flex items-center justify-between text-[12.5px]"
                            >
                              <span
                                className={
                                  ed.owned ? "text-[#f4f4f6]" : "text-[#606474]"
                                }
                              >
                                {ed.name}
                              </span>
                              <span
                                className={`text-[11.5px] font-medium ${
                                  ed.owned ? "text-[#86efac]" : "text-[#505462]"
                                }`}
                              >
                                {ed.owned ? "Sahip" : "—"}
                              </span>
                            </div>
                          ))}
                        </div>
                      </section>
                    </div>
                  </>
                ) : null}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Friend Alias / Note Modal */}
      {editingFriend && (
        <div
          className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4"
          onClick={() => setEditingFriend(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-[380px] rounded-[12px] bg-[#13141b] border border-white/[0.11] p-5 space-y-4 shadow-2xl"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-[14.5px] font-semibold text-[#f4f4f6]">
                {editingFriend.display_name}
              </h3>
              <button
                type="button"
                onClick={() => setEditingFriend(null)}
                className="text-[#787b8a] hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-3">
              <div>
                <label className="block text-[11.5px] text-[#8d90a0] mb-1">
                  Takma Ad
                </label>
                <input
                  type="text"
                  value={editAlias}
                  onChange={(e) => setEditAlias(e.target.value)}
                  maxLength={32}
                  className="w-full h-9 px-3 rounded-[7px] bg-[#0e0f14] border border-white/[0.08] text-[12.5px] text-[#f4f4f6] focus:outline-none focus:border-white/[0.22]"
                />
              </div>

              <div>
                <label className="block text-[11.5px] text-[#8d90a0] mb-1">
                  Not
                </label>
                <textarea
                  value={editNote}
                  onChange={(e) => setEditNote(e.target.value)}
                  rows={3}
                  maxLength={256}
                  className="w-full p-3 rounded-[7px] bg-[#0e0f14] border border-white/[0.08] text-[12.5px] text-[#f4f4f6] focus:outline-none focus:border-white/[0.22] resize-none"
                />
              </div>
            </div>

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditingFriend(null)}
                className="h-8 px-3.5 rounded-[7px] bg-white/[0.06] hover:bg-white/[0.1] text-[12px] text-[#d4d6e0] cursor-pointer"
              >
                İptal
              </button>
              <button
                type="button"
                onClick={handleSaveFriendMeta}
                disabled={savingMeta}
                className="h-8 px-4 rounded-[7px] bg-[#f4f4f6] hover:bg-white text-[#0b0c10] text-[12px] font-semibold disabled:opacity-45 cursor-pointer"
              >
                {savingMeta ? "..." : "Kaydet"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
