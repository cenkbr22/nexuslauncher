import { useCallback, useEffect, useRef, useState } from "react";
import jsQR from "jsqr";
import {
  Camera,
  ClipboardPaste,
  Image as ImageIcon,
  KeyRound,
  Loader2,
  QrCode,
  ShieldCheck,
  X,
} from "lucide-react";
import { api } from "../api";
import type { RemotePcStateResponse } from "../types";
import { errorMessage } from "../utils";

interface RemotePcPairModalProps {
  open: boolean;
  onClose: () => void;
  onPaired: (resp: RemotePcStateResponse) => void;
}

export function RemotePcPairModal({
  open,
  onClose,
  onPaired,
}: RemotePcPairModalProps) {
  const [mode, setMode] = useState<"qr" | "code">("qr");
  const [codeInput, setCodeInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cameraActive, setCameraActive] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number | null>(null);
  const submittingRef = useRef(false);

  const stopCamera = useCallback(() => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setCameraActive(false);
  }, []);

  const submitPairingUri = useCallback(
    async (rawUri: string) => {
      const cleaned = rawUri.trim();
      if (!cleaned || submittingRef.current) return;
      submittingRef.current = true;
      setBusy(true);
      setError(null);
      stopCamera();
      try {
        const resp = await api.remotePairPc(cleaned);
        onPaired(resp);
        setCodeInput("");
        onClose();
      } catch (e) {
        setError(errorMessage(e));
      } finally {
        setBusy(false);
        submittingRef.current = false;
      }
    },
    [onClose, onPaired, stopCamera]
  );

  useEffect(() => {
    if (!open) {
      stopCamera();
      setError(null);
      setCameraError(null);
      return;
    }
    if (mode !== "qr") {
      stopCamera();
      return;
    }

    let cancelled = false;
    let lastScan = 0;

    const startCamera = async () => {
      setCameraError(null);
      if (!navigator.mediaDevices?.getUserMedia) {
        setCameraError(
          "Bu cihazda canlı kamera QR tarayıcı desteklenmiyor. Aşağıdan galeriden QR seçebilir veya kodu yapıştırabilirsin."
        );
        return;
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: "environment" },
            width: { ideal: 640 },
            height: { ideal: 640 },
          },
          audio: false,
        });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
        const video = videoRef.current;
        if (video) {
          video.srcObject = stream;
          await video.play();
          setCameraActive(true);
          const scanLoop = (ts: number) => {
            if (cancelled) return;
            if (ts - lastScan >= 180 && video.readyState >= 2) {
              lastScan = ts;
              const canvas = canvasRef.current;
              if (canvas && video.videoWidth > 0 && video.videoHeight > 0) {
                const w = Math.min(video.videoWidth, 480);
                const h = Math.round((video.videoHeight / video.videoWidth) * w);
                canvas.width = w;
                canvas.height = h;
                const ctx = canvas.getContext("2d", {
                  willReadFrequently: true,
                });
                if (ctx) {
                  ctx.drawImage(video, 0, 0, w, h);
                  const imgData = ctx.getImageData(0, 0, w, h);
                  const qr = jsQR(imgData.data, w, h, {
                    inversionAttempts: "dontInvert",
                  });
                  if (qr?.data && qr.data.startsWith("nexus-pc://")) {
                    void submitPairingUri(qr.data);
                    return;
                  }
                }
              }
            }
            rafRef.current = window.requestAnimationFrame(scanLoop);
          };
          rafRef.current = window.requestAnimationFrame(scanLoop);
        }
      } catch {
        if (!cancelled) {
          setCameraError(
            "Kamera izni alınamadı. Galeriden QR görseli seçebilir veya PC'deki eşleşme kodunu yapıştırabilirsin."
          );
        }
      }
    };

    void startCamera();
    return () => {
      cancelled = true;
      stopCamera();
    };
  }, [open, mode, stopCamera, submitPairingUri]);

  const handleImageQrUpload = async (
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setError(null);
    try {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        try {
          const maxDim = 900;
          const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
          const w = Math.max(1, Math.round(img.width * scale));
          const h = Math.max(1, Math.round(img.height * scale));
          const canvas = document.createElement("canvas");
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext("2d");
          if (!ctx) throw new Error("Görsel okunamadı.");
          ctx.drawImage(img, 0, 0, w, h);
          const data = ctx.getImageData(0, 0, w, h);
          const qr = jsQR(data.data, w, h);
          if (qr?.data) {
            void submitPairingUri(qr.data);
          } else {
            setError("Seçilen görselde geçerli bir QR kod bulunamadı.");
          }
        } catch (err) {
          setError(errorMessage(err));
        } finally {
          URL.revokeObjectURL(url);
        }
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        setError("Görsel yüklenemedi.");
      };
      img.src = url;
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const handlePasteFromClipboard = async () => {
    try {
      const txt = await navigator.clipboard.readText();
      if (txt?.trim()) {
        setCodeInput(txt.trim());
        setError(null);
      }
    } catch {
      setError("Pano okunamadı, kodu manuel yapıştırabilirsin.");
    }
  };

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-[3px] flex items-end sm:items-center justify-center p-0 sm:p-4"
      onClick={onClose}
    >
      <div
        className="w-full sm:max-w-[420px] max-h-[90dvh] overflow-y-auto rounded-t-[20px] sm:rounded-[16px] bg-[#13151e] border-t sm:border border-white/[0.12] p-4 space-y-3.5 shadow-2xl"
        style={{ paddingBottom: "calc(18px + env(safe-area-inset-bottom))" }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2 pb-2 border-b border-white/[0.08]">
          <div className="flex items-center gap-2">
            <QrCode className="w-4.5 h-4.5 text-[#38bdf8]" />
            <span className="text-[15px] font-bold text-white">
              PC ile Eşleştir
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Kapat"
            className="w-8 h-8 rounded-full bg-white/[0.07] active:bg-white/[0.14] flex items-center justify-center text-[#b8bdd0]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <p className="text-[12px] text-[#98a0b8] leading-relaxed">
          PC&apos;de <strong>Ayarlar → Mobil Bağlantı</strong> ekranını açıp QR
          kodu okut veya eşleşme kodunu yapıştır. Bağlantı uçtan uca şifrelidir;
          aynı Wi-Fi&apos;da LAN, dışarıdayken otomatik internet rölesi kullanır.
        </p>

        {/* Mode Switcher */}
        <div className="grid grid-cols-2 gap-1.5 p-1 rounded-[10px] bg-[#0c0e14] border border-white/[0.07]">
          <button
            type="button"
            onClick={() => {
              setMode("qr");
              setError(null);
            }}
            className={`h-8.5 rounded-[7px] text-[12px] font-semibold inline-flex items-center justify-center gap-1.5 transition-colors ${
              mode === "qr"
                ? "bg-[#38bdf8]/18 text-[#7dd3fc] border border-[#38bdf8]/35"
                : "text-[#8e95ab]"
            }`}
          >
            <Camera className="w-3.5 h-3.5" />
            QR Tara
          </button>
          <button
            type="button"
            onClick={() => {
              setMode("code");
              setError(null);
            }}
            className={`h-8.5 rounded-[7px] text-[12px] font-semibold inline-flex items-center justify-center gap-1.5 transition-colors ${
              mode === "code"
                ? "bg-[#38bdf8]/18 text-[#7dd3fc] border border-[#38bdf8]/35"
                : "text-[#8e95ab]"
            }`}
          >
            <KeyRound className="w-3.5 h-3.5" />
            Kod Yapıştır
          </button>
        </div>

        {mode === "qr" ? (
          <div className="space-y-2.5">
            <div className="relative aspect-square max-h-[250px] mx-auto rounded-[12px] overflow-hidden bg-[#0a0b10] border border-white/[0.1] flex items-center justify-center">
              <video
                ref={videoRef}
                playsInline
                muted
                className={`w-full h-full object-cover ${
                  cameraActive ? "block" : "hidden"
                }`}
              />
              <canvas ref={canvasRef} className="hidden" />
              {cameraActive ? (
                <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                  <div className="w-44 h-44 rounded-[16px] border-2 border-[#38bdf8]/80 shadow-[0_0_0_9999px_rgba(0,0,0,0.42)]" />
                </div>
              ) : (
                <div className="p-4 text-center space-y-2">
                  {cameraError ? (
                    <p className="text-[11.5px] text-[#fca5a5] leading-relaxed">
                      {cameraError}
                    </p>
                  ) : (
                    <>
                      <Loader2 className="w-6 h-6 text-[#38bdf8] animate-spin mx-auto" />
                      <p className="text-[11.5px] text-[#8e95ab]">
                        Kamera açılıyor...
                      </p>
                    </>
                  )}
                </div>
              )}
            </div>

            <label className="w-full h-9.5 rounded-[10px] bg-white/[0.06] active:bg-white/[0.12] border border-white/[0.1] text-[#d6dae8] text-[12px] font-semibold inline-flex items-center justify-center gap-2 cursor-pointer">
              <ImageIcon className="w-4 h-4 text-[#7dd3fc]" />
              Galeriden QR Görseli Seç
              <input
                type="file"
                accept="image/*"
                onChange={handleImageQrUpload}
                className="hidden"
              />
            </label>
          </div>
        ) : (
          <div className="space-y-2.5">
            <textarea
              value={codeInput}
              onChange={(e) => setCodeInput(e.target.value)}
              rows={3}
              placeholder="nexus-pc://pair?v=1&n=..."
              className="w-full rounded-[10px] bg-[#0b0d13] border border-white/[0.12] focus:border-[#38bdf8]/60 outline-none p-3 text-[12px] font-mono text-white placeholder:text-[#5b6175] resize-none"
            />
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => void handlePasteFromClipboard()}
                className="h-9.5 px-3 rounded-[9px] bg-white/[0.07] active:bg-white/[0.14] border border-white/[0.1] text-[#d6dae8] text-[12px] font-semibold inline-flex items-center justify-center gap-1.5"
              >
                <ClipboardPaste className="w-3.5 h-3.5" />
                Yapıştır
              </button>
              <button
                type="button"
                disabled={busy || !codeInput.trim()}
                onClick={() => void submitPairingUri(codeInput)}
                className="flex-1 h-9.5 rounded-[9px] bg-[#f4f5f8] active:bg-white disabled:opacity-45 text-[#0b0c10] text-[12.5px] font-semibold inline-flex items-center justify-center gap-1.5"
              >
                {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                {busy ? "Bağlanıyor..." : "PC ile Eşleştir"}
              </button>
            </div>
          </div>
        )}

        {busy && mode === "qr" && (
          <div className="rounded-[9px] bg-[#38bdf8]/12 border border-[#38bdf8]/30 px-3 py-2 text-[12px] text-[#7dd3fc] flex items-center gap-2">
            <Loader2 className="w-4 h-4 animate-spin shrink-0" />
            <span>QR okundu, PC ile şifreli bağlantı kuruluyor...</span>
          </div>
        )}

        {error && (
          <div className="rounded-[9px] bg-[#ef4444]/12 border border-[#ef4444]/35 px-3 py-2 text-[12px] text-[#fca5a5]">
            {error}
          </div>
        )}

        <div className="flex items-center gap-1.5 text-[11px] text-[#6d748a] pt-1">
          <ShieldCheck className="w-3.5 h-3.5 text-[#4ade80] shrink-0" />
          <span>256-bit ChaCha20-Poly1305 uçtan uca şifreli eşleşme</span>
        </div>
      </div>
    </div>
  );
}
