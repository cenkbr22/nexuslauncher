use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex as StdMutex};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::epic::downloader::{DownloadController, DownloadProgressEvent};
use crate::epic::fortnite::{DiscordFortniteSnapshot, RankedTrackInfo};
use crate::epic::launcher::RunningGameInfo;
use crate::epic::library::LibraryGame;
use crate::storage::{DiscordRpcConfig, LauncherSettings};

/// Official Nexus Launcher Discord Application ID (local Discord Desktop IPC Rich Presence).
pub const DISCORD_APP_ID: &str = "1586339490786582591";

/// Art Asset key in Discord Developer Portal (`Rich Presence -> Art Assets`).
/// Discord requires an explicit `large_image` in `assets` to render `small_image` (the bottom-right
/// equipped Fortnite skin badge) on top of the Nexus Launcher logo.
pub const DISCORD_LOGO_ASSET_KEY: &str = "nexus_logo";

const OP_HANDSHAKE: u32 = 0;
const OP_FRAME: u32 = 1;
const OP_CLOSE: u32 = 2;
const OP_PING: u32 = 3;
const OP_PONG: u32 = 4;

const MAX_IPC_FRAME_BYTES: usize = 1024 * 1024;
const RECONNECT_INTERVAL: Duration = Duration::from_secs(5);
const PROGRESS_THROTTLE: Duration = Duration::from_secs(5);
const TRANSITION_MIN_GAP: Duration = Duration::from_millis(900);

/// Normalized Discord Rich Presence activity snapshot.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DiscordActivity {
    pub kind: ActivityKind,
    pub details: String,
    pub state: String,
    pub start_timestamp: Option<i64>,
    pub large_image: Option<String>,
    pub large_text: Option<String>,
    pub small_image: Option<String>,
    pub small_text: Option<String>,
    pub button_label: Option<String>,
    pub button_url: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ActivityKind {
    Playing,
    Downloading,
    Showcase,
}

/// Frontend status & live preview bundle returned to Settings → Discord RPC.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscordRpcStatus {
    pub connected: bool,
    pub app_id: String,
    pub snapshot: Option<DiscordFortniteSnapshot>,
    pub current_activity: Option<DiscordActivity>,
}

impl DiscordActivity {
    pub fn to_json(&self) -> Value {
        let mut obj = serde_json::Map::new();
        obj.insert("type".into(), json!(0)); // 0 = Playing
        if !self.details.is_empty() {
            obj.insert("details".into(), json!(truncate_str(&self.details, 128)));
        }
        if !self.state.is_empty() {
            obj.insert("state".into(), json!(truncate_str(&self.state, 128)));
        }
        if let Some(ts) = self.start_timestamp {
            if ts > 0 {
                obj.insert("timestamps".into(), json!({ "start": ts }));
            }
        }
        // Discord requires `large_image` to render `small_image`.
        if let Some(ref img) = self.large_image {
            let mut assets = serde_json::Map::new();
            assets.insert("large_image".into(), json!(img));
            if let Some(ref text) = self.large_text {
                if !text.is_empty() {
                    assets.insert("large_text".into(), json!(truncate_str(text, 128)));
                }
            }
            if let Some(ref small) = self.small_image {
                assets.insert("small_image".into(), json!(small));
                if let Some(ref stext) = self.small_text {
                    if !stext.is_empty() {
                        assets.insert("small_text".into(), json!(truncate_str(stext, 128)));
                    }
                }
            }
            obj.insert("assets".into(), Value::Object(assets));
        }
        if let (Some(ref label), Some(ref url)) = (&self.button_label, &self.button_url) {
            if !label.is_empty() && is_valid_http_url(url) {
                obj.insert(
                    "buttons".into(),
                    json!([{
                        "label": truncate_str(label, 32),
                        "url": url,
                    }]),
                );
            }
        }
        Value::Object(obj)
    }
}

fn is_valid_http_url(url: &str) -> bool {
    let t = url.trim();
    (t.starts_with("https://") || t.starts_with("http://")) && t.len() <= 256
}

fn truncate_str(s: &str, max_chars: usize) -> String {
    let trimmed = s.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    let mut out: String = trimmed.chars().take(max_chars.saturating_sub(1)).collect();
    out.push('…');
    out
}

fn format_thousands(n: i64, sep: char) -> String {
    let neg = n < 0;
    let digits = n.unsigned_abs().to_string();
    let mut out = String::with_capacity(digits.len() + digits.len() / 3 + 1);
    for (i, ch) in digits.chars().rev().enumerate() {
        if i > 0 && i % 3 == 0 {
            out.push(sep);
        }
        out.push(ch);
    }
    let formatted: String = out.chars().rev().collect();
    if neg {
        format!("-{formatted}")
    } else {
        formatted
    }
}

fn is_english(cfg: &DiscordRpcConfig) -> bool {
    cfg.language.trim().eq_ignore_ascii_case("en")
}

