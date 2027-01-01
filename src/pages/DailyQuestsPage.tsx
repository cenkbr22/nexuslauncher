import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  RefreshCw,
  Pin,
  PinOff,
  Loader2,
  Clock,
  Plus,
  ArrowUpDown,
  GripVertical,
} from "lucide-react";
import { api } from "../api";
import { AccountAvatar } from "../components/AccountAvatar";
import { StwPowerBadge } from "../components/StwPowerBadge";
import type {
  AccountDailyQuests,
  AccountSummary,
  StwDailyQuestItem,
  StwDailyReward,
} from "../types";
import { errorMessage } from "../utils";

export const STW_DAILY_ICON_URL = "https://bot.withsay.com/assets/dq.webp";
export const STW_XP_ICON_URL = "https://bot.withsay.com/assets/xp.png";
export const STW_VBUCKS_ICON_URL = "https://bot.withsay.com/assets/vbucks.png";
export const STW_GOLDBAR_ICON_URL =
  "https://bot.withsay.com/assets/goldbarv1.png";
export const STW_XRAY_TICKET_ICON_URL = "/assets/xray_ticket.png";

interface DailyQuestsPageProps {
  accounts: AccountSummary[];
  onOpenAddAccount: () => void;
  onNotify: (
    type: "success" | "error" | "info",
    title: string,
    desc?: string
  ) => void;
}

