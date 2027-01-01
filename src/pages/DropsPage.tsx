import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Gift,
  Plus,
  Play,
  Square,
  RefreshCw,
  Trash2,
  ExternalLink,
  Search,
  CheckCircle2,
  Clock,
  Radio,
  Moon,
  AlertTriangle,
  Terminal,
  ChevronDown,
  ChevronUp,
  ArrowUpToLine,
  X,
  Loader2,
  ShieldCheck,
  Tv,
  Award,
  Lock,
  Check,
} from "lucide-react";
import { api } from "../api";
import type {
  AccountMinerRuntime,
  TwitchAccountSummary,
  TwitchDropsDashboardState,
  TwitchGameCampaignGroup,
  TwitchInventoryOverview,
} from "../types";
import { errorMessage } from "../utils";

interface DropsPageProps {
  dropsState: TwitchDropsDashboardState;
  onStateChange: (next: TwitchDropsDashboardState) => void;
  onOpenAddAccount: () => void;
  onNotify: (
    type: "success" | "error" | "info",
    title: string,
    description?: string
  ) => void;
}

type DetailTab = "live" | "campaigns" | "inventory";
type CampaignFilter = "all" | "watchable" | "in_progress" | "queued";

function formatMinutesTR(mins: number): string {
  if (mins >= 60) {
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m > 0 ? `${h} sa ${m} dk` : `${h} sa`;
  }
  return `${mins} dk`;
}