/// Shared runtime controller allowing sync/async launcher hooks to signal Discord RPC instantly.
pub struct DiscordRpcController {
    window_visible: AtomicBool,
    connected: AtomicBool,
    shutdown: AtomicBool,
    last_activity: Mutex<Option<DiscordActivity>>,
    signal_lock: StdMutex<u64>,
    signal_cv: Condvar,
}

impl DiscordRpcController {
    pub fn new(initially_visible: bool) -> Self {
        Self {
            window_visible: AtomicBool::new(initially_visible),
            connected: AtomicBool::new(false),
            shutdown: AtomicBool::new(false),
            last_activity: Mutex::new(None),
            signal_lock: StdMutex::new(0),
            signal_cv: Condvar::new(),
        }
    }

    pub fn set_window_visible(&self, visible: bool) {
        let prev = self.window_visible.swap(visible, Ordering::SeqCst);
        if prev != visible {
            self.bump();
        }
    }

    pub fn is_window_visible(&self) -> bool {
        self.window_visible.load(Ordering::Relaxed)
    }

    pub fn is_connected(&self) -> bool {
        self.connected.load(Ordering::Relaxed)
    }

    pub fn current_activity(&self) -> Option<DiscordActivity> {
        self.last_activity.lock().clone()
    }

    pub fn bump(&self) {
        if let Ok(mut gen) = self.signal_lock.lock() {
            *gen = gen.wrapping_add(1);
            self.signal_cv.notify_all();
        }
    }

    pub fn request_shutdown(&self) {
        self.shutdown.store(true, Ordering::SeqCst);
        self.bump();
    }
}

/// Snapshot of live launcher state passed into the background Discord RPC worker.
pub struct RpcStateSources {
    pub settings: Arc<Mutex<LauncherSettings>>,
    pub library_cache: Arc<Mutex<HashMap<String, Vec<LibraryGame>>>>,
    pub running_games: Arc<Mutex<Vec<RunningGameInfo>>>,
    pub active_download_ctrl: Arc<Mutex<Option<(String, DownloadController)>>>,
    pub latest_download_event: Arc<Mutex<Option<DownloadProgressEvent>>>,
    pub fortnite_snapshot: Arc<Mutex<Option<DiscordFortniteSnapshot>>>,
    pub controller: Arc<DiscordRpcController>,
}

/// Encodes a Discord IPC binary frame: `[opcode: u32 LE][length: u32 LE][utf8 json]`.
pub fn encode_ipc_frame(opcode: u32, payload: &[u8]) -> Vec<u8> {
    let mut buf = Vec::with_capacity(8 + payload.len());
    buf.extend_from_slice(&opcode.to_le_bytes());
    buf.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    buf.extend_from_slice(payload);
    buf
}

/// Decodes a single Discord IPC frame from a byte reader.
pub fn decode_ipc_frame<R: Read>(reader: &mut R) -> io::Result<(u32, Vec<u8>)> {
    let mut header = [0u8; 8];
    reader.read_exact(&mut header)?;
    let opcode = u32::from_le_bytes([header[0], header[1], header[2], header[3]]);
    let len = u32::from_le_bytes([header[4], header[5], header[6], header[7]]) as usize;
    if len > MAX_IPC_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("Discord IPC frame exceeds safety limit ({len} bytes)"),
        ));
    }
    let mut payload = vec![0u8; len];
    if len > 0 {
        reader.read_exact(&mut payload)?;
    }
    Ok((opcode, payload))
}

#[cfg(windows)]
struct DiscordIpcConnection {
    pipe: std::fs::File,
}

#[cfg(windows)]
impl DiscordIpcConnection {
    fn connect(client_id: &str) -> io::Result<Self> {
        let mut last_err = io::Error::new(io::ErrorKind::NotFound, "Discord IPC pipe not found");
        for idx in 0..10 {
            let path = format!(r"\\.\pipe\discord-ipc-{idx}");
            match std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(&path)
            {
                Ok(pipe) => {
                    let mut conn = Self { pipe };
                    match conn.handshake(client_id) {
                        Ok(()) => return Ok(conn),
                        Err(e) => {
                            last_err = e;
                        }
                    }
                }
                Err(e) => {
                    last_err = e;
                }
            }
        }
        Err(last_err)
    }

