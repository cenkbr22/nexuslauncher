import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  ArrowRightToLine,
  Bell,
  BellOff,
  Check,
  ChevronLeft,
  Loader2,
  MessageCircle,
  Moon,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  Search,
  Send,
  ShieldCheck,
  Trash2,
  UserPlus,
  Users,
  X,
} from "lucide-react";
import { api } from "../api";
import type {
  AccountSummary,
  FortnitePresenceEntry,
  FriendEntry,
  FriendsSummary,
  SocialConnectionEvent,
  SocialConversation,
  SocialMessage,
  SocialPresence,
  SocialReadEvent,
} from "../types";
import { errorMessage } from "../utils";

const AVATAR_PALETTE = [
  "bg-[#8ecae6] text-[#0c2330]",
  "bg-[#b8c0ff] text-[#1d2042]",
  "bg-[#c8b6ff] text-[#281b49]",
  "bg-[#a8dadc] text-[#102d30]",
  "bg-[#ffd6a5] text-[#3a250e]",
  "bg-[#e2afff] text-[#2d163b]",
  "bg-[#9bf6ff] text-[#0e2d33]",
  "bg-[#caffbf] text-[#193016]",
];

function avatarColorFor(id: string): string {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return AVATAR_PALETTE[h % AVATAR_PALETTE.length];
}

function statusDotClass(status: string | undefined): string {
  switch ((status || "offline").toLowerCase()) {
    case "online":
      return "bg-[#22c55e]";
    case "away":
    case "xa":
      return "bg-[#f59e0b]";
    case "dnd":
      return "bg-[#ef4444]";
    default:
      return "bg-[#5f6473]";
  }
}

function formatLastOnline(iso: string | undefined): string {
  if (!iso) return "Çevrimdışı";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "Çevrimdışı";
  const diffMin = Math.max(0, Math.floor((Date.now() - ms) / 60000));
  if (diffMin < 2) return "Az önce çevrimiçiydi";
  if (diffMin < 60) return `${diffMin} dk önce`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} sa önce`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay} gün önce`;
  return "Çevrimdışı";
}

function formatTimeHHMM(tsMs: number): string {
  if (!tsMs) return "";
  const d = new Date(tsMs);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function formatConvTime(tsMs: number | undefined): string {
  if (!tsMs) return "";
  const d = new Date(tsMs);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return formatTimeHHMM(tsMs);
  }
  const yest = new Date(now);
  yest.setDate(now.getDate() - 1);
  if (d.toDateString() === yest.toDateString()) return "Dün";
  return d.toLocaleDateString("tr-TR", { day: "numeric", month: "short" });
}

function formatDatePill(tsMs: number): string {
  const d = new Date(tsMs);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return "Bugün";
  const yest = new Date(now);
  yest.setDate(now.getDate() - 1);
  if (d.toDateString() === yest.toDateString()) return "Dün";
  return d.toLocaleDateString("tr-TR", { day: "numeric", month: "long" });
}

function statusRank(p: SocialPresence | undefined): number {
  if (!p) return 4;
  if (p.is_playing) return 0;
  if (p.status === "online") return 1;
  if (p.status === "away" || p.status === "xa") return 2;
  if (p.status === "dnd") return 3;
  return 4;
}

function presenceSubtitle(
  p: SocialPresence | undefined,
  lastOnline: string | undefined
): string {
  if (!p || p.status === "offline") return formatLastOnline(lastOnline);
  if (p.is_playing) {
    const game = p.product_name || "Fortnite";
    if (p.activity) return `${game} — ${p.activity}`;
    if (p.joinable_info) return `${game} — ${p.joinable_info}`;
    return `${game} — Müsait`;
  }
  if (p.status === "away" || p.status === "xa") return "Uzakta";
  if (p.status === "dnd") return "Rahatsız Etmeyin";
  return p.activity || "Çevrimiçi";
}

function MarqueeStatusText({
  text,
  className = "",
}: {
  text: string;
  className?: string;
}) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const textRef = useRef<HTMLSpanElement | null>(null);
  const [shift, setShift] = useState(0);

  useEffect(() => {
    const measure = () => {
      const wrap = wrapRef.current;
      const el = textRef.current;
      if (!wrap || !el) return;
      const elWidth = Math.max(el.scrollWidth, el.getBoundingClientRect().width);
      const wrapWidth = wrap.getBoundingClientRect().width;
      if (wrapWidth <= 0) return;
      const diff = elWidth - wrapWidth;
      const next = diff > 1.5 ? Math.ceil(diff + 10) : 0;
      setShift((prev) => (prev === next ? prev : next));
    };

    measure();
    const raf = requestAnimationFrame(measure);
    const timer = window.setTimeout(measure, 180);
    const fonts = (document as Document & { fonts?: FontFaceSet }).fonts;
    if (fonts?.ready) {
      fonts.ready.then(measure).catch(() => {});
    }
    const ro = new ResizeObserver(measure);
    if (wrapRef.current) ro.observe(wrapRef.current);

    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(timer);
      ro.disconnect();
    };
  }, [text]);

  useEffect(() => {
    const el = textRef.current;
    if (!el) return;
    if (shift <= 0) {
      el.style.transform = "translateX(0px)";
      return;
    }

    const travelMs = Math.max(2400, Math.min(9000, shift * 34));
    const pauseMs = 1300;
    const totalMs = pauseMs + travelMs + pauseMs + Math.round(travelMs * 0.65);
    const pStartHold = pauseMs / totalMs;
    const pEndReach = (pauseMs + travelMs) / totalMs;
    const pEndHold = (pauseMs + travelMs + pauseMs) / totalMs;

    const anim = el.animate(
      [
        { transform: "translateX(0px)", offset: 0 },
        { transform: "translateX(0px)", offset: pStartHold },
        { transform: `translateX(-${shift}px)`, offset: pEndReach },
        { transform: `translateX(-${shift}px)`, offset: pEndHold },
        { transform: "translateX(0px)", offset: 1 },
      ],
      {
        duration: totalMs,
        iterations: Infinity,
        easing: "linear",
      }
    );

    return () => {
      anim.cancel();
    };
  }, [shift, text]);

  return (
    <div
      ref={wrapRef}
      title={text}
      className={`overflow-hidden whitespace-nowrap ${
        shift > 0 ? "nexus-marquee-mask" : ""
      } ${className}`}
    >
      <span
        ref={textRef}
        className="inline-block whitespace-nowrap will-change-transform"
      >
        {text}
      </span>
    </div>
  );
}

function SocialAvatar({
  id,
  name,
  url,
  status,
  size = "md",
}: {
  id: string;
  name: string;
  url?: string | null;
  status?: string;
  size?: "sm" | "md" | "lg";
}) {
  const dim =
    size === "sm"
      ? "w-8 h-8 text-[12px]"
      : size === "lg"
      ? "w-11 h-11 text-[15px]"
      : "w-10 h-10 text-[14px]";
  const dot =
    size === "sm" ? "w-2.5 h-2.5" : size === "lg" ? "w-3 h-3" : "w-3 h-3";
  const moonWrap = size === "sm" ? "w-3.5 h-3.5" : "w-4 h-4";
  const moonIcon = size === "sm" ? "w-2.5 h-2.5" : "w-3 h-3";
  const initial = (name || "?").trim().charAt(0).toUpperCase() || "?";
  const normStatus = (status || "offline").toLowerCase();
  const isAway = normStatus === "away" || normStatus === "xa";
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
  }, [url]);

  return (
    <div className={`relative shrink-0 ${dim}`}>
      {url && !imgFailed ? (
        <img
          src={url}
          alt=""
          onError={() => setImgFailed(true)}
          className={`${dim} rounded-full object-cover bg-[#1d212c]`}
        />
      ) : (
        <div
          className={`${dim} rounded-full flex items-center justify-center font-bold ${avatarColorFor(id)}`}
        >
          {initial}
        </div>
      )}
      {status !== undefined &&
        (isAway ? (
          <span
            className={`absolute -bottom-0.5 -right-0.5 ${moonWrap} rounded-full bg-[#0d0e13] flex items-center justify-center`}
          >
            <Moon className={`${moonIcon} fill-[#f59e0b] text-[#f59e0b]`} />
          </span>
        ) : (
          <span
            className={`absolute -bottom-0.5 -right-0.5 ${dot} rounded-full border-2 border-[#0d0e13] ${statusDotClass(normStatus)}`}
          />
        ))}
    </div>
  );
}