function formatEndDateTR(iso: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString("tr-TR", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatSleepCountdown(sleepUntil: string | null, nowMs: number): string {
  if (!sleepUntil) return "";
  const target = new Date(sleepUntil).getTime();
  if (Number.isNaN(target)) return "";
  const remSec = Math.max(0, Math.floor((target - nowMs) / 1000));
  const m = Math.floor(remSec / 60);
  const s = remSec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function isRuntimeActive(rt?: AccountMinerRuntime): boolean {
  if (!rt) return false;
  return ["starting", "watching", "switching", "sleeping"].includes(rt.state);
}

function statusMeta(rt?: AccountMinerRuntime, sessionValid = true) {
  if (!sessionValid || rt?.state === "auth_error") {
    return {
      label: "Oturum Doldu",
      dotClass: "bg-[#ef4444]",
      textClass: "text-[#fca5a5]",
      pillClass: "bg-[#ef4444]/10 text-[#fca5a5] border-[#ef4444]/25",
      pulse: false,
    };
  }
  switch (rt?.state) {
    case "watching":
      return {
        label: "İzleniyor",
        dotClass: "bg-[#22c55e]",
        textClass: "text-[#86efac]",
        pillClass: "bg-[#22c55e]/10 text-[#86efac] border-[#22c55e]/25",
        pulse: true,
      };
    case "starting":
    case "switching":
      return {
        label: "Yayıncı Aranıyor",
        dotClass: "bg-[#38bdf8]",
        textClass: "text-[#7dd3fc]",
        pillClass: "bg-[#38bdf8]/10 text-[#7dd3fc] border-[#38bdf8]/25",
        pulse: true,
      };
    case "sleeping":
      return {
        label: "Uyku Modu",
        dotClass: "bg-[#f59e0b]",
        textClass: "text-[#fcd34d]",
        pillClass: "bg-[#f59e0b]/10 text-[#fcd34d] border-[#f59e0b]/25",
        pulse: false,
      };
    case "stopped":
      return {
        label: "Durduruldu",
        dotClass: "bg-[#5a5d6d]",
        textClass: "text-[#8e91a0]",
        pillClass: "bg-white/[0.04] text-[#9a9ca8] border-white/[0.08]",
        pulse: false,
      };
    default:
      return {
        label: "Hazır",
        dotClass: "bg-[#5a5d6d]",
        textClass: "text-[#8e91a0]",
        pillClass: "bg-white/[0.04] text-[#9a9ca8] border-white/[0.08]",
        pulse: false,
      };
  }
}

export function DropsPage({
  dropsState,
  onStateChange,
  onOpenAddAccount,
  onNotify,
}: DropsPageProps) {
  const { accounts, runtimes } = dropsState;
  const [selectedUserId, setSelectedUserId] = useState<string | null>(null);
  const [detailTab, setDetailTab] = useState<DetailTab>("campaigns");

  const [campaigns, setCampaigns] = useState<TwitchGameCampaignGroup[]>([]);
  const [campaignsLoading, setCampaignsLoading] = useState(false);
  const [campaignsSearch, setCampaignsSearch] = useState("");
  const [campaignFilter, setCampaignFilter] =
    useState<CampaignFilter>("watchable");
  const [expandedGame, setExpandedGame] = useState<string | null>(null);

  const [inventory, setInventory] = useState<TwitchInventoryOverview | null>(
    null
  );
  const [inventoryLoading, setInventoryLoading] = useState(false);
  const [liveInventory, setLiveInventory] = useState<TwitchInventoryOverview | null>(null);
  const [liveInventoryLoading, setLiveInventoryLoading] = useState(false);
  const [liveInventoryError, setLiveInventoryError] = useState(false);
  const [liveInventoryRetry, setLiveInventoryRetry] = useState(0);

  const [customGameInput, setCustomGameInput] = useState("");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [logsExpanded, setLogsExpanded] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (accounts.length === 0) {
      setSelectedUserId(null);
      return;
    }
    if (
      !selectedUserId ||
      !accounts.some((a) => a.user_id === selectedUserId)
    ) {
      setSelectedUserId(accounts[0].user_id);
    }
  }, [accounts, selectedUserId]);

  const selectedAccount: TwitchAccountSummary | null =
    accounts.find((a) => a.user_id === selectedUserId) ?? accounts[0] ?? null;
  const selectedRuntime: AccountMinerRuntime | undefined = selectedAccount
    ? runtimes[selectedAccount.user_id]
    : undefined;
  const liveInventoryKey =
    selectedAccount && selectedRuntime?.active_game && selectedRuntime.drops.length === 0
      ? `${selectedAccount.user_id}:${selectedRuntime.active_game}`
      : null;

  useEffect(() => {
    if (!liveInventoryKey || !selectedAccount) {
      setLiveInventory(null);
      setLiveInventoryError(false);
      return;
    }
    let cancelled = false;
    setLiveInventoryLoading(true);
    setLiveInventoryError(false);
    api.getTwitchInventory(selectedAccount.user_id)
      .then((data) => {
        if (!cancelled) setLiveInventory(data);
      })
      .catch(() => {
        if (!cancelled) {
          setLiveInventory(null);
          setLiveInventoryError(true);
        }
      })
      .finally(() => {
        if (!cancelled) setLiveInventoryLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [liveInventoryKey, liveInventoryRetry, selectedAccount?.user_id]);

  const liveInventoryCampaigns = useMemo(() => {
    const game = selectedRuntime?.active_game?.trim().toLocaleLowerCase();
    if (!game || !liveInventory) return [];
    return liveInventory.in_progress_campaigns.filter(
      (campaign) => campaign.game_name.trim().toLocaleLowerCase() === game
    );
  }, [liveInventory, selectedRuntime?.active_game]);

  const anySleeping = Object.values(runtimes).some(
    (r) => r.state === "sleeping"
  );
  useEffect(() => {
    if (!anySleeping) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [anySleeping]);

  const loadCampaigns = useCallback(
    async (userId?: string, force = false) => {
      if (!userId && accounts.length === 0) return;
      setCampaignsLoading(true);
      try {
        const list = await api.getTwitchCampaigns(userId, force);
        setCampaigns(list);
      } catch (err) {
        onNotify("error", "Kampanyalar yüklenemedi", errorMessage(err));
      } finally {
        setCampaignsLoading(false);
      }
    },
    [accounts.length, onNotify]
  );

  const loadInventory = useCallback(
    async (userId: string) => {
      setInventoryLoading(true);
      try {
        const data = await api.getTwitchInventory(userId);
        setInventory(data);
      } catch (err) {
        onNotify("error", "Envanter alınamadı", errorMessage(err));
      } finally {
        setInventoryLoading(false);
      }
    },
    [onNotify]
  );

  useEffect(() => {
    if (!selectedAccount) {
      setCampaigns([]);
      setInventory(null);
      return;
    }
    loadCampaigns(selectedAccount.user_id, false);
    if (detailTab === "inventory") {
      loadInventory(selectedAccount.user_id);
    } else {
      setInventory(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedAccount?.user_id]);

  useEffect(() => {
    if (
      selectedAccount &&
      detailTab === "inventory" &&
      !inventory &&
      !inventoryLoading
    ) {
      loadInventory(selectedAccount.user_id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detailTab, selectedAccount?.user_id]);

  const activeWatchersCount = useMemo(
    () =>
      accounts.filter((a) => {
        const st = runtimes[a.user_id]?.state;
        return st === "watching" || st === "starting" || st === "switching";
      }).length,
    [accounts, runtimes]
  );

  const gameArtMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const g of campaigns) {
      if (g.box_art_url) {
        map.set(g.game_name.toLowerCase(), g.box_art_url);
      }
    }
    return map;
  }, [campaigns]);

  const filteredCampaigns = useMemo(() => {
    const q = campaignsSearch.trim().toLowerCase();
    const accQueueLower = new Set(
      (selectedAccount?.queue ?? []).map((g) => g.trim().toLowerCase())
    );
    return campaigns.filter((g) => {
      if (campaignFilter === "watchable" && g.all_subscription_only) {
        return false;
      }
      if (campaignFilter === "in_progress" && !g.has_in_progress) {
        return false;
      }
      if (
        campaignFilter === "queued" &&
        !accQueueLower.has(g.game_name.trim().toLowerCase())
      ) {
        return false;
      }
      if (!q) return true;
      if (g.game_name.toLowerCase().includes(q)) return true;
      return g.campaigns.some(
        (c) =>
          c.name.toLowerCase().includes(q) ||
          c.rewards.some(
            (r) =>
              r.name.toLowerCase().includes(q) ||
              r.benefit_name.toLowerCase().includes(q)
          )
      );
    });
  }, [campaigns, campaignsSearch, campaignFilter, selectedAccount?.queue]);

  // Actions
  const handleAddGame = async (gameName: string) => {
    if (!selectedAccount) return;
    const clean = gameName.trim();
    if (!clean) return;
    setBusyAction(`add:${clean}`);
    try {
      const next = await api.addTwitchDropGame(
        selectedAccount.user_id,
        clean,
        true
      );
      onStateChange(next);
      setCustomGameInput("");
      onNotify(
        "success",
        `${clean} eklendi`,
        `${selectedAccount.display_name} için izleme kuyruğuna alındı.`
      );
    } catch (err) {
      onNotify("error", "Oyun eklenemedi", errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleRemoveGame = async (gameName: string) => {
    if (!selectedAccount) return;
    setBusyAction(`rm:${gameName}`);
    try {
      const next = await api.removeTwitchDropGame(
        selectedAccount.user_id,
        gameName
      );
      onStateChange(next);
      onNotify("info", `${gameName} kuyruktan çıkarıldı`);
    } catch (err) {
      onNotify("error", "Kaldırılamadı", errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handlePrioritizeGame = async (gameName: string) => {
    if (!selectedAccount) return;
    setBusyAction(`prio:${gameName}`);
    try {
      const next = await api.prioritizeTwitchDropGame(
        selectedAccount.user_id,
        gameName
      );
      onStateChange(next);
      setDetailTab("live");
      onNotify("success", `${gameName} şimdi izleniyor`);
    } catch (err) {
      onNotify("error", "Oyun başlatılamadı", errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleAccountMiner = async (acc: TwitchAccountSummary) => {
    const rt = runtimes[acc.user_id];
    const running = isRuntimeActive(rt);
    setBusyAction(`toggle:${acc.user_id}`);
    try {
      const next = running
        ? await api.stopTwitchMiner(acc.user_id)
        : await api.startTwitchMiner(acc.user_id);
      onStateChange(next);
      onNotify(
        "info",
        running
          ? `${acc.display_name} izleme durduruldu`
          : `${acc.display_name} drop izleme başlatıldı`
      );
    } catch (err) {
      onNotify("error", "İşlem başarısız", errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleWakeMiner = async (userId: string) => {
    setBusyAction(`wake:${userId}`);
    try {
      const next = await api.wakeTwitchMiner(userId);
      onStateChange(next);
      onNotify("info", "Oyunlar yeniden taranıyor...");
    } catch (err) {
      onNotify("error", "Uyandırılamadı", errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleRefreshAccount = async (userId: string) => {
    setBusyAction(`refresh:${userId}`);
    try {
      const updated = await api.refreshTwitchAccount(userId);
      const st = await api.getTwitchDropsState();
      onStateChange(st);
      onNotify(
        updated.session_valid ? "success" : "error",
        updated.session_valid
          ? `${updated.display_name} oturumu doğrulandı`
          : `${updated.display_name} oturumu geçersiz — tekrar bağlayın`
      );
    } catch (err) {
      onNotify("error", "Doğrulama başarısız", errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleRemoveAccount = async (userId: string) => {
    setBusyAction(`delacc:${userId}`);
    try {
      const next = await api.removeTwitchAccount(userId);
      onStateChange(next);
      setConfirmRemoveId(null);
      onNotify("info", "Twitch hesabı kaldırıldı");
    } catch (err) {
      onNotify("error", "Hesap kaldırılamadı", errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleAutoStart = async (acc: TwitchAccountSummary) => {
    try {
      const next = await api.setTwitchAutoStart(acc.user_id, !acc.auto_start);
      onStateChange(next);
    } catch (err) {
      onNotify("error", "Ayar kaydedilemedi", errorMessage(err));
    }
  };

  const handleManualClaim = async (params: {
    dropInstanceId: string;
    dropId?: string;
    gameName?: string;
    dropName?: string;
  }) => {
    if (!selectedAccount) return;
    setBusyAction(`claim:${params.dropInstanceId}`);
    try {
      const msg = await api.claimTwitchDrop({
        userId: selectedAccount.user_id,
        ...params,
      });
      onNotify("success", "Twitch Drop", msg);
      const st = await api.getTwitchDropsState();
      onStateChange(st);
      if (detailTab === "inventory") {
        loadInventory(selectedAccount.user_id);
      }
    } catch (err) {
      onNotify("error", "Drop alınamadı", errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleGlobalToggleAll = async (start: boolean) => {
    setBusyAction(start ? "start-all" : "stop-all");
    try {
      const next = start
        ? await api.startAllTwitchMiners()
        : await api.stopAllTwitchMiners();
      onStateChange(next);
      onNotify(
        "info",
        start ? "Tüm hesaplar başlatıldı" : "Tüm izlemeler durduruldu"
      );
    } catch (err) {
      onNotify("error", "İşlem başarısız", errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  // ── Empty State (No Twitch Account Connected Yet) ──────────────────────────
  if (accounts.length === 0) {
    return (
      <div className="h-full flex items-center justify-center p-8 bg-[#0c0d11]">
        <div className="max-w-[460px] w-full space-y-6 text-center">
          <div className="mx-auto w-12 h-12 rounded-[12px] bg-[#161822] border border-white/[0.1] flex items-center justify-center text-[#f4f4f6]">
            <Gift className="w-5 h-5" />
          </div>

          <div className="space-y-2">
            <h1 className="text-[22px] font-semibold tracking-[-0.025em] text-[#f4f4f6]">
              NexusDROP
            </h1>
            <p className="text-[13.5px] text-[#8d90a0] leading-relaxed">
              Twitch hesaplarınızı bağlayıp aktif drop kampanyalarını yönetin ve
              ödüllerinizi arka planda otomatik toplayın.
            </p>
          </div>

          <div className="grid grid-cols-3 gap-2.5 text-left">
            {[
              {
                icon: Tv,
                title: "Çoklu Hesap",
                desc: "Paralel hesap yönetimi ve bağımsız kuyruklar.",
              },
              {
                icon: ShieldCheck,
                title: "Canlı Takip",
                desc: "Otomatik yayıncı seçimi ve anlık ilerleme.",
              },
              {
                icon: Award,
                title: "Oto Ödül",
                desc: "Tamamlanan droplar anında envantere alınır.",
              },
            ].map((feat) => (
              <div
                key={feat.title}
                className="p-3.5 rounded-[10px] bg-[#12131a] border border-white/[0.07] space-y-1.5"
              >
                <feat.icon className="w-4 h-4 text-[#9a9ca8]" />
                <div className="text-[12.5px] font-semibold text-[#f4f4f6]">
                  {feat.title}
                </div>
                <div className="text-[11px] text-[#787b8a] leading-snug">
                  {feat.desc}
                </div>
              </div>
            ))}
          </div>

          <div className="pt-1">
            <button
              type="button"
              onClick={onOpenAddAccount}
              className="inline-flex items-center gap-2 h-10 px-5 rounded-[8px] bg-[#f4f4f6] hover:bg-white text-[#0b0c10] text-[13.5px] font-semibold transition-colors cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              Twitch Hesabı Bağla
            </button>
          </div>
        </div>
      </div>
    );
  }

  // ── Connected Master-Detail Workspace ──────────────────────────────────────
  const selectedMeta = statusMeta(
    selectedRuntime,
    selectedAccount?.session_valid ?? true
  );
  const selectedRunning = isRuntimeActive(selectedRuntime);
  const selectedQueue = selectedRuntime?.queue ?? selectedAccount?.queue ?? [];

  return (
    <div className="h-full flex flex-col md:flex-row min-h-0 overflow-hidden bg-[#0c0d11]">
      {/* ── MOBILE HORIZONTAL TWITCH ACCOUNT BAR (<768px) ─────────────────── */}
      <div className="md:hidden shrink-0 border-b border-white/[0.06] bg-[#101116] px-3 py-2.5 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-[12.5px] font-semibold text-[#f4f4f6]">
              NexusDROP
            </span>
            <span className="px-1.5 py-0.5 rounded-[5px] bg-white/[0.06] text-[10px] font-medium text-[#8e91a0] tabular-nums">
              {accounts.length}
            </span>
            {activeWatchersCount > 0 && (
              <span className="inline-flex items-center gap-1 text-[10.5px] font-medium text-[#86efac]">
                <span className="w-1.5 h-1.5 rounded-full bg-[#22c55e] animate-pulse" />
                {activeWatchersCount} aktif
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {accounts.length > 1 && (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => handleGlobalToggleAll(activeWatchersCount === 0)}
                className="h-7 px-2.5 rounded-[6px] bg-white/[0.06] border border-white/[0.08] text-[11px] font-medium text-[#d4d6e0] inline-flex items-center gap-1"
              >
                {activeWatchersCount > 0 ? (
                  <>
                    <Square className="w-2.5 h-2.5 fill-current text-[#fca5a5]" />
                    Durdur
                  </>
                ) : (
                  <>
                    <Play className="w-2.5 h-2.5 fill-current text-[#22c55e]" />
                    Tümü
                  </>
                )}
              </button>
            )}
            <button
              type="button"
              onClick={onOpenAddAccount}
              className="h-7 px-2.5 rounded-[6px] bg-white/[0.08] text-[#f4f4f6] text-[11px] font-semibold inline-flex items-center gap-1"
            >
              <Plus className="w-3 h-3" />
              Ekle
            </button>
          </div>
        </div>
        <div className="flex items-center gap-2 overflow-x-auto pb-0.5">
          {accounts.map((acc) => {
            const rt = runtimes[acc.user_id];
            const meta = statusMeta(rt, acc.session_valid);
            const selected = acc.user_id === selectedAccount?.user_id;
            return (
              <button
                key={acc.user_id}
                type="button"
                onClick={() => setSelectedUserId(acc.user_id)}
                className={`shrink-0 flex items-center gap-2 pl-1.5 pr-2.5 py-1.5 rounded-[10px] border transition-colors ${
                  selected
                    ? "bg-[#9146ff]/15 border-[#9146ff]/50 text-white"
                    : "bg-[#151720] border-white/[0.08] text-[#b4b7c5]"
                }`}
              >
                <div className="relative shrink-0">
                  {acc.avatar_url ? (
                    <img
                      src={acc.avatar_url}
                      alt={acc.display_name}
                      className="w-6 h-6 rounded-full object-cover"
                    />
                  ) : (
                    <div className="w-6 h-6 rounded-full bg-[#232534] flex items-center justify-center text-[10px] font-semibold uppercase">
                      {acc.display_name.slice(0, 2)}
                    </div>
                  )}
                  <span
                    className={`absolute -bottom-0.5 -right-0.5 w-2 h-2 rounded-full ring-2 ring-[#101116] ${meta.dotClass}`}
                  />
                </div>
                <span className="text-[11.5px] font-semibold max-w-[96px] truncate">
                  {acc.display_name}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* ── LEFT ACCOUNT RAIL (Desktop ≥768px) ────────────────────────────── */}
      <aside className="hidden md:flex w-[248px] xl:w-[268px] shrink-0 border-r border-white/[0.06] bg-[#101116] flex-col min-h-0">
        {/* Rail Header */}
        <div className="h-[52px] shrink-0 px-4 border-b border-white/[0.06] flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-[13px] font-semibold tracking-[-0.01em] text-[#f4f4f6]">
              NexusDROP
            </span>
            <span className="px-1.5 py-0.5 rounded-[5px] bg-white/[0.06] text-[10.5px] font-medium text-[#8e91a0] tabular-nums">
              {accounts.length}
            </span>
            {activeWatchersCount > 0 && (
              <span
                title={`${activeWatchersCount} aktif izleme`}
                className="w-1.5 h-1.5 rounded-full bg-[#22c55e] animate-pulse"
              />
            )}
          </div>
          <button
            type="button"
            onClick={onOpenAddAccount}
            title="Twitch Hesabı Ekle"
            className="h-7 px-2.5 rounded-[6px] bg-white/[0.07] hover:bg-[#f4f4f6] text-[#e4e4ec] hover:text-[#0b0c10] text-[11.5px] font-medium flex items-center gap-1 transition-colors cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            Ekle
          </button>
        </div>

        {/* Accounts List */}
        <div className="flex-1 overflow-y-auto p-2 space-y-1">
          {accounts.map((acc) => {
            const rt = runtimes[acc.user_id];
            const meta = statusMeta(rt, acc.session_valid);
            const selected = acc.user_id === selectedAccount?.user_id;
            const running = isRuntimeActive(rt);
            const qCount = (rt?.queue ?? acc.queue).length;

            return (
              <div
                key={acc.user_id}
                onClick={() => setSelectedUserId(acc.user_id)}
                className={`group relative px-2.5 py-2.5 rounded-[8px] cursor-pointer transition-colors ${
                  selected
                    ? "bg-white/[0.075]"
                    : "hover:bg-white/[0.035]"
                }`}
              >
                {/* Crisp left indicator for selected account */}
                {selected && (
                  <span className="absolute left-0 top-2.5 bottom-2.5 w-[2.5px] rounded-r-full bg-[#9146ff]" />
                )}

                <div className="flex items-center gap-2.5">
                  <div className="relative shrink-0">
                    {acc.avatar_url ? (
                      <img
                        src={acc.avatar_url}
                        alt={acc.display_name}
                        className="w-9 h-9 rounded-full object-cover ring-1 ring-white/[0.12]"
                      />
                    ) : (
                      <div className="w-9 h-9 rounded-full bg-[#20222e] ring-1 ring-white/[0.12] flex items-center justify-center text-[12px] font-semibold text-[#d4d6e0] uppercase">
                        {acc.display_name.slice(0, 2)}
                      </div>
                    )}
                    <span
                      className={`absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full ring-2 ring-[#101116] ${
                        meta.dotClass
                      } ${meta.pulse ? "animate-pulse" : ""}`}
                    />
                  </div>

                  <div className="flex-1 min-w-0">
                    <div className="flex items-center justify-between gap-1">
                      <span
                        className={`text-[13px] font-medium truncate ${
                          selected ? "text-[#ffffff]" : "text-[#d6d8e2]"
                        }`}
                      >
                        {acc.display_name}
                      </span>

                      <button
                        type="button"
                        title={running ? "Durdur" : "Başlat"}
                        disabled={
                          busyAction === `toggle:${acc.user_id}` ||
                          (!running && qCount === 0)
                        }
                        onClick={(e) => {
                          e.stopPropagation();
                          handleToggleAccountMiner(acc);
                        }}
                        className={`w-6 h-6 rounded-[5px] flex items-center justify-center transition-all shrink-0 disabled:opacity-25 cursor-pointer ${
                          running
                            ? "bg-[#ef4444]/15 hover:bg-[#ef4444]/25 text-[#fca5a5]"
                            : selected
                            ? "bg-white/[0.08] hover:bg-[#f4f4f6] text-[#d4d6e0] hover:text-[#0b0c10]"
                            : "opacity-0 group-hover:opacity-100 bg-white/[0.08] hover:bg-[#f4f4f6] text-[#d4d6e0] hover:text-[#0b0c10]"
                        }`}
                      >
                        {busyAction === `toggle:${acc.user_id}` ? (
                          <Loader2 className="w-3 h-3 animate-spin" />
                        ) : running ? (
                          <Square className="w-2.5 h-2.5 fill-current" />
                        ) : (
                          <Play className="w-2.5 h-2.5 fill-current ml-0.5" />
                        )}
                      </button>
                    </div>

                    <div className="mt-0.5 text-[11px] truncate tabular-nums">
                      {rt?.state === "watching" && rt.active_game ? (
                        <span className="text-[#86efac]">
                          {rt.active_game}
                          {rt.current_channel ? ` · ${rt.current_channel}` : ""}
                        </span>
                      ) : rt?.state === "sleeping" ? (
                        <span className="text-[#fcd34d]">
                          Uyku · {formatSleepCountdown(rt.sleep_until, nowMs)}
                        </span>
                      ) : !acc.session_valid || rt?.state === "auth_error" ? (
                        <span className="text-[#fca5a5]">Oturum doldu</span>
                      ) : qCount > 0 ? (
                        <span className="text-[#787b8a]">
                          {qCount} oyun kuyrukta
                        </span>
                      ) : (
                        <span className="text-[#5e606e]">Oyun seçilmedi</span>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        {/* Multi-account footer controls */}
        {accounts.length > 1 && (
          <div className="p-2.5 border-t border-white/[0.06] grid grid-cols-2 gap-1.5">
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() => handleGlobalToggleAll(true)}
              className="h-8 rounded-[6px] bg-white/[0.05] hover:bg-white/[0.1] border border-white/[0.07] text-[#d4d6e0] hover:text-white text-[11.5px] font-medium flex items-center justify-center gap-1.5 transition-colors disabled:opacity-40 cursor-pointer"
            >
              <Play className="w-3 h-3 text-[#22c55e] fill-current" />
              Hepsini Başlat
            </button>
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() => handleGlobalToggleAll(false)}
              className="h-8 rounded-[6px] bg-white/[0.05] hover:bg-white/[0.1] border border-white/[0.07] text-[#d4d6e0] hover:text-white text-[11.5px] font-medium flex items-center justify-center gap-1.5 transition-colors disabled:opacity-40 cursor-pointer"
            >
              <Square className="w-3 h-3 text-[#8e91a0] fill-current" />
              Durdur
            </button>
          </div>
        )}
      </aside>

      {/* ── RIGHT WORKSPACE ──────────────────────────────────────────────── */}
      {selectedAccount && (
        <div className="flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden">
          {/* Unified Account Header + Integrated Navigation Tabs */}
          <header className="shrink-0 px-3.5 md:px-6 pt-3 md:pt-4 border-b border-white/[0.06] bg-[#101117]">
            <div className="flex flex-wrap items-center justify-between gap-2.5 md:gap-3 pb-3 md:pb-3.5">
              {/* Selected Account Identity */}
              <div className="flex items-center gap-3 min-w-0">
                {selectedAccount.avatar_url ? (
                  <img
                    src={selectedAccount.avatar_url}
                    alt={selectedAccount.display_name}
                    className="w-9 h-9 rounded-full object-cover ring-1 ring-white/[0.14] shrink-0"
                  />
                ) : (
                  <div className="w-9 h-9 rounded-full bg-[#20222e] ring-1 ring-white/[0.14] flex items-center justify-center text-[13px] font-semibold text-white uppercase shrink-0">
                    {selectedAccount.display_name.slice(0, 2)}
                  </div>
                )}

                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <h2 className="text-[15px] font-semibold tracking-[-0.015em] text-[#f4f4f6] truncate">
                      {selectedAccount.display_name}
                    </h2>
                    <span className="text-[12px] text-[#6d7080] truncate">
                      @{selectedAccount.login}
                    </span>
                    <span
                      className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-medium border ${selectedMeta.pillClass}`}
                    >
                      <span
                        className={`w-1.5 h-1.5 rounded-full ${
                          selectedMeta.dotClass
                        } ${selectedMeta.pulse ? "animate-pulse" : ""}`}
                      />
                      {selectedMeta.label}
                    </span>
                  </div>
                  <div className="text-[11.5px] text-[#787b8a] truncate mt-0.5">
                    {selectedRuntime?.status_message || "Hazır"}
                  </div>
                </div>
              </div>

              {/* Clean Right Controls */}
              <div className="flex items-center gap-2">
                {/* Native-feel Auto-Start Toggle */}
                <button
                  type="button"
                  onClick={() => handleToggleAutoStart(selectedAccount)}
                  title="Launcher açıldığında bu hesap için otomatik başlat"
                  className="h-8 px-2.5 rounded-[7px] bg-white/[0.04] hover:bg-white/[0.08] border border-white/[0.08] flex items-center gap-2 text-[12px] text-[#b4b7c5] hover:text-white transition-colors cursor-pointer"
                >
                  <span>Oto Başlat</span>
                  <span
                    className={`w-6.5 h-3.5 rounded-full p-0.5 flex items-center transition-colors ${
                      selectedAccount.auto_start
                        ? "bg-[#22c55e] justify-end"
                        : "bg-white/[0.15] justify-start"
                    }`}
                  >
                    <span className="w-2.5 h-2.5 rounded-full bg-white" />
                  </span>
                </button>

                {/* Primary Single Action Button */}
                {selectedRuntime?.state === "sleeping" ? (
                  <>
                    <button
                      type="button"
                      onClick={() => handleWakeMiner(selectedAccount.user_id)}
                      disabled={busyAction === `wake:${selectedAccount.user_id}`}
                      className="h-8 px-3.5 rounded-[7px] bg-[#f4f4f6] hover:bg-white text-[#0b0c10] text-[12px] font-semibold flex items-center gap-1.5 transition-colors cursor-pointer"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      Şimdi Tara
                    </button>
                    <button
                      type="button"
                      onClick={() => handleToggleAccountMiner(selectedAccount)}
                      className="h-8 px-3 rounded-[7px] bg-[#ef4444]/12 hover:bg-[#ef4444]/22 border border-[#ef4444]/25 text-[#fca5a5] text-[12px] font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
                    >
                      <Square className="w-3 h-3 fill-current" />
                      Durdur
                    </button>
                  </>
                ) : selectedRunning ? (
                  <button
                    type="button"
                    disabled={busyAction === `toggle:${selectedAccount.user_id}`}
                    onClick={() => handleToggleAccountMiner(selectedAccount)}
                    className="h-8 px-3.5 rounded-[7px] bg-[#ef4444]/14 hover:bg-[#ef4444]/24 border border-[#ef4444]/30 text-[#fca5a5] text-[12px] font-semibold flex items-center gap-1.5 transition-colors cursor-pointer"
                  >
                    <Square className="w-3 h-3 fill-current" />
                    Durdur
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={
                      busyAction === `toggle:${selectedAccount.user_id}` ||
                      selectedQueue.length === 0
                    }
                    onClick={() => handleToggleAccountMiner(selectedAccount)}
                    className="h-8 px-3.5 rounded-[7px] bg-[#f4f4f6] hover:bg-white disabled:opacity-35 disabled:cursor-not-allowed text-[#0b0c10] text-[12px] font-semibold flex items-center gap-1.5 transition-colors cursor-pointer"
                  >
                    <Play className="w-3 h-3 fill-current" />
                    İzlemeyi Başlat
                  </button>
                )}

                {/* Unified Utility Icon Pill */}
                <div className="flex items-center rounded-[7px] bg-white/[0.04] border border-white/[0.08] divide-x divide-white/[0.07] overflow-hidden">
                  <button
                    type="button"
                    title="Oturumu doğrula ve yenile"
                    onClick={() =>
                      handleRefreshAccount(selectedAccount.user_id)
                    }
                    disabled={
                      busyAction === `refresh:${selectedAccount.user_id}`
                    }
                    className="w-8 h-8 flex items-center justify-center text-[#8e91a0] hover:text-white hover:bg-white/[0.06] transition-colors cursor-pointer"
                  >
                    <RefreshCw
                      className={`w-3.5 h-3.5 ${
                        busyAction === `refresh:${selectedAccount.user_id}`
                          ? "animate-spin"
                          : ""
                      }`}
                    />
                  </button>
                  <button
                    type="button"
                    title="Twitch Drop Envanterini tarayıcıda aç"
                    onClick={() =>
                      api.openExternalUrl(
                        "https://www.twitch.tv/drops/inventory"
                      )
                    }
                    className="w-8 h-8 flex items-center justify-center text-[#8e91a0] hover:text-white hover:bg-white/[0.06] transition-colors cursor-pointer"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    title="Bu Twitch hesabını kaldır"
                    onClick={() =>
                      setConfirmRemoveId(
                        confirmRemoveId === selectedAccount.user_id
                          ? null
                          : selectedAccount.user_id
                      )
                    }
                    className="w-8 h-8 flex items-center justify-center text-[#8e91a0] hover:text-[#fca5a5] hover:bg-[#ef4444]/15 transition-colors cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            </div>

            {/* Integrated Tab Strip */}
            <nav className="flex items-center gap-4 md:gap-5 -mb-px overflow-x-auto">
              {(
                [
                  {
                    id: "campaigns",
                    label: "Aktif Kampanyalar",
                    badge: campaigns.length > 0 ? campaigns.length : undefined,
                  },
                  {
                    id: "live",
                    label: "Canlı & Kuyruk",
                    badge:
                      selectedQueue.length > 0
                        ? selectedQueue.length
                        : undefined,
                  },
                  {
                    id: "inventory",
                    label: "Envanter",
                    badge:
                      selectedAccount.claimed_count > 0
                        ? selectedAccount.claimed_count
                        : undefined,
                  },
                ] as const
              ).map((t) => {
                const active = detailTab === t.id;
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setDetailTab(t.id)}
                    className={`relative pb-2.5 text-[12.5px] font-medium flex items-center gap-1.5 whitespace-nowrap transition-colors cursor-pointer ${
                      active
                        ? "text-[#f4f4f6]"
                        : "text-[#787b8a] hover:text-[#d0d2dc]"
                    }`}
                  >
                    <span>{t.label}</span>
                    {t.badge !== undefined && (
                      <span
                        className={`px-1.5 py-px rounded-[5px] text-[10.5px] tabular-nums ${
                          active
                            ? "bg-white/[0.12] text-[#f4f4f6]"
                            : "bg-white/[0.05] text-[#787b8a]"
                        }`}
                      >
                        {t.badge}
                      </span>
                    )}
                    {active && (
                      <span className="absolute left-0 right-0 bottom-0 h-[2px] rounded-full bg-[#f4f4f6]" />
                    )}
                  </button>
                );
              })}
            </nav>
          </header>

          {/* Inline Remove Account Confirmation */}
          {confirmRemoveId === selectedAccount.user_id && (
            <div className="shrink-0 px-6 py-2.5 bg-[#ef4444]/10 border-b border-[#ef4444]/25 flex items-center justify-between gap-3">
              <span className="text-[12.5px] text-[#fecaca]">
                <strong>{selectedAccount.display_name}</strong> hesabını
                kaldırmak istiyor musunuz?
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setConfirmRemoveId(null)}
                  className="h-7 px-3 rounded-[6px] bg-white/[0.07] hover:bg-white/[0.13] text-[#e4e4ec] text-[12px] font-medium cursor-pointer"
                >
                  Vazgeç
                </button>
                <button
                  type="button"
                  onClick={() => handleRemoveAccount(selectedAccount.user_id)}
                  className="h-7 px-3 rounded-[6px] bg-[#ef4444] hover:bg-[#f87171] text-white text-[12px] font-semibold cursor-pointer"
                >
                  Kaldır
                </button>
              </div>
            </div>
          )}

          {/* Scrollable Body */}
          <div className="flex-1 overflow-y-auto px-3.5 md:px-6 py-4 md:py-5 space-y-5">
            {/* ═══════════════════════════════════════════════════════════════
                TAB 1: AKTİF KAMPANYALAR
                ═══════════════════════════════════════════════════════════════ */}
            {detailTab === "campaigns" && (
              <div className="space-y-4">
                {/* Single Clean Filter Toolbar */}
                <div className="flex flex-wrap items-center justify-between gap-3">
                  {/* Search Input */}
                  <div className="relative flex-1 min-w-[220px] max-w-[340px]">
                    <Search className="w-3.5 h-3.5 text-[#666978] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      value={campaignsSearch}
                      onChange={(e) => setCampaignsSearch(e.target.value)}
                      placeholder="Oyun, kampanya veya ödül ara..."
                      className="w-full h-8.5 pl-8.5 pr-8 rounded-[7px] bg-[#13141c] border border-white/[0.08] text-[12.5px] text-[#f4f4f6] placeholder:text-[#5d6070] focus:outline-none focus:border-white/[0.22] transition-colors"
                    />
                    {campaignsSearch && (
                      <button
                        type="button"
                        onClick={() => setCampaignsSearch("")}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#666978] hover:text-white cursor-pointer"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>

                  {/* Segmented Filter Control + Refresh */}
                  <div className="flex items-center gap-2">
                    <div className="inline-flex items-center p-0.5 rounded-[8px] bg-[#13141c] border border-white/[0.07]">
                      {(
                        [
                          { id: "watchable", label: "İzlenebilir" },
                          { id: "all", label: "Tümü" },
                          { id: "in_progress", label: "Devam Eden" },
                          { id: "queued", label: "Kuyrukta" },
                        ] as const
                      ).map((f) => {
                        const active = campaignFilter === f.id;
                        return (
                          <button
                            key={f.id}
                            type="button"
                            onClick={() => setCampaignFilter(f.id)}
                            className={`h-7 px-2.5 rounded-[6px] text-[11.5px] font-medium transition-colors cursor-pointer ${
                              active
                                ? "bg-white/[0.12] text-[#f4f4f6]"
                                : "text-[#7d8090] hover:text-[#d0d2dc]"
                            }`}
                          >
                            {f.label}
                          </button>
                        );
                      })}
                    </div>

                    <button
                      type="button"
                      onClick={() =>
                        loadCampaigns(selectedAccount.user_id, true)
                      }
                      disabled={campaignsLoading}
                      title="Kampanyaları Yenile"
                      className="h-8 px-2.5 rounded-[7px] bg-[#13141c] hover:bg-white/[0.08] border border-white/[0.08] text-[#b4b7c5] hover:text-white text-[12px] font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
                    >
                      <RefreshCw
                        className={`w-3.5 h-3.5 ${
                          campaignsLoading ? "animate-spin" : ""
                        }`}
                      />
                      <span className="hidden sm:inline">Yenile</span>
                    </button>
                  </div>
                </div>

                {/* Campaign Grid */}
                {campaignsLoading && campaigns.length === 0 ? (
                  <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3.5">
                    {Array.from({ length: 6 }).map((_, idx) => (
                      <div
                        key={idx}
                        className="h-[192px] rounded-[11px] bg-[#13141c] border border-white/[0.06] animate-pulse"
                      />
                    ))}
                  </div>
                ) : filteredCampaigns.length === 0 ? (
                  <div className="py-16 rounded-[12px] bg-[#12131a] border border-white/[0.06] text-center space-y-2">
                    <p className="text-[13.5px] font-medium text-[#b4b7c5]">
                      Eşleşen aktif drop kampanyası bulunamadı.
                    </p>
                    <p className="text-[12px] text-[#6d7080]">
                      Farklı bir filtre seçin veya listeyi yenileyin.
                    </p>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3.5">
                    {filteredCampaigns.map((group) => {
                      const inQueue = selectedQueue.some(
                        (g) =>
                          g.trim().toLowerCase() ===
                          group.game_name.trim().toLowerCase()
                      );
                      const isActive =
                        selectedRuntime?.active_game?.trim().toLowerCase() ===
                          group.game_name.trim().toLowerCase() &&
                        selectedRunning;
                      const isExpanded = expandedGame === group.game_name;
                      const allRewards = group.campaigns.flatMap(
                        (c) => c.rewards
                      );
                      const watchableRewards = allRewards.filter(
                        (r) => !r.requires_subscription
                      );
                      const visibleRewards = watchableRewards.slice(0, 4);
                      const extraCount = Math.max(
                        0,
                        watchableRewards.length - visibleRewards.length
                      );
                      const allDone =
                        group.total_watchable_drops > 0 &&
                        group.claimed_watchable_drops >=
                          group.total_watchable_drops;
                      const endLabel = formatEndDateTR(group.end_at);

                      return (
                        <article
                          key={group.game_name}
                          className={`group rounded-[11px] bg-[#14151d] border flex flex-col overflow-hidden transition-colors ${
                            isActive
                              ? "border-[#22c55e]/45"
                              : inQueue
                              ? "border-white/[0.18]"
                              : "border-white/[0.07] hover:border-white/[0.15]"
                          }`}
                        >
                          {/* Main Info Row */}
                          <div className="p-3.5 flex gap-3.5">
                            {/* Box Art */}
                            <div className="relative w-[60px] h-[80px] rounded-[7px] overflow-hidden bg-[#1c1e2a] ring-1 ring-white/[0.09] shrink-0">
                              {group.box_art_url ? (
                                <img
                                  src={group.box_art_url}
                                  alt={group.game_name}
                                  loading="lazy"
                                  className="w-full h-full object-cover"
                                />
                              ) : (
                                <div className="w-full h-full flex items-center justify-center text-[#5c6070]">
                                  <Gift className="w-5 h-5" />
                                </div>
                              )}
                              {isActive && (
                                <span className="absolute top-1 left-1 w-2 h-2 rounded-full bg-[#22c55e] ring-2 ring-[#0c0d11] animate-pulse" />
                              )}
                            </div>

                            {/* Title & Compact Meta */}
                            <div className="flex-1 min-w-0 flex flex-col justify-between py-0.5">
                              <div>
                                <h3 className="text-[14px] font-semibold text-[#f4f4f6] tracking-[-0.015em] leading-snug line-clamp-2">
                                  {group.game_name}
                                </h3>

                                <div className="mt-1.5 flex items-center gap-1.5 text-[11.5px] tabular-nums flex-wrap">
                                  {group.all_subscription_only ? (
                                    <span className="inline-flex items-center gap-1 text-[#fcd34d]">
                                      <Lock className="w-3 h-3" />
                                      Abonelik
                                    </span>
                                  ) : allDone ? (
                                    <span className="inline-flex items-center gap-1 text-[#86efac] font-medium">
                                      <CheckCircle2 className="w-3 h-3" />
                                      Tümü Alındı
                                    </span>
                                  ) : (
                                    <span className="text-[#c4c6d4] font-medium">
                                      {group.claimed_watchable_drops}/
                                      {group.total_watchable_drops} ödül
                                    </span>
                                  )}
                                  {group.campaigns.length > 1 && (
                                    <>
                                      <span className="text-[#4a4d5c]">·</span>
                                      <span className="text-[#7d8090]">
                                        {group.campaigns.length} kampanya
                                      </span>
                                    </>
                                  )}
                                </div>
                              </div>

                              {endLabel && (
                                <div className="flex items-center gap-1 text-[11px] text-[#6d7080] tabular-nums mt-1">
                                  <Clock className="w-3 h-3 shrink-0 opacity-75" />
                                  <span className="truncate">{endLabel}</span>
                                </div>
                              )}
                            </div>
                          </div>

                          {/* Clean Reward Tiles (ZERO scrollbars, NEVER clipped) */}
                          {watchableRewards.length > 0 && (
                            <div className="px-3.5 pb-3.5 space-y-2.5 flex-1">
                              <div className="flex items-center gap-1.5">
                                {visibleRewards.map((r) => (
                                  <div
                                    key={r.drop_id || r.name}
                                    title={`${r.benefit_name} · ${formatMinutesTR(
                                      r.required_minutes
                                    )}`}
                                    className={`relative w-10 h-10 rounded-[7px] bg-[#0e0f15] border p-1 flex items-center justify-center shrink-0 ${
                                      r.is_claimed
                                        ? "border-[#22c55e]/35 opacity-60"
                                        : r.current_minutes > 0
                                        ? "border-[#38bdf8]/50"
                                        : "border-white/[0.07]"
                                    }`}
                                  >
                                    {r.image_url ? (
                                      <img
                                        src={r.image_url}
                                        alt={r.benefit_name}
                                        loading="lazy"
                                        className="w-full h-full object-contain"
                                      />
                                    ) : (
                                      <Gift className="w-4 h-4 text-[#5e6070]" />
                                    )}
                                    {r.is_claimed && (
                                      <span className="absolute -top-1 -right-1 w-3.5 h-3.5 rounded-full bg-[#22c55e] text-[#09120c] flex items-center justify-center">
                                        <Check className="w-2.5 h-2.5 stroke-[3]" />
                                      </span>
                                    )}
                                  </div>
                                ))}

                                {extraCount > 0 && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setExpandedGame(
                                        isExpanded ? null : group.game_name
                                      )
                                    }
                                    title={`+${extraCount} ödül daha`}
                                    className="w-10 h-10 rounded-[7px] bg-white/[0.04] hover:bg-white/[0.09] border border-white/[0.07] text-[11px] font-semibold text-[#9a9ca8] hover:text-white flex items-center justify-center shrink-0 tabular-nums transition-colors cursor-pointer"
                                  >
                                    +{extraCount}
                                  </button>
                                )}
                              </div>

                              {/* Expandable Reward Breakdown */}
                              {isExpanded && (
                                <div className="pt-2.5 space-y-1.5 border-t border-white/[0.06]">
                                  {watchableRewards.map((r) => (
                                    <div
                                      key={r.drop_id || r.name}
                                      className="flex items-center justify-between gap-2 text-[11.5px]"
                                    >
                                      <div className="flex items-center gap-2 min-w-0">
                                        {r.image_url && (
                                          <img
                                            src={r.image_url}
                                            alt=""
                                            className="w-4 h-4 rounded-[3px] object-contain shrink-0"
                                          />
                                        )}
                                        <span
                                          className={`truncate ${
                                            r.is_claimed
                                              ? "text-[#86efac] line-through opacity-75"
                                              : "text-[#d4d6e0]"
                                          }`}
                                        >
                                          {r.benefit_name}
                                        </span>
                                      </div>
                                      <span className="text-[#787b8a] tabular-nums shrink-0 text-[11px]">
                                        {r.is_claimed
                                          ? "Alındı"
                                          : `${r.current_minutes}/${r.required_minutes} dk`}
                                      </span>
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>
                          )}

                          {/* Refined Action Footer */}
                          <div className="px-3.5 py-2.5 border-t border-white/[0.06] bg-[#111219] flex items-center justify-between gap-2 mt-auto">
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedGame(
                                  isExpanded ? null : group.game_name
                                )
                              }
                              className="text-[11.5px] font-medium text-[#7d8090] hover:text-[#f4f4f6] inline-flex items-center gap-1 transition-colors cursor-pointer"
                            >
                              <span>{isExpanded ? "Gizle" : "Detaylar"}</span>
                              {isExpanded ? (
                                <ChevronUp className="w-3 h-3" />
                              ) : (
                                <ChevronDown className="w-3 h-3" />
                              )}
                            </button>

                            {isActive ? (
                              <button
                                type="button"
                                onClick={() => setDetailTab("live")}
                                className="h-7 px-2.5 rounded-[6px] bg-[#22c55e]/12 hover:bg-[#22c55e]/20 border border-[#22c55e]/30 text-[#86efac] text-[11.5px] font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
                              >
                                <span className="w-1.5 h-1.5 rounded-full bg-[#22c55e] animate-pulse" />
                                İzleniyor
                              </button>
                            ) : inQueue ? (
                              <div className="flex items-center gap-1">
                                <button
                                  type="button"
                                  onClick={() =>
                                    handlePrioritizeGame(group.game_name)
                                  }
                                  className="h-7 px-2.5 rounded-[6px] bg-white/[0.09] hover:bg-[#f4f4f6] text-[#e4e4ec] hover:text-[#0b0c10] text-[11.5px] font-medium transition-colors cursor-pointer"
                                >
                                  Şimdi İzle
                                </button>
                                <button
                                  type="button"
                                  title="Kuyruktan Çıkar"
                                  onClick={() =>
                                    handleRemoveGame(group.game_name)
                                  }
                                  className="w-7 h-7 rounded-[6px] bg-white/[0.04] hover:bg-[#ef4444]/18 text-[#7d8090] hover:text-[#fca5a5] flex items-center justify-center transition-colors cursor-pointer"
                                >
                                  <X className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                disabled={
                                  busyAction === `add:${group.game_name}` ||
                                  group.all_subscription_only
                                }
                                onClick={() => handleAddGame(group.game_name)}
                                className="h-7 px-3 rounded-[6px] bg-white/[0.07] hover:bg-[#f4f4f6] border border-white/[0.09] hover:border-transparent disabled:opacity-35 text-[#e6e7ef] hover:text-[#0b0c10] text-[11.5px] font-medium flex items-center gap-1 transition-colors cursor-pointer"
                              >
                                {busyAction === `add:${group.game_name}` ? (
                                  <Loader2 className="w-3 h-3 animate-spin" />
                                ) : (
                                  <Plus className="w-3 h-3" />
                                )}
                                Kuyruğa Ekle
                              </button>
                            )}
                          </div>
                        </article>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {/* ═══════════════════════════════════════════════════════════════
                TAB 2: CANLI & KUYRUK
                ═══════════════════════════════════════════════════════════════ */}
            {detailTab === "live" && (
              <div className="space-y-4">
                {/* Auth Error Banner */}
                {(!selectedAccount.session_valid ||
                  selectedRuntime?.state === "auth_error") && (
                  <div className="p-4 rounded-[11px] bg-[#ef4444]/10 border border-[#ef4444]/25 flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-start gap-3">
                      <AlertTriangle className="w-4 h-4 text-[#fca5a5] shrink-0 mt-0.5" />
                      <div>
                        <div className="text-[13px] font-semibold text-[#fecaca]">
                          Twitch Oturumunun Süresi Doldu
                        </div>
                        <div className="text-[12px] text-[#e5a3a3] mt-0.5">
                          Devam etmek için hesabı yeniden bağlayın — oyun
                          kuyruğunuz korunur.
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={onOpenAddAccount}
                      className="h-8 px-3.5 rounded-[7px] bg-[#f4f4f6] hover:bg-white text-[#0b0c10] text-[12px] font-semibold transition-colors cursor-pointer"
                    >
                      Yeniden Bağla
                    </button>
                  </div>
                )}

                {/* Active Watching Hero Card */}
                {selectedRuntime &&
                  ["watching", "starting", "switching"].includes(
                    selectedRuntime.state
                  ) &&
                  selectedRuntime.active_game && (
                    <section className="rounded-[12px] bg-[#14151e] border border-white/[0.1] overflow-hidden">
                      <div className="p-5 flex flex-col md:flex-row gap-5">
                        {/* Box Art */}
                        <div className="w-[92px] h-[122px] shrink-0 rounded-[8px] overflow-hidden bg-[#1c1e2a] ring-1 ring-white/[0.1]">
                          {selectedRuntime.active_game_art ||
                          gameArtMap.get(
                            selectedRuntime.active_game.toLowerCase()
                          ) ? (
                            <img
                              src={
                                selectedRuntime.active_game_art ||
                                gameArtMap.get(
                                  selectedRuntime.active_game.toLowerCase()
                                )
                              }
                              alt={selectedRuntime.active_game}
                              className="w-full h-full object-cover"
                            />
                          ) : (
                            <div className="w-full h-full flex items-center justify-center text-[#5c6070]">
                              <Gift className="w-8 h-8" />
                            </div>
                          )}
                        </div>

                        {/* Live Info + Drops */}
                        <div className="flex-1 min-w-0 space-y-3.5">
                          <div className="flex flex-wrap items-start justify-between gap-2">
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-[#86efac]">
                                <Radio className="w-3 h-3 animate-pulse" />
                                Canlı İzleniyor
                              </div>
                              <h2 className="text-[19px] font-semibold text-[#f4f4f6] tracking-[-0.02em] truncate mt-0.5">
                                {selectedRuntime.active_game}
                              </h2>
                              {selectedRuntime.active_campaign_name && (
                                <div className="text-[12px] text-[#7d8090] truncate">
                                  {selectedRuntime.active_campaign_name}
                                </div>
                              )}
                            </div>

                            <div className="flex items-center gap-1.5 flex-wrap">
                              {selectedRuntime.current_channel && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    api.openExternalUrl(
                                      `https://www.twitch.tv/${selectedRuntime.current_channel}`
                                    )
                                  }
                                  className="h-7 px-2.5 rounded-[6px] bg-white/[0.06] hover:bg-white/[0.11] border border-white/[0.08] text-[#e4e4ec] text-[11.5px] font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer"
                                >
                                  <span className="w-1.5 h-1.5 rounded-full bg-[#ef4444] animate-pulse" />
                                  {selectedRuntime.current_channel}
                                  <ExternalLink className="w-3 h-3 text-[#7d8090]" />
                                </button>
                              )}
                              <span className="h-7 px-2.5 rounded-[6px] bg-white/[0.04] border border-white/[0.07] text-[#b4b7c5] text-[11.5px] font-medium inline-flex items-center gap-1.5 tabular-nums">
                                <Clock className="w-3 h-3 text-[#7d8090]" />
                                {formatMinutesTR(selectedRuntime.total_minutes)}
                              </span>
                              {selectedRuntime.hls_active && (
                                <span className="h-7 px-2.5 rounded-[6px] bg-[#22c55e]/10 border border-[#22c55e]/25 text-[#86efac] text-[11.5px] font-medium inline-flex items-center gap-1">
                                  <ShieldCheck className="w-3 h-3" />
                                  HLS
                                </span>
                              )}
                            </div>
                          </div>

                          {/* Drop Progress Cards */}
                          {selectedRuntime.drops.length > 0 ? (
                            <div className="grid grid-cols-1 xl:grid-cols-2 gap-2.5">
                              {selectedRuntime.drops.map((d) => {
                                const readyToClaim =
                                  !d.claimed &&
                                  d.current_minutes >= d.required_minutes &&
                                  Boolean(d.drop_instance_id);
                                return (
                                  <div
                                    key={d.drop_id || d.name}
                                    className={`p-3 rounded-[9px] border flex items-center gap-3 ${
                                      d.claimed
                                        ? "bg-[#22c55e]/[0.06] border-[#22c55e]/20"
                                        : "bg-[#0e0f15] border-white/[0.07]"
                                    }`}
                                  >
                                    {d.image_url ? (
                                      <img
                                        src={d.image_url}
                                        alt={d.benefit_name}
                                        className="w-10 h-10 rounded-[7px] object-contain bg-[#181a24] p-1 border border-white/[0.07] shrink-0"
                                      />
                                    ) : (
                                      <div className="w-10 h-10 rounded-[7px] bg-[#181a24] flex items-center justify-center text-[#7d8090] shrink-0">
                                        <Gift className="w-4 h-4" />
                                      </div>
                                    )}

                                    <div className="flex-1 min-w-0">
                                      <div className="flex items-center justify-between gap-2">
                                        <span
                                          className={`text-[12.5px] font-medium truncate ${
                                            d.claimed
                                              ? "text-[#86efac] line-through opacity-80"
                                              : "text-[#f4f4f6]"
                                          }`}
                                        >
                                          {d.benefit_name || d.name}
                                        </span>
                                        {d.claimed ? (
                                          <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[#86efac] shrink-0">
                                            <CheckCircle2 className="w-3.5 h-3.5" />
                                            Alındı
                                          </span>
                                        ) : readyToClaim &&
                                          d.drop_instance_id ? (
                                          <button
                                            type="button"
                                            disabled={
                                              busyAction ===
                                              `claim:${d.drop_instance_id}`
                                            }
                                            onClick={() =>
                                              handleManualClaim({
                                                dropInstanceId:
                                                  d.drop_instance_id!,
                                                dropId: d.drop_id,
                                                gameName:
                                                  selectedRuntime.active_game ??
                                                  undefined,
                                                dropName: d.benefit_name,
                                              })
                                            }
                                            className="px-2.5 py-0.5 rounded-[5px] bg-[#22c55e] hover:bg-[#4ade80] text-[#08120c] text-[11px] font-semibold shrink-0 transition-colors cursor-pointer"
                                          >
                                            Ödülü Al
                                          </button>
                                        ) : (
                                          <span className="text-[11.5px] font-semibold text-[#d4d6e0] tabular-nums shrink-0">
                                            %{d.percent}
                                          </span>
                                        )}
                                      </div>

                                      <div className="mt-1.5 h-1 w-full rounded-full bg-white/[0.08] overflow-hidden">
                                        <div
                                          className={`h-full rounded-full transition-all duration-500 ${
                                            d.claimed
                                              ? "bg-[#22c55e]"
                                              : "bg-[#f4f4f6]"
                                          }`}
                                          style={{ width: `${d.percent}%` }}
                                        />
                                      </div>

                                      <div className="mt-1 flex items-center justify-between text-[11px] text-[#6d7080] tabular-nums">
                                        <span className="truncate">
                                          {d.name}
                                        </span>
                                        <span className="shrink-0 ml-2">
                                          {d.current_minutes}/
                                          {d.required_minutes} dk
                                        </span>
                                      </div>
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          ) : (
                            liveInventoryLoading ? (
                              <div className="p-3 rounded-[8px] bg-white/[0.03] border border-white/[0.06] flex items-center gap-2 text-[12px] text-[#8d90a0]">
                                <Loader2 className="w-3.5 h-3.5 text-[#9a9ca8] animate-spin shrink-0" />
                                Hesap envanterinden drop ilerlemesi alınıyor...
                              </div>
                            ) : liveInventoryCampaigns.length > 0 ? (
                              <div className="grid grid-cols-1 xl:grid-cols-2 gap-2.5">
                                {liveInventoryCampaigns.flatMap((campaign) =>
                                  campaign.rewards
                                    .filter((reward) => !reward.requires_subscription)
                                    .map((reward) => (
                                      <div
                                        key={reward.drop_id || reward.name}
                                        className="p-3 rounded-[9px] border bg-[#0e0f15] border-white/[0.07] flex items-center gap-3"
                                      >
                                        <div className="flex-1 min-w-0">
                                          <div className="flex items-center justify-between gap-2 text-[12.5px]">
                                            <span className="font-medium text-[#f4f4f6] truncate">
                                              {reward.benefit_name || reward.name}
                                            </span>
                                            <span className="text-[11.5px] text-[#b4b7c5] tabular-nums shrink-0">
                                              %{reward.percent}
                                            </span>
                                          </div>
                                          <div className="mt-1.5 h-1 w-full rounded-full bg-white/[0.08] overflow-hidden">
                                            <div
                                              className="h-full rounded-full bg-[#f4f4f6]"
                                              style={{ width: `${reward.percent}%` }}
                                            />
                                          </div>
                                          <div className="mt-1 text-[11px] text-[#6d7080] tabular-nums">
                                            {reward.current_minutes}/{reward.required_minutes} dk
                                          </div>
                                        </div>
                                      </div>
                                    ))
                                )}
                              </div>
                            ) : (
                              <div className="p-3 rounded-[8px] bg-white/[0.03] border border-white/[0.06] flex flex-wrap items-center justify-between gap-2 text-[12px] text-[#8d90a0]">
                                <span>
                                  {liveInventoryError
                                    ? "Drop ilerlemesi hesap envanterinden alınamadı."
                                    : "Bu oyun için hesap envanterinde etkin drop ilerlemesi görünmüyor."}
                                </span>
                                <div className="flex items-center gap-2">
                                  <button
                                    type="button"
                                    onClick={() => setLiveInventoryRetry((n) => n + 1)}
                                    className="px-2.5 py-1 rounded-[5px] bg-white/[0.06] hover:bg-white/[0.1] text-[#d4d6e0] text-[11px] cursor-pointer"
                                  >
                                    Yeniden dene
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setDetailTab("inventory")}
                                    className="px-2.5 py-1 rounded-[5px] bg-white/[0.06] hover:bg-white/[0.1] text-[#d4d6e0] text-[11px] cursor-pointer"
                                  >
                                    Envanteri aç
                                  </button>
                                </div>
                              </div>
                            )
                          )}
                        </div>
                      </div>
                    </section>
                  )}

                {/* Sleeping Banner */}
                {selectedRuntime?.state === "sleeping" && (
                  <section className="p-4 rounded-[11px] bg-[#14151d] border border-[#f59e0b]/25 flex flex-wrap items-center justify-between gap-4">
                    <div className="flex items-center gap-3">
                      <div className="w-9 h-9 rounded-[8px] bg-[#f59e0b]/12 border border-[#f59e0b]/25 flex items-center justify-center text-[#fcd34d] shrink-0">
                        <Moon className="w-4 h-4" />
                      </div>
                      <div>
                        <div className="text-[13.5px] font-semibold text-[#f4f4f6] flex items-center gap-2">
                          <span>Uyku Modu</span>
                          <span className="font-mono text-[12px] text-[#fcd34d] tabular-nums">
                            {formatSleepCountdown(
                              selectedRuntime.sleep_until,
                              nowMs
                            )}
                          </span>
                        </div>
                        <div className="text-[12px] text-[#8d90a0] mt-0.5">
                          Kuyruktaki oyunlarda şu an aktif drop yok. Süre dolunca
                          veya yeni oyun eklediğinizde otomatik uyanır.
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleWakeMiner(selectedAccount.user_id)}
                      className="h-8 px-3.5 rounded-[7px] bg-[#f4f4f6] hover:bg-white text-[#0b0c10] text-[12px] font-semibold flex items-center gap-1.5 transition-colors cursor-pointer"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      Şimdi Tara
                    </button>
                  </section>
                )}

                {/* Idle Callout */}
                {!selectedRunning &&
                  selectedAccount.session_valid &&
                  selectedRuntime?.state !== "auth_error" && (
                    <section className="p-4 rounded-[11px] bg-[#14151d] border border-white/[0.07] flex flex-wrap items-center justify-between gap-4">
                      <div>
                        <div className="text-[13.5px] font-semibold text-[#f4f4f6]">
                          {selectedQueue.length > 0
                            ? "İzlemeye Hazır"
                            : "Kuyrukta Oyun Yok"}
                        </div>
                        <p className="text-[12px] text-[#7d8090] mt-0.5">
                          {selectedQueue.length > 0
                            ? `${selectedQueue.length} oyun sırada bekliyor. Başlattığınızda uygun drop yayıncıları otomatik izlenir.`
                            : "Aktif Kampanyalar sekmesinden izlemek istediğiniz oyunları seçin."}
                        </p>
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setDetailTab("campaigns")}
                          className="h-8 px-3.5 rounded-[7px] bg-white/[0.06] hover:bg-white/[0.11] border border-white/[0.08] text-[#e4e4ec] text-[12px] font-medium transition-colors cursor-pointer"
                        >
                          Kampanyalara Göz At
                        </button>
                        {selectedQueue.length > 0 && (
                          <button
                            type="button"
                            onClick={() =>
                              handleToggleAccountMiner(selectedAccount)
                            }
                            className="h-8 px-3.5 rounded-[7px] bg-[#f4f4f6] hover:bg-white text-[#0b0c10] text-[12px] font-semibold flex items-center gap-1.5 transition-colors cursor-pointer"
                          >
                            <Play className="w-3 h-3 fill-current" />
                            Başlat
                          </button>
                        )}
                      </div>
                    </section>
                  )}

                {/* Watch Queue Card */}
                <section className="rounded-[11px] bg-[#14151d] border border-white/[0.07] overflow-hidden">
                  <div className="px-4 py-3 border-b border-white/[0.06] flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <h3 className="text-[13.5px] font-semibold text-[#f4f4f6]">
                        İzleme Kuyruğu ({selectedQueue.length})
                      </h3>
                      <p className="text-[11.5px] text-[#787b8a]">
                        Dropları biten oyun otomatik sıranın sonuna geçer.
                      </p>
                    </div>

                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        handleAddGame(customGameInput);
                      }}
                      className="flex items-center gap-1.5"
                    >
                      <input
                        type="text"
                        value={customGameInput}
                        onChange={(e) => setCustomGameInput(e.target.value)}
                        placeholder="Oyun adı ekle (örn. Fortnite)..."
                        className="h-8 w-52 px-2.5 rounded-[6px] bg-[#0e0f15] border border-white/[0.08] text-[12px] text-[#f4f4f6] placeholder:text-[#585b6a] focus:outline-none focus:border-white/[0.22]"
                      />
                      <button
                        type="submit"
                        disabled={
                          !customGameInput.trim() || busyAction !== null
                        }
                        className="h-8 px-3 rounded-[6px] bg-white/[0.08] hover:bg-[#f4f4f6] disabled:opacity-35 text-[#e4e4ec] hover:text-[#0b0c10] text-[12px] font-medium flex items-center gap-1 transition-colors cursor-pointer"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        Ekle
                      </button>
                    </form>
                  </div>

                  {selectedQueue.length === 0 ? (
                    <div className="py-8 text-center space-y-1.5">
                      <p className="text-[12.5px] text-[#7d8090]">
                        Kuyruk şu an boş.
                      </p>
                      <button
                        type="button"
                        onClick={() => setDetailTab("campaigns")}
                        className="text-[12px] font-medium text-[#d4d6e0] hover:text-white underline underline-offset-4 cursor-pointer"
                      >
                        Aktif kampanyalardan oyun seç
                      </button>
                    </div>
                  ) : (
                    <div className="divide-y divide-white/[0.05]">
                      {selectedQueue.map((game, idx) => {
                        const isActiveGame =
                          selectedRuntime?.active_game?.toLowerCase() ===
                            game.toLowerCase() && selectedRunning;
                        const art = gameArtMap.get(game.toLowerCase());
                        return (
                          <div
                            key={game}
                            className={`px-4 py-2.5 flex items-center justify-between gap-3 transition-colors ${
                              isActiveGame
                                ? "bg-[#22c55e]/[0.05]"
                                : "hover:bg-white/[0.025]"
                            }`}
                          >
                            <div className="flex items-center gap-3 min-w-0">
                              <span className="w-6 text-center text-[11px] font-mono text-[#656878] tabular-nums">
                                {idx + 1}
                              </span>
                              {art ? (
                                <img
                                  src={art}
                                  alt={game}
                                  className="w-7 h-9 rounded-[4px] object-cover ring-1 ring-white/[0.08] shrink-0"
                                />
                              ) : (
                                <div className="w-7 h-9 rounded-[4px] bg-[#1c1e2a] flex items-center justify-center text-[#656878] shrink-0">
                                  <Gift className="w-3.5 h-3.5" />
                                </div>
                              )}
                              <div className="flex items-center gap-2 min-w-0">
                                <span className="text-[13px] font-medium text-[#f4f4f6] truncate">
                                  {game}
                                </span>
                                {isActiveGame && (
                                  <span className="px-1.5 py-0.5 rounded-[4px] bg-[#22c55e]/15 text-[#86efac] text-[10.5px] font-medium">
                                    Aktif
                                  </span>
                                )}
                              </div>
                            </div>

                            <div className="flex items-center gap-1 shrink-0">
                              {!isActiveGame && (
                                <button
                                  type="button"
                                  disabled={busyAction !== null}
                                  onClick={() => handlePrioritizeGame(game)}
                                  className="h-7 px-2.5 rounded-[6px] bg-white/[0.06] hover:bg-[#f4f4f6] text-[#d4d6e0] hover:text-[#0b0c10] text-[11.5px] font-medium flex items-center gap-1 transition-colors cursor-pointer"
                                >
                                  <ArrowUpToLine className="w-3 h-3" />
                                  Şimdi İzle
                                </button>
                              )}
                              <button
                                type="button"
                                disabled={busyAction !== null}
                                onClick={() => handleRemoveGame(game)}
                                title="Kuyruktan kaldır"
                                className="w-7 h-7 rounded-[6px] hover:bg-[#ef4444]/15 text-[#787b8a] hover:text-[#fca5a5] flex items-center justify-center transition-colors cursor-pointer"
                              >
                                <X className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>

                {/* Collapsible Activity Log Console */}
                <section className="rounded-[11px] bg-[#101118] border border-white/[0.07] overflow-hidden">
                  <button
                    type="button"
                    onClick={() => setLogsExpanded((v) => !v)}
                    className="w-full px-4 py-2.5 flex items-center justify-between text-left hover:bg-white/[0.025] transition-colors cursor-pointer"
                  >
                    <div className="flex items-center gap-2">
                      <Terminal className="w-3.5 h-3.5 text-[#7d8090]" />
                      <span className="text-[12.5px] font-medium text-[#d4d6e0]">
                        İzleme Günlüğü
                      </span>
                      <span className="text-[11px] text-[#666978] tabular-nums">
                        {selectedRuntime?.logs.length ?? 0}
                      </span>
                    </div>
                    {logsExpanded ? (
                      <ChevronUp className="w-3.5 h-3.5 text-[#7d8090]" />
                    ) : (
                      <ChevronDown className="w-3.5 h-3.5 text-[#7d8090]" />
                    )}
                  </button>

                  {logsExpanded && (
                    <div className="border-t border-white/[0.06] max-h-[200px] overflow-y-auto p-3 font-mono text-[11.5px] space-y-1 bg-[#0a0b0f]">
                      {!selectedRuntime || selectedRuntime.logs.length === 0 ? (
                        <div className="text-[#585b6a] py-1.5 px-1">
                          Henüz kayıt yok.
                        </div>
                      ) : (
                        [...selectedRuntime.logs].reverse().map((log, i) => (
                          <div
                            key={`${log.timestamp}_${i}`}
                            className="flex items-start gap-2.5 leading-relaxed"
                          >
                            <span className="text-[#555868] shrink-0 tabular-nums">
                              {log.timestamp}
                            </span>
                            <span
                              className={
                                log.level === "success"
                                  ? "text-[#86efac]"
                                  : log.level === "warn"
                                  ? "text-[#fcd34d]"
                                  : log.level === "error"
                                  ? "text-[#fca5a5]"
                                  : "text-[#b8bccb]"
                              }
                            >
                              {log.message}
                            </span>
                          </div>
                        ))
                      )}
                    </div>
                  )}
                </section>
              </div>
            )}

            {/* ═══════════════════════════════════════════════════════════════
                TAB 3: ENVANTER & ÖDÜLLER
                ═══════════════════════════════════════════════════════════════ */}
            {detailTab === "inventory" && (
              <div className="space-y-5">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <h3 className="text-[14px] font-semibold text-[#f4f4f6]">
                      Drop Envanteri
                    </h3>
                    <p className="text-[12px] text-[#787b8a]">
                      Devam eden ilerlemeler ve hesabınıza tanımlanan ödüller
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => loadInventory(selectedAccount.user_id)}
                    disabled={inventoryLoading}
                    className="h-8 px-3 rounded-[7px] bg-[#14151d] hover:bg-white/[0.09] border border-white/[0.08] text-[#d4d6e0] hover:text-white text-[12px] font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
                  >
                    <RefreshCw
                      className={`w-3.5 h-3.5 ${
                        inventoryLoading ? "animate-spin" : ""
                      }`}
                    />
                    Yenile
                  </button>
                </div>

                {inventoryLoading && !inventory ? (
                  <div className="py-12 flex items-center justify-center gap-2 text-[13px] text-[#8d90a0]">
                    <Loader2 className="w-4 h-4 animate-spin" />
                    Envanter yükleniyor...
                  </div>
                ) : (
                  <>
                    {/* In-progress Campaigns */}
                    {inventory &&
                      inventory.in_progress_campaigns.length > 0 && (
                        <div className="space-y-2.5">
                          <h4 className="text-[11.5px] font-semibold uppercase tracking-wider text-[#787b8a]">
                            Devam Edenler (
                            {inventory.in_progress_campaigns.length})
                          </h4>
                          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
                            {inventory.in_progress_campaigns.map((camp) => (
                              <div
                                key={camp.id || camp.name}
                                className="p-4 rounded-[11px] bg-[#14151d] border border-white/[0.07] space-y-3"
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <div className="min-w-0">
                                    <div className="text-[13.5px] font-semibold text-[#f4f4f6] truncate">
                                      {camp.game_name}
                                    </div>
                                    <div className="text-[11.5px] text-[#787b8a] truncate">
                                      {camp.name}
                                    </div>
                                  </div>
                                  <span className="text-[11px] font-medium px-2 py-0.5 rounded-[5px] bg-white/[0.06] text-[#c4c6d4] tabular-nums shrink-0">
                                    {camp.claimed_drop_count}/
                                    {camp.watchable_drop_count}
                                  </span>
                                </div>

                                <div className="space-y-2">
                                  {camp.rewards
                                    .filter((r) => !r.requires_subscription)
                                    .map((r) => {
                                      const canClaim =
                                        !r.is_claimed &&
                                        r.current_minutes >=
                                          r.required_minutes &&
                                        Boolean(r.drop_instance_id);
                                      return (
                                        <div
                                          key={r.drop_id || r.name}
                                          className="flex items-center gap-2.5 p-2 rounded-[8px] bg-[#0e0f15] border border-white/[0.06]"
                                        >
                                          {r.image_url ? (
                                            <img
                                              src={r.image_url}
                                              alt={r.benefit_name}
                                              className="w-8 h-8 rounded-[5px] object-contain bg-[#181a24] p-0.5 shrink-0"
                                            />
                                          ) : (
                                            <div className="w-8 h-8 rounded-[5px] bg-[#181a24] flex items-center justify-center text-[#787b8a] shrink-0">
                                              <Gift className="w-3.5 h-3.5" />
                                            </div>
                                          )}
                                          <div className="flex-1 min-w-0">
                                            <div className="flex items-center justify-between gap-2 text-[12px]">
                                              <span className="font-medium text-[#e4e4ec] truncate">
                                                {r.benefit_name}
                                              </span>
                                              {r.is_claimed ? (
                                                <span className="text-[#86efac] font-medium text-[11px] shrink-0">
                                                  Alındı
                                                </span>
                                              ) : canClaim &&
                                                r.drop_instance_id ? (
                                                <button
                                                  type="button"
                                                  onClick={() =>
                                                    handleManualClaim({
                                                      dropInstanceId:
                                                        r.drop_instance_id!,
                                                      dropId: r.drop_id,
                                                      gameName: camp.game_name,
                                                      dropName: r.benefit_name,
                                                    })
                                                  }
                                                  className="px-2 py-0.5 rounded-[5px] bg-[#22c55e] hover:bg-[#4ade80] text-[#08120c] text-[11px] font-semibold shrink-0 cursor-pointer"
                                                >
                                                  Ödülü Al
                                                </button>
                                              ) : (
                                                <span className="text-[#7d8090] text-[11px] tabular-nums shrink-0">
                                                  {r.current_minutes}/
                                                  {r.required_minutes} dk
                                                </span>
                                              )}
                                            </div>
                                            <div className="mt-1 h-1 w-full rounded-full bg-white/[0.08] overflow-hidden">
                                              <div
                                                className={`h-full rounded-full ${
                                                  r.is_claimed
                                                    ? "bg-[#22c55e]"
                                                    : "bg-[#f4f4f6]"
                                                }`}
                                                style={{
                                                  width: `${r.percent}%`,
                                                }}
                                              />
                                            </div>
                                          </div>
                                        </div>
                                      );
                                    })}
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                    {/* Claimed History by Nexus Launcher */}
                    <div className="space-y-2.5">
                      <h4 className="text-[11.5px] font-semibold uppercase tracking-wider text-[#787b8a]">
                        Alınan Ödüller ({selectedAccount.claimed_history.length})
                      </h4>
                      {selectedAccount.claimed_history.length === 0 ? (
                        <div className="p-6 rounded-[11px] bg-[#13141c] border border-white/[0.06] text-center text-[12.5px] text-[#787b8a]">
                          Bu hesap için henüz otomatik alınan drop kaydı yok.
                        </div>
                      ) : (
                        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
                          {selectedAccount.claimed_history.map((rec) => (
                            <div
                              key={`${rec.drop_id}_${rec.claimed_at}`}
                              className="p-3 rounded-[10px] bg-[#14151d] border border-white/[0.07] flex items-center gap-3"
                            >
                              {rec.benefit_image ? (
                                <img
                                  src={rec.benefit_image}
                                  alt={rec.benefit_name}
                                  className="w-10 h-10 rounded-[7px] object-contain bg-[#0e0f15] p-1 border border-white/[0.07] shrink-0"
                                />
                              ) : (
                                <div className="w-10 h-10 rounded-[7px] bg-[#22c55e]/12 flex items-center justify-center text-[#86efac] shrink-0">
                                  <Award className="w-4 h-4" />
                                </div>
                              )}
                              <div className="min-w-0 flex-1">
                                <div className="text-[12.5px] font-medium text-[#f4f4f6] truncate">
                                  {rec.benefit_name}
                                </div>
                                <div className="text-[11.5px] text-[#7d8090] truncate">
                                  {rec.game_name}
                                  {rec.channel ? ` · ${rec.channel}` : ""}
                                </div>
                                <div className="mt-0.5 flex items-center gap-1.5 text-[10.5px] text-[#86efac]">
                                  <span>{rec.status_text}</span>
                                  {rec.required_minutes > 0 && (
                                    <span className="text-[#6d7080]">
                                      · {rec.required_minutes} dk
                                    </span>
                                  )}
                                </div>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>

                    {/* Past Twitch Account Event Drops */}
                    {inventory && inventory.awarded_drops.length > 0 && (
                      <div className="space-y-2.5">
                        <h4 className="text-[11.5px] font-semibold uppercase tracking-wider text-[#787b8a]">
                          Twitch Hesap Geçmişi ({inventory.awarded_drops.length})
                        </h4>
                        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-2.5">
                          {inventory.awarded_drops.slice(0, 24).map((aw) => (
                            <div
                              key={aw.id || aw.name}
                              className="p-2.5 rounded-[9px] bg-[#14151d] border border-white/[0.07] flex items-center gap-2.5"
                            >
                              {aw.image_url ? (
                                <img
                                  src={aw.image_url}
                                  alt={aw.name}
                                  loading="lazy"
                                  className="w-9 h-9 rounded-[6px] object-contain bg-[#0e0f15] p-1 border border-white/[0.06] shrink-0"
                                />
                              ) : (
                                <div className="w-9 h-9 rounded-[6px] bg-[#0e0f15] flex items-center justify-center text-[#787b8a] shrink-0">
                                  <Gift className="w-4 h-4" />
                                </div>
                              )}
                              <div className="min-w-0">
                                <div className="text-[12px] font-medium text-[#e4e4ec] truncate">
                                  {aw.name}
                                </div>
                                {aw.game_name && (
                                  <div className="text-[10.5px] text-[#6d7080] truncate">
                                    {aw.game_name}
                                  </div>
                                )}
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
