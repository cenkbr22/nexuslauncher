"""GTA V Enhanced External Turkish Subtitle Bar (Single-Monitor Compact Edition).

SAFETY ARCHITECTURE:
- Zero DLL injection, zero DirectX hooks, zero process/memory access.
- Never opens or modifies any file in the GTA V Enhanced folder during gameplay.
- Uses standard desktop screen capture (mss) + Windows native WinRT OCR + local SQLite DB.
- Compact normal topmost strip window at the bottom edge of the screen (no fullscreen ESP overlay).
"""

from __future__ import annotations

import ctypes
import json
import os
import queue
import threading
import time
import tkinter as tk
from dataclasses import asdict, dataclass
from pathlib import Path

from src.db import DEFAULT_DB_PATH, SubtitleMatcher
from src.fallback_translator import log_untranslated, translate_fallback_en_to_tr
from src.gxt2_parser import normalize_for_matching, repair_ocr_text_for_matching
from src.objective_translator import translate_objective_local
from src.ocr_engine import CaptureRegion, ScreenRegionWatcher, WinRTOcrWorker

CONFIG_PATH = Path(__file__).resolve().parent.parent / "data" / "config.json"
DEBUG_LOG_PATH = Path(__file__).resolve().parent.parent / "data" / "ocr_debug.log"

_SINGLE_INSTANCE_MUTEX = None

# Known 1-2 word GTA HUD / Pause-menu UI labels that should not trigger fallback or debug spam
_HUD_NOISE_WORDS = frozenset({
    "profile", "take", "leave", "rigid", "sign", "popov", "insurgent",
    "take photo", "leave area", "leave wave", "rockstar games account",
    "bogdan insurgent", "pause", "map", "online", "friends", "settings",
    "gallery", "info", "stats", "brief", "store", "replay", "intro", "1080p",
})


def _acquire_single_instance() -> bool:
    """Prevent accidental duplicate subtitle bars when double-clicking the .bat launcher."""
    global _SINGLE_INSTANCE_MUTEX
    try:
        kernel32 = ctypes.windll.kernel32
        handle = kernel32.CreateMutexW(None, False, "Local\\GTAVOnlineTRSubtitleBar_v2")
        if not handle:
            return True
        if kernel32.GetLastError() == 183:  # ERROR_ALREADY_EXISTS
            return False
        _SINGLE_INSTANCE_MUTEX = handle
        return True
    except Exception:
        return True


def _is_hud_noise(text: str) -> bool:
    norm = normalize_for_matching(text)
    if len(norm) < 4:
        return True
    if norm in _HUD_NOISE_WORDS:
        return True
    # Single numeric/symbol tokens like "90/10" or "07:28"
    if sum(1 for c in norm if c.isalpha()) < 3:
        return True
    return False


def _log_debug(line: str) -> None:
    try:
        DEBUG_LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
        if DEBUG_LOG_PATH.exists() and DEBUG_LOG_PATH.stat().st_size > 262_144:
            # Keep last half so log stays tiny
            tail = DEBUG_LOG_PATH.read_text(encoding="utf-8", errors="replace").splitlines()[-300:]
            DEBUG_LOG_PATH.write_text("\n".join(tail) + "\n", encoding="utf-8")
        with open(DEBUG_LOG_PATH, "a", encoding="utf-8") as f:
            f.write(f"{time.strftime('%H:%M:%S')} | {line}\n")
    except Exception:
        pass

WDA_EXCLUDEFROMCAPTURE = 0x00000011

GWL_EXSTYLE = -20
WS_EX_LAYERED = 0x00080000
WS_EX_TRANSPARENT = 0x00000020
WS_EX_NOACTIVATE = 0x08000000
WS_EX_TOOLWINDOW = 0x00000080


def _get_tk_top_hwnd(root: tk.Tk) -> int:
    try:
        frame = root.wm_frame()
        if frame:
            return int(frame, 16)
    except Exception:
        pass
    return int(root.winfo_id())


def _set_click_through(hwnd: int, enabled: bool) -> None:
    """Toggle WS_EX_TRANSPARENT + WS_EX_NOACTIVATE on our OWN subtitle window.
    When enabled during gameplay, mouse hovers/clicks pass straight to GTA without stealing focus.
    """
    try:
        user32 = ctypes.windll.user32
        get_long = getattr(user32, "GetWindowLongPtrW", user32.GetWindowLongW)
        set_long = getattr(user32, "SetWindowLongPtrW", user32.SetWindowLongW)
        style = get_long(hwnd, GWL_EXSTYLE)
        base = style | WS_EX_LAYERED | WS_EX_TOOLWINDOW
        if enabled:
            new_style = base | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE
        else:
            new_style = base & ~(WS_EX_TRANSPARENT | WS_EX_NOACTIVATE)
        if new_style != style:
            set_long(hwnd, GWL_EXSTYLE, new_style)
    except Exception:
        pass