interface ActiveChat {
  conversationId: string | null;
  peerId: string | null;
  title: string;
  avatarUrl: string | null;
  isGroup: boolean;
}

interface SocialPanelProps {
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
  activeAccount: AccountSummary | null;
  customStatuses: FortnitePresenceEntry[];
  cinematicTopOffset?: boolean;
  dmNotificationsEnabled?: boolean;
  onToggleDmNotifications?: (enabled: boolean) => void;
  onOpenCustomStatusTab: () => void;
  onNotify: (
    type: "success" | "error" | "info",
    title: string,
    desc?: string
  ) => void;
}

export function SocialPanel({
  open,
  onOpen,
  onClose,
  activeAccount,
  customStatuses,
  cinematicTopOffset = false,
  dmNotificationsEnabled = true,
  onToggleDmNotifications,
  onOpenCustomStatusTab,
  onNotify,
}: SocialPanelProps) {
  const [subTab, setSubTab] = useState<"social" | "chats">("social");
  const [friendsData, setFriendsData] = useState<FriendsSummary | null>(null);
  const [friendsLoading, setFriendsLoading] = useState(false);
  const [lastOnlineMap, setLastOnlineMap] = useState<Record<string, string>>({});
  const [presences, setPresences] = useState<Record<string, SocialPresence>>({});
  const [conversations, setConversations] = useState<SocialConversation[]>([]);
  const [convsLoading, setConvsLoading] = useState(false);
  const [unreadTotal, setUnreadTotal] = useState(0);
  const [connected, setConnected] = useState(false);
  const [connError, setConnError] = useState<string | null>(null);

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [addOpen, setAddOpen] = useState(false);
  const [addInput, setAddInput] = useState("");
  const [addBusy, setAddBusy] = useState(false);
  const [requestsExpanded, setRequestsExpanded] = useState(true);

  const [menuFriendId, setMenuFriendId] = useState<string | null>(null);
  const [aliasTarget, setAliasTarget] = useState<FriendEntry | null>(null);
  const [aliasDraft, setAliasDraft] = useState("");

  // Active 1-on-1 or group chat view
  const [activeChat, setActiveChat] = useState<ActiveChat | null>(null);
  const [messages, setMessages] = useState<SocialMessage[]>([]);
  const [msgsLoading, setMsgsLoading] = useState(false);
  const [hasNextPage, setHasNextPage] = useState(false);
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [chatMenuOpen, setChatMenuOpen] = useState(false);

  const chatBottomRef = useRef<HTMLDivElement | null>(null);
  const activeChatRef = useRef<ActiveChat | null>(null);
  activeChatRef.current = activeChat;
  const openRef = useRef<boolean>(open);
  openRef.current = open;
  const activeAccId = activeAccount?.account_id ?? null;

  const loadFriends = useCallback(async (silent = false) => {
    if (!activeAccId) return;
    if (!silent) setFriendsLoading(true);
    try {
      const [summary, lastOn, cachedLive, restLive] = await Promise.all([
        api.getFriendsList(activeAccId),
        api.socialGetLastOnline(activeAccId).catch(() => ({})),
        api.socialGetLivePresences().catch(() => [] as SocialPresence[]),
        api.socialGetInitialPresences(activeAccId).catch(() => [] as SocialPresence[]),
      ]);
      setFriendsData(summary);
      setLastOnlineMap(lastOn);
      const nextP: Record<string, SocialPresence> = {};
      for (const p of cachedLive) nextP[p.account_id] = p;
      for (const p of restLive) nextP[p.account_id] = p;
      setPresences((prev) => ({ ...prev, ...nextP }));
    } catch (err) {
      if (!silent && openRef.current) {
        onNotify("error", "Arkadaş listesi yüklenemedi", errorMessage(err));
      }
    } finally {
      if (!silent) setFriendsLoading(false);
    }
  }, [activeAccId, onNotify]);

  const loadConversations = useCallback(async (silent = false) => {
    if (!activeAccId) return;
    if (!silent) setConvsLoading(true);
    try {
      const [sum, list] = await Promise.all([
        api.socialGetSummary(activeAccId).catch(() => null),
        api.socialGetConversations(activeAccId, 20),
      ]);
      setConversations(list);
      if (sum) {
        setUnreadTotal(sum.unread_messages);
      } else {
        setUnreadTotal(list.reduce((a, c) => a + (c.unread_count || 0), 0));
      }
    } catch (err) {
      if (!silent && openRef.current) {
        onNotify("error", "Sohbetler yüklenemedi", errorMessage(err));
      }
    } finally {
      if (!silent) setConvsLoading(false);
    }
  }, [activeAccId, onNotify]);

  // Reset & connect realtime Epic Connect + hydrate friends/presences when active account changes
  const hadActiveAccRef = useRef(false);
  useEffect(() => {
    setActiveChat(null);
    setMessages([]);
    setConversations([]);
    setFriendsData(null);
    setPresences({});
    setUnreadTotal(0);
    setConnError(null);
    if (!activeAccId) {
      setConnected(false);
      // Only stop realtime socket if an account was previously loaded & then removed;
      // never kill Rust's native boot connection during the initial pre-load null frame!
      if (hadActiveAccRef.current) {
        hadActiveAccRef.current = false;
        void api.socialConnectStop().catch(() => {});
      }
      return;
    }
    hadActiveAccRef.current = true;
    void api
      .socialConnectStart(activeAccId)
      .then(() => api.socialGetConnectionState())
      .then((st) => {
        if (st.account_id === activeAccId) {
          setConnected(st.connected);
          setConnError(st.error);
        }
      })
      .catch(() => {});
    void loadFriends(true);
    void loadConversations(true);
  }, [activeAccId, loadFriends, loadConversations]);

  // Periodic background presence refresh so collapsed rail & list always reflect live players
  useEffect(() => {
    if (!activeAccId) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) {
        void api
          .socialGetInitialPresences(activeAccId)
          .then((list) => {
            if (list.length === 0) return;
            setPresences((prev) => {
              const next = { ...prev };
              for (const p of list) next[p.account_id] = p;
              return next;
            });
          })
          .catch(() => {});
        void api
          .socialGetConnectionState()
          .then((st) => {
            if (st.account_id === activeAccId) {
              setConnected(st.connected);
              setConnError(st.error);
            }
          })
          .catch(() => {});
      }
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [activeAccId]);

  // Refresh friends, connection state & conversations whenever panel opens
  useEffect(() => {
    if (!open || !activeAccId) return;
    void api
      .socialGetConnectionState()
      .then((st) => {
        if (st.account_id === activeAccId) {
          setConnected(st.connected);
          setConnError(st.error);
        }
      })
      .catch(() => {});
    void loadFriends(false);
    void loadConversations(false);
  }, [open, activeAccId, loadFriends, loadConversations]);

  // Realtime Tauri event listeners from SocialConnectManager
  useEffect(() => {
    let unsubs: Array<() => void> = [];
    let cancelled = false;

    (async () => {
      const u1 = await listen<SocialConnectionEvent>("social:connection", (ev) => {
        if (ev.payload.account_id !== activeAccId) return;
        setConnected(ev.payload.connected);
        setConnError(ev.payload.error);
      });
      const u2 = await listen<SocialPresence>("social:presence", (ev) => {
        setPresences((prev) => ({
          ...prev,
          [ev.payload.account_id]: ev.payload,
        }));
      });
      const u2b = await listen<SocialPresence[]>("social:presence-snapshot", (ev) => {
        const next: Record<string, SocialPresence> = {};
        for (const p of ev.payload) next[p.account_id] = p;
        setPresences(next);
      });
      const u3 = await listen<SocialMessage>("social:new-message", (ev) => {
        const msg = ev.payload;
        const cur = activeChatRef.current;
        if (cur && cur.conversationId === msg.conversation_id) {
          setMessages((prev) => {
            if (prev.some((m) => m.msg_id === msg.msg_id)) return prev;
            return [...prev, msg];
          });
          setTimeout(() => chatBottomRef.current?.scrollIntoView({ behavior: "smooth" }), 30);
          if (msg.sender_id !== activeAccId && openRef.current && document.hasFocus()) {
            void api
              .socialMarkRead(msg.conversation_id, msg.msg_id, activeAccId)
              .catch(() => {});
          }
        }
        void loadConversations(true);
      });
      const u4 = await listen<SocialReadEvent>("social:message-read", (ev) => {
        if (ev.payload.account_id !== activeAccId) return;
        if (typeof ev.payload.total_unread_messages === "number") {
          setUnreadTotal(ev.payload.total_unread_messages);
        }
        setConversations((prev) =>
          prev.map((c) =>
            c.conversation_id === ev.payload.conversation_id
              ? { ...c, unread_count: 0 }
              : c
          )
        );
      });
      const u5 = await listen("social:conversation-updated", () => {
        void loadConversations(true);
      });
      // Immediately reconcile state once listeners are mounted to avoid any race with CONNECT
      if (activeAccId) {
        api
          .socialGetConnectionState()
          .then((st) => {
            if (!cancelled && st.account_id === activeAccId) {
              setConnected(st.connected);
              setConnError(st.error);
            }
          })
          .catch(() => {});
      }
      if (cancelled) {
        u1();
        u2();
        u2b();
        u3();
        u4();
        u5();
      } else {
        unsubs = [u1, u2, u2b, u3, u4, u5];
      }
    })();

    return () => {
      cancelled = true;
      for (const u of unsubs) u();
    };
  }, [activeAccId, loadConversations]);

  const openDmWithFriend = useCallback(
    async (friend: FriendEntry) => {
      if (!activeAccId) return;
      setMenuFriendId(null);
      setChatMenuOpen(false);
      setSubTab("chats");
      const targetName = friend.alias?.trim() || friend.display_name;
      setActiveChat({
        conversationId: null,
        peerId: friend.account_id,
        title: targetName,
        avatarUrl: friend.avatar_url,
        isGroup: false,
      });
      setMessages([]);
      setHasNextPage(false);
      setNextBefore(null);
      setMsgsLoading(true);
      try {
        const lookup = await api.socialGetDmConversation(
          friend.account_id,
          activeAccId
        );
        if (lookup.conversation_id) {
          setActiveChat((prev) =>
            prev && prev.peerId === friend.account_id
              ? { ...prev, conversationId: lookup.conversation_id }
              : prev
          );
          const page = await api.socialGetMessages(
            lookup.conversation_id,
            null,
            30,
            activeAccId
          );
          setMessages(page.messages);
          setHasNextPage(page.has_next_page);
          setNextBefore(page.next_before);
          setTimeout(() => chatBottomRef.current?.scrollIntoView({ behavior: "auto" }), 40);
          const last = page.messages[page.messages.length - 1];
          if (last) {
            void api
              .socialMarkRead(lookup.conversation_id, last.msg_id, activeAccId)
              .then(() => {
                setConversations((prev) =>
                  prev.map((c) =>
                    c.conversation_id === lookup.conversation_id
                      ? { ...c, unread_count: 0 }
                      : c
                  )
                );
              })
              .catch(() => {});
          }
        }
      } catch (err) {
        onNotify("error", "Sohbet açılamadı", errorMessage(err));
      } finally {
        setMsgsLoading(false);
      }
    },
    [activeAccId, onNotify]
  );

  const openConversation = useCallback(
    async (conv: SocialConversation) => {
      if (!activeAccId) return;
      setChatMenuOpen(false);
      setActiveChat({
        conversationId: conv.conversation_id,
        peerId: conv.peer_account_id,
        title:
          conv.title ||
          conv.peer_display_name ||
          (conv.conv_type === "group" ? "Grup Sohbeti" : "Sohbet"),
        avatarUrl: conv.peer_avatar_url,
        isGroup: conv.conv_type !== "dm",
      });
      setMessages([]);
      setHasNextPage(false);
      setNextBefore(null);
      setMsgsLoading(true);
      try {
        const page = await api.socialGetMessages(
          conv.conversation_id,
          null,
          30,
          activeAccId
        );
        setMessages(page.messages);
        setHasNextPage(page.has_next_page);
        setNextBefore(page.next_before);
        setTimeout(() => chatBottomRef.current?.scrollIntoView({ behavior: "auto" }), 40);
        const last = page.messages[page.messages.length - 1];
        if (last && conv.unread_count > 0) {
          await api
            .socialMarkRead(conv.conversation_id, last.msg_id, activeAccId)
            .catch(() => {});
          setConversations((prev) =>
            prev.map((c) =>
              c.conversation_id === conv.conversation_id
                ? { ...c, unread_count: 0 }
                : c
            )
          );
          void api
            .socialGetSummary(activeAccId)
            .then((s) => setUnreadTotal(s.unread_messages))
            .catch(() => {});
        }
      } catch (err) {
        onNotify("error", "Mesaj geçmişi alınamadı", errorMessage(err));
      } finally {
        setMsgsLoading(false);
      }
    },
    [activeAccId, onNotify]
  );

  // Sync currently viewed chat conversation with Rust so incoming DM toasts & taskbar flashing
  // only suppress when the user is actively focused on that exact chat
  const viewedConvId = open && activeChat?.conversationId ? activeChat.conversationId : null;
  useEffect(() => {
    void api.socialSetActiveChat(viewedConvId).catch(() => {});
    return () => {
      void api.socialSetActiveChat(null).catch(() => {});
    };
  }, [viewedConvId]);

  // When returning focus to the launcher while already viewing a chat, mark latest message read
  // so taskbar flashing stops immediately
  const messagesRef = useRef<SocialMessage[]>(messages);
  messagesRef.current = messages;
  useEffect(() => {
    if (!open || !activeAccId || !activeChat?.conversationId) return;
    const convId = activeChat.conversationId;
    const handleFocus = () => {
      const last = messagesRef.current[messagesRef.current.length - 1];
      if (last && last.sender_id !== activeAccId) {
        void api.socialMarkRead(convId, last.msg_id, activeAccId).catch(() => {});
      }
      void api.socialSetActiveChat(convId).catch(() => {});
    };
    window.addEventListener("focus", handleFocus);
    return () => window.removeEventListener("focus", handleFocus);
  }, [open, activeAccId, activeChat?.conversationId]);

  // Open a specific conversation directly when clicking a Windows DM Toast notification
  useEffect(() => {
    if (!activeAccId) return;
    let unsub: (() => void) | null = null;
    let cancelled = false;
    void listen<{
      conversation_id: string;
      peer_id: string;
      sender_name: string;
      avatar_url: string | null;
    }>("social:open-chat", (ev) => {
      const p = ev.payload;
      if (!p?.conversation_id) return;
      setSubTab("chats");
      void openConversation({
        conversation_id: p.conversation_id,
        conv_type: "dm",
        title: null,
        members: [],
        peer_account_id: p.peer_id || null,
        peer_display_name: p.sender_name || null,
        peer_avatar_url: p.avatar_url || null,
        unread_count: 1,
        is_active: true,
        is_reportable: false,
        last_activity_id: null,
        date_created: null,
        last_message: null,
      });
    }).then((fn) => {
      if (cancelled) fn();
      else unsub = fn;
    });
    return () => {
      cancelled = true;
      unsub?.();
    };
  }, [activeAccId, openConversation]);

  const handleLoadOlder = async () => {
    if (!activeAccId || !activeChat?.conversationId || !nextBefore || msgsLoading) return;
    setMsgsLoading(true);
    try {
      const page = await api.socialGetMessages(
        activeChat.conversationId,
        nextBefore,
        30,
        activeAccId
      );
      setMessages((prev) => {
        const seen = new Set(prev.map((m) => m.msg_id));
        const older = page.messages.filter((m) => !seen.has(m.msg_id));
        return [...older, ...prev];
      });
      setHasNextPage(page.has_next_page);
      setNextBefore(page.next_before);
    } catch (err) {
      onNotify("error", "Eski mesajlar alınamadı", errorMessage(err));
    } finally {
      setMsgsLoading(false);
    }
  };

  const handleSend = async () => {
    const text = draft.trim();
    if (!text || !activeAccId || !activeChat || sending) return;
    setSending(true);
    setDraft("");
    try {
      const res = await api.socialSendMessage({
        accountId: activeAccId,
        conversationId: activeChat.conversationId,
        toAccountId: activeChat.peerId,
        text,
      });
      if (!activeChat.conversationId && res.conversation_id) {
        setActiveChat((prev) =>
          prev ? { ...prev, conversationId: res.conversation_id } : prev
        );
      }
      setMessages((prev) => {
        if (prev.some((m) => m.msg_id === res.message.msg_id)) return prev;
        return [...prev, res.message];
      });
      setTimeout(() => chatBottomRef.current?.scrollIntoView({ behavior: "smooth" }), 30);
      void loadConversations();
    } catch (err) {
      setDraft(text);
      onNotify("error", "Mesaj gönderilemedi", errorMessage(err));
    } finally {
      setSending(false);
    }
  };

  const handleAddFriend = async () => {
    const q = addInput.trim();
    if (!q || !activeAccId || addBusy) return;
    setAddBusy(true);
    try {
      const name = await api.addFriend(activeAccId, q);
      setAddInput("");
      setAddOpen(false);
      onNotify("success", "Arkadaşlık isteği gönderildi", name);
      void loadFriends();
    } catch (err) {
      onNotify("error", "Arkadaş eklenemedi", errorMessage(err));
    } finally {
      setAddBusy(false);
    }
  };

  const handleAcceptRequest = async (friend: FriendEntry) => {
    if (!activeAccId) return;
    try {
      await api.addFriend(activeAccId, friend.account_id);
      onNotify("success", "İstek kabul edildi", friend.display_name);
      void loadFriends();
    } catch (err) {
      onNotify("error", "İstek kabul edilemedi", errorMessage(err));
    }
  };

  const handleRemoveFriend = async (targetId: string, label: string) => {
    if (!activeAccId) return;
    setMenuFriendId(null);
    setChatMenuOpen(false);
    try {
      await api.removeFriend(activeAccId, targetId);
      onNotify("info", "Arkadaş listeden kaldırıldı", label);
      if (activeChat?.peerId === targetId) setActiveChat(null);
      void loadFriends();
    } catch (err) {
      onNotify("error", "İşlem başarısız", errorMessage(err));
    }
  };

  const handleSaveAlias = async () => {
    if (!activeAccId || !aliasTarget) return;
    try {
      await api.updateFriendMeta({
        accountId: activeAccId,
        targetAccountId: aliasTarget.account_id,
        alias: aliasDraft.trim(),
        note: aliasTarget.note,
      });
      onNotify("success", "Takma ad güncellendi");
      setAliasTarget(null);
      void loadFriends();
    } catch (err) {
      onNotify("error", "Takma ad güncellenemedi", errorMessage(err));
    }
  };

  const sortedFriends = useMemo(() => {
    const list = friendsData?.friends ?? [];
    const q = searchQuery.trim().toLowerCase();
    const filtered = q
      ? list.filter(
          (f) =>
            f.display_name.toLowerCase().includes(q) ||
            (f.alias && f.alias.toLowerCase().includes(q))
        )
      : list;
    return [...filtered].sort((a, b) => {
      const ra = statusRank(presences[a.account_id]);
      const rb = statusRank(presences[b.account_id]);
      if (ra !== rb) return ra - rb;
      const la = lastOnlineMap[a.account_id] || "";
      const lb = lastOnlineMap[b.account_id] || "";
      if (ra === 4 && la !== lb) return lb.localeCompare(la);
      return (a.alias || a.display_name).localeCompare(b.alias || b.display_name, "tr");
    });
  }, [friendsData, presences, lastOnlineMap, searchQuery]);

  const friendAvatarMap = useMemo(() => {
    const map: Record<string, string> = {};
    for (const f of friendsData?.friends ?? []) {
      if (f.avatar_url) map[f.account_id] = f.avatar_url;
    }
    return map;
  }, [friendsData]);

  const onlineFriends = useMemo(() => {
    const list = friendsData?.friends ?? [];
    return list
      .filter((f) => {
        if (f.account_id === activeAccId) return false;
        const p = presences[f.account_id];
        return !!p && p.status !== "offline";
      })
      .sort((a, b) => {
        const ra = statusRank(presences[a.account_id]);
        const rb = statusRank(presences[b.account_id]);
        if (ra !== rb) return ra - rb;
        return (a.alias || a.display_name).localeCompare(
          b.alias || b.display_name,
          "tr"
        );
      });
  }, [friendsData, presences, activeAccId]);

  const selfCustomStatus = activeAccount
    ? customStatuses.find((s) => s.account_id === activeAccount.account_id)
    : null;
  const incoming = friendsData?.incoming ?? [];
  const outgoing = friendsData?.outgoing ?? [];

  // ── Collapsed Docked Right Rail (Exact EGLv2 Layout — dedicated bar, zero overlap) ──
  if (!open) {
    return (
      <aside
        className={`w-[66px] shrink-0 h-full bg-[#0d0e13] border-l border-white/[0.065] flex flex-col items-center select-none z-30 ${
          cinematicTopOffset ? "pt-[46px]" : ""
        }`}
      >
        {/* Top: Self Avatar (expands Social tab, matching EGLv2 Screenshot 3) */}
        <div className="pt-2.5 pb-2 flex flex-col items-center gap-2.5 w-full">
          {activeAccount ? (
            <button
              type="button"
              onClick={() => {
                setSubTab("social");
                setActiveChat(null);
                onOpen();
              }}
              title={
                onlineFriends.length > 0
                  ? `Sosyal (${onlineFriends.length} çevrimiçi) — paneli aç`
                  : "Sosyal panelini aç"
              }
              className="w-[48px] h-[48px] rounded-[13px] border border-white/[0.14] bg-white/[0.03] hover:bg-white/[0.08] hover:border-white/[0.24] flex items-center justify-center transition-colors cursor-pointer"
            >
              <SocialAvatar
                id={activeAccount.account_id}
                name={activeAccount.display_name}
                url={activeAccount.avatar_url}
                status={
                  selfCustomStatus?.availability === "away"
                    ? "away"
                    : connected
                    ? "online"
                    : "away"
                }
                size="md"
              />
            </button>
          ) : (
            <button
              type="button"
              onClick={() => {
                setSubTab("social");
                setActiveChat(null);
                onOpen();
              }}
              title="Sosyal panelini aç"
              className="w-[44px] h-[44px] rounded-[12px] border border-white/[0.14] bg-white/[0.03] hover:bg-white/[0.09] text-[#d4d8e4] hover:text-white flex items-center justify-center transition-colors cursor-pointer"
            >
              <Users className="w-[20px] h-[20px]" />
            </button>
          )}

          {/* Chat Button with Cyan Unread Badge */}
          <button
            type="button"
            onClick={() => {
              setSubTab("chats");
              setActiveChat(null);
              onOpen();
            }}
            title={
              unreadTotal > 0
                ? `Sohbetler (${unreadTotal} okunmamış mesaj)`
                : "Sohbetler"
            }
            className="relative w-[44px] h-[44px] rounded-[12px] hover:bg-white/[0.08] text-[#b4bac9] hover:text-white flex items-center justify-center transition-colors cursor-pointer"
          >
            <MessageCircle className="w-[21px] h-[21px]" />
            {unreadTotal > 0 && (
              <span className="absolute -top-0.5 -right-0.5 min-w-[18px] h-[18px] px-1 rounded-full bg-[#26b5ff] text-[#051521] text-[10.5px] font-bold flex items-center justify-center ring-2 ring-[#0d0e13]">
                {unreadTotal > 99 ? "99+" : unreadTotal}
              </span>
            )}
          </button>
        </div>

        <div className="w-8 h-px bg-white/[0.08] my-1 shrink-0" />

        {/* Vertical Scrollable Online / Away Friend Avatar Stack */}
        <div className="flex-1 w-full overflow-y-auto overflow-x-hidden flex flex-col items-center gap-2.5 py-2.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {onlineFriends.map((f) => {
            const p = presences[f.account_id];
            const displayName = f.alias?.trim() || f.display_name;
            const sub = presenceSubtitle(p, lastOnlineMap[f.account_id]);
            return (
              <button
                key={f.account_id}
                type="button"
                onClick={() => {
                  onOpen();
                  void openDmWithFriend(f);
                }}
                title={`${displayName} — ${sub}`}
                className="relative rounded-full ring-1 ring-white/[0.08] hover:ring-[#26b5ff]/60 hover:scale-105 active:scale-95 transition-all cursor-pointer focus:outline-none"
              >
                <SocialAvatar
                  id={f.account_id}
                  name={displayName}
                  url={f.avatar_url}
                  status={p?.status || "offline"}
                  size="md"
                />
              </button>
            );
          })}
        </div>
      </aside>
    );
  }

  return (
    <aside
      className={`w-[356px] shrink-0 h-full bg-[#0f1117] border-l border-white/[0.08] flex flex-col text-[#f1f3f8] select-none z-30 ${
        cinematicTopOffset ? "pt-[46px]" : ""
      }`}
    >
      {/* Top Tabs Header (Exact Epic Games Launcher v2 layout) */}
      <div className="h-[52px] shrink-0 px-3 border-b border-white/[0.06] flex items-center justify-between">
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => {
              setSubTab("social");
              setActiveChat(null);
            }}
            className={`relative h-10 px-3 flex items-center gap-1.5 text-[13.5px] font-semibold transition-colors cursor-pointer ${
              subTab === "social" && !activeChat
                ? "text-white"
                : "text-[#9298a8] hover:text-white"
            }`}
          >
            <Users className="w-4 h-4" />
            <span>Sosyal</span>
            {subTab === "social" && !activeChat && (
              <span className="absolute bottom-0 left-2 right-2 h-[2px] rounded-full bg-[#26b5ff]" />
            )}
          </button>

          <button
            type="button"
            onClick={() => setSubTab("chats")}
            className={`relative h-10 px-3 flex items-center gap-1.5 text-[13.5px] font-semibold transition-colors cursor-pointer ${
              subTab === "chats" || activeChat
                ? "text-white"
                : "text-[#9298a8] hover:text-white"
            }`}
          >
            <MessageCircle className="w-4 h-4" />
            <span>Sohbetler</span>
            {unreadTotal > 0 && (
              <span className="min-w-[18px] h-[18px] px-1 rounded-full bg-[#26b5ff] text-[#051521] text-[10.5px] font-bold flex items-center justify-center">
                {unreadTotal > 99 ? "99+" : unreadTotal}
              </span>
            )}
            {(subTab === "chats" || activeChat) && (
              <span className="absolute bottom-0 left-2 right-2 h-[2px] rounded-full bg-[#26b5ff]" />
            )}
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          {onToggleDmNotifications && (
            <button
              type="button"
              onClick={() => onToggleDmNotifications(!dmNotificationsEnabled)}
              title={
                dmNotificationsEnabled
                  ? "Mesaj bildirimleri açık — kapatmak için tıkla"
                  : "Mesaj bildirimleri kapalı — açmak için tıkla"
              }
              className={`w-7 h-7 rounded-[7px] flex items-center justify-center transition-colors cursor-pointer ${
                dmNotificationsEnabled
                  ? "hover:bg-white/[0.08] text-[#8d93a5] hover:text-white"
                  : "bg-[#ef4444]/15 hover:bg-[#ef4444]/25 border border-[#ef4444]/30 text-[#fca5a5]"
              }`}
            >
              {dmNotificationsEnabled ? (
                <Bell className="w-3.5 h-3.5" />
              ) : (
                <BellOff className="w-3.5 h-3.5" />
              )}
            </button>
          )}
          {activeAccount && (
            <button
              type="button"
              onClick={onOpenCustomStatusTab}
              title={
                connected
                  ? "Epic Connect bağlı — özel durum ayarları"
                  : connError || "Epic Connect bağlanıyor..."
              }
              className="cursor-pointer"
            >
              <SocialAvatar
                id={activeAccount.account_id}
                name={activeAccount.display_name}
                url={activeAccount.avatar_url}
                status={
                  selfCustomStatus?.availability === "away"
                    ? "away"
                    : connected
                    ? "online"
                    : "away"
                }
                size="md"
              />
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            title="Sosyal paneli daralt"
            className="w-7 h-7 rounded-[7px] hover:bg-white/[0.08] text-[#8d93a5] hover:text-white flex items-center justify-center transition-colors cursor-pointer"
          >
            <ArrowRightToLine className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Content */}
      {!activeAccount ? (
        <div className="flex-1 flex flex-col items-center justify-center p-6 text-center text-[#8d93a5]">
          <Users className="w-9 h-9 mb-2.5 opacity-50" />
          <div className="text-[13px] font-medium text-[#d4d8e4]">
            Hesap seçili değil
          </div>
          <div className="text-[11.5px] mt-1">
            Arkadaş listeni ve mesajlarını görmek için Epic hesabınla giriş yap.
          </div>
        </div>
      ) : activeChat ? (
        /* ── 1-on-1 / Group Chat View (Exact Screenshot 2) ── */
        <div className="flex-1 flex flex-col min-h-0">
          {/* Chat Header */}
          <div className="h-[54px] shrink-0 px-3 border-b border-white/[0.06] flex items-center gap-2.5 relative">
            <button
              type="button"
              onClick={() => {
                setActiveChat(null);
                setChatMenuOpen(false);
              }}
              className="w-8 h-8 rounded-[8px] bg-white/[0.06] hover:bg-white/[0.12] flex items-center justify-center text-[#d4d8e4] hover:text-white transition-colors cursor-pointer shrink-0"
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
            <SocialAvatar
              id={activeChat.peerId || activeChat.conversationId || "chat"}
              name={activeChat.title}
              url={
                activeChat.avatarUrl ||
                (activeChat.peerId ? friendAvatarMap[activeChat.peerId] : null)
              }
              status={
                activeChat.peerId
                  ? presences[activeChat.peerId]?.status || "offline"
                  : undefined
              }
              size="md"
            />
            <div className="flex-1 min-w-0">
              <div className="text-[14.5px] font-semibold text-white truncate">
                {activeChat.title}
              </div>
              <MarqueeStatusText
                className="text-[12px] text-[#8d93a5]"
                text={
                  activeChat.isGroup
                    ? "Grup sohbeti"
                    : presenceSubtitle(
                        activeChat.peerId ? presences[activeChat.peerId] : undefined,
                        activeChat.peerId ? lastOnlineMap[activeChat.peerId] : undefined
                      )
                }
              />
            </div>
            {activeChat.peerId && (
              <button
                type="button"
                onClick={() => setChatMenuOpen((v) => !v)}
                className="w-8 h-8 rounded-[8px] hover:bg-white/[0.08] text-[#8d93a5] hover:text-white flex items-center justify-center transition-colors cursor-pointer shrink-0"
              >
                <MoreHorizontal className="w-4 h-4" />
              </button>
            )}
            {chatMenuOpen && activeChat.peerId && (
              <div className="absolute right-3 top-[50px] w-44 rounded-[10px] bg-[#1a1d26] border border-white/[0.1] shadow-2xl py-1 z-50">
                <button
                  type="button"
                  onClick={() => {
                    const f = friendsData?.friends.find(
                      (x) => x.account_id === activeChat.peerId
                    );
                    if (f) {
                      setAliasTarget(f);
                      setAliasDraft(f.alias || "");
                    }
                    setChatMenuOpen(false);
                  }}
                  className="w-full px-3 py-2 text-left text-[12px] text-[#d4d8e4] hover:bg-white/[0.06] flex items-center gap-2 cursor-pointer"
                >
                  <Pencil className="w-3.5 h-3.5" /> Takma Ad Düzenle
                </button>
                <button
                  type="button"
                  onClick={() =>
                    handleRemoveFriend(activeChat.peerId!, activeChat.title)
                  }
                  className="w-full px-3 py-2 text-left text-[12px] text-[#f87171] hover:bg-[#ef4444]/10 flex items-center gap-2 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" /> Arkadaşlıktan Çıkar
                </button>
              </div>
            )}
          </div>

          {/* Messages Scroll Area */}
          <div className="flex-1 overflow-y-auto px-3 py-3 space-y-2 min-h-0 select-text">
            {hasNextPage && (
              <div className="flex justify-center pb-1">
                <button
                  type="button"
                  onClick={handleLoadOlder}
                  disabled={msgsLoading}
                  className="px-3 py-1 rounded-full bg-white/[0.06] hover:bg-white/[0.12] text-[11px] text-[#b4bac9] cursor-pointer"
                >
                  {msgsLoading ? "Yükleniyor..." : "Daha eski mesajları yükle"}
                </button>
              </div>
            )}

            <div className="py-5 px-4 text-center text-[11.5px] font-medium text-[#8d93a5] leading-relaxed">
              Bu, sohbetin başlangıcı. Mesajlar 30 gün boyunca kaydedilir.
            </div>

            {msgsLoading && messages.length === 0 && (
              <div className="flex items-center justify-center py-8 text-[#8d93a5]">
                <Loader2 className="w-5 h-5 animate-spin" />
              </div>
            )}

            {messages.map((m, idx) => {
              const prev = idx > 0 ? messages[idx - 1] : null;
              const curDay = new Date(m.timestamp_ms).toDateString();
              const prevDay = prev
                ? new Date(prev.timestamp_ms).toDateString()
                : null;
              const showDate = curDay !== prevDay;
              const sameSender =
                prev &&
                !showDate &&
                prev.sender_id === m.sender_id &&
                m.timestamp_ms - prev.timestamp_ms < 4 * 60 * 1000;
              const isSelf = m.sender_id === activeAccount.account_id;
              const displayName = isSelf
                ? activeAccount.display_name
                : m.sender_name || activeChat.title;
              const avUrl = isSelf
                ? activeAccount.avatar_url
                : activeChat.avatarUrl ||
                  (activeChat.peerId ? friendAvatarMap[activeChat.peerId] : null);

              return (
                <div key={m.msg_id}>
                  {showDate && (
                    <div className="flex justify-center my-3">
                      <span className="px-3 py-0.5 rounded-full bg-white/[0.07] text-[11px] font-medium text-[#b8becc]">
                        {formatDatePill(m.timestamp_ms)}
                      </span>
                    </div>
                  )}
                  <div
                    className={`flex items-start gap-2.5 rounded-[8px] px-1.5 -mx-1.5 py-0.5 hover:bg-white/[0.04] transition-colors ${sameSender ? "mt-0.5" : "mt-2.5"}`}
                  >
                    {sameSender ? (
                      <div className="w-8 shrink-0" />
                    ) : (
                      <SocialAvatar
                        id={m.sender_id}
                        name={displayName}
                        url={avUrl}
                        size="sm"
                      />
                    )}
                    <div className="flex-1 min-w-0">
                      {!sameSender && (
                        <div className="flex items-baseline gap-2 mb-0.5">
                          <span className="text-[13.5px] font-semibold text-white truncate">
                            {displayName}
                          </span>
                          <span className="text-[11px] text-[#7c8294] shrink-0">
                            {formatTimeHHMM(m.timestamp_ms)}
                          </span>
                        </div>
                      )}
                      <div className="text-[13.5px] text-[#e4e7f0] leading-[1.45] whitespace-pre-wrap break-words">
                        {m.body}
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
            <div ref={chatBottomRef} />
          </div>

          {/* Rounded Message Composer */}
          <div className="shrink-0 p-3 pt-2 border-t border-white/[0.05]">
            <div className="flex items-center gap-2 rounded-full bg-[#1c1f28] border border-white/[0.09] focus-within:border-[#26b5ff]/60 px-3.5 py-1.5 transition-colors">
              <input
                type="text"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void handleSend();
                  }
                }}
                placeholder="Bir mesaj yaz..."
                maxLength={1000}
                className="flex-1 bg-transparent text-[13.5px] text-white placeholder-[#7c8294] outline-none"
              />
              <button
                type="button"
                onClick={() => void handleSend()}
                disabled={!draft.trim() || sending}
                className="w-7 h-7 rounded-full flex items-center justify-center text-[#9ba2b4] hover:text-[#26b5ff] disabled:opacity-35 transition-colors cursor-pointer shrink-0"
              >
                {sending ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Send className="w-3.5 h-3.5" />
                )}
              </button>
            </div>
          </div>
        </div>
      ) : subTab === "social" ? (
        /* ── Sosyal Tab (Exact Screenshot 1) ── */
        <div className="flex-1 flex flex-col min-h-0 overflow-y-auto px-3 py-3 space-y-3">
          {/* Self Profile Card */}
          <div className="rounded-[10px] bg-white/[0.03] border border-white/[0.06] p-2.5">
            <div className="flex items-center justify-between text-[11px] text-[#8d93a5] mb-2">
              <span
                className="flex items-center gap-1"
                title={connError || undefined}
              >
                <span
                  className={`w-1.5 h-1.5 rounded-full ${
                    connected
                      ? "bg-[#22c55e]"
                      : connError
                      ? "bg-[#ef4444]"
                      : "bg-[#f59e0b] animate-pulse"
                  }`}
                />
                {connected
                  ? "Canlı bağlantı"
                  : connError
                  ? "Bağlantı hatası"
                  : "Bağlanıyor..."}
              </span>
              <span className="flex items-center gap-1 text-[#7e8496]">
                <ShieldCheck className="w-3 h-3" /> Raporlama kapalı
              </span>
            </div>
            <div className="flex items-center gap-2.5">
              <SocialAvatar
                id={activeAccount.account_id}
                name={activeAccount.display_name}
                url={activeAccount.avatar_url}
                status={
                  selfCustomStatus?.availability === "away" ? "away" : "online"
                }
                size="lg"
              />
              <div className="flex-1 min-w-0">
                <div className="text-[14.5px] font-semibold text-white truncate">
                  {activeAccount.display_name}
                </div>
                <div className="text-[12px] text-[#8d93a5] truncate">
                  {selfCustomStatus?.status_text || "Çevrimiçi"}
                </div>
              </div>
              <button
                type="button"
                onClick={onOpenCustomStatusTab}
                title="Özel durum düzenle"
                className="w-7 h-7 rounded-[7px] hover:bg-white/[0.08] text-[#8d93a5] hover:text-white flex items-center justify-center cursor-pointer"
              >
                <MoreHorizontal className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Friends Header */}
          <div className="flex items-center justify-between pt-1">
            <span className="text-[14.5px] font-bold text-white">
              Arkadaşlar
              {friendsData && (
                <span className="ml-1.5 text-[12px] font-medium text-[#7e8496]">
                  {friendsData.friends.length}
                </span>
              )}
            </span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => {
                  setAddOpen((v) => !v);
                  setSearchOpen(false);
                }}
                title="Arkadaş ekle"
                className={`w-7 h-7 rounded-[7px] flex items-center justify-center transition-colors cursor-pointer ${
                  addOpen
                    ? "bg-[#26b5ff]/20 text-[#26b5ff]"
                    : "hover:bg-white/[0.08] text-[#9aa0b0] hover:text-white"
                }`}
              >
                <UserPlus className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => {
                  setSearchOpen((v) => !v);
                  setAddOpen(false);
                }}
                title="Arkadaş ara"
                className={`w-7 h-7 rounded-[7px] flex items-center justify-center transition-colors cursor-pointer ${
                  searchOpen
                    ? "bg-[#26b5ff]/20 text-[#26b5ff]"
                    : "hover:bg-white/[0.08] text-[#9aa0b0] hover:text-white"
                }`}
              >
                <Search className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => void loadFriends()}
                title="Yenile"
                className="w-7 h-7 rounded-[7px] hover:bg-white/[0.08] text-[#9aa0b0] hover:text-white flex items-center justify-center cursor-pointer"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${friendsLoading ? "animate-spin" : ""}`}
                />
              </button>
            </div>
          </div>

          {addOpen && (
            <div className="flex items-center gap-1.5">
              <input
                type="text"
                value={addInput}
                onChange={(e) => setAddInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void handleAddFriend();
                }}
                placeholder="Kullanıcı adı veya Account ID..."
                className="flex-1 h-8 px-2.5 rounded-[8px] bg-[#1c1f28] border border-white/[0.1] text-[12px] text-white placeholder-[#7c8294] outline-none focus:border-[#26b5ff]/60"
              />
              <button
                type="button"
                onClick={() => void handleAddFriend()}
                disabled={addBusy || !addInput.trim()}
                className="h-8 px-3 rounded-[8px] bg-[#26b5ff] hover:bg-[#3cc0ff] disabled:opacity-40 text-[#051521] text-[12px] font-semibold cursor-pointer"
              >
                Ekle
              </button>
            </div>
          )}

          {searchOpen && (
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Arkadaşlarda ara..."
              className="w-full h-8 px-2.5 rounded-[8px] bg-[#1c1f28] border border-white/[0.1] text-[12px] text-white placeholder-[#7c8294] outline-none focus:border-[#26b5ff]/60"
            />
          )}

          {/* Pending Requests */}
          {(incoming.length > 0 || outgoing.length > 0) && (
            <div className="rounded-[9px] bg-white/[0.03] border border-white/[0.06] overflow-hidden">
              <button
                type="button"
                onClick={() => setRequestsExpanded((v) => !v)}
                className="w-full px-2.5 py-2 flex items-center justify-between text-[11.5px] font-semibold text-[#c6cbd9] hover:bg-white/[0.04] cursor-pointer"
              >
                <span>
                  İstekler ({incoming.length} gelen · {outgoing.length} giden)
                </span>
                <span className="text-[#7c8294]">
                  {requestsExpanded ? "−" : "+"}
                </span>
              </button>
              {requestsExpanded && (
                <div className="divide-y divide-white/[0.05]">
                  {incoming.map((f) => (
                    <div
                      key={f.account_id}
                      className="px-2.5 py-2 flex items-center gap-2"
                    >
                      <SocialAvatar
                        id={f.account_id}
                        name={f.display_name}
                        url={f.avatar_url}
                        size="sm"
                      />
                      <span className="flex-1 text-[12px] text-white truncate">
                        {f.display_name}
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleAcceptRequest(f)}
                        title="Kabul et"
                        className="w-6 h-6 rounded-[6px] bg-[#22c55e]/20 hover:bg-[#22c55e]/35 text-[#4ade80] flex items-center justify-center cursor-pointer"
                      >
                        <Check className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          void handleRemoveFriend(f.account_id, f.display_name)
                        }
                        title="Reddet"
                        className="w-6 h-6 rounded-[6px] bg-[#ef4444]/20 hover:bg-[#ef4444]/35 text-[#f87171] flex items-center justify-center cursor-pointer"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))}
                  {outgoing.map((f) => (
                    <div
                      key={f.account_id}
                      className="px-2.5 py-2 flex items-center gap-2"
                    >
                      <SocialAvatar
                        id={f.account_id}
                        name={f.display_name}
                        url={f.avatar_url}
                        size="sm"
                      />
                      <div className="flex-1 min-w-0">
                        <div className="text-[12px] text-[#c8cddc] truncate">
                          {f.display_name}
                        </div>
                        <div className="text-[10px] text-[#7c8294]">
                          Gönderilen istek
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          void handleRemoveFriend(f.account_id, f.display_name)
                        }
                        title="İptal et"
                        className="w-6 h-6 rounded-[6px] hover:bg-white/[0.08] text-[#8d93a5] hover:text-[#f87171] flex items-center justify-center cursor-pointer"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Friend List */}
          {friendsLoading && !friendsData ? (
            <div className="flex items-center justify-center py-8 text-[#8d93a5]">
              <Loader2 className="w-5 h-5 animate-spin" />
            </div>
          ) : sortedFriends.length === 0 ? (
            <div className="py-8 text-center text-[12px] text-[#7c8294]">
              Arkadaş bulunamadı.
            </div>
          ) : (
            <div className="space-y-0.5 pb-4">
              {sortedFriends.map((f) => {
                const p = presences[f.account_id];
                const lastOn = lastOnlineMap[f.account_id];
                const displayName = f.alias?.trim() || f.display_name;
                return (
                  <div
                    key={f.account_id}
                    className="relative group flex items-center gap-3 px-2 py-2 rounded-[10px] hover:bg-white/[0.05] transition-colors cursor-pointer"
                    onClick={() => void openDmWithFriend(f)}
                  >
                    <SocialAvatar
                      id={f.account_id}
                      name={displayName}
                      url={f.avatar_url}
                      status={p?.status || "offline"}
                      size="md"
                    />
                    <div className="flex-1 min-w-0">
                      <div className="text-[14px] font-semibold text-[#f1f3f8] truncate">
                        {displayName}
                      </div>
                      <MarqueeStatusText
                        text={presenceSubtitle(p, lastOn)}
                        className={`text-[12.5px] ${
                          p?.is_playing
                            ? "text-[#7bd5ff]"
                            : p?.status === "online"
                            ? "text-[#9ca3b5]"
                            : p?.status === "away" || p?.status === "xa"
                            ? "text-[#eab308]"
                            : "text-[#6f7688]"
                        }`}
                      />
                    </div>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setMenuFriendId((prev) =>
                          prev === f.account_id ? null : f.account_id
                        );
                      }}
                      className={`absolute right-2 top-1/2 -translate-y-1/2 ${
                        menuFriendId === f.account_id
                          ? "opacity-100 pointer-events-auto"
                          : "opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto"
                      } w-7 h-7 rounded-[7px] bg-[#1a1d26]/95 hover:bg-[#252a38] border border-white/[0.08] text-[#c4c9d6] hover:text-white flex items-center justify-center transition-opacity cursor-pointer shadow-md`}
                    >
                      <MoreHorizontal className="w-4 h-4" />
                    </button>

                    {menuFriendId === f.account_id && (
                      <div
                        onClick={(e) => e.stopPropagation()}
                        className="absolute right-2 top-[42px] w-44 rounded-[10px] bg-[#1a1d26] border border-white/[0.1] shadow-2xl py-1 z-50"
                      >
                        <button
                          type="button"
                          onClick={() => void openDmWithFriend(f)}
                          className="w-full px-3 py-2 text-left text-[12px] text-[#d4d8e4] hover:bg-white/[0.06] flex items-center gap-2 cursor-pointer"
                        >
                          <MessageCircle className="w-3.5 h-3.5" /> Mesaj Gönder
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setAliasTarget(f);
                            setAliasDraft(f.alias || "");
                            setMenuFriendId(null);
                          }}
                          className="w-full px-3 py-2 text-left text-[12px] text-[#d4d8e4] hover:bg-white/[0.06] flex items-center gap-2 cursor-pointer"
                        >
                          <Pencil className="w-3.5 h-3.5" /> Takma Ad Düzenle
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            void handleRemoveFriend(f.account_id, displayName)
                          }
                          className="w-full px-3 py-2 text-left text-[12px] text-[#f87171] hover:bg-[#ef4444]/10 flex items-center gap-2 cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" /> Arkadaşlıktan Çıkar
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        /* ── Sohbetler Tab ── */
        <div className="flex-1 overflow-y-auto px-2 py-2 space-y-0.5 min-h-0">
          <div className="px-2 pb-1.5 flex items-center justify-between">
            <span className="text-[11.5px] font-semibold text-[#8d93a5]">
              Son Sohbetler
            </span>
            <button
              type="button"
              onClick={() => void loadConversations()}
              className="w-6 h-6 rounded-[6px] hover:bg-white/[0.08] text-[#8d93a5] hover:text-white flex items-center justify-center cursor-pointer"
            >
              <RefreshCw
                className={`w-3 h-3 ${convsLoading ? "animate-spin" : ""}`}
              />
            </button>
          </div>
          {convsLoading && conversations.length === 0 ? (
            <div className="flex items-center justify-center py-8 text-[#8d93a5]">
              <Loader2 className="w-5 h-5 animate-spin" />
            </div>
          ) : conversations.length === 0 ? (
            <div className="py-10 px-4 text-center text-[12px] text-[#7c8294]">
              Henüz sohbet yok. Sosyal sekmesinden bir arkadaşına tıklayarak mesaj gönderebilirsin.
            </div>
          ) : (
            conversations.map((c) => {
              const title =
                c.title ||
                c.peer_display_name ||
                (c.conv_type === "group" ? "Grup Sohbeti" : "Sohbet");
              const peerP = c.peer_account_id
                ? presences[c.peer_account_id]
                : undefined;
              const preview = c.last_message
                ? `${
                    c.last_message.sender_id === activeAccount.account_id
                      ? "Sen: "
                      : ""
                  }${c.last_message.body}`
                : "Henüz mesaj yok";
              return (
                <button
                  key={c.conversation_id}
                  type="button"
                  onClick={() => void openConversation(c)}
                  className="w-full px-2.5 py-2 rounded-[10px] hover:bg-white/[0.06] flex items-center gap-2.5 text-left transition-colors cursor-pointer"
                >
                  <SocialAvatar
                    id={c.peer_account_id || c.conversation_id}
                    name={title}
                    url={
                      c.peer_avatar_url ||
                      (c.peer_account_id
                        ? friendAvatarMap[c.peer_account_id]
                        : null)
                    }
                    status={peerP?.status}
                    size="lg"
                  />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[14px] font-semibold text-white truncate">
                        {title}
                      </span>
                      <span className="text-[11.5px] text-[#7c8294] shrink-0">
                        {formatConvTime(c.last_message?.timestamp_ms)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 mt-0.5">
                      <span
                        className={`text-[12.5px] truncate ${
                          c.unread_count > 0
                            ? "text-[#e4e7f0] font-medium"
                            : "text-[#7c8294]"
                        }`}
                      >
                        {preview}
                      </span>
                      {c.unread_count > 0 && (
                        <span className="min-w-[18px] h-[18px] px-1 rounded-full bg-[#26b5ff] text-[#051521] text-[10.5px] font-bold flex items-center justify-center shrink-0">
                          {c.unread_count > 99 ? "99+" : c.unread_count}
                        </span>
                      )}
                    </div>
                  </div>
                </button>
              );
            })
          )}
        </div>
      )}

      {/* Inline Alias Edit Modal */}
      {aliasTarget && (
        <div className="fixed inset-0 z-[70] bg-black/60 flex items-center justify-center p-4">
          <div className="w-72 rounded-[12px] bg-[#161922] border border-white/[0.12] p-4 shadow-2xl space-y-3">
            <div className="text-[13px] font-semibold text-white">
              Takma Ad Düzenle ({aliasTarget.display_name})
            </div>
            <input
              type="text"
              value={aliasDraft}
              onChange={(e) => setAliasDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleSaveAlias();
              }}
              placeholder="Takma ad (boş bırakılırsa silinir)"
              className="w-full h-9 px-3 rounded-[8px] bg-[#1e222e] border border-white/[0.1] text-[12.5px] text-white outline-none focus:border-[#26b5ff]/60"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setAliasTarget(null)}
                className="h-8 px-3 rounded-[8px] bg-white/[0.06] hover:bg-white/[0.12] text-[12px] text-[#c8cddc] cursor-pointer"
              >
                İptal
              </button>
              <button
                type="button"
                onClick={() => void handleSaveAlias()}
                className="h-8 px-3 rounded-[8px] bg-[#26b5ff] hover:bg-[#3cc0ff] text-[12px] font-semibold text-[#051521] cursor-pointer"
              >
                Kaydet
              </button>
            </div>
          </div>
        </div>
      )}
    </aside>
  );
}