function getTimeUntilUtcMidnight(): string {
  const now = new Date();
  const next = new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate() + 1,
      0,
      0,
      0
    )
  );
  const diffSec = Math.max(0, Math.floor((next.getTime() - now.getTime()) / 1000));
  const h = Math.floor(diffSec / 3600);
  const m = Math.floor((diffSec % 3600) / 60);
  const s = diffSec % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(
    s
  ).padStart(2, "0")}`;
}

function rewardIconFor(reward: StwDailyReward): string {
  switch (reward.kind) {
    case "gold":
      return STW_GOLDBAR_ICON_URL;
    case "vbucks":
      return STW_VBUCKS_ICON_URL;
    case "xray_ticket":
      return STW_XRAY_TICKET_ICON_URL;
    case "xp":
    default:
      return STW_XP_ICON_URL;
  }
}

type DailySortMode =
  | "custom"
  | "founder_first"
  | "power_desc"
  | "vbucks_desc"
  | "quests_desc"
  | "rerolls_desc"
  | "base_desc"
  | "name_asc";

const DAILY_ORDER_KEY = "nexus_daily_quests_account_order_v1";

function loadSavedOrder(): string[] {
  try {
    const raw = localStorage.getItem(DAILY_ORDER_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function saveOrder(ids: string[]) {
  try {
    localStorage.setItem(DAILY_ORDER_KEY, JSON.stringify(ids));
  } catch {
    // silent
  }
}

function accountVbucksTotal(entry: AccountDailyQuests): number {
  let sum = 0;
  for (const q of entry.active_quests) {
    for (const r of q.rewards) {
      if (r.kind === "vbucks") sum += r.quantity;
    }
  }
  return sum;
}

export function DailyQuestsPage({
  accounts,
  onOpenAddAccount,
  onNotify,
}: DailyQuestsPageProps) {
  const [entries, setEntries] = useState<AccountDailyQuests[]>([]);
  const [loading, setLoading] = useState(false);
  const [refreshingAccountId, setRefreshingAccountId] = useState<string | null>(
    null
  );
  const [busyQuestKey, setBusyQuestKey] = useState<string | null>(null);
  const [filterAccountId, setFilterAccountId] = useState<string>("all");
  const [customOrder, setCustomOrder] = useState<string[]>(() => loadSavedOrder());
  const [sortMode, setSortMode] = useState<DailySortMode>(() =>
    loadSavedOrder().length > 0 ? "custom" : "founder_first"
  );
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const dragStartRef = useRef<{ id: string; x: number; y: number } | null>(null);
  const draggingIdRef = useRef<string | null>(null);
  const orderDirtyRef = useRef(false);
  const [countdown, setCountdown] = useState<string>(() =>
    getTimeUntilUtcMidnight()
  );

  useEffect(() => {
    const t = window.setInterval(() => {
      setCountdown(getTimeUntilUtcMidnight());
    }, 1000);
    return () => window.clearInterval(t);
  }, []);

  const loadAll = useCallback(async () => {
    if (accounts.length === 0) {
      setEntries([]);
      return;
    }
    setLoading(true);
    try {
      const data = await api.getAllStwDailyQuests();
      setEntries(data);
    } catch (err) {
      onNotify("error", "Günlük görevler yüklenemedi", errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [accounts.length, onNotify]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const refreshSingleAccount = async (accountId: string) => {
    setRefreshingAccountId(accountId);
    try {
      const updated = await api.getStwDailyQuests(accountId);
      setEntries((prev) =>
        prev.map((e) => (e.account_id === accountId ? updated : e))
      );
    } catch (err) {
      onNotify("error", "Hesap görevleri yenilenemedi", errorMessage(err));
    } finally {
      setRefreshingAccountId(null);
    }
  };

  const handleReroll = async (accountId: string, quest: StwDailyQuestItem) => {
    const key = `reroll:${accountId}:${quest.quest_id}`;
    setBusyQuestKey(key);
    try {
      const updated = await api.rerollStwDailyQuest(accountId, quest.quest_id);
      setEntries((prev) =>
        prev.map((e) => (e.account_id === accountId ? updated : e))
      );
      onNotify("success", "Görev başarıyla değiştirildi!", updated.display_name);
    } catch (err) {
      onNotify("error", "Görev değiştirilemedi", errorMessage(err));
    } finally {
      setBusyQuestKey(null);
    }
  };

  const handleTogglePin = async (
    account: AccountDailyQuests,
    quest: StwDailyQuestItem
  ) => {
    const key = `pin:${account.account_id}:${quest.quest_id}`;
    setBusyQuestKey(key);
    try {
      const nextPinned = quest.is_pinned
        ? account.pinned_quests.filter((id) => id !== quest.quest_id)
        : [
            ...account.pinned_quests.filter((id) => id !== quest.quest_id),
            quest.quest_id,
          ];
      const updated = await api.setStwPinnedQuests(
        account.account_id,
        nextPinned
      );
      setEntries((prev) =>
        prev.map((e) => (e.account_id === account.account_id ? updated : e))
      );
      onNotify(
        "success",
        quest.is_pinned ? "Sabitleme kaldırıldı" : "Görev sabitlendi",
        quest.quest_name
      );
    } catch (err) {
      onNotify("error", "Sabitleme işlemi başarısız", errorMessage(err));
    } finally {
      setBusyQuestKey(null);
    }
  };

  const accountById = useMemo(() => {
    const m = new Map<string, AccountSummary>();
    for (const a of accounts) m.set(a.account_id, a);
    return m;
  }, [accounts]);

  const visibleEntries = useMemo(() => {
    const filtered =
      filterAccountId === "all"
        ? entries
        : entries.filter((e) => e.account_id === filterAccountId);

    const tier = (e: AccountDailyQuests) =>
      e.has_stw ? (e.is_founder ? 2 : 1) : 0;

    return [...filtered].sort((a, b) => {
      switch (sortMode) {
        case "custom": {
          const ia = customOrder.indexOf(a.account_id);
          const ib = customOrder.indexOf(b.account_id);
          if (ia !== -1 && ib !== -1) return ia - ib;
          if (ia !== -1) return -1;
          if (ib !== -1) return 1;
          return tier(b) - tier(a) || a.display_name.localeCompare(b.display_name, "tr");
        }
        case "founder_first":
          return (
            tier(b) - tier(a) ||
            accountVbucksTotal(b) - accountVbucksTotal(a) ||
            b.active_quests.length - a.active_quests.length ||
            (b.power?.power_level ?? -1) - (a.power?.power_level ?? -1) ||
            (b.base_level ?? -1) - (a.base_level ?? -1) ||
            a.display_name.localeCompare(b.display_name, "tr")
          );
        case "power_desc":
          return (
            (b.power?.power_level ?? -1) - (a.power?.power_level ?? -1) ||
            tier(b) - tier(a) ||
            a.display_name.localeCompare(b.display_name, "tr")
          );
        case "vbucks_desc":
          return (
            accountVbucksTotal(b) - accountVbucksTotal(a) ||
            tier(b) - tier(a) ||
            a.display_name.localeCompare(b.display_name, "tr")
          );
        case "quests_desc":
          return (
            b.active_quests.length - a.active_quests.length ||
            tier(b) - tier(a) ||
            a.display_name.localeCompare(b.display_name, "tr")
          );
        case "rerolls_desc":
          return (
            b.daily_rerolls - a.daily_rerolls ||
            tier(b) - tier(a) ||
            a.display_name.localeCompare(b.display_name, "tr")
          );
        case "base_desc":
          return (
            (b.base_level ?? -1) - (a.base_level ?? -1) ||
            tier(b) - tier(a) ||
            a.display_name.localeCompare(b.display_name, "tr")
          );
        case "name_asc":
          return a.display_name.localeCompare(b.display_name, "tr");
      }
    });
  }, [entries, filterAccountId, sortMode, customOrder]);

  // Keep dragging pointer listeners on window so fast drags never drop
  const visibleEntriesRef = useRef<AccountDailyQuests[]>([]);
  visibleEntriesRef.current = visibleEntries;

  const beginDrag = useCallback((accountId: string) => {
    const currentOrder = visibleEntriesRef.current.map((e) => e.account_id);
    setCustomOrder((prev) => {
      const merged = [
        ...currentOrder,
        ...prev.filter((id) => !currentOrder.includes(id)),
      ];
      return merged;
    });
    setSortMode("custom");
    setDraggingId(accountId);
    draggingIdRef.current = accountId;
    orderDirtyRef.current = false;
    try {
      navigator.vibrate?.(25);
    } catch {
      // silent
    }
  }, []);

  const clearLongPress = useCallback(() => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  }, []);

  const startHeaderPointerDown = (
    accountId: string,
    e: React.PointerEvent,
    instant = false
  ) => {
    if (filterAccountId !== "all" || visibleEntries.length < 2) return;
    if ((e.target as HTMLElement).closest("button")) return;
    clearLongPress();
    dragStartRef.current = { id: accountId, x: e.clientX, y: e.clientY };
    if (instant) {
      e.preventDefault();
      beginDrag(accountId);
    } else {
      longPressTimerRef.current = window.setTimeout(() => {
        longPressTimerRef.current = null;
        beginDrag(accountId);
      }, 260);
    }
  };

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const activeId = draggingIdRef.current;
      if (!activeId) {
        const st = dragStartRef.current;
        if (st && Math.hypot(e.clientX - st.x, e.clientY - st.y) > 8) {
          // User is scrolling normally; cancel long-press drag
          clearLongPress();
          dragStartRef.current = null;
        }
        return;
      }

      e.preventDefault();

      // Gentle auto-scroll when dragging near top/bottom edge of mobile viewport
      const scroller = document.querySelector("main") ?? document.documentElement;
      if (e.clientY < 105) {
        scroller.scrollTop -= 14;
      } else if (e.clientY > window.innerHeight - 115) {
        scroller.scrollTop += 14;
      }

      const hit = document.elementsFromPoint(e.clientX, e.clientY);
      const cardEl = hit.find((el) =>
        el.hasAttribute("data-daily-account-id")
      ) as HTMLElement | undefined;
      const overId = cardEl?.getAttribute("data-daily-account-id");
      if (!overId || overId === activeId) return;

      setCustomOrder((prev) => {
        const list = prev.length > 0 ? [...prev] : visibleEntriesRef.current.map((x) => x.account_id);
        const from = list.indexOf(activeId);
        const to = list.indexOf(overId);
        if (from === -1 || to === -1 || from === to) return prev;
        list.splice(from, 1);
        list.splice(to, 0, activeId);
        orderDirtyRef.current = true;
        return list;
      });
    };

    const onUp = () => {
      clearLongPress();
      dragStartRef.current = null;
      if (draggingIdRef.current) {
        draggingIdRef.current = null;
        setDraggingId(null);
        setCustomOrder((latest) => {
          saveOrder(latest);
          return latest;
        });
        if (orderDirtyRef.current) {
          orderDirtyRef.current = false;
          onNotify("success", "Hesap sırası kaydedildi");
        }
      }
    };

    window.addEventListener("pointermove", onMove, { passive: false });
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      clearLongPress();
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
  }, [clearLongPress, onNotify]);

  const totals = useMemo(() => {
    let totalQuests = 0;
    let totalVbucks = 0;
    let totalXray = 0;
    let totalRerolls = 0;
    for (const e of entries) {
      if (!e.has_stw) continue;
      totalQuests += e.active_quests.length;
      totalRerolls += e.daily_rerolls;
      for (const q of e.active_quests) {
        for (const r of q.rewards) {
          if (r.kind === "vbucks") totalVbucks += r.quantity;
          if (r.kind === "xray_ticket") totalXray += r.quantity;
        }
      }
    }
    return { totalQuests, totalVbucks, totalXray, totalRerolls };
  }, [entries]);

  if (accounts.length === 0) {
    return (
      <div className="p-8 max-w-[1280px] mx-auto">
        <div className="rounded-[10px] bg-[#16161b] border border-white/[0.07] p-12 text-center">
          <img
            src={STW_DAILY_ICON_URL}
            alt="Günlük Görevler"
            className="w-12 h-12 object-contain mx-auto mb-3 opacity-90"
          />
          <h2 className="text-[16px] font-semibold text-[#f4f4f6]">
            Günlük görevleri görmek için hesap bağlayın
          </h2>
          <p className="text-[13px] text-[#8a8a98] mt-1 mb-5">
            Tüm hesaplarınızdaki Dünyayı Kurtar günlük görevlerini görüntüleyin,
            değiştirin veya sabitleyin.
          </p>
          <button
            onClick={onOpenAddAccount}
            className="h-9 px-4 rounded-[7px] bg-[#f4f4f6] hover:bg-white text-[#0b0c10] text-[13px] font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            Epic Hesabı Bağla
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="p-4 md:p-7 space-y-5 md:space-y-6 max-w-[1320px] mx-auto">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-white/[0.07]">
        <div>
          <h1 className="text-[22px] font-semibold tracking-tight text-[#f4f4f6] flex items-center gap-2.5">
            <img
              src={STW_DAILY_ICON_URL}
              alt="Günlük Görevler"
              className="w-7 h-7 object-contain shrink-0"
            />
            <span>Günlük Görevler</span>
          </h1>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px] text-[#8a8a98] mt-1">
            <span>
              Dünyayı Kurtar günlük görevlerinizi görüntüleyin, değiştirin ve
              sabitleyin.
            </span>
            <span className="text-white/20">·</span>
            <span className="inline-flex items-center gap-1 text-[#b4b4c0] tabular-nums">
              <Clock className="w-3.5 h-3.5 text-[#7d7d8a]" />
              Yenilenme: {countdown}
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {accounts.length > 1 && (
            <>
              <div className="flex items-center gap-1.5 h-8.5 px-2.5 rounded-[7px] bg-[#13141b] border border-white/[0.08]">
                <ArrowUpDown className="w-3.5 h-3.5 text-[#787b8a] shrink-0" />
                <select
                  value={sortMode}
                  onChange={(e) => setSortMode(e.target.value as DailySortMode)}
                  title="Hesap sıralaması"
                  className="bg-transparent text-[12px] text-[#e4e6ef] font-medium focus:outline-none cursor-pointer"
                >
                  <option value="custom" className="bg-[#13141b]">
                    Özel Sıra (Basılı Tut)
                  </option>
                  <option value="founder_first" className="bg-[#13141b]">
                    Kurucu Önce
                  </option>
                  <option value="power_desc" className="bg-[#13141b]">
                    Güç Seviyesi (PL)
                  </option>
                  <option value="vbucks_desc" className="bg-[#13141b]">
                    En Çok V-Papel
                  </option>
                  <option value="quests_desc" className="bg-[#13141b]">
                    En Çok Görev
                  </option>
                  <option value="rerolls_desc" className="bg-[#13141b]">
                    Değiştirme Hakkı
                  </option>
                  <option value="base_desc" className="bg-[#13141b]">
                    Homebase Seviyesi
                  </option>
                  <option value="name_asc" className="bg-[#13141b]">
                    İsme Göre (A–Z)
                  </option>
                </select>
              </div>

              <select
                value={filterAccountId}
                onChange={(e) => setFilterAccountId(e.target.value)}
                className="h-8.5 px-3 rounded-[7px] bg-[#13141b] border border-white/[0.08] text-[12px] text-[#e4e6ef] font-medium focus:outline-none focus:border-white/[0.24] cursor-pointer"
              >
                <option value="all" className="bg-[#13141b]">
                  Tüm Hesaplar ({accounts.length})
                </option>
                {accounts.map((acc) => (
                  <option
                    key={acc.account_id}
                    value={acc.account_id}
                    className="bg-[#13141b]"
                  >
                    {acc.display_name}
                  </option>
                ))}
              </select>
            </>
          )}

          <button
            onClick={loadAll}
            disabled={loading}
            className="h-8.5 px-3 rounded-[7px] bg-[#13141b] hover:bg-[#1b1d28] border border-white/[0.08] text-[12px] text-[#e4e6ef] font-medium flex items-center gap-1.5 transition-colors disabled:opacity-45 cursor-pointer"
          >
            <RefreshCw
              className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`}
            />
            Yenile
          </button>
        </div>
      </div>

      {/* Compact Summary Bar */}
      {entries.length > 0 && (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <div className="rounded-[10px] bg-[#13141b] border border-white/[0.07] px-4 py-3">
            <div className="text-[11px] text-[#6d7080]">Aktif Görevler</div>
            <div className="text-[20px] font-semibold text-[#f4f4f6] tabular-nums mt-0.5">
              {totals.totalQuests}
            </div>
          </div>
          <div className="rounded-[10px] bg-[#13141b] border border-white/[0.07] px-4 py-3">
            <div className="text-[11px] text-[#6d7080]">
              Kazanılabilir V-Papel
            </div>
            <div className="text-[20px] font-semibold text-[#f4f4f6] tabular-nums mt-0.5 flex items-center gap-1.5">
              <img
                src={STW_VBUCKS_ICON_URL}
                alt="V-Papel"
                className="w-5 h-5 object-contain"
              />
              {totals.totalVbucks.toLocaleString("tr-TR")}
            </div>
          </div>
          <div className="rounded-[10px] bg-[#13141b] border border-white/[0.07] px-4 py-3">
            <div className="text-[11px] text-[#6d7080]">
              İçi Dışı Bir Bileti
            </div>
            <div className="text-[20px] font-semibold text-[#f4f4f6] tabular-nums mt-0.5 flex items-center gap-1.5">
              <img
                src={STW_XRAY_TICKET_ICON_URL}
                alt="İçi Dışı Bir Bileti"
                className="w-5 h-5 object-contain"
              />
              {totals.totalXray.toLocaleString("tr-TR")}
            </div>
          </div>
          <div className="rounded-[10px] bg-[#13141b] border border-white/[0.07] px-4 py-3">
            <div className="text-[11px] text-[#6d7080]">
              Toplam Değiştirme Hakkı
            </div>
            <div className="text-[20px] font-semibold text-[#fcd34d] tabular-nums mt-0.5">
              {totals.totalRerolls}
            </div>
          </div>
        </div>
      )}

      {/* Loading Skeleton */}
      {loading && entries.length === 0 ? (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {accounts.map((acc) => (
            <div
              key={acc.account_id}
              className="rounded-[10px] bg-[#16161b] border border-white/[0.07] p-5 space-y-4"
            >
              <div className="flex items-center gap-3 pb-3 border-b border-white/[0.06]">
                <AccountAvatar account={acc} size="md" />
                <div>
                  <div className="text-[14.5px] font-semibold text-[#f4f4f6]">
                    {acc.display_name}
                  </div>
                  <div className="text-[12px] text-[#7d7d8a] flex items-center gap-1.5 mt-0.5">
                    <Loader2 className="w-3 h-3 animate-spin text-[#0078f2]" />
                    Görevler yükleniyor...
                  </div>
                </div>
              </div>
              <div className="space-y-2.5">
                {[0, 1, 2].map((i) => (
                  <div
                    key={i}
                    className="h-24 rounded-[8px] bg-white/[0.03] animate-pulse"
                  />
                ))}
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
          {visibleEntries.map((entry) => {
            const accObj = accountById.get(entry.account_id);
            const isRefreshingOne = refreshingAccountId === entry.account_id;

            return (
              <section
                key={entry.account_id}
                data-daily-account-id={entry.account_id}
                className={`rounded-[10px] bg-[#13141b] border overflow-hidden transition-transform duration-150 ${
                  draggingId === entry.account_id
                    ? "border-[#38bdf8] ring-2 ring-[#38bdf8]/60 scale-[1.015] opacity-95 shadow-2xl z-30 relative"
                    : "border-white/[0.07]"
                }`}
              >
                {/* Account Header (long-press anywhere or drag grip to reorder) */}
                <div
                  onPointerDown={(e) => startHeaderPointerDown(entry.account_id, e, false)}
                  className="px-4 md:px-5 py-3.5 md:py-4 border-b border-white/[0.06] flex items-center justify-between gap-2.5 select-none"
                >
                  <div className="flex items-center gap-2.5 md:gap-3 min-w-0">
                    {filterAccountId === "all" && visibleEntries.length > 1 && (
                      <div
                        onPointerDown={(e) => {
                          e.stopPropagation();
                          startHeaderPointerDown(entry.account_id, e, true);
                        }}
                        title="Sıralamak için sürükle"
                        className="touch-none cursor-grab active:cursor-grabbing text-[#6d7080] hover:text-white -ml-1 p-1 shrink-0"
                      >
                        <GripVertical className="w-4 h-4" />
                      </div>
                    )}
                    {accObj ? (
                      <AccountAvatar account={accObj} size="md" />
                    ) : entry.avatar_url ? (
                      <img
                        src={entry.avatar_url}
                        alt={entry.display_name}
                        className="w-10 h-10 rounded-[7px] object-cover bg-[#202028] shrink-0"
                      />
                    ) : (
                      <div className="w-10 h-10 rounded-[7px] bg-[#202028] flex items-center justify-center text-[13px] font-semibold text-[#c8c8d2] shrink-0">
                        {entry.display_name.slice(0, 1).toUpperCase()}
                      </div>
                    )}

                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <h2 className="text-[15px] font-semibold text-[#f4f4f6] truncate">
                          {entry.display_name}
                        </h2>
                        {entry.has_stw && entry.power && (
                          <StwPowerBadge power={entry.power} size="md" />
                        )}
                        {entry.has_stw && (
                          <span
                            className={`px-1.5 py-0.5 rounded text-[10.5px] font-medium inline-flex items-center gap-1 shrink-0 ${
                              entry.is_founder
                                ? "bg-[#0078f2]/15 text-[#58a6ff] border border-[#0078f2]/30"
                                : "bg-white/[0.06] text-[#a4a4b4] border border-white/[0.08]"
                            }`}
                          >
                            <img
                              src={
                                entry.is_founder
                                  ? STW_VBUCKS_ICON_URL
                                  : STW_XRAY_TICKET_ICON_URL
                              }
                              alt=""
                              className="w-3.5 h-3.5 object-contain"
                            />
                            {entry.is_founder ? "Kurucu" : "Standart"}
                          </span>
                        )}
                      </div>

                      {entry.has_stw ? (
                        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[12px] mt-1">
                          {entry.base_level !== null && (
                            <span className="text-[#8a8a98] tabular-nums">
                              Homebase Seviyesi:{" "}
                              <strong className="text-[#d4d4dc]">
                                {entry.base_level}
                              </strong>
                            </span>
                          )}
                          <span className="text-white/20">·</span>
                          <span
                            className={`tabular-nums font-medium ${
                              entry.daily_rerolls > 0
                                ? "text-[#f0a500]"
                                : "text-[#6e6e7c]"
                            }`}
                          >
                            Değiştirme Hakkı: {entry.daily_rerolls}
                          </span>
                        </div>
                      ) : (
                        <div className="text-[12px] text-[#8a8a98] mt-0.5">
                          {entry.error || "Bu hesapta Dünyayı Kurtar bulunmuyor"}
                        </div>
                      )}
                    </div>
                  </div>

                  <button
                    onClick={() => refreshSingleAccount(entry.account_id)}
                    disabled={isRefreshingOne}
                    title="Bu hesabın görevlerini yenile"
                    className="w-8 h-8 rounded-[6px] bg-white/[0.04] hover:bg-white/[0.09] text-[#9b9ba8] hover:text-white flex items-center justify-center shrink-0 transition-colors disabled:opacity-50"
                  >
                    <RefreshCw
                      className={`w-3.5 h-3.5 ${
                        isRefreshingOne ? "animate-spin" : ""
                      }`}
                    />
                  </button>
                </div>

                {/* Quests Body */}
                {entry.has_stw && (
                  <div className="p-4 space-y-3">
                    {entry.active_quests.length === 0 ? (
                      <div className="py-8 text-center text-[13px] text-[#7d7d8a]">
                        Aktif günlük görev bulunamadı.
                      </div>
                    ) : (
                      entry.active_quests.map((quest) => {
                        const rerollBusy =
                          busyQuestKey ===
                          `reroll:${entry.account_id}:${quest.quest_id}`;
                        const pinBusy =
                          busyQuestKey ===
                          `pin:${entry.account_id}:${quest.quest_id}`;
                        const canReroll =
                          entry.daily_rerolls > 0 && !quest.is_founder_quest;
                        const pct =
                          quest.target > 0
                            ? Math.min(
                                100,
                                Math.round((quest.completion / quest.target) * 100)
                              )
                            : 0;
                        const progressText =
                          quest.target > 0
                            ? `${quest.completion} / ${quest.target}`
                            : `${quest.completion}`;

                        return (
                          <div
                            key={quest.quest_id}
                            className={`rounded-[8px] p-3.5 border transition-colors space-y-2.5 ${
                              quest.is_pinned
                                ? "bg-[#f59e0b]/[0.05] border-[#f59e0b]/35"
                                : "bg-[#0e0f14] border-white/[0.06]"
                            }`}
                          >
                            {/* Title & Progress */}
                            <div className="flex items-start justify-between gap-2">
                              <div className="flex items-center gap-1.5 min-w-0">
                                {quest.is_pinned && (
                                  <Pin className="w-3.5 h-3.5 text-[#f0a500] shrink-0 fill-[#f0a500]" />
                                )}
                                <h3 className="text-[13.5px] font-semibold text-[#f4f4f6] leading-snug">
                                  {quest.quest_name}
                                </h3>
                              </div>
                              <span className="text-[12px] font-mono tabular-nums text-[#b4b4c0] shrink-0">
                                {progressText}
                              </span>
                            </div>

                            {quest.target > 0 && (
                              <div className="w-full h-1.5 rounded-full bg-white/[0.07] overflow-hidden">
                                <div
                                  className={`h-full rounded-full transition-all ${
                                    pct >= 100
                                      ? "bg-[#22c55e]"
                                      : "bg-[#38bdf8]"
                                  }`}
                                  style={{ width: `${pct}%` }}
                                />
                              </div>
                            )}

                            {/* Rewards Strip */}
                            {quest.rewards.length > 0 && (
                              <div className="flex flex-wrap items-center gap-1.5">
                                {quest.rewards.map((rw, idx) => (
                                  <span
                                    key={`${rw.template_id}_${idx}`}
                                    className={`inline-flex items-center gap-1.5 px-2 py-1 rounded-[5px] text-[12px] font-medium border ${
                                      rw.kind === "vbucks"
                                        ? "bg-[#0078f2]/12 border-[#0078f2]/30 text-[#d6e8ff]"
                                        : rw.kind === "xray_ticket"
                                        ? "bg-[#6c63ff]/12 border-[#6c63ff]/30 text-[#dcd9ff]"
                                        : "bg-[#121217] border-white/[0.07] text-[#c8c8d2]"
                                    }`}
                                  >
                                    <img
                                      src={rewardIconFor(rw)}
                                      alt={rw.label}
                                      className="w-4 h-4 object-contain shrink-0"
                                    />
                                    <span className="tabular-nums">
                                      {rw.label}
                                    </span>
                                  </span>
                                ))}
                              </div>
                            )}

                            {/* Quest Actions */}
                            <div className="flex items-center gap-2 pt-0.5">
                              {!quest.is_founder_quest && (
                                <button
                                  onClick={() =>
                                    handleReroll(entry.account_id, quest)
                                  }
                                  disabled={!canReroll || busyQuestKey !== null}
                                  title={
                                    canReroll
                                      ? "Bu günlük görevi yenisiyle değiştir"
                                      : "Bugünkü değiştirme hakkınız kalmadı"
                                  }
                                  className="flex-1 h-8 px-3 rounded-[6px] bg-[#24242d] hover:bg-[#2f2f3b] disabled:opacity-40 disabled:hover:bg-[#24242d] border border-white/[0.08] text-[12px] font-medium text-[#ececf1] flex items-center justify-center gap-1.5 transition-colors"
                                >
                                  {rerollBusy ? (
                                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                  ) : (
                                    <RefreshCw className="w-3.5 h-3.5 text-[#9b9ba8]" />
                                  )}
                                  Değiştir
                                </button>
                              )}

                              <button
                                onClick={() => handleTogglePin(entry, quest)}
                                disabled={busyQuestKey !== null}
                                className={`flex-1 h-8 px-3 rounded-[6px] border text-[12px] font-medium flex items-center justify-center gap-1.5 transition-colors disabled:opacity-40 ${
                                  quest.is_pinned
                                    ? "bg-[#f0a500]/15 hover:bg-[#f0a500]/25 border-[#f0a500]/35 text-[#f5b93b]"
                                    : "bg-[#24242d] hover:bg-[#2f2f3b] border-white/[0.08] text-[#ececf1]"
                                }`}
                              >
                                {pinBusy ? (
                                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                ) : quest.is_pinned ? (
                                  <PinOff className="w-3.5 h-3.5" />
                                ) : (
                                  <Pin className="w-3.5 h-3.5 text-[#9b9ba8]" />
                                )}
                                {quest.is_pinned
                                  ? "Sabitlemeyi Kaldır"
                                  : "Sabitle"}
                              </button>
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}
