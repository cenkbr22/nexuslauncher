import { useEffect, useState } from "react";
import {
  X,
  Globe,
  Copy,
  Check,
  RefreshCw,
  Terminal,
  Eye,
  EyeOff,
  Loader2,
} from "lucide-react";
import { api } from "../api";
import { AccountAvatar } from "./AccountAvatar";
import type {
  AccountSummary,
  AccountTokensBundle,
  ExchangeCodeInfo,
  LaunchCommandPreview,
} from "../types";
import { errorMessage, formatCountdown } from "../utils";

interface AccountToolsModalProps {
  account: AccountSummary | null;
  onClose: () => void;
  onNotify: (
    type: "success" | "error" | "info",
    title: string,
    desc?: string
  ) => void;
}

export function AccountToolsModal({
  account,
  onClose,
  onNotify,
}: AccountToolsModalProps) {
  const [exchange, setExchange] = useState<ExchangeCodeInfo | null>(null);
  const [remaining, setRemaining] = useState(0);
  const [loadingExchange, setLoadingExchange] = useState(false);

  const [cmdPreview, setCmdPreview] = useState<LaunchCommandPreview | null>(
    null
  );
  const [loadingCmd, setLoadingCmd] = useState(false);

  const [tokens, setTokens] = useState<AccountTokensBundle | null>(null);
  const [loadingTokens, setLoadingTokens] = useState(false);
  const [showSecrets, setShowSecrets] = useState(false);
  const [copiedField, setCopiedField] = useState<string | null>(null);

  const fetchExchange = async (accId: string) => {
    setLoadingExchange(true);
    try {
      const info = await api.getExchangeCode(accId);
      setExchange(info);
      setRemaining(info.expires_in_seconds);
    } catch (err) {
      onNotify("error", "Exchange kodu alınamadı", errorMessage(err));
    } finally {
      setLoadingExchange(false);
    }
  };

  useEffect(() => {
    if (account) {
      setExchange(null);
      setCmdPreview(null);
      setTokens(null);
      setShowSecrets(false);
      fetchExchange(account.account_id);
    }
  }, [account]);

  useEffect(() => {
    if (!exchange || remaining <= 0) return;
    const t = window.setInterval(() => {
      setRemaining((s) => Math.max(0, s - 1));
    }, 1000);
    return () => window.clearInterval(t);
  }, [exchange, remaining > 0]);

  if (!account) return null;

  const copyText = async (key: string, text: string, label: string) => {
    await navigator.clipboard.writeText(text);
    setCopiedField(key);
    onNotify("success", `${label} kopyalandı`);
    setTimeout(() => setCopiedField(null), 1600);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
      <div className="w-full max-w-xl max-h-[86vh] flex flex-col rounded-[10px] bg-[#18181d] border border-white/[0.11] shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-white/[0.07]">
          <div className="flex items-center gap-3 min-w-0">
            <AccountAvatar account={account} size="md" />
            <div className="min-w-0">
              <h2 className="text-[15px] font-semibold text-[#f4f4f6] truncate">
                {account.display_name}
              </h2>
              <p className="text-[11.5px] font-mono text-[#7d7d8a] truncate">
                {account.account_id}
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="w-7 h-7 rounded-[6px] flex items-center justify-center text-[#9b9ba8] hover:text-white hover:bg-white/[0.07]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 overflow-y-auto space-y-4">
          {/* Exchange Code */}
          <div className="p-4 rounded-[8px] bg-[#131317] border border-white/[0.07] space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-[13px] font-semibold text-[#f4f4f6]">
                Exchange Kodu
              </span>
              <div className="flex items-center gap-2">
                {exchange && (
                  <span
                    className={`text-[12px] font-mono tabular-nums ${
                      remaining > 30 ? "text-[#9b9ba8]" : "text-[#e5484d]"
                    }`}
                  >
                    {remaining > 0 ? formatCountdown(remaining) : "Süresi doldu"}
                  </span>
                )}
                <button
                  onClick={() => fetchExchange(account.account_id)}
                  disabled={loadingExchange}
                  className="w-7 h-7 rounded-[5px] bg-[#222229] hover:bg-[#2b2b34] text-[#c8c8d2] flex items-center justify-center"
                >
                  <RefreshCw
                    className={`w-3.5 h-3.5 ${
                      loadingExchange ? "animate-spin" : ""
                    }`}
                  />
                </button>
              </div>
            </div>

            {loadingExchange && !exchange ? (
              <div className="py-3 flex items-center gap-2 text-[12.5px] text-[#9b9ba8]">
                <Loader2 className="w-4 h-4 animate-spin text-[#0078f2]" />
                Üretiliyor...
              </div>
            ) : exchange ? (
              <>
                <div className="flex items-center gap-2">
                  <code className="flex-1 h-9 px-3 rounded-[6px] bg-[#101014] border border-white/[0.07] font-mono text-[12.5px] text-[#f4f4f6] flex items-center truncate">
                    {exchange.code}
                  </code>
                  <button
                    onClick={() =>
                      copyText("ex", exchange.code, "Exchange kodu")
                    }
                    className="h-9 px-3 rounded-[6px] bg-[#24242b] hover:bg-[#2e2e37] text-[12.5px] font-medium text-[#f4f4f6] flex items-center gap-1.5"
                  >
                    {copiedField === "ex" ? (
                      <Check className="w-3.5 h-3.5 text-[#2ecc71]" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                    Kopyala
                  </button>
                </div>
                <div className="flex items-center justify-between pt-1">
                  <span className="text-[11.5px] text-[#7d7d8a]">
                    Bu kodu başkalarıyla paylaşmayın.
                  </span>
                  <button
                    onClick={() => api.openExternalUrl(exchange.web_login_url)}
                    disabled={remaining <= 0}
                    className="h-8 px-3.5 rounded-[6px] bg-[#0078f2] hover:bg-[#1a88ff] disabled:opacity-40 text-white text-[12.5px] font-semibold flex items-center gap-1.5"
                  >
                    <Globe className="w-3.5 h-3.5" />
                    epicgames.com&apos;da Aç
                  </button>
                </div>
              </>
            ) : null}
          </div>

          {/* CMD Launch */}
          <div className="p-4 rounded-[8px] bg-[#131317] border border-white/[0.07] space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-[13px] font-semibold text-[#f4f4f6]">
                Fortnite CMD Komutu
              </span>
              <button
                onClick={async () => {
                  setLoadingCmd(true);
                  try {
                    const p = await api.generateLaunchCmd(
                      "Fortnite",
                      account.account_id
                    );
                    setCmdPreview(p);
                  } catch (err) {
                    onNotify("error", "Komut üretilemedi", errorMessage(err));
                  } finally {
                    setLoadingCmd(false);
                  }
                }}
                disabled={loadingCmd}
                className="h-8 px-3 rounded-[6px] bg-[#24242b] hover:bg-[#2e2e37] text-[12.5px] font-medium text-[#e4e4ea] flex items-center gap-1.5"
              >
                {loadingCmd ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Terminal className="w-3.5 h-3.5 text-[#9b9ba8]" />
                )}
                Üret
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
                      copyText("cmd", cmdPreview.cmd_command, "CMD komutu")
                    }
                    className="h-8 px-3 rounded-[6px] bg-[#24242b] hover:bg-[#2e2e37] text-[12px] font-medium text-[#f4f4f6] flex items-center gap-1.5"
                  >
                    {copiedField === "cmd" ? (
                      <Check className="w-3.5 h-3.5 text-[#2ecc71]" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                    Kopyala
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Device Auth & Tokens */}
          <div className="p-4 rounded-[8px] bg-[#131317] border border-white/[0.07] space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-[13px] font-semibold text-[#f4f4f6]">
                Device Auth ve Tokenlar
              </span>
              <div className="flex items-center gap-1.5">
                {tokens && (
                  <button
                    onClick={() => setShowSecrets((v) => !v)}
                    className="h-8 px-2.5 rounded-[6px] bg-[#24242b] hover:bg-[#2e2e37] text-[12px] text-[#d4d4dc] flex items-center gap-1"
                  >
                    {showSecrets ? (
                      <EyeOff className="w-3.5 h-3.5" />
                    ) : (
                      <Eye className="w-3.5 h-3.5" />
                    )}
                    {showSecrets ? "Gizle" : "Göster"}
                  </button>
                )}
                <button
                  onClick={async () => {
                    setLoadingTokens(true);
                    try {
                      setTokens(await api.getAccountTokens(account.account_id));
                    } catch (err) {
                      onNotify("error", "Alınamadı", errorMessage(err));
                    } finally {
                      setLoadingTokens(false);
                    }
                  }}
                  disabled={loadingTokens}
                  className="h-8 px-3 rounded-[6px] bg-[#24242b] hover:bg-[#2e2e37] text-[12.5px] font-medium text-[#e4e4ea] flex items-center gap-1.5"
                >
                  {loadingTokens && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  {tokens ? "Yenile" : "Getir"}
                </button>
              </div>
            </div>

            {tokens && (
              <div className="space-y-2">
                {(
                  [
                    { key: "dev", label: "Device ID", val: tokens.device_id },
                    { key: "sec", label: "Secret", val: tokens.secret },
                    {
                      key: "eg1",
                      label: "eg1 Token",
                      val: tokens.eg1_access_token,
                    },
                    {
                      key: "lnc",
                      label: "Launcher Token",
                      val: tokens.launcher_access_token,
                    },
                  ] as const
                ).map((item) => (
                  <div key={item.key} className="space-y-1">
                    <div className="text-[11px] text-[#8e8e9c]">
                      {item.label}
                    </div>
                    <div className="flex items-center gap-2">
                      <code className="flex-1 h-8 px-2.5 rounded-[5px] bg-[#101014] border border-white/[0.07] font-mono text-[11.5px] text-[#d4d4dc] flex items-center truncate">
                        {showSecrets ? item.val : "•".repeat(32)}
                      </code>
                      <button
                        onClick={() => copyText(item.key, item.val, item.label)}
                        className="h-8 px-2.5 rounded-[5px] bg-[#24242b] hover:bg-[#2e2e37] text-[#d4d4dc]"
                      >
                        {copiedField === item.key ? (
                          <Check className="w-3.5 h-3.5 text-[#2ecc71]" />
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
