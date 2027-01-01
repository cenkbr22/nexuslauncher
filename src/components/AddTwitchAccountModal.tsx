import { useEffect, useRef, useState } from "react";
import {
  X,
  ExternalLink,
  Copy,
  Check,
  Loader2,
  AlertCircle,
  KeyRound,
  Tv,
} from "lucide-react";
import { api } from "../api";
import type { TwitchAccountSummary, TwitchDeviceCodeSession } from "../types";
import { errorMessage } from "../utils";

interface AddTwitchAccountModalProps {
  open: boolean;
  onClose: () => void;
  onAccountAdded: (account: TwitchAccountSummary) => void;
}

type AuthTab = "browser" | "token";

export function AddTwitchAccountModal({
  open,
  onClose,
  onAccountAdded,
}: AddTwitchAccountModalProps) {
  const [tab, setTab] = useState<AuthTab>("browser");
  const [session, setSession] = useState<TwitchDeviceCodeSession | null>(null);
  const [loading, setLoading] = useState(false);
  const [polling, setPolling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [rawToken, setRawToken] = useState("");

  const pollTimerRef = useRef<number | null>(null);
  const pollInFlightRef = useRef(false);

  const stopPolling = () => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    pollInFlightRef.current = false;
    setPolling(false);
  };

  useEffect(() => {
    if (!open) {
      stopPolling();
      setSession(null);
      setError(null);
      setRawToken("");
      setLoading(false);
    }
    return () => stopPolling();
  }, [open]);

  if (!open) return null;

  const scheduleNextPoll = (deviceCode: string, delayMs: number) => {
    pollTimerRef.current = window.setTimeout(async () => {
      if (pollInFlightRef.current) return;
      pollInFlightRef.current = true;
      try {
        const res = await api.pollTwitchAuth(deviceCode);
        pollInFlightRef.current = false;
        if (res.status === "completed" && res.account) {
          stopPolling();
          onAccountAdded(res.account);
          onClose();
        } else if (res.status === "expired") {
          stopPolling();
          setError(
            res.message ||
              "Twitch yetkilendirme kodunun süresi doldu. Tekrar deneyin."
          );
        } else if (res.status === "denied") {
          stopPolling();
          setError(res.message || "Twitch girişi iptal edildi.");
        } else if (res.status === "slow_down") {
          scheduleNextPoll(deviceCode, Math.min(delayMs + 3000, 12000));
        } else {
          scheduleNextPoll(deviceCode, delayMs);
        }
      } catch (err) {
        pollInFlightRef.current = false;
        stopPolling();
        setError(errorMessage(err));
      }
    }, delayMs);
  };

  const startBrowserFlow = async () => {
    stopPolling();
    setError(null);
    setLoading(true);
    try {
      const devSession = await api.startTwitchAuth();
      setSession(devSession);
      setLoading(false);
      setPolling(true);

      try {
        await api.openExternalUrl(devSession.verification_uri);
      } catch {
        // User can copy or click Reopen
      }

      const intervalMs = Math.max(5000, (devSession.interval || 5) * 1000);
      scheduleNextPoll(devSession.device_code, intervalMs);
    } catch (err) {
      setLoading(false);
      setError(errorMessage(err));
    }
  };

  const handleTokenSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const account = await api.loginTwitchWithToken(rawToken.trim());
      onAccountAdded(account);
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  const copyTextSafe = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand("copy");
      } catch {
        // ignore
      }
      document.body.removeChild(ta);
    }
  };

  const copyCode = async () => {
    if (!session) return;
    await copyTextSafe(session.user_code);
    setCopiedCode(true);
    window.setTimeout(() => setCopiedCode(false), 1800);
  };

  const copyLink = async () => {
    if (!session) return;
    await copyTextSafe(session.verification_uri);
    setCopiedUrl(true);
    window.setTimeout(() => setCopiedUrl(false), 1800);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
      <div className="w-full max-w-[440px] max-h-[90dvh] overflow-y-auto rounded-[12px] bg-[#14151d] border border-white/[0.1] shadow-[0_24px_64px_rgba(0,0,0,0.8)]">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-white/[0.07]">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-[8px] bg-white/[0.06] border border-white/[0.09] flex items-center justify-center text-[#f4f4f6]">
              <Tv className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-[14.5px] font-semibold text-[#f4f4f6] leading-tight">
                Twitch Hesabı Bağla
              </h2>
              <p className="text-[11.5px] text-[#7d8090]">
                Cihazda şifreli olarak yerel kaydedilir
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              stopPolling();
              onClose();
            }}
            className="w-7 h-7 rounded-[6px] flex items-center justify-center text-[#7d8090] hover:text-white hover:bg-white/[0.07] transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Segmented Tabs */}
        <div className="px-5 pt-4">
          <div className="grid grid-cols-2 p-0.5 rounded-[8px] bg-[#0e0f15] border border-white/[0.07]">
            {(
              [
                { id: "browser", label: "Tarayıcı (Önerilen)" },
                { id: "token", label: "OAuth Token" },
              ] as const
            ).map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => {
                  stopPolling();
                  setError(null);
                  setTab(t.id);
                }}
                className={`h-8 rounded-[6px] text-[12px] font-medium transition-colors cursor-pointer ${
                  tab === t.id
                    ? "bg-white/[0.11] text-[#f4f4f6]"
                    : "text-[#7d8090] hover:text-[#d4d6e0]"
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
            <div className="p-3 rounded-[8px] bg-[#ef4444]/10 border border-[#ef4444]/25 text-[#fca5a5] text-[12px] flex items-start gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-[#ef4444]" />
              <span className="break-words">{error}</span>
            </div>
          )}

          {tab === "browser" && (
            <div className="space-y-4">
              {!session ? (
                <div className="space-y-4 pt-1">
                  <p className="text-[13px] text-[#9a9ca8] leading-relaxed">
                    Tarayıcınızda resmi Twitch cihaz etkinleştirme sayfası
                    açılır.{" "}
                    <span className="text-[#f4f4f6] font-medium">
                      Etkinleştir / Authorize
                    </span>{" "}
                    onayı verdiğinizde hesabınız otomatik bağlanır.
                  </p>
                  <button
                    type="button"
                    onClick={startBrowserFlow}
                    disabled={loading}
                    className="w-full h-9.5 rounded-[8px] bg-[#f4f4f6] hover:bg-white disabled:opacity-45 text-[#0b0c10] text-[13px] font-semibold flex items-center justify-center gap-2 transition-colors cursor-pointer"
                  >
                    {loading ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <ExternalLink className="w-4 h-4" />
                    )}
                    Twitch&apos;te Onayla
                  </button>
                </div>
              ) : (
                <div className="space-y-4">
                  <div className="p-3 rounded-[8px] bg-white/[0.04] border border-white/[0.08] flex items-center gap-2.5">
                    <Loader2 className="w-4 h-4 text-[#d4d6e0] animate-spin shrink-0" />
                    <div className="text-[12px] text-[#d4d6e0]">
                      {polling
                        ? "Tarayıcı onayı bekleniyor..."
                        : "Bağlantı hazır"}
                    </div>
                  </div>

                  <div className="p-3.5 rounded-[8px] bg-[#0e0f15] border border-white/[0.07] space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[12px] text-[#7d8090]">
                        Etkinleştirme Kodu
                      </span>
                      <button
                        type="button"
                        onClick={copyCode}
                        className="inline-flex items-center gap-2 px-3 py-1 rounded-[6px] bg-white/[0.06] hover:bg-white/[0.11] border border-white/[0.09] transition-colors cursor-pointer"
                      >
                        <span className="font-mono text-[14.5px] font-bold tracking-[0.16em] text-[#f4f4f6]">
                          {session.user_code}
                        </span>
                        {copiedCode ? (
                          <Check className="w-3.5 h-3.5 text-[#22c55e]" />
                        ) : (
                          <Copy className="w-3.5 h-3.5 text-[#8e91a0]" />
                        )}
                      </button>
                    </div>

                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          api.openExternalUrl(session.verification_uri)
                        }
                        className="flex-1 h-8.5 rounded-[7px] bg-[#f4f4f6] hover:bg-white text-[#0b0c10] text-[12px] font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                      >
                        <ExternalLink className="w-3.5 h-3.5" />
                        Sayfayı Tekrar Aç
                      </button>
                      <button
                        type="button"
                        onClick={copyLink}
                        className="h-8.5 px-3 rounded-[7px] bg-white/[0.06] hover:bg-white/[0.11] border border-white/[0.08] text-[#e4e4ec] text-[12px] font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
                      >
                        {copiedUrl ? (
                          <Check className="w-3.5 h-3.5 text-[#22c55e]" />
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                        {copiedUrl ? "Kopyalandı" : "Link"}
                      </button>
                    </div>
                  </div>

                  <div className="flex justify-end">
                    <button
                      type="button"
                      onClick={() => {
                        stopPolling();
                        setSession(null);
                      }}
                      className="text-[12px] text-[#7d8090] hover:text-white transition-colors cursor-pointer"
                    >
                      Sıfırla
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {tab === "token" && (
            <form onSubmit={handleTokenSubmit} className="space-y-4">
              <div className="space-y-1.5">
                <label className="text-[12px] font-medium text-[#d4d6e0] flex items-center gap-1.5">
                  <KeyRound className="w-3.5 h-3.5 text-[#8e91a0]" />
                  Twitch OAuth Token
                </label>
                <input
                  type="password"
                  value={rawToken}
                  onChange={(e) => setRawToken(e.target.value)}
                  placeholder="OAuth access token yapıştırın..."
                  required
                  className="w-full h-9 px-3 rounded-[7px] bg-[#0e0f15] border border-white/[0.08] text-[12.5px] font-mono text-[#f4f4f6] placeholder:text-[#555868] focus:outline-none focus:border-white/[0.22]"
                />
                <p className="text-[11.5px] text-[#787b8a]">
                  Token Twitch API üzerinden doğrulanır ve şifreli saklanır.
                </p>
              </div>
              <button
                type="submit"
                disabled={loading || rawToken.trim().length < 15}
                className="w-full h-9.5 rounded-[8px] bg-[#f4f4f6] hover:bg-white disabled:opacity-35 text-[#0b0c10] text-[13px] font-semibold flex items-center justify-center gap-2 transition-colors cursor-pointer"
              >
                {loading && <Loader2 className="w-4 h-4 animate-spin" />}
                Doğrula ve Bağla
              </button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
