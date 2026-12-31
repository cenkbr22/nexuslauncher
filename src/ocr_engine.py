"""Zero-injection external screen capture + persistent Windows WinRT OCR worker.

- Uses standard Windows desktop screenshot capture (mss) on small HUD regions only.
- Keeps a single hidden PowerShell WinRT OcrEngine process warm (~15-35 ms/frame).
- Zero game memory access, zero DLL injection, zero disk writes per frame.
"""

from __future__ import annotations

import base64
import ctypes
import subprocess
import threading
from dataclasses import dataclass

import cv2
import mss
import numpy as np
from PIL import ImageGrab

_PS_OCR_WORKER = r"""
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]
function AwaitOp($WinRtTask, $ResultType) {
    $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
    $netTask = $asTask.Invoke($null, @($WinRtTask))
    $netTask.Wait(-1) | Out-Null
    return $netTask.Result
}
[Windows.Storage.Streams.InMemoryRandomAccessStream,Windows.Storage.Streams,ContentType=WindowsRuntime] | Out-Null
[Windows.Storage.Streams.DataWriter,Windows.Storage.Streams,ContentType=WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics.Imaging,ContentType=WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.SoftwareBitmap,Windows.Graphics.Imaging,ContentType=WindowsRuntime] | Out-Null
[Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime] | Out-Null
[Windows.Media.Ocr.OcrResult,Windows.Foundation,ContentType=WindowsRuntime] | Out-Null
[Windows.Globalization.Language,Windows.Globalization,ContentType=WindowsRuntime] | Out-Null

$eng = $null
foreach ($lang in [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages) {
    if ($lang.LanguageTag -like 'en*') {
        $eng = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
        break
    }
}
if ($null -eq $eng) {
    $eng = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
}
if ($null -eq $eng) {
    [Console]::Out.WriteLine('ERR:NO_OCR_ENGINE')
    [Console]::Out.Flush()
    exit 1
}
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::Out.WriteLine('READY:' + $eng.RecognizerLanguage.LanguageTag)
[Console]::Out.Flush()

while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line -or $line -eq 'QUIT') { break }
    if ($line.Length -lt 16) {
        [Console]::Out.WriteLine('OK:')
        [Console]::Out.Flush()
        continue
    }
    try {
        $bytes = [Convert]::FromBase64String($line)
        $stream = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
        $writer = New-Object Windows.Storage.Streams.DataWriter($stream.GetOutputStreamAt(0))
        $writer.WriteBytes($bytes)
        $storeOp = $writer.StoreAsync()
        $t = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
            $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
        })[0].MakeGenericMethod([UInt32]).Invoke($null, @($storeOp))
        $t.Wait(-1) | Out-Null
        $writer.DetachStream() | Out-Null
        $writer.Dispose()
        $stream.Seek(0)

        $dec = AwaitOp ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
        $bmp = AwaitOp ([Windows.Graphics.Imaging.BitmapDecoder].GetMethod('GetSoftwareBitmapAsync', [Type[]]@()).Invoke($dec, @())) ([Windows.Graphics.Imaging.SoftwareBitmap])
        $res = AwaitOp ($eng.RecognizeAsync($bmp)) ([Windows.Media.Ocr.OcrResult])
        $bmp.Dispose()
        $stream.Dispose()

        $txt = ($res.Text -replace "[\r\n]+", " ").Trim()
        [Console]::Out.WriteLine('OK:' + $txt)
        [Console]::Out.Flush()
    } catch {
        [Console]::Out.WriteLine('ERR:' + ($_.Exception.Message -replace "[\r\n]+", " "))
        [Console]::Out.Flush()
    }
}
"""


@dataclass(slots=True)
class CaptureRegion:
    left: int
    top: int
    width: int
    height: int

    def as_mss(self) -> dict[str, int]:
        return {
            "left": int(self.left),
            "top": int(self.top),
            "width": max(16, int(self.width)),
            "height": max(16, int(self.height)),
        }