    fn send_raw(&mut self, opcode: u32, payload: &Value) -> io::Result<()> {
        let bytes = serde_json::to_vec(payload)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, e))?;
        let frame = encode_ipc_frame(opcode, &bytes);
        self.pipe.write_all(&frame)?;
        self.pipe.flush()
    }

    fn recv_frame(&mut self) -> io::Result<(u32, Value)> {
        loop {
            let (opcode, bytes) = decode_ipc_frame(&mut self.pipe)?;
            if opcode == OP_PING {
                let pong = encode_ipc_frame(OP_PONG, &bytes);
                let _ = self.pipe.write_all(&pong);
                let _ = self.pipe.flush();
                continue;
            }
            if opcode == OP_CLOSE {
                return Err(io::Error::new(
                    io::ErrorKind::BrokenPipe,
                    "Discord closed IPC pipe",
                ));
            }
            let val: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
            return Ok((opcode, val));
        }
    }

    fn handshake(&mut self, client_id: &str) -> io::Result<()> {
        let payload = json!({
            "v": 1,
            "client_id": client_id,
        });
        self.send_raw(OP_HANDSHAKE, &payload)?;
        let (opcode, resp) = self.recv_frame()?;
        if opcode == OP_FRAME && resp.get("evt").and_then(|v| v.as_str()) == Some("READY") {
            Ok(())
        } else {
            Err(io::Error::new(
                io::ErrorKind::ConnectionRefused,
                "Unexpected Discord IPC handshake response",
            ))
        }
    }

    fn set_activity(&mut self, activity: Option<&DiscordActivity>) -> io::Result<()> {
        let pid = std::process::id();
        let activity_val = match activity {
            Some(a) => a.to_json(),
            None => Value::Null,
        };
        let payload = json!({
            "cmd": "SET_ACTIVITY",
            "args": {
                "pid": pid,
                "activity": activity_val,
            },
            "nonce": uuid::Uuid::new_v4().to_string(),
        });
        self.send_raw(OP_FRAME, &payload)?;
        let _ = self.recv_frame()?;
        Ok(())
    }

    fn close_gracefully(mut self) {
        let _ = self.set_activity(None);
        let _ = self.send_raw(OP_CLOSE, &json!({}));
    }
}

fn find_game_cover_url(
    library_cache: &HashMap<String, Vec<LibraryGame>>,
    app_name: &str,
) -> Option<String> {
    for games in library_cache.values() {
        if let Some(g) = games
            .iter()
            .find(|g| g.app_name.eq_ignore_ascii_case(app_name))
        {
            for candidate in [g.box_art_url.as_deref(), g.wide_art_url.as_deref()] {
                if let Some(url) = candidate {
                    if is_valid_http_url(url) {
                        return Some(url.trim().to_string());
                    }
                }
            }
        }
    }
    None
}

fn parse_rfc3339_unix(ts: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(ts)
        .ok()
        .map(|dt| dt.timestamp())
}

/// Picks the user-selected Ranked track (or highest active division across modes).
pub fn pick_ranked_track<'a>(
    tracks: &'a [RankedTrackInfo],
    rank_mode: &str,
) -> Option<&'a RankedTrackInfo> {
    if tracks.is_empty() {
        return None;
    }
    let mode = rank_mode.trim().to_ascii_lowercase();
    if mode.is_empty() || mode == "highest" {
        return tracks.first();
    }
    tracks
        .iter()
        .find(|t| t.mode_group.eq_ignore_ascii_case(&mode) || t.ranking_type.eq_ignore_ascii_case(&mode))
        .or_else(|| tracks.first())
}

fn resolve_images(
    cfg: &DiscordRpcConfig,
    game_cover: Option<(String, String)>,
    fn_snap: Option<&DiscordFortniteSnapshot>,
) -> (Option<String>, Option<String>, Option<String>, Option<String>) {
    let skin_pair = fn_snap.and_then(|s| {
        s.skin_icon_url
            .as_deref()
            .filter(|u| is_valid_http_url(u))
            .map(|u| {
                (
                    u.trim().to_string(),
                    s.skin_name
                        .clone()
                        .filter(|n| !n.trim().is_empty())
                        .unwrap_or_else(|| s.display_name.clone()),
                )
            })
    });

    match cfg.image_mode.as_str() {
        "nexus_logo" => {
            if cfg.show_skin_badge {
                if let Some((skin_url, skin_text)) = skin_pair {
                    return (
                        Some(DISCORD_LOGO_ASSET_KEY.to_string()),
                        Some("Nexus Launcher".to_string()),
                        Some(skin_url),
                        Some(skin_text),
                    );
                }
            }
            (None, None, None, None)
        }
        "equipped_skin" => {
            if let Some((skin_url, skin_text)) = skin_pair {
                let (small_img, small_txt) = if cfg.show_skin_badge {
                    (
                        Some(DISCORD_LOGO_ASSET_KEY.to_string()),
                        Some("Nexus Launcher".to_string()),
                    )
                } else {
                    (None, None)
                };
                (Some(skin_url), Some(skin_text), small_img, small_txt)
            } else if let Some((cover_url, cover_text)) = game_cover {
                (Some(cover_url), Some(cover_text), None, None)
            } else {
                (None, None, None, None)
            }
        }
        // "auto" (default): game cover when playing/downloading, glowing NL logo when idle;
        // when `show_skin_badge` is enabled and the active account has a Fortnite skin,
        // displays the skin as a circular badge in the bottom-right corner.
        _ => {
            if let Some((cover_url, cover_text)) = game_cover {
                let (small_img, small_txt) = if cfg.show_skin_badge {
                    match skin_pair {
                        Some((u, t)) => (Some(u), Some(t)),
                        None => (None, None),
                    }
                } else {
                    (None, None)
                };
                (Some(cover_url), Some(cover_text), small_img, small_txt)
            } else if cfg.show_skin_badge {
                if let Some((skin_url, skin_text)) = skin_pair {
                    (
                        Some(DISCORD_LOGO_ASSET_KEY.to_string()),
                        Some("Nexus Launcher".to_string()),
                        Some(skin_url),
                        Some(skin_text),
                    )
                } else {
                    (None, None, None, None)
                }
            } else {
                (None, None, None, None)
            }
        }
    }
}