def _show_no_activate(root: tk.Tk, hwnd: int) -> None:
    """Show the subtitle bar during gameplay without ever stealing focus from GTA."""
    try:
        root.deiconify()
        _set_click_through(hwnd, True)
        # SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW, HWND_TOPMOST=-1
        ctypes.windll.user32.SetWindowPos(hwnd, -1, 0, 0, 0, 0, 0x0002 | 0x0001 | 0x0010 | 0x0040)
    except Exception:
        try:
            root.deiconify()
        except Exception:
            pass


def _set_exclude_from_capture(hwnd: int) -> bool:
    """Ask Windows DWM to hide our OWN subtitle window from screen capture (Win10 2004+).
    Lets the bar sit right over GTA's English subtitle while OCR still reads the raw English underneath.
    """
    try:
        user32 = ctypes.windll.user32
        res = user32.SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE)
        return bool(res)
    except Exception:
        return False


def _looks_like_real_english(text: str) -> bool:
    """Reject garbled OCR noise so junk strings never hit fallback translate or the DB."""
    words = text.split()
    if len(words) < 3:
        return False
    # Count clean ASCII-letter tokens of length >= 2
    good = 0
    total_chars = len(text.replace(" ", ""))
    if total_chars == 0:
        return False
    ascii_letters = sum(1 for ch in text if ("a" <= ch.lower() <= "z"))
    if (ascii_letters / total_chars) < 0.78:
        return False
    for w in words:
        w_clean = w.strip(".,!?;:\"'()-")
        if len(w_clean) >= 2 and all(("a" <= ch.lower() <= "z") or ch == "'" for ch in w_clean):
            good += 1
    return (good / len(words)) >= 0.75


def _is_gta_foreground() -> bool:
    """Return True if GTA V is currently the foreground window (prevents OCRing Explorer/browser)."""
    try:
        user32 = ctypes.windll.user32
        hwnd = user32.GetForegroundWindow()
        if not hwnd:
            return False
        length = user32.GetWindowTextLengthW(hwnd)
        if length <= 0:
            return False
        buf = ctypes.create_unicode_buffer(length + 1)
        user32.GetWindowTextW(hwnd, buf, length + 1)
        title = buf.value.lower()
        return "grand theft auto" in title or "gta" in title
    except Exception:
        return True


@dataclass
class AppConfig:
    config_version: int = 2
    # Capture area for GTA V bottom subtitles (ratios of primary screen 0.0..1.0)
    sub_x1: float = 0.14
    sub_y1: float = 0.84
    sub_x2: float = 0.83
    sub_y2: float = 0.992
    # Optional top-left mission help/tip area
    capture_help_box: bool = False
    help_x1: float = 0.015
    help_y1: float = 0.025
    help_x2: float = 0.285
    help_y2: float = 0.23
    # Subtitle bar geometry & look
    bar_width: int = 1040
    bar_height: int = 86
    bar_x: int | None = None
    bar_y: int | None = None
    font_size: int = 17
    opacity: float = 0.92
    idle_opacity: float = 0.0
    # Runtime state
    auto_hide_idle: bool = True
    only_when_gta_focused: bool = True
    click_through_in_game: bool = True
    show_english_sub: bool = False
    poll_interval_ms: int = 160
    min_match_score: float = 68.0
    use_live_fallback: bool = True
    subtitle_hold_sec: float = 5.5


def load_config() -> AppConfig:
    if CONFIG_PATH.exists():
        try:
            raw = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
            cfg = AppConfig()
            for k, v in raw.items():
                if hasattr(cfg, k):
                    setattr(cfg, k, v)
            # Upgrade older v1 defaults once so old Y2/threshold never stay stuck
            if int(raw.get("config_version", 1)) < 2:
                cfg.config_version = 2
                cfg.sub_y1 = 0.84
                cfg.sub_y2 = 0.992
                cfg.sub_x2 = 0.83
                cfg.min_match_score = 68.0
                cfg.poll_interval_ms = 160
                save_config(cfg)
            return cfg
        except Exception:
            pass
    return AppConfig()


def save_config(cfg: AppConfig) -> None:
    CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
    CONFIG_PATH.write_text(json.dumps(asdict(cfg), indent=2, ensure_ascii=False), encoding="utf-8")


