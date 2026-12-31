import { useEffect, useRef, useState } from "react";
import {
  X,
  ExternalLink,
  Copy,
  Check,
  Loader2,
  AlertCircle,
} from "lucide-react";
import { api } from "../api";
import type { AccountSummary, DeviceCodeSession } from "../types";
import { errorMessage } from "../utils";

interface AddAccountModalProps {
  open: boolean;
  onClose: () => void;
  onAccountAdded: (account: AccountSummary) => void;
}

type AuthTab = "browser" | "exchange" | "device_auth";

export function AddAccountModal({
  open,
  onClose,
  onAccountAdded,
}: AddAccountModalProps) {
  const [tab, setTab] = useState<AuthTab>("browser");
  const [session, setSession] = useState<DeviceCodeSession | null>(null);
  const [loading, setLoading] = useState(false);
  const [polling, setPolling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);

  const [exchangeCode, setExchangeCode] = useState("");
  const [daAccountId, setDaAccountId] = useState("");
  const [daDeviceId, setDaDeviceId] = useState("");
  const [daSecret, setDaSecret] = useState("");

  const pollTimerRef = useRef<number | null>(null);

  const stopPolling = () => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    setPolling(false);
  };

  useEffect(() => {
    if (!open) {
      stopPolling();
      setSession(null);
      setError(null);
      setExchangeCode("");
      setDaAccountId("");
      setDaDeviceId("");
      setDaSecret("");
    }
    return () => stopPolling();
  }, [open]);

  if (!open) return null;

  const startBrowserFlow = async () => {
    stopPolling();
    setError(null);
    setLoading(true);
    try {
      const devSession = await api.startBrowserAuth();
      setSession(devSession);
      setLoading(false);
      setPolling(true);

      try {
        await api.openExternalUrl(devSession.verification_uri_complete);
      } catch {
        // User can still copy or reopen link
      }

      const intervalMs = Math.max(3000, (devSession.interval || 5) * 1000);
      pollTimerRef.current = window.setInterval(async () => {
        try {
          const res = await api.pollBrowserAuth(devSession.device_code);
          if (res.status === "completed" && res.account) {
            stopPolling();
            onAccountAdded(res.account);
            onClose();
          } else if (res.status === "expired") {
            stopPolling();
            setError("Yetkilendirme bağlantısının süresi doldu.");
          }
        } catch (err) {
          stopPolling();
          setError(errorMessage(err));
        }
      }, intervalMs);
    } catch (err) {
      setLoading(false);
      setError(errorMessage(err));
    }
  };

  const handleExchangeSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const account = await api.loginWithExchangeCode(exchangeCode.trim());
      onAccountAdded(account);
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  const handleDeviceAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const account = await api.loginWithDeviceAuth(
        daAccountId.trim(),
        daDeviceId.trim(),
        daSecret.trim()
      );
      onAccountAdded(account);
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  const copyLink = async () => {
    if (!session) return;
    await navigator.clipboard.writeText(session.verification_uri_complete);
    setCopiedUrl(true);
    setTimeout(() => setCopiedUrl(false), 1800);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
      <div className="w-full max-w-[460px] rounded-[10px] bg-[#18181d] border border-white/[0.11] shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-white/[0.07]">
          <h2 className="text-[15.5px] font-semibold text-[#f4f4f6]">
            Epic Games Hesabı Ekle
          </h2>
          <button
            onClick={() => {
              stopPolling();
              onClose();
            }}
            className="w-7 h-7 rounded-[6px] flex items-center justify-center text-[#9b9ba8] hover:text-white hover:bg-white/[0.07] transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Segmented Tabs */}
        <div className="px-5 pt-4">
          <div className="grid grid-cols-3 p-0.5 rounded-[7px] bg-[#101014] border border-white/[0.07]">
            {(
              [
                { id: "browser", label: "Tarayıcı" },
                { id: "exchange", label: "Exchange Kodu" },
                { id: "device_auth", label: "Device Auth" },
              ] as const
            ).map((t) => (
              <button
                key={t.id}
                onClick={() => {
                  stopPolling();
                  setError(null);
                  setTab(t.id);
                }}
                className={`h-8 rounded-[5px] text-[12.5px] font-medium transition-colors ${
                  tab === t.id
                    ? "bg-[#26262f] text-[#f4f4f6]"
                    : "text-[#8e8e9c] hover:text-[#e4e4ea]"
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>

        {/* Body */}
        <div className="p-5 space-y-4">
          {error && (
            <div className="p-3 rounded-[6px] bg-[#e5484d]/10 border border-[#e5484d]/25 text-[#f59c9f] text-[12.5px] flex items-start gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-[#e5484d]" />
              <span className="break-words">{error}</span>
            </div>
          )}

          {tab === "browser" && (
            <div className="space-y-4">
              {!session ? (
                <div className="space-y-4 pt-1">
                  <p className="text-[13px] text-[#9b9ba8] leading-relaxed">
                    Tarayıcıda resmi Epic Games onay sayfası açılır. Onay
                    verdikten sonra cihaz için kalıcı Device Auth otomatik
                    oluşturulur ve hesabınız bağlanır.
                  </p>
                  <button
                    onClick={startBrowserFlow}
                    disabled={loading}
                    className="w-full h-10 rounded-[6px] bg-[#0078f2] hover:bg-[#1a88ff] disabled:opacity-50 text-white text-[13.5px] font-semibold flex items-center justify-center gap-2 transition-colors"
                  >
                    {loading ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <ExternalLink className="w-4 h-4" />
                    )}
                    Tarayıcıda Yetkilendir
                  </button>
                </div>
              ) : (
                <div className="space-y-4">
                  <div className="p-3.5 rounded-[7px] bg-[#121216] border border-white/[0.07] flex items-center gap-3">
                    <Loader2 className="w-4 h-4 text-[#0078f2] animate-spin shrink-0" />
                    <div className="text-[12.5px] text-[#d4d4dc]">
                      {polling
                        ? "Tarayıcı onayı bekleniyor..."
                        : "Bağlantı hazır"}
                    </div>
                  </div>

                  <div className="p-3.5 rounded-[7px] bg-[#101014] border border-white/[0.07] space-y-3">
                    <div className="flex items-center justify-between text-[12.5px]">
                      <span className="text-[#9b9ba8]">Doğrulama kodu</span>
                      <span className="font-mono font-semibold tracking-widest text-[#f4f4f6]">
                        {session.user_code}
                      </span>
                    </div>
                    <div className="flex gap-2">
                      <button
                        onClick={() =>
                          api.openExternalUrl(session.verification_uri_complete)
                        }
                        className="flex-1 h-8 rounded-[6px] bg-[#0078f2] hover:bg-[#1a88ff] text-white text-[12.5px] font-semibold flex items-center justify-center gap-1.5 transition-colors"
                      >
                        <ExternalLink className="w-3.5 h-3.5" />
                        Tekrar Aç
                      </button>
                      <button
                        onClick={copyLink}
                        className="h-8 px-3 rounded-[6px] bg-[#24242b] hover:bg-[#2e2e37] text-[#e4e4ea] text-[12.5px] font-medium flex items-center gap-1.5 transition-colors"
                      >
                        {copiedUrl ? (
                          <Check className="w-3.5 h-3.5 text-[#2ecc71]" />
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                        {copiedUrl ? "Kopyalandı" : "Kopyala"}
                      </button>
                    </div>
                  </div>

                  <div className="flex justify-end">
                    <button
                      onClick={() => {
                        stopPolling();
                        setSession(null);
                      }}
                      className="text-[12px] text-[#8e8e9c] hover:text-white transition-colors"
                    >
                      Sıfırla
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {tab === "exchange" && (
            <form onSubmit={handleExchangeSubmit} className="space-y-4">
              <div className="space-y-1.5">
                <label className="text-[12.5px] font-medium text-[#d4d4dc]">
                  32 Haneli Exchange Kodu
                </label>
                <input
                  type="text"
                  value={exchangeCode}
                  onChange={(e) => setExchangeCode(e.target.value)}
                  placeholder="Exchange kodunu yapıştırın"
                  required
                  className="w-full h-9 px-3 rounded-[6px] bg-[#101014] border border-white/[0.09] text-[13px] font-mono text-[#f4f4f6] placeholder:text-[#555562] focus:outline-none focus:border-[#0078f2]"
                />
              </div>
              <button
                type="submit"
                disabled={loading || exchangeCode.trim().length < 16}
                className="w-full h-9 rounded-[6px] bg-[#0078f2] hover:bg-[#1a88ff] disabled:opacity-40 text-white text-[13px] font-semibold flex items-center justify-center gap-2 transition-colors"
              >
                {loading && <Loader2 className="w-4 h-4 animate-spin" />}
                Giriş Yap
              </button>
            </form>
          )}

          {tab === "device_auth" && (
            <form onSubmit={handleDeviceAuthSubmit} className="space-y-3">
              <div className="space-y-1">
                <label className="text-[12px] font-medium text-[#c8c8d2]">
                  Account ID
                </label>
                <input
                  type="text"
                  value={daAccountId}
                  onChange={(e) => setDaAccountId(e.target.value)}
                  required
                  className="w-full h-9 px-3 rounded-[6px] bg-[#101014] border border-white/[0.09] text-[12.5px] font-mono text-[#f4f4f6] focus:outline-none focus:border-[#0078f2]"
                />
              </div>
              <div className="space-y-1">
                <label className="text-[12px] font-medium text-[#c8c8d2]">
                  Device ID
                </label>
                <input
                  type="text"
                  value={daDeviceId}
                  onChange={(e) => setDaDeviceId(e.target.value)}
                  required
                  className="w-full h-9 px-3 rounded-[6px] bg-[#101014] border border-white/[0.09] text-[12.5px] font-mono text-[#f4f4f6] focus:outline-none focus:border-[#0078f2]"
                />
              </div>
              <div className="space-y-1">
                <label className="text-[12px] font-medium text-[#c8c8d2]">
                  Secret
                </label>
                <input
                  type="password"
                  value={daSecret}
                  onChange={(e) => setDaSecret(e.target.value)}
                  required
                  className="w-full h-9 px-3 rounded-[6px] bg-[#101014] border border-white/[0.09] text-[12.5px] font-mono text-[#f4f4f6] focus:outline-none focus:border-[#0078f2]"
                />
              </div>
              <button
                type="submit"
                disabled={loading}
                className="w-full h-9 mt-1 rounded-[6px] bg-[#0078f2] hover:bg-[#1a88ff] disabled:opacity-50 text-white text-[13px] font-semibold flex items-center justify-center gap-2 transition-colors"
              >
                {loading && <Loader2 className="w-4 h-4 animate-spin" />}
                İçe Aktar
              </button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