fn resolve_button(cfg: &DiscordRpcConfig) -> (Option<String>, Option<String>) {
    let label = cfg.button_label.trim();
    let url = cfg.button_url.trim();
    if !label.is_empty() && is_valid_http_url(url) {
        (Some(label.to_string()), Some(url.to_string()))
    } else {
        (None, None)
    }
}

fn build_fortnite_stat_chips(
    cfg: &DiscordRpcConfig,
    snap: &DiscordFortniteSnapshot,
    include_level: bool,
    include_name: bool,
) -> Vec<String> {
    let en = is_english(cfg);
    let mut chips: Vec<String> = Vec::new();
    if include_name && cfg.show_account_name && !snap.display_name.trim().is_empty() {
        chips.push(snap.display_name.trim().to_string());
    }
    if include_level && cfg.show_fn_level && snap.season_level > 0 {
        chips.push(if en {
            format!("Level {}", snap.season_level)
        } else {
            format!("Seviye {}", snap.season_level)
        });
    }
    if cfg.show_fn_rank {
        if let Some(track) = pick_ranked_track(&snap.ranked_tracks, &cfg.rank_mode) {
            chips.push(track.format_badge_lang(en));
        }
    }
    if cfg.show_crown_wins && snap.crown_wins > 0 {
        chips.push(if en {
            if snap.crown_wins == 1 {
                "👑 1 Crown".to_string()
            } else {
                format!("👑 {} Crowns", snap.crown_wins)
            }
        } else {
            format!("👑 {} Taç", snap.crown_wins)
        });
    }
    if cfg.show_vbucks {
        chips.push(if en {
            format!("{} V-Bucks", format_thousands(snap.vbucks, ','))
        } else {
            format!("{} V-Papel", format_thousands(snap.vbucks, '.'))
        });
    }
    chips
}

