import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  AlertTriangle,
  AppWindow,
  CheckCircle2,
  Clock,
  ExternalLink,
  Gift,
  Globe,
  Layers,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";
import { api } from "../api";
import { AccountAvatar } from "./AccountAvatar";
import type {
  AccountSummary,
  EpicCheckoutPopupEvent,
  EpicFreeGame,
} from "../types";
import { errorMessage, formatFreeGameTime, toCachedImageUrl } from "../utils";

type AccountClaimStatus =
  | "idle"
  | "queued"
  | "preparing"
  | "popup_open"
  | "completed"
  | "already_owned"
  | "closed"
  | "error";

interface AccountClaimState {
  status: AccountClaimStatus;
  message?: string;
  purchaseUrl?: string;
  sessionId?: number;
}

export interface FreeGameCheckoutModalProps {
  game: EpicFreeGame | null;
  accounts: AccountSummary[];
  initialAccountIds: string[];
  claimMode: "popup" | "browser";
  onChangeClaimMode: (mode: "popup" | "browser") => void;
  onClaimCompleted: (accountId: string, game: EpicFreeGame) => void;
  onClose: () => void;
}

function isAlreadyOwnedError(msg: string): boolean {
  const lower = msg.toLocaleLowerCase("tr-TR");
  return (
    lower.includes("zaten sahip") ||
    (lower.includes("already") && lower.includes("own"))
  );
}