class WinRTOcrWorker:
    """Persistent Windows native WinRT OCR worker (~20ms per subtitle frame)."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._proc: subprocess.Popen[str] | None = None
        self.language_tag: str = ""
        self._start()

    def _start(self) -> None:
        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        self._proc = subprocess.Popen(
            ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", _PS_OCR_WORKER],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            creationflags=creationflags,
        )
        assert self._proc.stdout is not None
        ready = self._proc.stdout.readline().strip()
        if ready.startswith("READY:"):
            self.language_tag = ready.split(":", 1)[1]
        else:
            raise RuntimeError(f"WinRT OCR baslatilamadi: {ready}")

    def recognize_bgr(self, img_bgr: np.ndarray, mode: str = "outline") -> str:
        """Preprocess a GTA V HUD crop and recognize text via WinRT OCR."""
        if img_bgr is None or img_bgr.size == 0:
            return ""

        processed = preprocess_gta_subtitle(img_bgr, mode=mode)
        ok, buf = cv2.imencode(".png", processed, [cv2.IMWRITE_PNG_COMPRESSION, 1])
        if not ok:
            return ""
        b64 = base64.b64encode(buf.tobytes()).decode("ascii")

        with self._lock:
            if self._proc is None or self._proc.poll() is not None:
                self._start()
            assert self._proc is not None and self._proc.stdin is not None and self._proc.stdout is not None
            self._proc.stdin.write(b64 + "\n")
            self._proc.stdin.flush()
            resp = self._proc.stdout.readline().strip()

        if resp.startswith("OK:"):
            return resp[3:].strip()
        return ""

    def close(self) -> None:
        with self._lock:
            if self._proc is not None and self._proc.poll() is None:
                try:
                    assert self._proc.stdin is not None
                    self._proc.stdin.write("QUIT\n")
                    self._proc.stdin.flush()
                    self._proc.wait(timeout=2)
                except Exception:
                    self._proc.kill()
            self._proc = None


def _outline_mask(bgr: np.ndarray, scale: float) -> np.ndarray:
    """Extract ONLY GTA V outlined subtitle pixels (bright glyph core touching a dark black border).
    Immune to snowy roads, bright sky, headlights, explosions, and dark night scenes.
    """
    up = cv2.resize(bgr, None, fx=scale, fy=scale, interpolation=cv2.INTER_CUBIC)
    hsv = cv2.cvtColor(up, cv2.COLOR_BGR2HSV)
    v = hsv[:, :, 2]
    s = hsv[:, :, 1]
    gray = cv2.cvtColor(up, cv2.COLOR_BGR2GRAY)

    # GTA subtitle core: crisp white (high V, low S) OR highlighted keyword color (high V, strong S)
    bright = ((v >= 190) & (s <= 72)) | ((v >= 175) & (s >= 105))
    # GTA subtitle border: dark shadow/outline right around every letter
    dark = (gray <= 85).astype(np.uint8) * 255
    # Dilation radius scales smoothly with image resolution (~11px at 3x upscaled crop)
    ksize = max(7, int(round(3.6 * scale)) | 1)
    ksize = min(ksize, 15)
    kernel_dil = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (ksize, ksize))
    near_dark = cv2.dilate(dark, kernel_dil) > 0

    mask = (bright & near_dark).astype(np.uint8) * 255
    # Close tiny gaps inside thick strokes (without fusing adjacent letters)
    mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, np.ones((2, 2), np.uint8))
    return mask


def preprocess_gta_subtitle(img_bgr: np.ndarray, mode: str = "outline") -> np.ndarray:
    """Enhance GTA V white/colored outlined subtitles for clean OCR on ANY background (including snow).
    mode='outline' -> bright glyph core touching a dark GTA border (best on snow / bright sky / busy scenes).
    mode='bright'  -> crisp white/colored text without requiring dark border (best on dark cutscenes / menus).
    """
    h, _w = img_bgr.shape[:2]
    scale = max(1.8, min(3.2, 320.0 / max(1, h)))

    if mode == "outline":
        mask = _outline_mask(img_bgr, scale)
        fill_ratio = float(np.count_nonzero(mask)) / float(mask.size)
        if 0.0005 < fill_ratio < 0.35:
            inv = 255 - mask
            return cv2.copyMakeBorder(inv, 24, 24, 24, 24, cv2.BORDER_CONSTANT, value=255)

    up = cv2.resize(img_bgr, None, fx=scale, fy=scale, interpolation=cv2.INTER_CUBIC)
    hsv = cv2.cvtColor(up, cv2.COLOR_BGR2HSV)
    v = hsv[:, :, 2]
    s = hsv[:, :, 1]
    bright = ((v >= 185) & (s <= 68)) | ((v >= 175) & (s >= 110))
    bmask = bright.astype(np.uint8) * 255
    bfill = float(np.count_nonzero(bmask)) / float(bmask.size)
    if 0.0005 < bfill < 0.30:
        inv = 255 - bmask
        return cv2.copyMakeBorder(inv, 24, 24, 24, 24, cv2.BORDER_CONSTANT, value=255)

    gray = cv2.cvtColor(up, cv2.COLOR_BGR2GRAY)
    return cv2.copyMakeBorder(gray, 20, 20, 20, 20, cv2.BORDER_CONSTANT, value=0)


class ScreenRegionWatcher:
    """Passively grabs desktop regions via mss (with PIL fallback) and detects changes cheaply."""

    def __init__(self) -> None:
        try:
            ctypes.windll.shcore.SetProcessDpiAwareness(2)
        except Exception:
            try:
                ctypes.windll.user32.SetProcessDPIAware()
            except Exception:
                pass
        self._sct = mss.MSS()
        self._prev_thumbs: dict[str, np.ndarray] = {}

    def get_primary_monitor_size(self) -> tuple[int, int]:
        mon = self._sct.monitors[1]
        return int(mon["width"]), int(mon["height"])

    def grab_bgr(
        self,
        region: CaptureRegion,
        exclude_rect: tuple[int, int, int, int] | None = None,
    ) -> np.ndarray | None:
        bgr: np.ndarray | None = None
        try:
            shot = self._sct.grab(region.as_mss())
            arr = np.asarray(shot, dtype=np.uint8)
            bgr = arr[:, :, :3].copy()  # BGRA -> BGR
        except Exception:
            # Fallback to PIL ImageGrab (handles some transient BitBlt/DC states)
            try:
                box = (
                    int(region.left),
                    int(region.top),
                    int(region.left + max(16, region.width)),
                    int(region.top + max(16, region.height)),
                )
                im = ImageGrab.grab(bbox=box)
                bgr = cv2.cvtColor(np.asarray(im, dtype=np.uint8), cv2.COLOR_RGB2BGR)
            except Exception:
                return None

        # Mask out our own subtitle window if it overlaps the capture region
        if exclude_rect is not None and bgr is not None:
            ex1, ey1, ex2, ey2 = exclude_rect
            rx1 = max(0, ex1 - region.left)
            ry1 = max(0, ey1 - region.top)
            rx2 = min(bgr.shape[1], ex2 - region.left)
            ry2 = min(bgr.shape[0], ey2 - region.top)
            if rx2 > rx1 and ry2 > ry1:
                bgr[ry1:ry2, rx1:rx2] = 0
        return bgr

    def has_significant_change(
        self,
        img_bgr: np.ndarray,
        threshold: float = 0.75,
        channel: str = "sub",
    ) -> bool:
        # Use outline-aware signature with sensitive threshold so even short 2-3 word subtitles trigger OCR
        hsv = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2HSV)
        v = hsv[:, :, 2]
        s = hsv[:, :, 1]
        gray = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2GRAY)
        bright = ((v >= 190) & (s <= 72)) | ((v >= 175) & (s >= 105))
        dark = (gray <= 85).astype(np.uint8) * 255
        near_dark = cv2.dilate(dark, np.ones((5, 5), np.uint8)) > 0
        sig = (bright & near_dark).astype(np.uint8) * 255
        thumb = cv2.resize(sig, (180, 36), interpolation=cv2.INTER_AREA)

        prev = self._prev_thumbs.get(channel)
        if prev is None:
            self._prev_thumbs[channel] = thumb
            return True

        diff = float(np.mean(cv2.absdiff(thumb, prev)))
        if diff >= threshold:
            self._prev_thumbs[channel] = thumb
            return True
        return False

    def reset_change_state(self) -> None:
        self._prev_thumbs.clear()

    def close(self) -> None:
        self._sct.close()