/// Computes the exact Discord Rich Presence activity governed by `DiscordRpcConfig`.
/// Returns `None` when RPC is disabled or hidden-in-tray with `show_when_in_tray = false`.
pub fn compute_activity(
    cfg: &DiscordRpcConfig,
    running_games: &[RunningGameInfo],
    active_download: Option<&DownloadProgressEvent>,
    window_visible: bool,
    fn_snap: Option<&DiscordFortniteSnapshot>,
    library_cache: &HashMap<String, Vec<LibraryGame>>,
    launcher_started_unix: i64,
    download_started_unix: Option<i64>,
) -> Option<DiscordActivity> {
    if !cfg.enabled {
        return None;
    }

    let en = is_english(cfg);
    let (button_label, button_url) = resolve_button(cfg);

    // 1. Playing a game (highest priority — stays active even in System Tray)
    if cfg.show_playing_game {
        if let Some(game) = running_games.last() {
            let start_ts = if cfg.show_elapsed_time {
                Some(parse_rfc3339_unix(&game.started_at).unwrap_or(launcher_started_unix))
            } else {
                None
            };
            let is_fortnite = game.app_name.eq_ignore_ascii_case("Fortnite");
            let details = if en {
                format!("Playing {}", game.title)
            } else {
                format!("{} oynuyor", game.title)
            };

            let state = if is_fortnite {
                if let Some(snap) = fn_snap {
                    let chips = build_fortnite_stat_chips(cfg, snap, true, true);
                    if !chips.is_empty() {
                        chips.join(" • ")
                    } else if !cfg.custom_status.trim().is_empty() {
                        cfg.custom_status.trim().to_string()
                    } else {
                        String::new()
                    }
                } else if cfg.show_account_name && !game.display_name.trim().is_empty() {
                    game.display_name.clone()
                } else {
                    cfg.custom_status.trim().to_string()
                }
            } else if running_games.len() > 1 {
                if en {
                    format!("+{} more running", running_games.len() - 1)
                } else {
                    format!("+{} oyun daha açık", running_games.len() - 1)
                }
            } else if !cfg.custom_status.trim().is_empty() {
                cfg.custom_status.trim().to_string()
            } else if cfg.show_account_name && !game.display_name.trim().is_empty() {
                game.display_name.clone()
            } else {
                String::new()
            };

            let game_cover = find_game_cover_url(library_cache, &game.app_name)
                .map(|url| (url, game.title.clone()));
            let (large_image, large_text, small_image, small_text) =
                resolve_images(cfg, game_cover, fn_snap);

            return Some(DiscordActivity {
                kind: ActivityKind::Playing,
                details,
                state,
                start_timestamp: start_ts,
                large_image,
                large_text,
                small_image,
                small_text,
                button_label,
                button_url,
            });
        }
    }

    // 2. Active download / update / file verification
    if cfg.show_downloads {
        if let Some(ev) = active_download {
            let is_active_phase = matches!(
                ev.phase.as_str(),
                "analyzing" | "staging" | "downloading" | "verifying" | "cleaning" | "paused"
            );
            if is_active_phase {
                let pct = if ev.total_download_bytes > 0 {
                    ((ev.downloaded_bytes as f64 / ev.total_download_bytes as f64) * 100.0)
                        .clamp(0.0, 100.0)
                        .round() as u32
                } else if ev.total_write_bytes > 0 {
                    ((ev.written_bytes as f64 / ev.total_write_bytes as f64) * 100.0)
                        .clamp(0.0, 100.0)
                        .round() as u32
                } else {
                    0
                };

                let details = if en {
                    match ev.phase.as_str() {
                        "paused" => format!("Paused: {}", ev.title),
                        "verifying" => format!("Verifying: {}", ev.title),
                        "analyzing" => format!("Analyzing: {}", ev.title),
                        _ => format!("Downloading: {}", ev.title),
                    }
                } else {
                    match ev.phase.as_str() {
                        "paused" => format!("Duraklatıldı: {}", ev.title),
                        "verifying" => format!("Doğrulanıyor: {}", ev.title),
                        "analyzing" => format!("Analiz ediliyor: {}", ev.title),
                        _ => format!("İndiriliyor: {}", ev.title),
                    }
                };
                let state = if ev.phase == "paused" {
                    if en {
                        format!("{pct}% • Paused")
                    } else {
                        format!("%{pct} • Duraklatıldı")
                    }
                } else if ev.download_speed_bps > 0 {
                    let mbps = ev.download_speed_bps as f64 / (1024.0 * 1024.0);
                    if en {
                        format!("{pct}% • {mbps:.1} MB/s")
                    } else {
                        format!("%{pct} • {mbps:.1} MB/s")
                    }
                } else if pct > 0 {
                    if en {
                        format!("{pct}%")
                    } else {
                        format!("%{pct}")
                    }
                } else if en {
                    "Preparing".to_string()
                } else {
                    "Hazırlanıyor".to_string()
                };

                let game_cover = find_game_cover_url(library_cache, &ev.app_name)
                    .map(|url| (url, ev.title.clone()));
                let (large_image, large_text, small_image, small_text) =
                    resolve_images(cfg, game_cover, fn_snap);

                return Some(DiscordActivity {
                    kind: ActivityKind::Downloading,
                    details,
                    state,
                    start_timestamp: if cfg.show_elapsed_time {
                        download_started_unix.or(Some(launcher_started_unix))
                    } else {
                        None
                    },
                    large_image,
                    large_text,
                    small_image,
                    small_text,
                    button_label,
                    button_url,
                });
            }
        }
    }

    // 3. Respect "Show when minimized in System Tray" toggle when idle
    if !window_visible && !cfg.show_when_in_tray {
        return None;
    }

    // 4. Idle Cool Fortnite / Custom Showcase (ZERO boring filler like "Ana Sayfa" / "3 yüklü oyun")
    let custom = cfg.custom_status.trim();
    let (details, state) = if !custom.is_empty() {
        let state = fn_snap
            .map(|snap| build_fortnite_stat_chips(cfg, snap, true, true).join(" • "))
            .unwrap_or_default();
        (custom.to_string(), state)
    } else if let Some(snap) = fn_snap {
        let mut header_parts: Vec<String> = Vec::new();
        if cfg.show_account_name && !snap.display_name.trim().is_empty() {
            header_parts.push(snap.display_name.trim().to_string());
        } else if cfg.show_fn_level || cfg.show_fn_rank || cfg.show_crown_wins || cfg.show_vbucks {
            header_parts.push("Fortnite".to_string());
        }
        if cfg.show_fn_level && snap.season_level > 0 {
            header_parts.push(if en {
                format!("Level {}", snap.season_level)
            } else {
                format!("Seviye {}", snap.season_level)
            });
        }

        let secondary = build_fortnite_stat_chips(cfg, snap, false, false);
        let details = header_parts.join(" • ");
        let state = secondary.join(" • ");

        if details.is_empty() && state.is_empty() {
            (String::new(), String::new())
        } else if details.is_empty() {
            (state, String::new())
        } else {
            (details, state)
        }
    } else {
        (String::new(), String::new())
    };

    let (large_image, large_text, small_image, small_text) = resolve_images(cfg, None, fn_snap);

    Some(DiscordActivity {
        kind: ActivityKind::Showcase,
        details,
        state,
        start_timestamp: if cfg.show_elapsed_time {
            Some(launcher_started_unix)
        } else {
            None
        },
        large_image,
        large_text,
        small_image,
        small_text,
        button_label,
        button_url,
    })
}