export function FreeGameCheckoutModal({
  game,
  accounts,
  initialAccountIds,
  claimMode,
  onChangeClaimMode,
  onClaimCompleted,
  onClose,
}: FreeGameCheckoutModalProps) {
  const [states, setStates] = useState<Record<string, AccountClaimState>>({});
  const [activeAccountId, setActiveAccountId] = useState<string | null>(null);
  const [openingBrowserFor, setOpeningBrowserFor] = useState<string | null>(
    null
  );

  const queueRef = useRef<string[]>([]);
  const activeSessionRef = useRef<{
    sessionId: number;
    accountId: string;
  } | null>(null);
  const mountedRef = useRef(true);
  const gameRef = useRef<EpicFreeGame | null>(game);
  gameRef.current = game;
  const onClaimCompletedRef = useRef(onClaimCompleted);
  onClaimCompletedRef.current = onClaimCompleted;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const orderedAccounts = useMemo(() => {
    if (!game) return [];
    const priority = new Map<string, number>();
    initialAccountIds.forEach((id, idx) => priority.set(id, idx));
    return [...accounts].sort((a, b) => {
      const pa = priority.has(a.account_id)
        ? priority.get(a.account_id)!
        : 9999;
      const pb = priority.has(b.account_id)
        ? priority.get(b.account_id)!
        : 9999;
      return pa - pb;
    });
  }, [accounts, game, initialAccountIds]);

  const setAccState = useCallback(
    (accId: string, next: AccountClaimState) => {
      if (!mountedRef.current) return;
      setStates((prev) => ({ ...prev, [accId]: next }));
    },
    []
  );

  const startClaimForAccount = useCallback(
    async (accId: string) => {
      const curGame = gameRef.current;
      if (!curGame || !mountedRef.current) return;

      setActiveAccountId(accId);
      setAccState(accId, {
        status: "preparing",
        message: "Hızlı tek tıkla alınıyor (EGLv2)...",
      });

      // 1) Try native EGLv2 quickPurchase first (1-click, instant, zero popup!).
      //    If Epic requires checkout/CAPTCHA or anything fails, fall back cleanly to the visible popup.
      try {
        const quick = await api.claimFreeGameQuick({
          offerId: curGame.id,
          namespace: curGame.namespace,
          accountId: accId,
        });
        if (!mountedRef.current || gameRef.current?.id !== curGame.id) return;

        if (quick.status === "claimed") {
          setAccState(accId, {
            status: "completed",
            message: quick.order_id
              ? `Tek tıkla kütüphaneye eklendi! (${quick.order_id})`
              : "Tek tıkla kütüphaneye eklendi!",
          });
          setActiveAccountId(null);
          onClaimCompletedRef.current(accId, curGame);

          const nextId = queueRef.current.shift();
          if (nextId) {
            window.setTimeout(() => {
              if (mountedRef.current && gameRef.current?.id === curGame.id) {
                void startClaimForAccount(nextId);
              }
            }, 280);
          }
          return;
        }

        if (quick.status === "already_owned") {
          setAccState(accId, {
            status: "already_owned",
            message: "Bu hesap oyuna zaten sahip",
          });
          setActiveAccountId(null);

          const nextId = queueRef.current.shift();
          if (nextId) {
            window.setTimeout(() => {
              if (mountedRef.current && gameRef.current?.id === curGame.id) {
                void startClaimForAccount(nextId);
              }
            }, 250);
          }
          return;
        }

        // fallback_required (e.g. CHECKOUT / CAPTCHA_VERIFY_FAILED / REJECTED): open visible popup
        setAccState(accId, {
          status: "preparing",
          message: "Onay gerekli — Epic alım penceresi açılıyor...",
        });
      } catch {
        if (!mountedRef.current || gameRef.current?.id !== curGame.id) return;
        setAccState(accId, {
          status: "preparing",
          message: "Epic alım penceresi açılıyor...",
        });
      }

      // 2) Seamless fallback: official visible in-app dark Epic checkout popup
      try {
        const started = await api.openEpicCheckoutPopup({
          offerId: curGame.id,
          namespace: curGame.namespace,
          title: curGame.title,
          accountId: accId,
        });
        if (!mountedRef.current || gameRef.current?.id !== curGame.id) {
          void api.closeEpicCheckoutPopup();
          return;
        }
        activeSessionRef.current = {
          sessionId: started.session_id,
          accountId: accId,
        };
        setAccState(accId, {
          status: "popup_open",
          message: "Alım penceresi açık — 'Sipariş Ver' butonuna basın",
          purchaseUrl: started.purchase_url,
          sessionId: started.session_id,
        });
      } catch (err) {
        if (!mountedRef.current || gameRef.current?.id !== curGame.id) return;
        const msg = errorMessage(err);
        if (isAlreadyOwnedError(msg)) {
          setAccState(accId, {
            status: "already_owned",
            message: "Bu hesap oyuna zaten sahip",
          });
        } else {
          setAccState(accId, {
            status: "error",
            message: msg,
          });
        }
        setActiveAccountId(null);

        // Automatically advance queue on already-owned or transient error
        const nextId = queueRef.current.shift();
        if (nextId) {
          window.setTimeout(() => {
            if (mountedRef.current && gameRef.current?.id === curGame.id) {
              void startClaimForAccount(nextId);
            }
          }, 360);
        }
      }
    },
    [setAccState]
  );

  // Listen to passive receipt / close events from the native Rust WebView2 popup
  useEffect(() => {
    if (!game) return;
    let unlisten: (() => void) | null = null;
    let active = true;

    listen<EpicCheckoutPopupEvent>("epic-checkout-event", (event) => {
      if (!active || !mountedRef.current) return;
      const ev = event.payload;
      const curSession = activeSessionRef.current;
      if (!curSession || curSession.sessionId !== ev.session_id) return;

      activeSessionRef.current = null;
      setActiveAccountId(null);

      if (ev.status === "completed") {
        setAccState(ev.account_id, {
          status: "completed",
          message: "Kütüphaneye eklendi!",
        });
        if (gameRef.current) {
          onClaimCompletedRef.current(ev.account_id, gameRef.current);
        }
        const nextId = queueRef.current.shift();
        if (nextId) {
          window.setTimeout(() => {
            if (mountedRef.current && gameRef.current) {
              void startClaimForAccount(nextId);
            }
          }, 420);
        }
      } else {
        setAccState(ev.account_id, {
          status: "closed",
          message: "Pencere kapatıldı",
        });
        // Stop remaining batch cleanly when user manually closes the checkout window
        const cancelledQueue = [...queueRef.current];
        queueRef.current = [];
        if (cancelledQueue.length > 0) {
          setStates((prev) => {
            const next = { ...prev };
            for (const qid of cancelledQueue) {
              if (next[qid]?.status === "queued") {
                next[qid] = { status: "idle" };
              }
            }
            return next;
          });
        }
      }
    }).then((fn) => {
      if (active) unlisten = fn;
      else fn();
    });

    return () => {
      active = false;
      if (unlisten) unlisten();
    };
  }, [game, setAccState, startClaimForAccount]);

  // Kick off initial claim queue whenever a new game checkout opens
  const initKey = game
    ? `${game.id}::${initialAccountIds.join(",")}`
    : "";

  useEffect(() => {
    if (!game || initialAccountIds.length === 0) {
      queueRef.current = [];
      activeSessionRef.current = null;
      setActiveAccountId(null);
      setStates({});
      return;
    }

    const initialMap: Record<string, AccountClaimState> = {};
    for (const acc of accounts) {
      initialMap[acc.account_id] = { status: "idle" };
    }
    for (const id of initialAccountIds) {
      initialMap[id] = { status: "queued", message: "Sırada bekliyor" };
    }
    setStates(initialMap);

    const [firstId, ...rest] = initialAccountIds;
    queueRef.current = rest;
    activeSessionRef.current = null;
    if (firstId) {
      void startClaimForAccount(firstId);
    }

    return () => {
      queueRef.current = [];
      activeSessionRef.current = null;
      void api.closeEpicCheckoutPopup();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initKey]);

  const handleCloseAll = useCallback(() => {
    queueRef.current = [];
    activeSessionRef.current = null;
    setActiveAccountId(null);
    void api.closeEpicCheckoutPopup();
    onClose();
  }, [onClose]);

  useEffect(() => {
    if (!game) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        handleCloseAll();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [game, handleCloseAll]);

  const handleOpenInBrowser = async (accId: string) => {
    if (!game) return;
    setOpeningBrowserFor(accId);
    try {
      const existingUrl = states[accId]?.purchaseUrl;
      if (activeSessionRef.current?.accountId === accId) {
        activeSessionRef.current = null;
        setActiveAccountId(null);
        await api.closeEpicCheckoutPopup();
      }
      const url =
        existingUrl ||
        (await api.getFreeGamePurchaseUrl(game.id, game.namespace, accId));
      await api.openExternalUrl(url);
      setAccState(accId, {
        status: "closed",
        purchaseUrl: url,
        message: "Tarayıcıda açıldı",
      });
    } catch (err) {
      const msg = errorMessage(err);
      if (isAlreadyOwnedError(msg)) {
        setAccState(accId, {
          status: "already_owned",
          message: "Bu hesap oyuna zaten sahip",
        });
      } else {
        setAccState(accId, { status: "error", message: msg });
      }
    } finally {
      setOpeningBrowserFor(null);
    }
  };

  const handleTriggerSingleAccount = (accId: string) => {
    queueRef.current = [];
    setStates((prev) => {
      const next = { ...prev };
      for (const k of Object.keys(next)) {
        if (next[k]?.status === "queued") next[k] = { status: "idle" };
      }
      return next;
    });
    void startClaimForAccount(accId);
  };

  const handleStartAllRemaining = () => {
    const remaining = orderedAccounts
      .filter((a) => {
        const st = states[a.account_id]?.status ?? "idle";
        return st !== "completed" && st !== "already_owned";
      })
      .map((a) => a.account_id);
    if (remaining.length === 0) return;

    const [firstId, ...rest] = remaining;
    queueRef.current = rest;
    setStates((prev) => {
      const next = { ...prev };
      for (const id of rest) {
        next[id] = { status: "queued", message: "Sırada bekliyor" };
      }
      return next;
    });
    void startClaimForAccount(firstId);
  };

  if (!game) return null;

  const activeState = activeAccountId ? states[activeAccountId] : undefined;
  const activeAcc = activeAccountId
    ? accounts.find((a) => a.account_id === activeAccountId) ?? null
    : null;
  const isBusy =
    activeState?.status === "preparing" || activeState?.status === "popup_open";

  const completedCount = orderedAccounts.filter(
    (a) => states[a.account_id]?.status === "completed"
  ).length;
  const ownedCount = orderedAccounts.filter(
    (a) => states[a.account_id]?.status === "already_owned"
  ).length;
  const remainingCount = orderedAccounts.filter((a) => {
    const st = states[a.account_id]?.status ?? "idle";
    return st !== "completed" && st !== "already_owned";
  }).length;
  const timeText = formatFreeGameTime(game.end_date, "ends");
  const coverUrl = game.image_url ? toCachedImageUrl(game.image_url) : null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-md p-4"
      onClick={() => {
        if (activeState?.status === "popup_open") {
          void api.focusEpicCheckoutPopup();
        } else if (!isBusy) {
          handleCloseAll();
        }
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-[540px] rounded-[16px] bg-[#12131a] border border-white/[0.11] shadow-[0_24px_80px_rgba(0,0,0,0.88)] overflow-hidden flex flex-col"
      >
        {/* Cinematic Cover Header */}
        <div className="relative overflow-hidden border-b border-white/[0.08]">
          {coverUrl && (
            <>
              <img
                src={coverUrl}
                alt=""
                aria-hidden
                className="absolute inset-0 w-full h-full object-cover scale-110 blur-xl opacity-30 pointer-events-none select-none"
              />
              <div className="absolute inset-0 bg-gradient-to-b from-[#12131a]/55 via-[#12131a]/82 to-[#12131a]" />
            </>
          )}
          <div className="relative px-5 pt-5 pb-4 flex items-start gap-3.5">
            <div className="w-[92px] h-[54px] rounded-[9px] overflow-hidden bg-[#1a1c26] border border-white/[0.14] shrink-0 shadow-lg">
              {coverUrl ? (
                <img
                  src={coverUrl}
                  alt={game.title}
                  className="w-full h-full object-cover"
                />
              ) : (
                <div className="w-full h-full flex items-center justify-center">
                  <Gift className="w-5 h-5 text-[#4ade80]" />
                </div>
              )}
            </div>

            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#2ecc71]/15 border border-[#2ecc71]/35 text-[10px] font-bold uppercase tracking-wider text-[#4ade80]">
                  <Sparkles className="w-2.5 h-2.5" />
                  Ücretsiz
                </span>
                {game.original_price && (
                  <span className="text-[11.5px] line-through text-white/45 font-medium">
                    {game.original_price}
                  </span>
                )}
                {timeText && (
                  <span className="inline-flex items-center gap-1 text-[11px] text-[#7dd3fc]">
                    <Clock className="w-3 h-3" />
                    {timeText}
                  </span>
                )}
              </div>
              <h2
                className="text-[16.5px] font-bold text-white truncate mt-1"
                title={game.title}
              >
                {game.title}
              </h2>
              <p className="text-[11.5px] text-[#8e92a4] mt-0.5">
                Nexus Hızlı Alım — Resmi Epic Ödeme Onay Penceresi
              </p>
            </div>

            <button
              type="button"
              onClick={handleCloseAll}
              title="Kapat"
              className="w-8 h-8 rounded-[8px] flex items-center justify-center text-[#9b9ba8] hover:text-white hover:bg-white/[0.09] transition-colors shrink-0 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="p-5 space-y-4">
          {/* Dynamic Live Status Hero Banner */}
          {activeState?.status === "preparing" && activeAcc ? (
            <div className="rounded-[12px] bg-[#0078f2]/[0.09] border border-[#38bdf8]/25 p-3.5 flex items-center gap-3">
              <div className="w-9 h-9 rounded-[9px] bg-[#0078f2]/20 flex items-center justify-center shrink-0">
                <Loader2 className="w-4 h-4 text-[#7dd3fc] animate-spin" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-semibold text-white truncate">
                  {activeAcc.display_name} için işlem yapılıyor...
                </div>
                <div className="text-[11.5px] text-[#9ec5eb] mt-0.5">
                  {activeState.message ||
                    "Hızlı alım deneniyor; gerekirse onay penceresi açılır."}
                </div>
              </div>
            </div>
          ) : activeState?.status === "popup_open" && activeAcc ? (
            <div className="rounded-[12px] bg-[#2ecc71]/[0.08] border border-[#2ecc71]/30 p-3.5 space-y-3">
              <div className="flex items-start gap-3">
                <div className="w-9 h-9 rounded-[9px] bg-[#2ecc71]/20 flex items-center justify-center shrink-0 relative">
                  <span className="absolute -top-0.5 -right-0.5 w-2.5 h-2.5 rounded-full bg-[#4ade80] animate-ping" />
                  <span className="absolute -top-0.5 -right-0.5 w-2.5 h-2.5 rounded-full bg-[#4ade80]" />
                  <AppWindow className="w-4 h-4 text-[#4ade80]" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-semibold text-white">
                    {activeAcc.display_name} — Onay Penceresi Açık
                  </div>
                  <div className="text-[11.5px] text-[#a7e9c0] mt-0.5 leading-relaxed">
                    Açılan Epic penceresinde{" "}
                    <span className="font-semibold text-white">Sipariş Ver</span>{" "}
                    butonuna basın. İşlem onaylandığı anda pencere otomatik
                    kapanacaktır.
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-2 pt-0.5">
                <button
                  type="button"
                  onClick={() => void api.focusEpicCheckoutPopup()}
                  className="h-8 px-3 rounded-[7px] bg-[#2ecc71] hover:bg-[#3ad97d] text-[#07150d] text-[12px] font-bold flex items-center gap-1.5 transition-colors cursor-pointer"
                >
                  <AppWindow className="w-3.5 h-3.5" />
                  Pencereyi Öne Getir
                </button>
                <button
                  type="button"
                  disabled={openingBrowserFor === activeAcc.account_id}
                  onClick={() => void handleOpenInBrowser(activeAcc.account_id)}
                  className="h-8 px-3 rounded-[7px] bg-white/[0.07] hover:bg-white/[0.13] border border-white/[0.1] text-[#d6d9e4] text-[12px] font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
                >
                  {openingBrowserFor === activeAcc.account_id ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <ExternalLink className="w-3.5 h-3.5" />
                  )}
                  Tarayıcıda Aç
                </button>
              </div>
            </div>
          ) : completedCount > 0 && !isBusy ? (
            <div className="rounded-[12px] bg-[#2ecc71]/[0.1] border border-[#2ecc71]/35 p-3.5 flex items-center gap-3">
              <div className="w-9 h-9 rounded-[9px] bg-[#2ecc71]/20 flex items-center justify-center shrink-0">
                <ShieldCheck className="w-5 h-5 text-[#4ade80]" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-bold text-[#86efac]">
                  {completedCount === 1
                    ? `${game.title} kütüphaneye eklendi!`
                    : `${completedCount} hesap için kütüphaneye eklendi!`}
                </div>
                <div className="text-[11.5px] text-[#a7e9c0]/85 mt-0.5">
                  {ownedCount > 0
                    ? `${ownedCount} hesap zaten sahipti · `
                    : ""}
                  Kütüphane otomatik olarak güncellendi.
                </div>
              </div>
            </div>
          ) : ownedCount > 0 && remainingCount === 0 && !isBusy ? (
            <div className="rounded-[12px] bg-[#38bdf8]/[0.09] border border-[#38bdf8]/30 p-3.5 flex items-center gap-3">
              <div className="w-9 h-9 rounded-[9px] bg-[#38bdf8]/15 flex items-center justify-center shrink-0">
                <CheckCircle2 className="w-5 h-5 text-[#7dd3fc]" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-semibold text-white">
                  Tüm hesapların bu oyuna zaten sahip!
                </div>
                <div className="text-[11.5px] text-[#9ec5eb] mt-0.5">
                  Kütüphanenden istediğin zaman indirip oynayabilirsin.
                </div>
              </div>
            </div>
          ) : null}

          {/* Account Queue / Multi-Account Picker */}
          <div className="space-y-2">
            <div className="flex items-center justify-between px-0.5">
              <span className="text-[11.5px] font-semibold uppercase tracking-wider text-[#7d8294]">
                Epic Hesapları ({orderedAccounts.length})
              </span>
              {completedCount + ownedCount > 0 && (
                <span className="text-[11.5px] font-medium text-[#4ade80] tabular-nums">
                  {completedCount + ownedCount}/{orderedAccounts.length} hazır
                </span>
              )}
            </div>

            <div className="max-h-[245px] overflow-y-auto space-y-1.5 pr-0.5">
              {orderedAccounts.map((acc) => {
                const st = states[acc.account_id] ?? { status: "idle" };
                const isRowActive = activeAccountId === acc.account_id;
                return (
                  <div
                    key={acc.account_id}
                    className={`rounded-[10px] px-3 py-2.5 border transition-all flex items-center justify-between gap-3 ${
                      st.status === "popup_open"
                        ? "bg-[#2ecc71]/[0.07] border-[#2ecc71]/40"
                        : st.status === "preparing"
                        ? "bg-[#0078f2]/[0.08] border-[#38bdf8]/35"
                        : st.status === "completed"
                        ? "bg-[#2ecc71]/[0.05] border-[#2ecc71]/25"
                        : st.status === "already_owned"
                        ? "bg-[#38bdf8]/[0.05] border-[#38bdf8]/20"
                        : st.status === "error"
                        ? "bg-[#ef4444]/[0.06] border-[#ef4444]/30"
                        : "bg-[#171923] border-white/[0.07] hover:border-white/[0.14]"
                    }`}
                  >
                    <div className="flex items-center gap-2.5 min-w-0 flex-1">
                      <AccountAvatar account={acc} size="sm" />
                      <div className="min-w-0 flex-1">
                        <div className="text-[13px] font-semibold text-[#f4f4f6] truncate">
                          {acc.display_name}
                        </div>
                        <div className="text-[11px] truncate mt-0.5">
                          {st.status === "preparing" && (
                            <span className="text-[#7dd3fc]">
                              Token hazırlanıyor...
                            </span>
                          )}
                          {st.status === "popup_open" && (
                            <span className="text-[#4ade80] font-medium">
                              Onay bekleniyor (Sipariş Ver'e basın)
                            </span>
                          )}
                          {st.status === "queued" && (
                            <span className="text-[#9aa0b4]">Sırada bekliyor</span>
                          )}
                          {st.status === "completed" && (
                            <span className="text-[#4ade80] font-medium">
                              Kütüphaneye eklendi ✓
                            </span>
                          )}
                          {st.status === "already_owned" && (
                            <span className="text-[#7dd3fc]">
                              Zaten kütüphanede ✓
                            </span>
                          )}
                          {st.status === "closed" && (
                            <span className="text-[#9aa0b4]">
                              {st.message || "Pencere kapatıldı"}
                            </span>
                          )}
                          {st.status === "error" && (
                            <span
                              className="text-[#fca5a5]"
                              title={st.message}
                            >
                              {st.message || "İşlem tamamlanamadı"}
                            </span>
                          )}
                          {st.status === "idle" && (
                            <span className="text-[#6f7486]">
                              Alım için hazır
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Row Status / Action */}
                    <div className="flex items-center gap-1.5 shrink-0">
                      {st.status === "preparing" && (
                        <Loader2 className="w-4 h-4 text-[#7dd3fc] animate-spin" />
                      )}
                      {st.status === "popup_open" && (
                        <button
                          type="button"
                          onClick={() => void api.focusEpicCheckoutPopup()}
                          className="h-7 px-2.5 rounded-[6px] bg-[#2ecc71]/20 hover:bg-[#2ecc71]/30 border border-[#2ecc71]/40 text-[#86efac] text-[11px] font-semibold cursor-pointer transition-colors"
                        >
                          Öne Getir
                        </button>
                      )}
                      {st.status === "completed" && (
                        <span className="inline-flex items-center gap-1 px-2 py-1 rounded-[6px] bg-[#2ecc71]/15 text-[#4ade80] text-[11px] font-semibold">
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          Alındı
                        </span>
                      )}
                      {st.status === "already_owned" && (
                        <span className="inline-flex items-center gap-1 px-2 py-1 rounded-[6px] bg-[#38bdf8]/12 text-[#7dd3fc] text-[11px] font-semibold">
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          Sahip
                        </span>
                      )}
                      {(st.status === "idle" ||
                        st.status === "closed" ||
                        st.status === "error") && (
                        <>
                          {st.status === "error" && (
                            <AlertTriangle className="w-3.5 h-3.5 text-[#f87171] mr-0.5" />
                          )}
                          <button
                            type="button"
                            disabled={isBusy && !isRowActive}
                            onClick={() =>
                              handleTriggerSingleAccount(acc.account_id)
                            }
                            className="h-7 px-2.5 rounded-[6px] bg-[#0078f2] hover:bg-[#1a88ff] disabled:opacity-40 text-white text-[11.5px] font-semibold flex items-center gap-1 transition-colors cursor-pointer"
                          >
                            {st.status === "closed" || st.status === "error" ? (
                              <>
                                <RefreshCw className="w-3 h-3" />
                                Tekrar
                              </>
                            ) : (
                              "Al"
                            )}
                          </button>
                          <button
                            type="button"
                            disabled={openingBrowserFor === acc.account_id}
                            onClick={() =>
                              void handleOpenInBrowser(acc.account_id)
                            }
                            title="Tarayıcıda aç"
                            className="h-7 w-7 rounded-[6px] bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.08] text-[#aeb3c4] hover:text-white flex items-center justify-center transition-colors cursor-pointer"
                          >
                            {openingBrowserFor === acc.account_id ? (
                              <Loader2 className="w-3 h-3 animate-spin" />
                            ) : (
                              <ExternalLink className="w-3 h-3" />
                            )}
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 bg-[#0e0f15] border-t border-white/[0.07] flex items-center justify-between gap-3 flex-wrap">
          {/* Quick Mode Switcher */}
          <div className="inline-flex items-center p-0.5 rounded-[7px] bg-[#171923] border border-white/[0.08]">
            <button
              type="button"
              onClick={() => onChangeClaimMode("popup")}
              className={`h-6.5 px-2.5 rounded-[5px] text-[11px] font-semibold flex items-center gap-1 transition-colors cursor-pointer ${
                claimMode === "popup"
                  ? "bg-white/[0.12] text-white"
                  : "text-[#7d8294] hover:text-[#d0d3e0]"
              }`}
              title="Varsayılan olarak uygulama içi popup ile aç"
            >
              <AppWindow className="w-3 h-3" />
              Popup
            </button>
            <button
              type="button"
              onClick={() => onChangeClaimMode("browser")}
              className={`h-6.5 px-2.5 rounded-[5px] text-[11px] font-semibold flex items-center gap-1 transition-colors cursor-pointer ${
                claimMode === "browser"
                  ? "bg-white/[0.12] text-white"
                  : "text-[#7d8294] hover:text-[#d0d3e0]"
              }`}
              title="Varsayılan olarak tarayıcıda aç"
            >
              <Globe className="w-3 h-3" />
              Tarayıcı
            </button>
          </div>

          <div className="flex items-center gap-2">
            {orderedAccounts.length > 1 && remainingCount > 0 && !isBusy && (
              <button
                type="button"
                onClick={handleStartAllRemaining}
                className="h-8.5 px-3.5 rounded-[8px] bg-[#2ecc71]/15 hover:bg-[#2ecc71]/25 border border-[#2ecc71]/35 text-[#86efac] text-[12px] font-semibold flex items-center gap-1.5 transition-colors cursor-pointer"
              >
                <Layers className="w-3.5 h-3.5" />
                Kalanları Sırayla Al ({remainingCount})
              </button>
            )}
            <button
              type="button"
              onClick={handleCloseAll}
              className="h-8.5 px-4 rounded-[8px] bg-white/[0.07] hover:bg-white/[0.13] text-[#e4e6ef] text-[12.5px] font-semibold transition-colors cursor-pointer"
            >
              Kapat
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