class SubtitleBarApp:
    def __init__(self, db_path: Path = DEFAULT_DB_PATH) -> None:
        self.cfg = load_config()
        self.db_path = db_path
        self.matcher = SubtitleMatcher(db_path)
        self._matcher_lock = threading.Lock()
        self._last_db_check = time.time()
        self._ocr_lang_tag = "yukleniyor..."
        self._fallback_cooldown: dict[str, float] = {}

        self.root = tk.Tk()
        self.root.title("GTA V Online TR Altyazi")
        self.root.overrideredirect(True)
        self.root.attributes("-topmost", True)
        self.root.attributes("-alpha", self.cfg.opacity)
        self.root.configure(bg="#10131A")

        self.screen_w = self.root.winfo_screenwidth()
        self.screen_h = self.root.winfo_screenheight()

        if self.cfg.bar_x is None:
            self.cfg.bar_x = max(20, (self.screen_w - self.cfg.bar_width) // 2)
        if self.cfg.bar_y is None:
            # Place cleanly at the very bottom edge (below GTA subtitle area)
            self.cfg.bar_y = max(20, self.screen_h - self.cfg.bar_height - 12)

        self.root.geometry(
            f"{self.cfg.bar_width}x{self.cfg.bar_height}+{self.cfg.bar_x}+{self.cfg.bar_y}"
        )

        # Runtime state
        self._running = True
        self._paused = False
        self._has_active_sub = False
        self._exclude_from_capture_ok = False
        self._header_visible = True
        self._in_game_locked = False
        self._win_hidden = False
        self._hwnd = 0
        self._ui_queue: queue.Queue[tuple[str, str, str]] = queue.Queue()
        self._history: list[tuple[str, str, str]] = []
        self._last_update_ts = time.time()
        self._drag_x = 0
        self._drag_y = 0
        self._bar_rect_lock = threading.Lock()
        self._bar_rect: tuple[int, int, int, int] = (0, 0, 0, 0)

        self._build_ui()
        self.root.update_idletasks()
        # Apply capture exclusion and tool-window style on our own Win32 HWND
        try:
            self._hwnd = _get_tk_top_hwnd(self.root)
            self._exclude_from_capture_ok = _set_exclude_from_capture(self._hwnd)
            if not self._exclude_from_capture_ok:
                self._exclude_from_capture_ok = _set_exclude_from_capture(self.root.winfo_id())
            _set_click_through(self._hwnd, False)
        except Exception:
            self._exclude_from_capture_ok = False
        self._update_bar_rect()

        # Background OCR + Matching thread
        self._worker_thread = threading.Thread(target=self._ocr_loop, daemon=True)
        self._worker_thread.start()

        self.root.after(80, self._drain_ui_queue)
        self.root.protocol("WM_DELETE_WINDOW", self.shutdown)

    def _build_ui(self) -> None:
        outer = tk.Frame(
            self.root,
            bg="#10131A",
            highlightthickness=1,
            highlightbackground="#2A3346",
        )
        outer.pack(fill="both", expand=True)

        # Compact top control strip (also acts as drag handle)
        header = tk.Frame(outer, bg="#161B26", height=22)
        header.pack(fill="x", side="top")
        header.pack_propagate(False)

        self.status_lbl = tk.Label(
            header,
            text=f"GTA Online TR  |  Sozluk: {self.matcher.translated_count:,} TR / {self.matcher.total_unique:,} EN  |  Surukleyip tasiyabilirsin",
            bg="#161B26",
            fg="#8B99B5",
            font=("Segoe UI", 8),
            anchor="w",
            padx=8,
        )
        self.status_lbl.pack(side="left", fill="x", expand=True)

        btn_cfg = dict(
            bg="#161B26",
            fg="#CBD5E1",
            activebackground="#263044",
            activeforeground="#FFFFFF",
            bd=0,
            font=("Segoe UI", 8, "bold"),
            padx=6,
            cursor="hand2",
        )

        self.pause_btn = tk.Button(header, text="Duraklat", command=self._toggle_pause, **btn_cfg)
        self.pause_btn.pack(side="right")

        tk.Button(header, text="X", command=self.shutdown, fg="#F87171", bg="#161B26", activebackground="#3F1D24", activeforeground="#FCA5A5", bd=0, font=("Segoe UI", 8, "bold"), padx=7, cursor="hand2").pack(side="right")
        tk.Button(header, text="Gecmis", command=self._open_history, **btn_cfg).pack(side="right")
        tk.Button(header, text="DB Yenile", command=self._reload_db_async, **btn_cfg).pack(side="right")
        tk.Button(header, text="Ayar", command=self._open_settings, **btn_cfg).pack(side="right")
        tk.Button(header, text="A+", command=lambda: self._adjust_font(2), **btn_cfg).pack(side="right")
        tk.Button(header, text="A-", command=lambda: self._adjust_font(-2), **btn_cfg).pack(side="right")

        # Main subtitle display area
        body = tk.Frame(outer, bg="#10131A")
        body.pack(fill="both", expand=True, padx=12, pady=(4, 5))

        self.tr_lbl = tk.Label(
            body,
            text="Hazir — GTA altyazisi gelince burada gorunecek (sonra otomatik gizlenir)",
            bg="#10131A",
            fg="#FFF8DC",
            font=("Segoe UI Semibold", self.cfg.font_size),
            wraplength=self.cfg.bar_width - 28,
            justify="center",
            anchor="center",
        )
        self.tr_lbl.pack(fill="both", expand=True)

        self.en_lbl = tk.Label(
            body,
            text="",
            bg="#10131A",
            fg="#7E8BA3",
            font=("Segoe UI", 9),
            wraplength=self.cfg.bar_width - 28,
            justify="center",
        )
        if self.cfg.show_english_sub:
            self.en_lbl.pack(fill="x", side="bottom")

        # Keep bar compact & unobtrusive while idle; hovering reveals full controls
        self._outer = outer
        self._body = body
        self._header = header
        for widget in (self.root, outer, header, self.status_lbl, body, self.tr_lbl, self.en_lbl):
            widget.bind("<Enter>", self._on_hover_enter)
            widget.bind("<Leave>", self._on_hover_leave)

        # Drag bindings on header + labels
        for widget in (header, self.status_lbl, body, self.tr_lbl, self.en_lbl):
            widget.bind("<ButtonPress-1>", self._on_drag_start)
            widget.bind("<B1-Motion>", self._on_drag_move)
            widget.bind("<ButtonRelease-1>", self._on_drag_end)

    def _on_hover_enter(self, _event: tk.Event) -> None:
        # Never pop up on mouse hover while playing GTA (Alt-Tab reveals controls!)
        if self._in_game_locked:
            return
        self.root.attributes("-alpha", self.cfg.opacity)

    def _on_hover_leave(self, _event: tk.Event) -> None:
        if self._in_game_locked:
            return
        if self.cfg.auto_hide_idle and not self._has_active_sub:
            self.root.attributes("-alpha", 0.85)

    def _on_drag_start(self, event: tk.Event) -> None:
        self._drag_x = event.x_root - self.root.winfo_x()
        self._drag_y = event.y_root - self.root.winfo_y()

    def _on_drag_move(self, event: tk.Event) -> None:
        nx = event.x_root - self._drag_x
        ny = event.y_root - self._drag_y
        self.root.geometry(f"+{nx}+{ny}")
        self._update_bar_rect()

    def _on_drag_end(self, _event: tk.Event) -> None:
        self.cfg.bar_x = self.root.winfo_x()
        self.cfg.bar_y = self.root.winfo_y()
        save_config(self.cfg)
        self._update_bar_rect()

    def _update_bar_rect(self) -> None:
        x = self.root.winfo_x()
        y = self.root.winfo_y()
        w = self.root.winfo_width() or self.cfg.bar_width
        h = self.root.winfo_height() or self.cfg.bar_height
        with self._bar_rect_lock:
            self._bar_rect = (x, y, x + w, y + h)

    def _get_bar_rect(self) -> tuple[int, int, int, int]:
        with self._bar_rect_lock:
            return self._bar_rect

    def _toggle_pause(self) -> None:
        self._paused = not self._paused
        self.pause_btn.configure(text="Devam" if self._paused else "Duraklat")
        if self._paused:
            self._set_status("DURAKLATILDI")
        else:
            self._set_status("AKTIF")

    def _adjust_font(self, delta: int) -> None:
        self.cfg.font_size = max(11, min(28, self.cfg.font_size + delta))
        self.tr_lbl.configure(font=("Segoe UI Semibold", self.cfg.font_size))
        save_config(self.cfg)

    def _set_status(self, state: str) -> None:
        self.status_lbl.configure(
            text=f"GTA Online TR [{state}]  |  Sozluk: {self.matcher.translated_count:,} TR / {self.matcher.total_unique:,} EN"
        )

    def _reload_db_async(self) -> None:
        def _job() -> None:
            with self._matcher_lock:
                self.matcher.reload()
            self.root.after(0, lambda: self._set_status("SOZLUK GUNCELLENDI"))

        threading.Thread(target=_job, daemon=True).start()

    def _open_history(self) -> None:
        win = tk.Toplevel(self.root)
        win.title("Altyazi Gecmisi (Son 40)")
        win.geometry("760x420")
        win.configure(bg="#10131A")
        win.attributes("-topmost", True)

        txt = tk.Text(
            win,
            bg="#10131A",
            fg="#F1F5F9",
            font=("Segoe UI", 11),
            wrap="word",
            padx=12,
            pady=10,
            bd=0,
        )
        txt.pack(fill="both", expand=True)
        for tr_s, en_s, meta in reversed(self._history[-40:]):
            txt.insert("end", f"{tr_s}\n")
            txt.insert("end", f"   [{meta}] {en_s}\n\n")
        txt.configure(state="disabled")

    def _open_settings(self) -> None:
        win = tk.Toplevel(self.root)
        win.title("GTA Online TR - Ayarlar")
        win.geometry("430x480")
        win.configure(bg="#161B26")
        win.attributes("-topmost", True)

        def row_scale(label: str, from_: float, to: float, res: float, var: tk.DoubleVar) -> None:
            f = tk.Frame(win, bg="#161B26")
            f.pack(fill="x", padx=14, pady=4)
            tk.Label(f, text=label, bg="#161B26", fg="#E2E8F0", font=("Segoe UI", 9), width=22, anchor="w").pack(side="left")
            tk.Scale(f, from_=from_, to=to, resolution=res, orient="horizontal", variable=var, bg="#161B26", fg="#CBD5E1", highlightthickness=0).pack(side="right", fill="x", expand=True)

        v_op = tk.DoubleVar(value=self.cfg.opacity)
        v_y1 = tk.DoubleVar(value=self.cfg.sub_y1)
        v_y2 = tk.DoubleVar(value=self.cfg.sub_y2)
        v_fb = tk.BooleanVar(value=self.cfg.use_live_fallback)
        v_en = tk.BooleanVar(value=self.cfg.show_english_sub)
        v_help = tk.BooleanVar(value=self.cfg.capture_help_box)
        v_hide = tk.BooleanVar(value=self.cfg.auto_hide_idle)
        v_click = tk.BooleanVar(value=self.cfg.click_through_in_game)
        v_focus = tk.BooleanVar(value=self.cfg.only_when_gta_focused)

        row_scale("Pencere Opakligi:", 0.45, 1.0, 0.05, v_op)
        row_scale("Altyazi Ust Sinir (Y1):", 0.65, 0.90, 0.01, v_y1)
        row_scale("Altyazi Alt Sinir (Y2):", 0.80, 0.99, 0.01, v_y2)

        for text, var in [
            ("Oyundayken fare/tiklama arkasina gecsin (onerilen)", v_click),
            ("Altyazi yokken kutuyu tamamen gizle", v_hide),
            ("Sadece GTA penceresi odaktayken OCR yap", v_focus),
            ("Veritabaninda yoksa anlik yedek ceviri kullan", v_fb),
            ("Ingilizce orijinal metni kucuk satirda goster", v_en),
            ("Sol ust gorev bildirim kutusunu da oku", v_help),
        ]:
            tk.Checkbutton(
                win, text=text, variable=var, bg="#161B26", fg="#E2E8F0",
                selectcolor="#0F172A", activebackground="#161B26", activeforeground="#FFFFFF",
                font=("Segoe UI", 9), anchor="w",
            ).pack(fill="x", padx=14, pady=2)

        def apply_and_close() -> None:
            self.cfg.opacity = float(v_op.get())
            self.cfg.sub_y1 = min(float(v_y1.get()), float(v_y2.get()) - 0.04)
            self.cfg.sub_y2 = float(v_y2.get())
            self.cfg.click_through_in_game = bool(v_click.get())
            self.cfg.auto_hide_idle = bool(v_hide.get())
            self.cfg.only_when_gta_focused = bool(v_focus.get())
            self.cfg.use_live_fallback = bool(v_fb.get())
            self.cfg.show_english_sub = bool(v_en.get())
            self.cfg.capture_help_box = bool(v_help.get())
            self.root.attributes("-alpha", self.cfg.opacity)
            if self.cfg.show_english_sub:
                self.en_lbl.pack(fill="x", side="bottom")
            else:
                self.en_lbl.pack_forget()
            save_config(self.cfg)
            win.destroy()

        def preview_region() -> None:
            # Briefly draw a green calibration outline showing the exact OCR capture box
            ov = tk.Toplevel(self.root)
            ov.overrideredirect(True)
            ov.attributes("-topmost", True)
            ov.attributes("-alpha", 0.35)
            ov.configure(bg="#22C55E")
            x1 = int(self.screen_w * self.cfg.sub_x1)
            y1 = int(self.screen_h * float(v_y1.get()))
            w = int(self.screen_w * (self.cfg.sub_x2 - self.cfg.sub_x1))
            h = int(self.screen_h * (float(v_y2.get()) - float(v_y1.get())))
            ov.geometry(f"{w}x{h}+{x1}+{y1}")
            tk.Label(ov, text="OCR ALTYAZI OKUMA ALANI (2 sn)", bg="#22C55E", fg="#052E16", font=("Segoe UI", 14, "bold")).pack(expand=True)
            ov.after(2000, ov.destroy)

        btns = tk.Frame(win, bg="#161B26")
        btns.pack(fill="x", padx=14, pady=(8, 4))
        tk.Button(btns, text="Okuma Alanini Goster", command=preview_region, bg="#1E293B", fg="#93C5FD", bd=0, padx=10, pady=6).pack(side="left")
        tk.Button(btns, text="Kaydet", command=apply_and_close, bg="#2563EB", fg="#FFFFFF", bd=0, padx=16, pady=6).pack(side="right")

        lang_frame = tk.Frame(win, bg="#0F172A", padx=10, pady=6)
        lang_frame.pack(fill="x", padx=14, pady=(4, 10))
        is_en = self._ocr_lang_tag.lower().startswith("en")
        lang_note = (
            f"OCR Dili: {self._ocr_lang_tag} (Optimum!)"
            if is_en
            else f"OCR Dili: {self._ocr_lang_tag} (en-US onerilir)"
        )
        tk.Label(
            lang_frame,
            text=lang_note,
            bg="#0F172A",
            fg="#4ADE80" if is_en else "#FBBF24",
            font=("Segoe UI", 8, "bold"),
            anchor="w",
        ).pack(side="left", fill="x", expand=True)
        tk.Button(
            lang_frame,
            text="Dil Ayarlari",
            command=lambda: os.startfile("ms-settings:regionlanguage"),
            bg="#334155",
            fg="#F1F5F9",
            bd=0,
            padx=8,
            pady=3,
            font=("Segoe UI", 8),
        ).pack(side="right")

    def _ocr_loop(self) -> None:
        watcher = ScreenRegionWatcher()
        try:
            ocr = WinRTOcrWorker()
            self._ocr_lang_tag = ocr.language_tag or "bilinmiyor"
            _log_debug(f"OCR_READY lang={self._ocr_lang_tag} exclude_cap={self._exclude_from_capture_ok}")
        except Exception as exc:
            self._ui_queue.put((f"OCR baslatilamadi: {exc}", "", "HATA"))
            watcher.close()
            return

        last_norm_shown = ""
        last_help_norm = ""

        def _try_fallback_with_cooldown(en_text: str, dlc_label: str, prefix: str) -> str | None:
            key = normalize_for_matching(en_text)
            if not key or _is_hud_noise(en_text):
                return None
            # 1. Try instant local GTA objective template translator first (0.05ms, offline!)
            local_tr = translate_objective_local(en_text)
            if local_tr:
                with self._matcher_lock:
                    self.matcher.add_live_translation(en_text, local_tr, source="local_objective")
                _log_debug(f"OBJ_TR [{dlc_label}] EN={en_text!r} => {local_tr!r}")
                self._ui_queue.put((local_tr, en_text, f"{prefix}gorev"))
                return key
            if not self.cfg.use_live_fallback:
                return None
            now = time.time()
            last_try = self._fallback_cooldown.get(key, 0.0)
            if (now - last_try) < 45.0:
                return None
            self._fallback_cooldown[key] = now
            tr = translate_fallback_en_to_tr(en_text)
            if tr:
                with self._matcher_lock:
                    self.matcher.add_live_translation(en_text, tr, source="live_cache")
                _log_debug(f"LIVE_TR [{dlc_label}] EN={en_text!r} => {tr!r}")
                self._ui_queue.put((tr, en_text, f"{prefix}{dlc_label} · canli"))
                return key
            return None

        def process_crop(crop, prev_norm: str, prefix: str = "") -> str:
            # Pass 1: outline-aware OCR (best for snow/sky/bright gameplay backgrounds)
            raw_text = ocr.recognize_bgr(crop, mode="outline")
            if _is_hud_noise(raw_text):
                raw_text = ""
            norm = normalize_for_matching(raw_text)
            match = None
            if len(norm) >= 4:
                with self._matcher_lock:
                    match = self.matcher.match(raw_text, min_score=self.cfg.min_match_score)

            # Pass 2: if outline pass missed or returned untranslated, retry with bright-text mask
            used_mode = "outline"
            if match is None or (match.text_tr is None and match.score < 88.0):
                raw2 = ocr.recognize_bgr(crop, mode="bright")
                if not _is_hud_noise(raw2):
                    norm2 = normalize_for_matching(raw2)
                    if len(norm2) >= 4:
                        with self._matcher_lock:
                            match2 = self.matcher.match(raw2, min_score=self.cfg.min_match_score)
                        if match2 is not None and (
                            match is None
                            or (match2.text_tr and not match.text_tr)
                            or (bool(match2.text_tr) == bool(match.text_tr) and match2.score > match.score)
                        ):
                            raw_text, norm, match, used_mode = raw2, norm2, match2, "bright"

            if len(norm) < 4:
                return prev_norm

            # Check instant local objective translator even before DB NO_TR
            if match is not None and match.text_tr:
                matched_norm = normalize_for_matching(match.matched_en)
                if matched_norm == prev_norm:
                    return prev_norm
                tag = f"{prefix}{match.dlc_pack} · %{int(match.score)}"
                _log_debug(f"HIT({used_mode}) {match.score:.1f}% [{match.dlc_pack}] OCR={raw_text!r} => {match.text_tr!r}")
                self._ui_queue.put((match.text_tr, match.matched_en, tag))
                return matched_norm

            if norm == prev_norm:
                return prev_norm

            if match is not None and not match.text_tr:
                # Ignore spammy truncated fragments like "Go to the ."
                if _is_hud_noise(match.matched_en) or len(match.matched_en.split()) < 2:
                    return prev_norm
                # Try repaired OCR string on local objective translator too!
                rep_tr = translate_objective_local(match.matched_en) or translate_objective_local(repair_ocr_text_for_matching(raw_text))
                if rep_tr:
                    key = normalize_for_matching(match.matched_en)
                    if key == prev_norm:
                        return prev_norm
                    with self._matcher_lock:
                        self.matcher.add_live_translation(match.matched_en, rep_tr, source="local_objective")
                    _log_debug(f"OBJ_TR({used_mode}) [{match.dlc_pack}] EN={match.matched_en!r} => {rep_tr!r}")
                    self._ui_queue.put((rep_tr, match.matched_en, f"{prefix}{match.dlc_pack} · gorev"))
                    return key
                if (time.time() - self._fallback_cooldown.get(normalize_for_matching(match.matched_en), 0.0)) >= 45.0:
                    _log_debug(f"NO_TR({used_mode}) {match.score:.1f}% [{match.dlc_pack}] EN={match.matched_en!r}")
                    log_untranslated(match.matched_en, match.dlc_pack)
                done_key = _try_fallback_with_cooldown(match.matched_en, match.dlc_pack, prefix)
                return done_key or prev_norm

            # Unmatched OCR: check repaired objective first, then fallback if real English
            repaired_raw = repair_ocr_text_for_matching(raw_text)
            local_unmatched = translate_objective_local(raw_text) or translate_objective_local(repaired_raw)
            if local_unmatched:
                if repaired_raw == prev_norm:
                    return prev_norm
                _log_debug(f"OBJ_RAW({used_mode}) OCR={raw_text!r} => {local_unmatched!r}")
                self._ui_queue.put((local_unmatched, raw_text, f"{prefix}gorev"))
                return repaired_raw

            if _looks_like_real_english(raw_text):
                if (time.time() - self._fallback_cooldown.get(norm, 0.0)) >= 45.0:
                    _log_debug(f"FALLBACK({used_mode}) OCR={raw_text!r}")
                    log_untranslated(raw_text, "ocr_unmatched")
                done_key = _try_fallback_with_cooldown(raw_text, "ocr_unmatched", prefix)
                return done_key or prev_norm

            _log_debug(f"MISS({used_mode}) OCR={raw_text!r}")
            return prev_norm

        try:
            while self._running:
                if self._paused:
                    time.sleep(0.2)
                    continue

                if self.cfg.only_when_gta_focused and not _is_gta_foreground():
                    time.sleep(0.35)
                    continue

                t0 = time.time()
                try:
                    mon_w, mon_h = watcher.get_primary_monitor_size()
                    # If Windows capture exclusion succeeded, OCR reads cleanly right through our own bar
                    bar_rect = None if self._exclude_from_capture_ok else self._get_bar_rect()

                    sub_region = CaptureRegion(
                        left=int(mon_w * self.cfg.sub_x1),
                        top=int(mon_h * self.cfg.sub_y1),
                        width=int(mon_w * (self.cfg.sub_x2 - self.cfg.sub_x1)),
                        height=int(mon_h * (self.cfg.sub_y2 - self.cfg.sub_y1)),
                    )
                    sub_crop = watcher.grab_bgr(sub_region, exclude_rect=bar_rect)
                    if sub_crop is not None and watcher.has_significant_change(sub_crop, channel="sub"):
                        last_norm_shown = process_crop(sub_crop, last_norm_shown)

                    if self.cfg.capture_help_box:
                        help_region = CaptureRegion(
                            left=int(mon_w * self.cfg.help_x1),
                            top=int(mon_h * self.cfg.help_y1),
                            width=int(mon_w * (self.cfg.help_x2 - self.cfg.help_x1)),
                            height=int(mon_h * (self.cfg.help_y2 - self.cfg.help_y1)),
                        )
                        help_crop = watcher.grab_bgr(help_region, exclude_rect=bar_rect)
                        if help_crop is not None and watcher.has_significant_change(help_crop, threshold=2.8, channel="help"):
                            last_help_norm = process_crop(help_crop, last_help_norm, prefix="BILGI · ")
                except Exception:
                    # Survive UAC, alt-tab, screen lock, or display mode switches cleanly
                    time.sleep(0.5)

                elapsed = (time.time() - t0) * 1000.0
                sleep_ms = max(40.0, self.cfg.poll_interval_ms - elapsed)
                time.sleep(sleep_ms / 1000.0)
        finally:
            ocr.close()
            watcher.close()

    def _drain_ui_queue(self) -> None:
        if not self._running:
            return
        updated = False
        while True:
            try:
                tr_text, en_text, meta = self._ui_queue.get_nowait()
            except queue.Empty:
                break
            self.tr_lbl.configure(text=tr_text)
            self.en_lbl.configure(text=f"[{meta}] {en_text}" if en_text else "")
            self._history.append((tr_text, en_text, meta))
            if len(self._history) > 100:
                self._history = self._history[-100:]
            self._last_update_ts = time.time()
            self._set_status("AKTIF")
            updated = True

        # Sync click-through & header visibility with whether GTA is focused:
        # - In GTA: mouse/clicks pass straight through (never steals focus or pops up!),
        #           header bar hidden for clean movie-subtitle look, idle bar fully hidden.
        # - Alt-Tab / Desktop: controls become visible & interactive for dragging/settings/exit.
        gta_active = _is_gta_foreground()
        want_locked = gta_active and self.cfg.click_through_in_game
        if want_locked != self._in_game_locked:
            self._in_game_locked = want_locked
            if self._hwnd:
                _set_click_through(self._hwnd, want_locked)
            if want_locked:
                if self._header_visible:
                    self._header.pack_forget()
                    self._header_visible = False
            else:
                if not self._header_visible:
                    self._header.pack(fill="x", side="top", before=self._body)
                    self._header_visible = True
                if self._win_hidden:
                    self.root.deiconify()
                    self._win_hidden = False
                if not self._has_active_sub:
                    self.tr_lbl.configure(
                        text="Hazir (Alt-Tab: kontrol acik | Oyunda: tiklama gecirgen & otomatik gizli)",
                        fg="#94A3B8",
                    )
                self.root.attributes("-alpha", self.cfg.opacity)

        if updated:
            self._has_active_sub = True
            self.tr_lbl.configure(fg="#FFF8DC")
            self.root.attributes("-alpha", self.cfg.opacity)
            if self._win_hidden:
                self._win_hidden = False
                _show_no_activate(self.root, self._hwnd)
        elif (time.time() - self._last_update_ts) > self.cfg.subtitle_hold_sec:
            if self._has_active_sub or (self._in_game_locked and not self._win_hidden):
                self._has_active_sub = False
                if self.cfg.auto_hide_idle and self._in_game_locked:
                    self.tr_lbl.configure(text="")
                    self.en_lbl.configure(text="")
                    if not self._win_hidden:
                        self.root.withdraw()
                        self._win_hidden = True
                elif not self._in_game_locked:
                    self.tr_lbl.configure(
                        text="Hazir (Alt-Tab: kontrol acik | Oyunda: tiklama gecirgen & otomatik gizli)",
                        fg="#94A3B8",
                    )
                    self.root.attributes("-alpha", self.cfg.opacity)

        self.root.after(80, self._drain_ui_queue)

    def shutdown(self) -> None:
        self._running = False
        try:
            save_config(self.cfg)
        except Exception:
            pass
        self.root.destroy()

    def run(self) -> None:
        self.root.mainloop()


if __name__ == "__main__":
    if not _acquire_single_instance():
        raise SystemExit(0)
    SubtitleBarApp().run()