/// Spawns a lightweight dedicated OS thread that keeps Discord Rich Presence synchronized with
/// Nexus Launcher's live state (reconnecting gracefully whenever Discord starts or restarts).
pub fn spawn_discord_rpc_worker(sources: RpcStateSources) {
    #[cfg(windows)]
    {
        let _ = std::thread::Builder::new()
            .name("nexus-discord-rpc".into())
            .spawn(move || run_worker_loop(sources));
    }
    #[cfg(not(windows))]
    {
        let _ = sources;
    }
}

#[cfg(windows)]
fn run_worker_loop(sources: RpcStateSources) {
    let launcher_started_unix = chrono::Utc::now().timestamp();
    let mut conn: Option<DiscordIpcConnection> = None;
    let mut last_connect_attempt: Option<Instant> = None;
    let mut last_sent: Option<DiscordActivity> = None;
    let mut last_sent_at: Option<Instant> = None;
    let mut download_session: Option<(String, i64)> = None;
    let mut last_seen_gen = 0u64;

    loop {
        if sources.controller.shutdown.load(Ordering::SeqCst) {
            if let Some(active) = conn.take() {
                active.close_gracefully();
            }
            sources.controller.connected.store(false, Ordering::Relaxed);
            *sources.controller.last_activity.lock() = None;
            break;
        }

        let cfg = sources.settings.lock().discord_rpc.clone();
        if !cfg.enabled {
            if let Some(active) = conn.take() {
                active.close_gracefully();
            }
            sources.controller.connected.store(false, Ordering::Relaxed);
            *sources.controller.last_activity.lock() = None;
            last_sent = None;
            last_sent_at = None;
            wait_for_signal_or_timeout(
                &sources.controller,
                &mut last_seen_gen,
                Duration::from_secs(3),
            );
            continue;
        }

        // Compute desired activity first so we can clear cleanly when `None` (e.g. tray hidden)
        let running = sources.running_games.lock().clone();
        let has_dl_ctrl = sources.active_download_ctrl.lock().is_some();
        let dl_ev = if has_dl_ctrl {
            sources.latest_download_event.lock().clone()
        } else {
            None
        };
        if let Some(ref ev) = dl_ev {
            let same_app = download_session
                .as_ref()
                .map(|(a, _)| a.eq_ignore_ascii_case(&ev.app_name))
                .unwrap_or(false);
            if !same_app {
                download_session = Some((ev.app_name.clone(), chrono::Utc::now().timestamp()));
            }
        } else {
            download_session = None;
        }

        let window_visible = sources.controller.window_visible.load(Ordering::Relaxed);
        let fn_snap = sources.fortnite_snapshot.lock().clone();
        let lib_cache = sources.library_cache.lock().clone();

        let desired = compute_activity(
            &cfg,
            &running,
            dl_ev.as_ref(),
            window_visible,
            fn_snap.as_ref(),
            &lib_cache,
            launcher_started_unix,
            download_session.as_ref().map(|(_, ts)| *ts),
        );
        *sources.controller.last_activity.lock() = desired.clone();

        // If nothing should be displayed right now (e.g. minimized in tray with show_when_in_tray = false)
        if desired.is_none() {
            if let Some(active_conn) = conn.as_mut() {
                if last_sent.is_some() {
                    if active_conn.set_activity(None).is_err() {
                        conn = None;
                        sources.controller.connected.store(false, Ordering::Relaxed);
                    }
                    last_sent = None;
                    last_sent_at = Some(Instant::now());
                }
            }
            wait_for_signal_or_timeout(
                &sources.controller,
                &mut last_seen_gen,
                Duration::from_secs(2),
            );
            continue;
        }

        // Connect or reconnect to local Discord Desktop IPC pipe
        if conn.is_none() {
            let should_try = last_connect_attempt
                .map(|t| t.elapsed() >= RECONNECT_INTERVAL)
                .unwrap_or(true);
            if should_try {
                last_connect_attempt = Some(Instant::now());
                if let Ok(new_conn) = DiscordIpcConnection::connect(DISCORD_APP_ID) {
                    conn = Some(new_conn);
                    sources.controller.connected.store(true, Ordering::Relaxed);
                    last_sent = None;
                    last_sent_at = None;
                } else {
                    sources.controller.connected.store(false, Ordering::Relaxed);
                }
            }
        }

        if let (Some(active_conn), Some(next)) = (conn.as_mut(), desired) {
            let changed = last_sent.as_ref() != Some(&next);
            if changed {
                let kind_changed = last_sent
                    .as_ref()
                    .map(|prev| prev.kind != next.kind)
                    .unwrap_or(true);
                let min_gap = if !kind_changed && next.kind == ActivityKind::Downloading {
                    PROGRESS_THROTTLE
                } else if kind_changed {
                    Duration::ZERO
                } else {
                    TRANSITION_MIN_GAP
                };
                let ready = last_sent_at
                    .map(|t| t.elapsed() >= min_gap)
                    .unwrap_or(true);

                if ready {
                    match active_conn.set_activity(Some(&next)) {
                        Ok(()) => {
                            last_sent = Some(next);
                            last_sent_at = Some(Instant::now());
                        }
                        Err(_) => {
                            conn = None;
                            sources.controller.connected.store(false, Ordering::Relaxed);
                            last_sent = None;
                            last_sent_at = None;
                            last_connect_attempt = Some(Instant::now());
                        }
                    }
                }
            }
        }

        let wait_dur = if conn.is_some() {
            Duration::from_secs(2)
        } else {
            RECONNECT_INTERVAL
        };
        wait_for_signal_or_timeout(&sources.controller, &mut last_seen_gen, wait_dur);
    }
}

