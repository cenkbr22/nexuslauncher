import { useEffect, useMemo, useState } from "react";
import {
  Plus,
  RefreshCw,
  Check,
  KeyRound,
  Globe,
  Play,
  Trash2,
  Copy,
  Terminal,
  Eye,
  EyeOff,
  ChevronDown,
  ChevronRight,
  Search,
  Loader2,
  ExternalLink,
  Shirt,
  Compass,
} from "lucide-react";
import { api } from "../api";
import { AccountAvatar } from "../components/AccountAvatar";
import type {
  AccountSummary,
  AccountTokensBundle,
  ExchangeCodeInfo,
  LaunchCommandPreview,
} from "../types";
import { errorMessage, formatCountdown } from "../utils";

interface AccountsPageProps {
  accounts: AccountSummary[];
  fortniteInstalled: boolean;
  onOpenAddAccount: () => void;
  onSwitchAccount: (accountId: string) => void;
  onRefreshAll: () => Promise<void>;
  onRefreshOne: (accountId: string) => Promise<void>;
  onRemoveAccount: (accountId: string, revokeOnEpic: boolean) => Promise<void>;
  onQuickWebLogin: (account: AccountSummary) => void;
  onLaunchFortniteWith: (accountId: string) => Promise<void>;
  onOpenLockerFor: (accountId: string) => void;
  onOpenFortniteFor: (accountId: string) => void;
  onNotify: (
    type: "success" | "error" | "info",
    title: string,
    desc?: string
  ) => void;
}