#[cfg(windows)]
fn wait_for_signal_or_timeout(
    controller: &DiscordRpcController,
    last_seen_gen: &mut u64,
    timeout: Duration,
) {
    if let Ok(guard) = controller.signal_lock.lock() {
        if *guard != *last_seen_gen {
            *last_seen_gen = *guard;
            return;
        }
        let (new_guard, _) = controller
            .signal_cv
            .wait_timeout(guard, timeout)
            .unwrap_or_else(|e| e.into_inner());
        *last_seen_gen = *new_guard;
    } else {
        std::thread::sleep(timeout);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn sample_fn_snapshot() -> DiscordFortniteSnapshot {
        DiscordFortniteSnapshot {
            account_id: "acc1".into(),
            display_name: "Withsay".into(),
            season_level: 142,
            account_level: 2850,
            crown_wins: 18,
            season_wins: 32,
            total_wins: 410,
            vbucks: 4250,
            skin_name: Some("Raven".into()),
            skin_icon_url: Some("https://fortnite-api.com/images/cosmetics/br/cid_102/smallicon.png".into()),
            ranked_tracks: vec![
                RankedTrackInfo {
                    ranking_type: "ranked-br".into(),
                    mode_group: "ranked-br".into(),
                    mode_label: "BR".into(),
                    division: 14,
                    division_name: "Elmas III".into(),
                    progress_pct: 64,
                    leaderboard_rank: None,
                    last_updated: "2026-12-25T10:00:00Z".into(),
                },
                RankedTrackInfo {
                    ranking_type: "ranked_blastberry_build".into(),
                    mode_group: "reload".into(),
                    mode_label: "Reload".into(),
                    division: 15,
                    division_name: "Seçkin".into(),
                    progress_pct: 42,
                    leaderboard_rank: None,
                    last_updated: "2026-12-25T12:00:00Z".into(),
                },
            ],
            updated_at: "2026-12-26T12:00:00Z".into(),
        }
    }

    #[test]
    fn ipc_frame_encode_decode_roundtrip() {
        let payload = br#"{"v":1,"client_id":"1586339490786582591"}"#;
        let encoded = encode_ipc_frame(OP_HANDSHAKE, payload);
        assert_eq!(encoded.len(), 8 + payload.len());
        let mut cursor = Cursor::new(encoded);
        let (op, decoded) = decode_ipc_frame(&mut cursor).unwrap();
        assert_eq!(op, OP_HANDSHAKE);
        assert_eq!(decoded, payload);
    }

    #[test]
    fn showcase_shows_cool_fortnite_stats_with_no_filler_and_respects_all_toggles() {
        let snap = sample_fn_snapshot();
        let cache = HashMap::new();
        let mut cfg = DiscordRpcConfig::default();

        // Default config: Withsay • Seviye 142 / Elmas III (%64) • 👑 18 Taç
        // Default image_mode is "equipped_skin" + show_skin_badge = true -> big skin + corner nexus_logo badge.
        let act = compute_activity(&cfg, &[], None, true, Some(&snap), &cache, 1000, None).unwrap();
        assert_eq!(act.kind, ActivityKind::Showcase);
        assert_eq!(act.details, "Withsay • Seviye 142");
        assert_eq!(act.state, "Elmas III (%64) • 👑 18 Taç");
        assert_eq!(act.start_timestamp, Some(1000));
        assert_eq!(
            act.large_image.as_deref(),
            Some("https://fortnite-api.com/images/cosmetics/br/cid_102/smallicon.png")
        );
        assert_eq!(act.small_image.as_deref(), Some(DISCORD_LOGO_ASSET_KEY));

        // Auto mode with show_account_name = false -> Fortnite • Seviye 142 + nexus_logo + corner skin badge
        cfg.image_mode = "auto".into();
        cfg.show_account_name = false;
        let act_auto =
            compute_activity(&cfg, &[], None, true, Some(&snap), &cache, 1000, None).unwrap();
        assert_eq!(act_auto.details, "Fortnite • Seviye 142");
        assert_eq!(act_auto.large_image.as_deref(), Some(DISCORD_LOGO_ASSET_KEY));
        assert_eq!(
            act_auto.small_image.as_deref(),
            Some("https://fortnite-api.com/images/cosmetics/br/cid_102/smallicon.png")
        );
        assert_eq!(act_auto.small_text.as_deref(), Some("Raven"));

        // When show_skin_badge is disabled in auto mode, idle omits assets so Discord uses default App Icon
        cfg.show_skin_badge = false;
        let act_no_badge =
            compute_activity(&cfg, &[], None, true, Some(&snap), &cache, 1000, None).unwrap();
        assert!(act_no_badge.large_image.is_none());
        assert!(act_no_badge.small_image.is_none());
        cfg.show_skin_badge = true;

        // Switching rank_mode to reload, enabling account name, vbucks, equipped skin, custom button, disabling timer
        cfg.rank_mode = "reload".into();
        cfg.show_account_name = true;
        cfg.show_vbucks = true;
        cfg.show_elapsed_time = false;
        cfg.image_mode = "equipped_skin".into();
        cfg.button_label = "Nexus Land".into();
        cfg.button_url = "https://discord.gg/nexusland".into();

        let act2 = compute_activity(&cfg, &[], None, true, Some(&snap), &cache, 1000, None).unwrap();
        assert_eq!(act2.details, "Withsay • Seviye 142");
        assert_eq!(act2.state, "Reload • Seçkin (%42) • 👑 18 Taç • 4.250 V-Papel");
        assert!(act2.start_timestamp.is_none());
        assert_eq!(
            act2.large_image.as_deref(),
            Some("https://fortnite-api.com/images/cosmetics/br/cid_102/smallicon.png")
        );
        let json_val = act2.to_json();
        assert_eq!(json_val["buttons"][0]["label"], "Nexus Land");

        // English language mode renders Level, Elite, Crowns, V-Bucks
        cfg.language = "en".into();
        let act_en =
            compute_activity(&cfg, &[], None, true, Some(&snap), &cache, 1000, None).unwrap();
        assert_eq!(act_en.details, "Withsay • Level 142");
        assert_eq!(act_en.state, "Reload • Elite (42%) • 👑 18 Crowns • 4,250 V-Bucks");
        cfg.language = "tr".into();

        // Hidden in tray with show_when_in_tray = false clears presence
        cfg.show_when_in_tray = false;
        assert!(compute_activity(&cfg, &[], None, false, Some(&snap), &cache, 1000, None).is_none());

        // Playing Fortnite still shows even while in tray, with cover + skin badge
        let mut cache_with_fn = HashMap::new();
        cache_with_fn.insert(
            "acc1".into(),
            vec![LibraryGame {
                app_name: "Fortnite".into(),
                catalog_item_id: "cat".into(),
                namespace: "fn".into(),
                title: "Fortnite".into(),
                developer: None,
                description: None,
                box_art_url: Some("https://cdn1.epicgames.com/fn-box.jpg".into()),
                wide_art_url: None,
                hero_art_url: None,
                remote_build_version: "1.0".into(),
                is_installed: true,
                install_location: None,
                installed_build_version: None,
                install_size: 0,
                install_tags: vec![],
                update_available: false,
                is_fortnite: true,
                custom_launch_args: String::new(),
                imported_from_egl: false,
                preferred_account_id: None,
                total_playtime_secs: 0,
                playtime_synced_from_epic: false,
                last_played_at: None,
                third_party_provider: None,
            }],
        );
        cfg.image_mode = "auto".into();
        let running = vec![RunningGameInfo {
            pid: 4242,
            app_name: "Fortnite".into(),
            title: "Fortnite".into(),
            account_id: "acc1".into(),
            display_name: "Withsay".into(),
            started_at: "2026-12-26T11:00:00Z".into(),
        }];
        let playing = compute_activity(&cfg, &running, None, false, Some(&snap), &cache_with_fn, 1000, None).unwrap();
        assert_eq!(playing.kind, ActivityKind::Playing);
        assert_eq!(playing.details, "Fortnite oynuyor");
        assert!(playing.state.contains("Seviye 142"));
        assert!(playing.state.contains("Reload • Seçkin (%42)"));
        assert_eq!(
            playing.large_image.as_deref(),
            Some("https://cdn1.epicgames.com/fn-box.jpg")
        );
        assert_eq!(
            playing.small_image.as_deref(),
            Some("https://fortnite-api.com/images/cosmetics/br/cid_102/smallicon.png")
        );
    }
}