export function AccountsPage({
  accounts,
  fortniteInstalled,
  onOpenAddAccount,
  onSwitchAccount,
  onRefreshAll,
  onRefreshOne,
  onRemoveAccount,
  onQuickWebLogin,
  onLaunchFortniteWith,
  onOpenLockerFor,
  onOpenFortniteFor,
  onNotify,
}: AccountsPageProps) {
  const [search, setSearch] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [refreshingOne, setRefreshingOne] = useState(false);
  const [launching, setLaunching] = useState(false);

  // Embedded Inspector Tools State
  const [exchange, setExchange] = useState<ExchangeCodeInfo | null>(null);
  const [remaining, setRemaining] = useState(0);
  const [loadingExchange, setLoadingExchange] = useState(false);

  const [cmdPreview, setCmdPreview] = useState<LaunchCommandPreview | null>(
    null
  );
  const [loadingCmd, setLoadingCmd] = useState(false);

  const [tokensOpen, setTokensOpen] = useState(false);
  const [tokens, setTokens] = useState<AccountTokensBundle | null>(null);
  const [loadingTokens, setLoadingTokens] = useState(false);
  const [showSecrets, setShowSecrets] = useState(false);

  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<AccountSummary | null>(
    null
  );
  const [revokeOnEpic, setRevokeOnEpic] = useState(true);

  // Keep selectedId valid
  useEffect(() => {
    if (accounts.length === 0) {
      setSelectedId(null);
      return;
    }
    if (!selectedId || !accounts.some((a) => a.account_id === selectedId)) {
      const active = accounts.find((a) => a.is_active) ?? accounts[0];
      setSelectedId(active.account_id);
    }
  }, [accounts, selectedId]);

  // Reset inspector transient state when switching selected account
  useEffect(() => {
    setExchange(null);
    setRemaining(0);
    setCmdPreview(null);
    setTokens(null);
    setTokensOpen(false);
    setShowSecrets(false);
  }, [selectedId]);

  // Exchange countdown
  useEffect(() => {
    if (!exchange || remaining <= 0) return;
    const t = window.setInterval(() => {
      setRemaining((s) => Math.max(0, s - 1));
    }, 1000);
    return () => window.clearInterval(t);
  }, [exchange, remaining > 0]);

  const filteredAccounts = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return accounts;
    return accounts.filter(
      (a) =>
        a.display_name.toLowerCase().includes(q) ||
        a.account_id.toLowerCase().includes(q) ||
        (a.skin_name && a.skin_name.toLowerCase().includes(q))
    );
  }, [accounts, search]);

  const selected =
    accounts.find((a) => a.account_id === selectedId) ?? accounts[0] ?? null;

  const copyField = async (key: string, value: string, label: string) => {
    await navigator.clipboard.writeText(value);
    setCopiedKey(key);
    onNotify("success", `${label} kopyalandı`);
    window.setTimeout(() => setCopiedKey(null), 1600);
  };

  const handleGenerateExchange = async () => {
    if (!selected) return;
    setLoadingExchange(true);
    try {
      const info = await api.getExchangeCode(selected.account_id);
      setExchange(info);
      setRemaining(info.expires_in_seconds);
    } catch (err) {
      onNotify("error", "Exchange kodu alınamadı", errorMessage(err));
    } finally {
      setLoadingExchange(false);
    }
  };

  const handleGenerateCmd = async () => {
    if (!selected) return;
    setLoadingCmd(true);
    try {
      const preview = await api.generateLaunchCmd(
        "Fortnite",
        selected.account_id
      );
      setCmdPreview(preview);
    } catch (err) {
      onNotify("error", "CMD komutu oluşturulamadı", errorMessage(err));
    } finally {
      setLoadingCmd(false);
    }
  };

  const handleToggleTokens = async () => {
    if (!selected) return;
    if (tokensOpen) {
      setTokensOpen(false);
      return;
    }
    setTokensOpen(true);
    if (!tokens) {
      setLoadingTokens(true);
      try {
        const b = await api.getAccountTokens(selected.account_id);
        setTokens(b);
      } catch (err) {
        onNotify("error", "Token bilgileri alınamadı", errorMessage(err));
      } finally {
        setLoadingTokens(false);
      }
    }
  };

  if (accounts.length === 0) {
    return (
      <div className="h-full flex flex-col items-center justify-center p-10 text-center">
        <div className="max-w-sm space-y-4">
          <h1 className="text-[20px] font-semibold tracking-[-0.02em] text-[#f4f4f6]">
            Kayıtlı Epic hesabı yok
          </h1>
          <p className="text-[13.5px] text-[#9b9ba8] leading-relaxed">
            Tarayıcıdan yetkilendirerek veya tek kullanımlık exchange kodu
            girerek birden fazla Epic Games hesabını bağlayabilirsiniz.
          </p>
          <button
            onClick={onOpenAddAccount}
            className="inline-flex items-center gap-2 h-9 px-4 rounded-[7px] bg-[#f4f4f6] hover:bg-white text-[#0b0c10] text-[13px] font-semibold transition-colors cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            Hesap Ekle
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col md:flex-row min-h-0 bg-[#0c0d11]">
      {/* Mobile Horizontal Account Strip (<768px) */}
      <div className="md:hidden shrink-0 border-b border-white/[0.06] bg-[#101116] px-3 py-2.5 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h1 className="text-[13px] font-semibold text-[#f4f4f6]">Hesaplar</h1>
            <span className="px-1.5 py-0.5 rounded-[5px] bg-white/[0.06] text-[10px] font-medium text-[#8e91a0] tabular-nums">
              {accounts.length}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={async () => {
                setRefreshingAll(true);
                try {
                  await onRefreshAll();
                } finally {
                  setRefreshingAll(false);
                }
              }}
              disabled={refreshingAll}
              className="w-7 h-7 rounded-[6px] bg-white/[0.05] text-[#9b9ba8] flex items-center justify-center"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${refreshingAll ? "animate-spin" : ""}`} />
            </button>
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
          {filteredAccounts.map((acc) => {
            const isSelected = selected?.account_id === acc.account_id;
            return (
              <button
                key={acc.account_id}
                type="button"
                onClick={() => setSelectedId(acc.account_id)}
                className={`shrink-0 flex items-center gap-2 pl-1.5 pr-2.5 py-1.5 rounded-[10px] border transition-colors ${
                  isSelected
                    ? "bg-[#38bdf8]/15 border-[#38bdf8]/45 text-white"
                    : "bg-[#151720] border-white/[0.08] text-[#c8cad6]"
                }`}
              >
                <AccountAvatar account={acc} size="xs" />
                <span className="text-[11.5px] font-semibold max-w-[96px] truncate">
                  {acc.display_name}
                </span>
                {acc.is_active && (
                  <span className="w-1.5 h-1.5 rounded-full bg-[#22c55e] shrink-0" />
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Left Master Column: Account List (Desktop ≥768px) */}
      <div className="hidden md:flex w-[268px] lg:w-[292px] shrink-0 border-r border-white/[0.06] bg-[#101116] flex-col">
        <div className="p-4 border-b border-white/[0.06] space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <h1 className="text-[13.5px] font-semibold tracking-[-0.01em] text-[#f4f4f6]">
                Hesaplar
              </h1>
              <span className="px-1.5 py-0.5 rounded-[5px] bg-white/[0.06] text-[10.5px] font-medium text-[#8e91a0] tabular-nums">
                {accounts.length}
              </span>
            </div>
            <div className="flex items-center gap-1">
              <button
                onClick={async () => {
                  setRefreshingAll(true);
                  try {
                    await onRefreshAll();
                  } finally {
                    setRefreshingAll(false);
                  }
                }}
                disabled={refreshingAll}
                title="Tüm hesapları ve skinleri yenile"
                className="w-7 h-7 rounded-[6px] hover:bg-white/[0.07] text-[#8d90a0] hover:text-white flex items-center justify-center transition-colors cursor-pointer"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${refreshingAll ? "animate-spin" : ""}`}
                />
              </button>
              <button
                onClick={onOpenAddAccount}
                title="Yeni hesap ekle"
                className="h-7 px-2.5 rounded-[6px] bg-white/[0.07] hover:bg-[#f4f4f6] text-[#e4e6ef] hover:text-[#0b0c10] text-[11.5px] font-medium flex items-center gap-1 transition-colors cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                Ekle
              </button>
            </div>
          </div>

          {accounts.length > 3 && (
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-[#656878] absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Hesap ara..."
                className="w-full h-8 pl-8 pr-3 rounded-[7px] bg-[#0e0f14] border border-white/[0.08] text-[12px] text-[#f4f4f6] placeholder:text-[#5c5f6e] focus:outline-none focus:border-white/[0.24]"
              />
            </div>
          )}
        </div>

        <div className="flex-1 overflow-y-auto p-2 space-y-1">
          {filteredAccounts.map((acc) => {
            const isSelected = selected?.account_id === acc.account_id;
            return (
              <button
                key={acc.account_id}
                onClick={() => setSelectedId(acc.account_id)}
                className={`relative w-full px-2.5 py-2.5 rounded-[8px] flex items-center gap-2.5 text-left transition-colors cursor-pointer ${
                  isSelected
                    ? "bg-white/[0.075] text-white"
                    : "hover:bg-white/[0.035] text-[#c8cad6]"
                }`}
              >
                {isSelected && (
                  <span className="absolute left-0 top-2.5 bottom-2.5 w-[2.5px] rounded-r-full bg-[#f4f4f6]" />
                )}
                <AccountAvatar account={acc} size="md" />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="text-[13px] font-medium truncate">
                      {acc.display_name}
                    </span>
                    {acc.is_active && (
                      <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-white/[0.08] text-[#d4d6e0] shrink-0">
                        Aktif
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 mt-0.5 text-[11px] text-[#6d7080] truncate">
                    <span
                      className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                        acc.session_valid ? "bg-[#22c55e]" : "bg-[#ef4444]"
                      }`}
                    />
                    <span className="truncate">
                      {acc.skin_name ||
                        (acc.session_valid ? "Oturum aktif" : "Oturum yenile")}
                    </span>
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Right Detail Inspector */}
      {selected && (
        <div className="flex-1 overflow-y-auto">
          <div className="max-w-3xl mx-auto p-4 md:p-7 space-y-5 md:space-y-6">
            {/* Profile Header */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-5 pb-6 border-b border-white/[0.07]">
              <div className="flex items-center gap-4 min-w-0">
                <AccountAvatar
                  account={selected}
                  size="xl"
                  preferFeatured={true}
                />
                <div className="min-w-0 space-y-1">
                  <div className="flex items-center gap-2.5">
                    <h2 className="text-[22px] font-semibold tracking-[-0.02em] text-[#f4f4f6] truncate">
                      {selected.display_name}
                    </h2>
                    {selected.is_active && (
                      <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-[#22c55e]/10 text-[#86efac] border border-[#22c55e]/25">
                        Aktif Hesap
                      </span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px] text-[#9b9ba8]">
                    <span className="flex items-center gap-1.5">
                      <span
                        className={`w-2 h-2 rounded-full ${
                          selected.session_valid
                            ? "bg-[#2ecc71]"
                            : "bg-[#e5484d]"
                        }`}
                      />
                      {selected.session_valid
                        ? "Device Auth geçerli"
                        : "Yeniden giriş gerekli"}
                    </span>
                    {selected.skin_name && (
                      <>
                        <span className="text-[#4a4a55]">·</span>
                        <span>{selected.skin_name}</span>
                      </>
                    )}
                    {selected.country && (
                      <>
                        <span className="text-[#4a4a55]">·</span>
                        <span>{selected.country}</span>
                      </>
                    )}
                    {selected.email_masked && (
                      <>
                        <span className="text-[#4a4a55]">·</span>
                        <span>{selected.email_masked}</span>
                      </>
                    )}
                  </div>

                  <div className="flex items-center gap-2 pt-0.5">
                    <code className="text-[11.5px] font-mono text-[#7d7d8a]">
                      {selected.account_id}
                    </code>
                    <button
                      onClick={() =>
                        copyField("acc_id", selected.account_id, "Account ID")
                      }
                      className="text-[#7d7d8a] hover:text-white transition-colors"
                      title="Account ID kopyala"
                    >
                      {copiedKey === "acc_id" ? (
                        <Check className="w-3.5 h-3.5 text-[#2ecc71]" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                    </button>
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <button
                  onClick={async () => {
                    setRefreshingOne(true);
                    try {
                      await onRefreshOne(selected.account_id);
                    } finally {
                      setRefreshingOne(false);
                    }
                  }}
                  disabled={refreshingOne}
                  title="Profil ve Fortnite skinini güncelle"
                  className="h-8.5 px-3 rounded-[7px] bg-white/[0.05] hover:bg-white/[0.1] border border-white/[0.08] text-[#d4d6e0] hover:text-white text-[12px] font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
                >
                  <RefreshCw
                    className={`w-3.5 h-3.5 ${
                      refreshingOne ? "animate-spin" : ""
                    }`}
                  />
                  Yenile
                </button>
                {!selected.is_active && (
                  <button
                    onClick={() => onSwitchAccount(selected.account_id)}
                    className="h-8.5 px-4 rounded-[7px] bg-[#f4f4f6] hover:bg-white text-[#0b0c10] text-[12.5px] font-semibold transition-colors cursor-pointer"
                  >
                    Aktif Yap
                  </button>
                )}
              </div>
            </div>

            {/* Primary Action Bar */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              <button
                onClick={async () => {
                  setLaunching(true);
                  try {
                    await onLaunchFortniteWith(selected.account_id);
                  } finally {
                    setLaunching(false);
                  }
                }}
                disabled={!fortniteInstalled || launching}
                className="h-9.5 px-3.5 rounded-[8px] bg-[#f4f4f6] hover:bg-white disabled:bg-white/[0.05] disabled:text-[#656878] text-[#0b0c10] text-[12.5px] font-semibold flex items-center justify-center gap-2 transition-colors cursor-pointer"
              >
                {launching ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Play className="w-3.5 h-3.5 fill-current" />
                )}
                <span className="truncate">
                  {fortniteInstalled ? "Fortnite Başlat" : "Kurulu Değil"}
                </span>
              </button>

              <button
                onClick={() => onQuickWebLogin(selected)}
                className="h-9.5 px-3.5 rounded-[8px] bg-[#13141b] hover:bg-[#1a1c26] border border-white/[0.08] text-[#e4e6ef] hover:text-white text-[12.5px] font-medium flex items-center justify-center gap-2 transition-colors cursor-pointer"
              >
                <Globe className="w-4 h-4 text-[#8d90a0] shrink-0" />
                <span className="truncate">Web Giriş</span>
              </button>

              <button
                onClick={() => onOpenLockerFor(selected.account_id)}
                className="h-9.5 px-3.5 rounded-[8px] bg-[#13141b] hover:bg-[#1a1c26] border border-white/[0.08] text-[#e4e6ef] hover:text-white text-[12.5px] font-medium flex items-center justify-center gap-2 transition-colors cursor-pointer"
              >
                <Shirt className="w-4 h-4 text-[#8d90a0] shrink-0" />
                <span className="truncate">Dolabı Gör</span>
              </button>

              <button
                onClick={() => onOpenFortniteFor(selected.account_id)}
                className="h-9.5 px-3.5 rounded-[8px] bg-[#13141b] hover:bg-[#1a1c26] border border-white/[0.08] text-[#e4e6ef] hover:text-white text-[12.5px] font-medium flex items-center justify-center gap-2 transition-colors cursor-pointer"
              >
                <Compass className="w-4 h-4 text-[#8d90a0] shrink-0" />
                <span className="truncate">Fortnite</span>
              </button>
            </div>

            {/* Exchange Code Section */}
            <section className="rounded-[10px] bg-[#13141b] border border-white/[0.07] p-4 space-y-3">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <h3 className="text-[13.5px] font-semibold text-[#f4f4f6]">
                    Tek Kullanımlık Exchange Kodu
                  </h3>
                  <p className="text-[12px] text-[#7d7d8a] mt-0.5">
                    5 dakika geçerlidir; tarayıcı girişi veya dış araçlar için
                    kullanılır.
                  </p>
                </div>
                <div className="flex items-center gap-2.5 shrink-0">
                  {exchange && (
                    <span
                      className={`text-[12px] font-mono tabular-nums font-medium ${
                        remaining > 30 ? "text-[#9b9ba8]" : "text-[#e5484d]"
                      }`}
                    >
                      {remaining > 0 ? formatCountdown(remaining) : "Süresi doldu"}
                    </span>
                  )}
                  <button
                    onClick={handleGenerateExchange}
                    disabled={loadingExchange}
                    className="h-8 px-3 rounded-[6px] bg-[#222229] hover:bg-[#2b2b34] text-[12.5px] font-medium text-[#e4e4ea] inline-flex items-center gap-1.5 transition-colors"
                  >
                    {loadingExchange ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <KeyRound className="w-3.5 h-3.5 text-[#9b9ba8]" />
                    )}
                    {exchange ? "Yenile" : "Kod Üret"}
                  </button>
                </div>
              </div>

              {exchange && (
                <div className="space-y-2.5">
                  <div className="flex items-center gap-2">
                    <code className="flex-1 h-9 px-3 rounded-[6px] bg-[#101014] border border-white/[0.07] font-mono text-[12.5px] text-[#f4f4f6] flex items-center truncate">
                      {exchange.code}
                    </code>
                    <button
                      onClick={() =>
                        copyField("ex", exchange.code, "Exchange kodu")
                      }
                      className="h-9 px-3 rounded-[6px] bg-[#24242b] hover:bg-[#2e2e37] text-[12.5px] font-medium text-[#f4f4f6] flex items-center gap-1.5 transition-colors"
                    >
                      {copiedKey === "ex" ? (
                        <Check className="w-3.5 h-3.5 text-[#2ecc71]" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                      Kopyala
                    </button>
                    <button
                      onClick={() => api.openExternalUrl(exchange.web_login_url)}
                      disabled={remaining <= 0}
                      className="h-9 px-3 rounded-[6px] bg-[#24242b] hover:bg-[#2e2e37] disabled:opacity-40 text-[12.5px] font-medium text-[#f4f4f6] flex items-center gap-1.5 transition-colors"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                      Aç
                    </button>
                  </div>
                  <div className="w-full h-[2px] bg-white/[0.06] rounded-full overflow-hidden">
                    <div
                      className="h-full bg-[#0078f2] transition-all duration-1000"
                      style={{
                        width: `${Math.min(100, (remaining / 300) * 100)}%`,
                      }}
                    />
                  </div>
                </div>
              )}
            </section>

            {/* Fortnite CMD Launch Command */}
            <section className="rounded-[10px] bg-[#13141b] border border-white/[0.07] p-4 space-y-3">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <h3 className="text-[13.5px] font-semibold text-[#f4f4f6]">
                    CMD Başlatma Komutu
                  </h3>
                  <p className="text-[12px] text-[#7d7d8a] mt-0.5">
                    Bu hesap için taze launcher exchange koduyla komut satırı
                    çıktısı üretir.
                  </p>
                </div>
                <button
                  onClick={handleGenerateCmd}
                  disabled={loadingCmd}
                  className="h-8 px-3 rounded-[6px] bg-[#222229] hover:bg-[#2b2b34] text-[12.5px] font-medium text-[#e4e4ea] flex items-center gap-1.5 shrink-0 transition-colors"
                >
                  {loadingCmd ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Terminal className="w-3.5 h-3.5 text-[#9b9ba8]" />
                  )}
                  Komut Üret
                </button>
              </div>

              {cmdPreview && (
                <div className="space-y-2">
                  <pre className="p-3 rounded-[6px] bg-[#101014] border border-white/[0.07] text-[11.5px] font-mono text-[#c8c8d2] whitespace-pre-wrap break-all">
                    {cmdPreview.cmd_command}
                  </pre>
                  <div className="flex justify-end">
                    <button
                      onClick={() =>
                        copyField("cmd", cmdPreview.cmd_command, "CMD komutu")
                      }
                      className="h-8 px-3 rounded-[6px] bg-[#24242b] hover:bg-[#2e2e37] text-[12px] font-medium text-[#f4f4f6] flex items-center gap-1.5 transition-colors"
                    >
                      {copiedKey === "cmd" ? (
                        <Check className="w-3.5 h-3.5 text-[#2ecc71]" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                      Kopyala
                    </button>
                  </div>
                </div>
              )}
            </section>

            {/* Collapsible Device Auth & Developer Tokens */}
            <section className="rounded-[10px] bg-[#13141b] border border-white/[0.07] overflow-hidden">
              <button
                onClick={handleToggleTokens}
                className="w-full px-4 py-3.5 flex items-center justify-between text-left hover:bg-white/[0.02] transition-colors"
              >
                <div className="flex items-center gap-2">
                  {tokensOpen ? (
                    <ChevronDown className="w-4 h-4 text-[#7d7d8a]" />
                  ) : (
                    <ChevronRight className="w-4 h-4 text-[#7d7d8a]" />
                  )}
                  <span className="text-[13.5px] font-semibold text-[#f4f4f6]">
                    Device Auth ve Erişim Tokenları
                  </span>
                </div>
                <span className="text-[11.5px] text-[#7d7d8a]">
                  Yedekleme / Geliştirici
                </span>
              </button>

              {tokensOpen && (
                <div className="px-4 pb-4 pt-1 border-t border-white/[0.06] space-y-3">
                  <div className="flex items-center justify-between pt-2">
                    <span className="text-[12px] text-[#7d7d8a]">
                      Bu bilgileri üçüncü kişilerle paylaşmayın.
                    </span>
                    <button
                      onClick={() => setShowSecrets((v) => !v)}
                      className="h-7 px-2.5 rounded-[5px] bg-[#222229] hover:bg-[#2b2b34] text-[12px] text-[#d4d4dc] flex items-center gap-1.5"
                    >
                      {showSecrets ? (
                        <EyeOff className="w-3.5 h-3.5" />
                      ) : (
                        <Eye className="w-3.5 h-3.5" />
                      )}
                      {showSecrets ? "Gizle" : "Göster"}
                    </button>
                  </div>

                  {loadingTokens ? (
                    <div className="py-4 flex items-center gap-2 text-[12.5px] text-[#9b9ba8]">
                      <Loader2 className="w-4 h-4 animate-spin" />
                      Tokenlar yenileniyor...
                    </div>
                  ) : tokens ? (
                    <div className="space-y-2.5">
                      {(
                        [
                          {
                            key: "dev",
                            label: "Device ID",
                            val: tokens.device_id,
                          },
                          {
                            key: "sec",
                            label: "Device Secret",
                            val: tokens.secret,
                          },
                          {
                            key: "eg1",
                            label: "eg1 Access Token",
                            val: tokens.eg1_access_token,
                          },
                          {
                            key: "lnc",
                            label: "Launcher Access Token",
                            val: tokens.launcher_access_token,
                          },
                        ] as const
                      ).map((row) => (
                        <div key={row.key} className="space-y-1">
                          <div className="text-[11.5px] text-[#9b9ba8]">
                            {row.label}
                          </div>
                          <div className="flex items-center gap-2">
                            <code className="flex-1 h-8 px-2.5 rounded-[5px] bg-[#101014] border border-white/[0.07] font-mono text-[11.5px] text-[#d4d4dc] flex items-center truncate">
                              {showSecrets ? row.val : "•".repeat(36)}
                            </code>
                            <button
                              onClick={() =>
                                copyField(row.key, row.val, row.label)
                              }
                              className="h-8 px-2.5 rounded-[5px] bg-[#222229] hover:bg-[#2b2b34] text-[#d4d4dc] flex items-center"
                            >
                              {copiedKey === row.key ? (
                                <Check className="w-3.5 h-3.5 text-[#2ecc71]" />
                              ) : (
                                <Copy className="w-3.5 h-3.5" />
                              )}
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              )}
            </section>

            {/* Danger Zone */}
            <div className="pt-2 flex items-center justify-between border-t border-white/[0.07]">
              <div className="text-[12px] text-[#7d7d8a]">
                Hesabı bu cihazdan kaldır ve isteğe bağlı olarak Epic oturumunu
                iptal et.
              </div>
              <button
                onClick={() => {
                  setRevokeOnEpic(true);
                  setConfirmRemove(selected);
                }}
                className="h-8 px-3 rounded-[6px] hover:bg-[#e5484d]/15 text-[#e5484d] text-[12.5px] font-medium flex items-center gap-1.5 transition-colors"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Hesabı Kaldır
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Confirm Remove Dialog */}
      {confirmRemove && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-md rounded-[12px] bg-[#13141b] border border-white/[0.11] p-5 space-y-4 shadow-2xl">
            <h3 className="text-[16px] font-semibold text-[#f4f4f6]">
              {confirmRemove.display_name} hesabını kaldır
            </h3>
            <p className="text-[13px] text-[#9b9ba8] leading-relaxed">
              Hesap bilgileri bu bilgisayardan kalıcı olarak silinecektir.
            </p>
            <label className="flex items-start gap-2.5 p-3 rounded-[7px] bg-[#131317] border border-white/[0.07] cursor-pointer">
              <input
                type="checkbox"
                checked={revokeOnEpic}
                onChange={(e) => setRevokeOnEpic(e.target.checked)}
                className="mt-0.5 accent-[#0078f2]"
              />
              <span className="text-[12.5px] text-[#c8c8d2]">
                Epic Games sunucusundaki Device Auth kaydını da iptal et
              </span>
            </label>
            <div className="flex justify-end gap-2 pt-1">
              <button
                onClick={() => setConfirmRemove(null)}
                className="h-9 px-4 rounded-[6px] bg-[#24242b] hover:bg-[#2e2e37] text-[13px] font-medium text-[#e4e4ea]"
              >
                İptal
              </button>
              <button
                onClick={async () => {
                  const id = confirmRemove.account_id;
                  setConfirmRemove(null);
                  await onRemoveAccount(id, revokeOnEpic);
                }}
                className="h-9 px-4 rounded-[6px] bg-[#d9383a] hover:bg-[#e5484d] text-white text-[13px] font-semibold"
              >
                Kaldır
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
