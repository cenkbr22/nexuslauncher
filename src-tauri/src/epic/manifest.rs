use std::collections::{HashMap, HashSet};
use std::io::{Cursor, Read, Seek, SeekFrom};

use flate2::read::ZlibDecoder;
use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};

use crate::error::{LauncherError, Result};

/// Magic number identifying an Epic Games Binary Manifest (`0x44BEC00C` LE).
pub const BINARY_MANIFEST_MAGIC: u32 = 0x44BEC00C;

/// 128-bit Unreal Engine FGuid stored as 4 little-endian u32 integers (A, B, C, D).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub struct ChunkGuid(pub [u32; 4]);

impl ChunkGuid {
    pub fn to_hex_upper(self) -> String {
        format!(
            "{:08X}{:08X}{:08X}{:08X}",
            self.0[0], self.0[1], self.0[2], self.0[3]
        )
    }

    pub fn from_hex(s: &str) -> Result<Self> {
        let clean = s.trim();
        if clean.len() != 32 {
            return Err(LauncherError::Manifest(format!(
                "Geçersiz GUID uzunluğu ({}): {clean}",
                clean.len()
            )));
        }
        let a = u32::from_str_radix(&clean[0..8], 16)
            .map_err(|_| LauncherError::Manifest(format!("Geçersiz GUID hex: {clean}")))?;
        let b = u32::from_str_radix(&clean[8..16], 16)
            .map_err(|_| LauncherError::Manifest(format!("Geçersiz GUID hex: {clean}")))?;
        let c = u32::from_str_radix(&clean[16..24], 16)
            .map_err(|_| LauncherError::Manifest(format!("Geçersiz GUID hex: {clean}")))?;
        let d = u32::from_str_radix(&clean[24..32], 16)
            .map_err(|_| LauncherError::Manifest(format!("Geçersiz GUID hex: {clean}")))?;
        Ok(Self([a, b, c, d]))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ManifestMeta {
    pub data_version: u8,
    pub feature_level: i32,
    pub is_file_data: bool,
    pub app_id: u32,
    pub app_name: String,
    pub build_version: String,
    pub launch_exe: String,
    pub launch_command: String,
    pub prereq_ids: Vec<String>,
    pub prereq_name: String,
    pub prereq_path: String,
    pub prereq_args: String,
    pub build_id: String,
    pub uninstall_action_path: String,
    pub uninstall_action_args: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChunkInfo {
    pub guid: ChunkGuid,
    pub hash: u64,
    pub sha_hash: [u8; 20],
    pub group_num: u8,
    /// Uncompressed chunk size in bytes (typically 1 MiB).
    pub window_size: u32,
    /// Compressed `.chunk` file size on CDN in bytes.
    pub file_size: u64,
}

impl ChunkInfo {
    /// Returns the CDN-relative chunk path (e.g. `ChunksV4/89/C9696E33277B9DC3_ACBE...chunk`).
    /// Matches Unreal Engine `BuildPatchServices::EFeatureLevel` (`>= 15` -> `ChunksV4`, `>= 6` -> `ChunksV3`).
    pub fn cdn_relative_path(&self, feature_level: i32) -> String {
        let dir = if feature_level >= 15 {
            "ChunksV4"
        } else if feature_level >= 6 {
            "ChunksV3"
        } else if feature_level >= 3 {
            "ChunksV2"
        } else {
            "Chunks"
        };
        format!(
            "{}/{:02}/{:016X}_{}.chunk",
            dir,
            self.group_num,
            self.hash,
            self.guid.to_hex_upper()
        )
    }

    pub fn has_sha1(&self) -> bool {
        self.sha_hash.iter().any(|&b| b != 0)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChunkPart {
    pub guid: ChunkGuid,
    /// Offset inside the uncompressed chunk data.
    pub offset: u32,
    /// Number of bytes to copy from this chunk into the target file.
    pub size: u32,
    /// Byte offset inside the reconstructed target file (computed during parse).
    pub file_offset: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileManifest {
    pub filename: String,
    pub symlink_target: String,
    pub sha_hash: [u8; 20],
    pub file_flags: u8,
    pub install_tags: Vec<String>,
    pub chunk_parts: Vec<ChunkPart>,
    pub file_size: u64,
}

impl FileManifest {
    pub fn sha_hex(&self) -> String {
        hex::encode(self.sha_hash)
    }

    /// Returns true if this file should be included for the given set of selected SDL tags.
    /// Files with empty `install_tags` are mandatory core files and are ALWAYS included.
    pub fn matches_tags(&self, selected_tags: &HashSet<String>) -> bool {
        if self.install_tags.is_empty() {
            return true;
        }
        // If any of the file's install_tags is in the selected set (or empty string tag), include it.
        self.install_tags
            .iter()
            .any(|t| t.is_empty() || selected_tags.contains(t))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Manifest {
    pub meta: ManifestMeta,
    pub chunks: HashMap<ChunkGuid, ChunkInfo>,
    pub files: Vec<FileManifest>,
    pub custom_fields: HashMap<String, String>,
}

impl Manifest {
    /// Parses only the `ManifestMeta` section of an Epic Binary or JSON Manifest.
    /// For compressed binary manifests, this decompresses only the initial metadata section
    /// (typically < 1 KiB) instead of the entire chunk/file table.
    pub fn parse_meta_only(raw: &[u8]) -> Result<ManifestMeta> {
        if raw.len() < 4 {
            return Err(LauncherError::Manifest("Manifest dosyası çok küçük.".into()));
        }
        let magic = u32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]]);
        if magic == BINARY_MANIFEST_MAGIC {
            if raw.len() < 37 {
                return Err(LauncherError::Manifest(
                    "Binary manifest başlığı eksik.".into(),
                ));
            }
            let mut cursor = Cursor::new(raw);
            let _magic = read_u32(&mut cursor)?;
            let header_size = read_u32(&mut cursor)? as usize;
            let _size_uncompressed = read_u32(&mut cursor)? as usize;
            let size_compressed = read_u32(&mut cursor)? as usize;
            let _expected_sha = read_bytes_20(&mut cursor)?;
            let stored_as = read_u8(&mut cursor)?;
            if header_size > raw.len() {
                return Err(LauncherError::Manifest(format!(
                    "Manifest header_size ({header_size}) dosya boyutundan ({}) büyük.",
                    raw.len()
                )));
            }
            let payload_end = header_size.saturating_add(size_compressed).min(raw.len());
            let payload = &raw[header_size..payload_end];
            if (stored_as & 0x01) != 0 {
                let mut decoder = ZlibDecoder::new(payload);
                let mut size_bytes = [0u8; 4];
                decoder.read_exact(&mut size_bytes).map_err(|e| {
                    LauncherError::Manifest(format!("Manifest meta zlib açma hatası: {e}"))
                })?;
                let meta_size = u32::from_le_bytes(size_bytes) as usize;
                if !(4..=4 * 1024 * 1024).contains(&meta_size) {
                    return Err(LauncherError::Manifest(format!(
                        "Geçersiz ManifestMeta boyutu: {meta_size}"
                    )));
                }
                let mut buf = vec![0u8; meta_size];
                buf[..4].copy_from_slice(&size_bytes);
                decoder.read_exact(&mut buf[4..]).map_err(|e| {
                    LauncherError::Manifest(format!("Manifest meta okuma hatası: {e}"))
                })?;
                let mut bc = Cursor::new(buf.as_slice());
                parse_manifest_meta(&mut bc)
            } else {
                let mut bc = Cursor::new(payload);
                parse_manifest_meta(&mut bc)
            }
        } else if raw.iter().find(|b| !b.is_ascii_whitespace()) == Some(&b'{') {
            let v: serde_json::Value = serde_json::from_slice(raw)?;
            Ok(parse_json_meta(&v))
        } else {
            Err(LauncherError::Manifest(format!(
                "Bilinmeyen manifest formatı (magic=0x{magic:08X})"
            )))
        }
    }

    /// Reads only the metadata section of a manifest file on disk (reading at most 64 KiB
    /// for binary manifests before falling back to a full read for JSON manifests).
    pub fn parse_meta_from_file(path: &std::path::Path) -> Result<ManifestMeta> {
        let mut f = std::fs::File::open(path)?;
        let mut prefix = vec![0u8; 64 * 1024];
        let mut total_read = 0usize;
        while total_read < prefix.len() {
            let n = f.read(&mut prefix[total_read..])?;
            if n == 0 {
                break;
            }
            total_read += n;
        }
        prefix.truncate(total_read);
        if prefix.len() >= 4
            && u32::from_le_bytes([prefix[0], prefix[1], prefix[2], prefix[3]])
                == BINARY_MANIFEST_MAGIC
        {
            if let Ok(meta) = Self::parse_meta_only(&prefix) {
                return Ok(meta);
            }
        }
        let full = std::fs::read(path)?;
        Self::parse_meta_only(&full)
    }

    /// Parses either an Epic Binary Manifest (`0x44BEC00C`) or a legacy Epic JSON Manifest.
    pub fn parse(raw: &[u8]) -> Result<Self> {
        if raw.len() < 4 {
            return Err(LauncherError::Manifest("Manifest dosyası çok küçük.".into()));
        }
        let magic = u32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]]);
        if magic == BINARY_MANIFEST_MAGIC {
            Self::parse_binary(raw)
        } else if raw.iter().find(|b| !b.is_ascii_whitespace()) == Some(&b'{') {
            Self::parse_json(raw)
        } else {
            Err(LauncherError::Manifest(format!(
                "Bilinmeyen manifest formatı (magic=0x{magic:08X})"
            )))
        }
    }

    /// Parses an Epic Binary Manifest (`FManifestHeader` + zlib body + `ManifestMeta` +
    /// `ChunkDataList` + `FileManifestList` + `CustomFields`).
    pub fn parse_binary(raw: &[u8]) -> Result<Self> {
        if raw.len() < 37 {
            return Err(LauncherError::Manifest(
                "Binary manifest başlığı eksik.".into(),
            ));
        }

        let mut cursor = Cursor::new(raw);
        let magic = read_u32(&mut cursor)?;
        if magic != BINARY_MANIFEST_MAGIC {
            return Err(LauncherError::Manifest(format!(
                "Geçersiz manifest magic: 0x{magic:08X}"
            )));
        }
        let header_size = read_u32(&mut cursor)? as usize;
        let size_uncompressed = read_u32(&mut cursor)? as usize;
        let size_compressed = read_u32(&mut cursor)? as usize;
        let expected_sha = read_bytes_20(&mut cursor)?;
        let stored_as = read_u8(&mut cursor)?;
        let _header_version = if header_size >= 41 {
            read_u32(&mut cursor)?
        } else {
            0
        };

        if header_size > raw.len() {
            return Err(LauncherError::Manifest(format!(
                "Manifest header_size ({header_size}) dosya boyutundan ({}) büyük.",
                raw.len()
            )));
        }
        let payload_end = (header_size + size_compressed).min(raw.len());
        let compressed_payload = &raw[header_size..payload_end];

        let body: Vec<u8> = if (stored_as & 0x01) != 0 {
            let mut decoder = ZlibDecoder::new(compressed_payload);
            let mut out = Vec::with_capacity(size_uncompressed);
            decoder.read_to_end(&mut out).map_err(|e| {
                LauncherError::Manifest(format!("Manifest zlib açma hatası: {e}"))
            })?;
            out
        } else {
            compressed_payload.to_vec()
        };

        // Verify SHA-1 of uncompressed manifest body
        if expected_sha.iter().any(|&b| b != 0) {
            let actual_sha: [u8; 20] = Sha1::digest(&body).into();
            if actual_sha != expected_sha {
                return Err(LauncherError::Manifest(
                    "Manifest SHA-1 bütünlük doğrulaması başarısız oldu!".into(),
                ));
            }
        }

        let mut bc = Cursor::new(body.as_slice());

        // 1. ManifestMeta
        let meta = parse_manifest_meta(&mut bc)?;

        // 2. ChunkDataList (SoA columnar)
        let chunks = parse_chunk_data_list(&mut bc)?;

        // 3. FileManifestList (SoA columnar)
        let files = parse_file_manifest_list(&mut bc)?;

        // 4. CustomFields (optional)
        let custom_fields = if (bc.position() as usize) < body.len() {
            parse_custom_fields(&mut bc).unwrap_or_default()
        } else {
            HashMap::new()
        };

        Ok(Self {
            meta,
            chunks,
            files,
            custom_fields,
        })
    }

    /// Parses legacy Epic JSON Manifests (older titles & games like DEATHLOOP).
    pub fn parse_json(raw: &[u8]) -> Result<Self> {
        let v: serde_json::Value = serde_json::from_slice(raw)?;
        let meta = parse_json_meta(&v);

        let mut chunks: HashMap<ChunkGuid, ChunkInfo> = HashMap::new();
        let hash_map = v.get("ChunkHashList").and_then(|x| x.as_object());
        let sha_map = v.get("ChunkShaList").and_then(|x| x.as_object());
        let group_map = v.get("DataGroupList").and_then(|x| x.as_object());
        let size_map = v.get("ChunkFilesizeList").and_then(|x| x.as_object());

        if let Some(hm) = hash_map {
            for (guid_str, hash_val) in hm {
                let Ok(guid) = ChunkGuid::from_hex(guid_str) else {
                    continue;
                };
                let hash = hash_val
                    .as_str()
                    .map(parse_epic_decimal_u64_le)
                    .unwrap_or(0);
                let sha_hash = sha_map
                    .and_then(|m| m.get(guid_str))
                    .and_then(|x| x.as_str())
                    .and_then(parse_hex_20)
                    .unwrap_or([0u8; 20]);
                let group_num = group_map
                    .and_then(|m| m.get(guid_str))
                    .and_then(|x| x.as_str())
                    .and_then(|s| s.parse::<u8>().ok())
                    .unwrap_or(0);
                let file_size = size_map
                    .and_then(|m| m.get(guid_str))
                    .and_then(|x| x.as_str())
                    .map(parse_epic_decimal_u64_le)
                    .unwrap_or(0);
                chunks.insert(
                    guid,
                    ChunkInfo {
                        guid,
                        hash,
                        sha_hash,
                        group_num,
                        window_size: 1024 * 1024,
                        file_size,
                    },
                );
            }
        }

        let mut files = Vec::new();
        if let Some(fl) = v.get("FileManifestList").and_then(|x| x.as_array()) {
            for f in fl {
                let filename = normalize_manifest_path(
                    f.get("Filename").and_then(|x| x.as_str()).unwrap_or_default(),
                );
                let sha_hash = f
                    .get("FileHash")
                    .and_then(|x| x.as_str())
                    .map(parse_epic_decimal_bytes_20)
                    .unwrap_or([0u8; 20]);
                let install_tags = f
                    .get("InstallTags")
                    .and_then(|x| x.as_array())
                    .map(|a| {
                        a.iter()
                            .filter_map(|s| s.as_str().map(|st| st.to_string()))
                            .collect()
                    })
                    .unwrap_or_default();
                let mut chunk_parts = Vec::new();
                let mut running_offset = 0_u64;
                if let Some(cps) = f.get("FileChunkParts").and_then(|x| x.as_array()) {
                    for cp in cps {
                        let Some(g_str) = cp.get("Guid").and_then(|x| x.as_str()) else {
                            continue;
                        };
                        let Ok(guid) = ChunkGuid::from_hex(g_str) else {
                            continue;
                        };
                        let offset = cp
                            .get("Offset")
                            .and_then(|x| x.as_str())
                            .map(|s| parse_epic_decimal_u64_le(s) as u32)
                            .unwrap_or(0);
                        let size = cp
                            .get("Size")
                            .and_then(|x| x.as_str())
                            .map(|s| parse_epic_decimal_u64_le(s) as u32)
                            .unwrap_or(0);
                        chunk_parts.push(ChunkPart {
                            guid,
                            offset,
                            size,
                            file_offset: running_offset,
                        });
                        running_offset += size as u64;
                    }
                }
                files.push(FileManifest {
                    filename,
                    symlink_target: f
                        .get("SymlinkTarget")
                        .and_then(|x| x.as_str())
                        .unwrap_or_default()
                        .to_string(),
                    sha_hash,
                    file_flags: 0,
                    install_tags,
                    chunk_parts,
                    file_size: running_offset,
                });
            }
        }

        Ok(Self {
            meta,
            chunks,
            files,
            custom_fields: HashMap::new(),
        })
    }

    /// Returns all unique `install_tags` found across all files in this manifest.
    pub fn all_install_tags(&self) -> Vec<String> {
        let mut set: HashSet<String> = HashSet::new();
        for f in &self.files {
            for t in &f.install_tags {
                if !t.is_empty() {
                    set.insert(t.clone());
                }
            }
        }
        let mut list: Vec<String> = set.into_iter().collect();
        list.sort();
        list
    }

    /// Returns the filtered file list matching `selected_tags` (always includes core files with empty tags).
    pub fn files_for_tags(&self, selected_tags: &HashSet<String>) -> Vec<&FileManifest> {
        self.files
            .iter()
            .filter(|f| f.matches_tags(selected_tags))
            .collect()
    }

    /// Computes exact `(uncompressed_disk_bytes, compressed_download_bytes)` for a given tag selection,
    /// deduplicating shared chunks accurately.
    pub fn calculate_sizes_for_tags(&self, selected_tags: &HashSet<String>) -> (u64, u64) {
        let mut disk_bytes = 0_u64;
        let mut needed_chunks: HashSet<ChunkGuid> = HashSet::new();
        for f in self.files_for_tags(selected_tags) {
            disk_bytes += f.file_size;
            for part in &f.chunk_parts {
                needed_chunks.insert(part.guid);
            }
        }
        let download_bytes: u64 = needed_chunks
            .iter()
            .filter_map(|g| self.chunks.get(g))
            .map(|c| c.file_size)
            .sum();
        (disk_bytes, download_bytes)
    }
}

/// Normalizes manifest relative paths to forward slashes and strips leading slashes.
pub fn normalize_manifest_path(raw: &str) -> String {
    raw.replace('\\', "/").trim_start_matches('/').to_string()
}

/// Validates that a relative manifest path cannot escape the install directory (`..` traversal guard).
pub fn safe_join_install_path(base: &std::path::Path, rel_path: &str) -> Result<std::path::PathBuf> {
    let norm = normalize_manifest_path(rel_path);
    let mut out = base.to_path_buf();
    for comp in norm.split('/') {
        if comp.is_empty() || comp == "." {
            continue;
        }
        if comp == ".." || comp.contains(':') {
            return Err(LauncherError::Manifest(format!(
                "Güvenli olmayan dosya yolu reddedildi: {rel_path}"
            )));
        }
        out.push(comp);
    }
    Ok(out)
}

// ── Binary & JSON Section Parsers ────────────────────────────────────────────

fn parse_json_meta(v: &serde_json::Value) -> ManifestMeta {
    let feature_level = v
        .get("ManifestFileVersion")
        .and_then(|x| x.as_str())
        .map(parse_epic_json_u32)
        .map(|n| n as i32)
        .unwrap_or(18);
    ManifestMeta {
        data_version: 0,
        feature_level,
        is_file_data: v
            .get("bIsFileData")
            .and_then(|x| x.as_bool())
            .unwrap_or(false),
        app_id: v
            .get("AppID")
            .and_then(|x| x.as_str())
            .map(parse_epic_json_u32)
            .unwrap_or(0),
        app_name: v
            .get("AppNameString")
            .and_then(|x| x.as_str())
            .unwrap_or_default()
            .to_string(),
        build_version: v
            .get("BuildVersionString")
            .and_then(|x| x.as_str())
            .unwrap_or_default()
            .to_string(),
        launch_exe: v
            .get("LaunchExeString")
            .and_then(|x| x.as_str())
            .unwrap_or_default()
            .to_string(),
        launch_command: v
            .get("LaunchCommand")
            .and_then(|x| x.as_str())
            .unwrap_or_default()
            .to_string(),
        prereq_ids: v
            .get("PrereqIds")
            .and_then(|x| x.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|s| s.as_str().map(|st| st.to_string()))
                    .collect()
            })
            .unwrap_or_default(),
        prereq_name: v
            .get("PrereqName")
            .and_then(|x| x.as_str())
            .unwrap_or_default()
            .to_string(),
        prereq_path: v
            .get("PrereqPath")
            .and_then(|x| x.as_str())
            .unwrap_or_default()
            .to_string(),
        prereq_args: v
            .get("PrereqArgs")
            .and_then(|x| x.as_str())
            .unwrap_or_default()
            .to_string(),
        build_id: String::new(),
        uninstall_action_path: String::new(),
        uninstall_action_args: String::new(),
    }
}

fn parse_manifest_meta(c: &mut Cursor<&[u8]>) -> Result<ManifestMeta> {
    let start = c.position();
    let data_size = read_u32(c)? as u64;
    let data_version = read_u8(c)?;
    let feature_level = read_i32(c)?;
    let is_file_data = read_u8(c)? != 0;
    let app_id = read_u32(c)?;
    let app_name = read_fstring(c)?;
    let build_version = read_fstring(c)?;
    let launch_exe = read_fstring(c)?;
    let launch_command = read_fstring(c)?;
    let prereq_count = read_u32(c)? as usize;
    let mut prereq_ids = Vec::with_capacity(prereq_count);
    for _ in 0..prereq_count {
        prereq_ids.push(read_fstring(c)?);
    }
    let prereq_name = read_fstring(c)?;
    let prereq_path = read_fstring(c)?;
    let prereq_args = read_fstring(c)?;
    let build_id = if data_version >= 1 {
        read_fstring(c)?
    } else {
        String::new()
    };
    let (uninstall_action_path, uninstall_action_args) = if data_version >= 2 {
        (read_fstring(c)?, read_fstring(c)?)
    } else {
        (String::new(), String::new())
    };

    c.seek(SeekFrom::Start(start + data_size))?;
    Ok(ManifestMeta {
        data_version,
        feature_level,
        is_file_data,
        app_id,
        app_name,
        build_version,
        launch_exe,
        launch_command,
        prereq_ids,
        prereq_name,
        prereq_path,
        prereq_args,
        build_id,
        uninstall_action_path,
        uninstall_action_args,
    })
}

fn parse_chunk_data_list(c: &mut Cursor<&[u8]>) -> Result<HashMap<ChunkGuid, ChunkInfo>> {
    let start = c.position();
    let data_size = read_u32(c)? as u64;
    let _data_version = read_u8(c)?;
    let count = read_u32(c)? as usize;

    let mut guids = Vec::with_capacity(count);
    for _ in 0..count {
        guids.push(ChunkGuid([
            read_u32(c)?,
            read_u32(c)?,
            read_u32(c)?,
            read_u32(c)?,
        ]));
    }

    let mut hashes = Vec::with_capacity(count);
    for _ in 0..count {
        hashes.push(read_u64(c)?);
    }

    let mut sha_hashes = Vec::with_capacity(count);
    for _ in 0..count {
        sha_hashes.push(read_bytes_20(c)?);
    }

    let mut group_nums = Vec::with_capacity(count);
    for _ in 0..count {
        group_nums.push(read_u8(c)?);
    }

    let mut window_sizes = Vec::with_capacity(count);
    for _ in 0..count {
        window_sizes.push(read_u32(c)?);
    }

    let mut file_sizes = Vec::with_capacity(count);
    for _ in 0..count {
        file_sizes.push(read_i64(c)?.max(0) as u64);
    }

    c.seek(SeekFrom::Start(start + data_size))?;

    let mut map = HashMap::with_capacity(count);
    for i in 0..count {
        map.insert(
            guids[i],
            ChunkInfo {
                guid: guids[i],
                hash: hashes[i],
                sha_hash: sha_hashes[i],
                group_num: group_nums[i],
                window_size: window_sizes[i],
                file_size: file_sizes[i],
            },
        );
    }
    Ok(map)
}

fn parse_file_manifest_list(c: &mut Cursor<&[u8]>) -> Result<Vec<FileManifest>> {
    let start = c.position();
    let data_size = read_u32(c)? as u64;
    let _data_version = read_u8(c)?;
    let count = read_u32(c)? as usize;

    let mut filenames = Vec::with_capacity(count);
    for _ in 0..count {
        filenames.push(normalize_manifest_path(&read_fstring(c)?));
    }

    let mut symlinks = Vec::with_capacity(count);
    for _ in 0..count {
        symlinks.push(read_fstring(c)?);
    }

    let mut sha_hashes = Vec::with_capacity(count);
    for _ in 0..count {
        sha_hashes.push(read_bytes_20(c)?);
    }

    let mut file_flags = Vec::with_capacity(count);
    for _ in 0..count {
        file_flags.push(read_u8(c)?);
    }

    let mut install_tags = Vec::with_capacity(count);
    for _ in 0..count {
        let t_count = read_u32(c)? as usize;
        let mut tags = Vec::with_capacity(t_count);
        for _ in 0..t_count {
            tags.push(read_fstring(c)?);
        }
        install_tags.push(tags);
    }

    let mut chunk_parts_list = Vec::with_capacity(count);
    let mut file_sizes = Vec::with_capacity(count);
    for _ in 0..count {
        let p_count = read_u32(c)? as usize;
        let mut parts = Vec::with_capacity(p_count);
        let mut running_offset = 0_u64;
        for _ in 0..p_count {
            let p_start = c.position();
            let p_size = read_u32(c)? as u64;
            let guid = ChunkGuid([
                read_u32(c)?,
                read_u32(c)?,
                read_u32(c)?,
                read_u32(c)?,
            ]);
            let offset = read_u32(c)?;
            let size = read_u32(c)?;
            parts.push(ChunkPart {
                guid,
                offset,
                size,
                file_offset: running_offset,
            });
            running_offset += size as u64;
            c.seek(SeekFrom::Start(p_start + p_size))?;
        }
        chunk_parts_list.push(parts);
        file_sizes.push(running_offset);
    }

    // Forward-compatible: seek to exact end of FileManifestList section (handles v1/v2 trailing columns cleanly)
    c.seek(SeekFrom::Start(start + data_size))?;

    let mut files = Vec::with_capacity(count);
    for i in 0..count {
        files.push(FileManifest {
            filename: std::mem::take(&mut filenames[i]),
            symlink_target: std::mem::take(&mut symlinks[i]),
            sha_hash: sha_hashes[i],
            file_flags: file_flags[i],
            install_tags: std::mem::take(&mut install_tags[i]),
            chunk_parts: std::mem::take(&mut chunk_parts_list[i]),
            file_size: file_sizes[i],
        });
    }
    Ok(files)
}

fn parse_custom_fields(c: &mut Cursor<&[u8]>) -> Result<HashMap<String, String>> {
    let start = c.position();
    let data_size = read_u32(c)? as u64;
    let _data_version = read_u8(c)?;
    let count = read_u32(c)? as usize;

    let mut keys = Vec::with_capacity(count);
    for _ in 0..count {
        keys.push(read_fstring(c)?);
    }
    let mut vals = Vec::with_capacity(count);
    for _ in 0..count {
        vals.push(read_fstring(c)?);
    }
    c.seek(SeekFrom::Start(start + data_size))?;
    Ok(keys.into_iter().zip(vals).collect())
}

// ── Primitive Readers ────────────────────────────────────────────────────────

fn read_u8(c: &mut Cursor<&[u8]>) -> Result<u8> {
    let mut b = [0u8; 1];
    c.read_exact(&mut b)?;
    Ok(b[0])
}

fn read_u32(c: &mut Cursor<&[u8]>) -> Result<u32> {
    let mut b = [0u8; 4];
    c.read_exact(&mut b)?;
    Ok(u32::from_le_bytes(b))
}

fn read_i32(c: &mut Cursor<&[u8]>) -> Result<i32> {
    let mut b = [0u8; 4];
    c.read_exact(&mut b)?;
    Ok(i32::from_le_bytes(b))
}

fn read_u64(c: &mut Cursor<&[u8]>) -> Result<u64> {
    let mut b = [0u8; 8];
    c.read_exact(&mut b)?;
    Ok(u64::from_le_bytes(b))
}

fn read_i64(c: &mut Cursor<&[u8]>) -> Result<i64> {
    let mut b = [0u8; 8];
    c.read_exact(&mut b)?;
    Ok(i64::from_le_bytes(b))
}

fn read_bytes_20(c: &mut Cursor<&[u8]>) -> Result<[u8; 20]> {
    let mut b = [0u8; 20];
    c.read_exact(&mut b)?;
    Ok(b)
}

fn read_fstring(c: &mut Cursor<&[u8]>) -> Result<String> {
    let len = read_i32(c)?;
    if len == 0 {
        return Ok(String::new());
    }
    if len > 0 {
        let mut buf = vec![0u8; len as usize];
        c.read_exact(&mut buf)?;
        if buf.last() == Some(&0) {
            buf.pop();
        }
        Ok(String::from_utf8_lossy(&buf).into_owned())
    } else {
        let char_count = (-len) as usize;
        let mut buf = vec![0u8; char_count * 2];
        c.read_exact(&mut buf)?;
        let mut u16s: Vec<u16> = buf
            .chunks_exact(2)
            .map(|p| u16::from_le_bytes([p[0], p[1]]))
            .collect();
        if u16s.last() == Some(&0) {
            u16s.pop();
        }
        Ok(String::from_utf16_lossy(&u16s))
    }
}

/// Parses an Epic JSON manifest uint32 field, which is encoded as 4 little-endian 3-digit
/// decimal byte groups (e.g. `"013000000000"` = 13), falling back to plain integer parsing.
fn parse_epic_json_u32(s: &str) -> u32 {
    let trimmed = s.trim();
    if trimmed.len() == 12 && trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return parse_epic_decimal_u64_le(trimmed) as u32;
    }
    trimmed
        .parse::<u32>()
        .unwrap_or_else(|_| parse_epic_decimal_u64_le(trimmed) as u32)
}

fn parse_epic_decimal_u64_le(s: &str) -> u64 {
    let mut out = 0_u64;
    let bytes = s.as_bytes();
    let mut i = 0;
    let mut shift = 0;
    while i + 3 <= bytes.len() && shift < 64 {
        if let Ok(chunk) = std::str::from_utf8(&bytes[i..i + 3]) {
            if let Ok(b) = chunk.parse::<u8>() {
                out |= (b as u64) << shift;
            }
        }
        i += 3;
        shift += 8;
    }
    out
}

fn parse_epic_decimal_bytes_20(s: &str) -> [u8; 20] {
    let mut out = [0u8; 20];
    let bytes = s.as_bytes();
    for idx in 0..20 {
        let start = idx * 3;
        if start + 3 > bytes.len() {
            break;
        }
        if let Ok(chunk) = std::str::from_utf8(&bytes[start..start + 3]) {
            if let Ok(b) = chunk.parse::<u8>() {
                out[idx] = b;
            }
        }
    }
    out
}

fn parse_hex_20(s: &str) -> Option<[u8; 20]> {
    let decoded = hex::decode(s.trim()).ok()?;
    if decoded.len() != 20 {
        return None;
    }
    let mut arr = [0u8; 20];
    arr.copy_from_slice(&decoded);
    Some(arr)
}

#[cfg(test)]
pub mod test_helpers {
    use super::*;
    use flate2::write::ZlibEncoder;
    use flate2::Compression;
    use std::io::Write;

    fn write_fstring(out: &mut Vec<u8>, s: &str) {
        if s.is_empty() {
            out.extend_from_slice(&0i32.to_le_bytes());
        } else {
            let len = (s.len() + 1) as i32;
            out.extend_from_slice(&len.to_le_bytes());
            out.extend_from_slice(s.as_bytes());
            out.push(0);
        }
    }

    /// Encodes a valid Epic Binary Manifest (`0x44BEC00C`, zlib compressed, SHA-1 verified)
    /// for comprehensive unit testing of both manifest parsing and delta patching.
    pub fn encode_binary_manifest(manifest: &Manifest) -> Vec<u8> {
        let mut body = Vec::new();

        // 1. ManifestMeta
        let mut meta = Vec::new();
        meta.push(2u8); // data_version
        meta.extend_from_slice(&manifest.meta.feature_level.to_le_bytes());
        meta.push(if manifest.meta.is_file_data { 1 } else { 0 });
        meta.extend_from_slice(&manifest.meta.app_id.to_le_bytes());
        write_fstring(&mut meta, &manifest.meta.app_name);
        write_fstring(&mut meta, &manifest.meta.build_version);
        write_fstring(&mut meta, &manifest.meta.launch_exe);
        write_fstring(&mut meta, &manifest.meta.launch_command);
        meta.extend_from_slice(&(manifest.meta.prereq_ids.len() as u32).to_le_bytes());
        for p in &manifest.meta.prereq_ids {
            write_fstring(&mut meta, p);
        }
        write_fstring(&mut meta, &manifest.meta.prereq_name);
        write_fstring(&mut meta, &manifest.meta.prereq_path);
        write_fstring(&mut meta, &manifest.meta.prereq_args);
        write_fstring(&mut meta, &manifest.meta.build_id);
        write_fstring(&mut meta, &manifest.meta.uninstall_action_path);
        write_fstring(&mut meta, &manifest.meta.uninstall_action_args);
        body.extend_from_slice(&((meta.len() + 4) as u32).to_le_bytes());
        body.extend_from_slice(&meta);

        // 2. ChunkDataList
        let chunks: Vec<&ChunkInfo> = manifest.chunks.values().collect();
        let mut cdl = Vec::new();
        cdl.push(0u8);
        cdl.extend_from_slice(&(chunks.len() as u32).to_le_bytes());
        for c in &chunks {
            for w in c.guid.0 {
                cdl.extend_from_slice(&w.to_le_bytes());
            }
        }
        for c in &chunks {
            cdl.extend_from_slice(&c.hash.to_le_bytes());
        }
        for c in &chunks {
            cdl.extend_from_slice(&c.sha_hash);
        }
        for c in &chunks {
            cdl.push(c.group_num);
        }
        for c in &chunks {
            cdl.extend_from_slice(&c.window_size.to_le_bytes());
        }
        for c in &chunks {
            cdl.extend_from_slice(&(c.file_size as i64).to_le_bytes());
        }
        body.extend_from_slice(&((cdl.len() + 4) as u32).to_le_bytes());
        body.extend_from_slice(&cdl);

        // 3. FileManifestList
        let mut fml = Vec::new();
        fml.push(0u8);
        fml.extend_from_slice(&(manifest.files.len() as u32).to_le_bytes());
        for f in &manifest.files {
            write_fstring(&mut fml, &f.filename);
        }
        for f in &manifest.files {
            write_fstring(&mut fml, &f.symlink_target);
        }
        for f in &manifest.files {
            fml.extend_from_slice(&f.sha_hash);
        }
        for f in &manifest.files {
            fml.push(f.file_flags);
        }
        for f in &manifest.files {
            fml.extend_from_slice(&(f.install_tags.len() as u32).to_le_bytes());
            for t in &f.install_tags {
                write_fstring(&mut fml, t);
            }
        }
        for f in &manifest.files {
            fml.extend_from_slice(&(f.chunk_parts.len() as u32).to_le_bytes());
            for p in &f.chunk_parts {
                fml.extend_from_slice(&28u32.to_le_bytes());
                for w in p.guid.0 {
                    fml.extend_from_slice(&w.to_le_bytes());
                }
                fml.extend_from_slice(&p.offset.to_le_bytes());
                fml.extend_from_slice(&p.size.to_le_bytes());
            }
        }
        body.extend_from_slice(&((fml.len() + 4) as u32).to_le_bytes());
        body.extend_from_slice(&fml);

        // Compress body with zlib + compute SHA-1
        let sha: [u8; 20] = Sha1::digest(&body).into();
        let mut enc = ZlibEncoder::new(Vec::new(), Compression::default());
        enc.write_all(&body).unwrap();
        let compressed = enc.finish().unwrap();

        let mut out = Vec::new();
        out.extend_from_slice(&BINARY_MANIFEST_MAGIC.to_le_bytes());
        out.extend_from_slice(&41u32.to_le_bytes());
        out.extend_from_slice(&(body.len() as u32).to_le_bytes());
        out.extend_from_slice(&(compressed.len() as u32).to_le_bytes());
        out.extend_from_slice(&sha);
        out.push(1u8); // zlib compressed
        out.extend_from_slice(&18u32.to_le_bytes());
        out.extend_from_slice(&compressed);
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use test_helpers::encode_binary_manifest;

    #[test]
    fn binary_manifest_roundtrip_and_tag_filtering() {
        let g1 = ChunkGuid([0x11223344, 0x55667788, 0x99AABBCC, 0xDDEEFF00]);
        let g2 = ChunkGuid([0x01020304, 0x05060708, 0x090A0B0C, 0x0D0E0F10]);
        let mut chunks = HashMap::new();
        chunks.insert(
            g1,
            ChunkInfo {
                guid: g1,
                hash: 0xC9696E33277B9DC3,
                sha_hash: [0xAB; 20],
                group_num: 7,
                window_size: 1024 * 1024,
                file_size: 512_000,
            },
        );
        chunks.insert(
            g2,
            ChunkInfo {
                guid: g2,
                hash: 0x0011223344556677,
                sha_hash: [0xCD; 20],
                group_num: 89,
                window_size: 1024 * 1024,
                file_size: 900_000,
            },
        );

        let orig = Manifest {
            meta: ManifestMeta {
                data_version: 2,
                feature_level: 18,
                is_file_data: false,
                app_id: 100,
                app_name: "Fortnite".into(),
                build_version: "++Fortnite+Release-34.00".into(),
                launch_exe: "FortniteGame/Binaries/Win64/FortniteLauncher.exe".into(),
                launch_command: "".into(),
                prereq_ids: vec![],
                prereq_name: "".into(),
                prereq_path: "".into(),
                prereq_args: "".into(),
                build_id: "build-abc".into(),
                uninstall_action_path: "".into(),
                uninstall_action_args: "".into(),
            },
            chunks,
            files: vec![
                FileManifest {
                    filename: "FortniteGame/Content/Paks/core.pak".into(),
                    symlink_target: "".into(),
                    sha_hash: [1u8; 20],
                    file_flags: 0,
                    install_tags: vec![],
                    chunk_parts: vec![ChunkPart {
                        guid: g1,
                        offset: 0,
                        size: 1000,
                        file_offset: 0,
                    }],
                    file_size: 1000,
                },
                FileManifest {
                    filename: "FortniteGame/Content/Paks/highres.pak".into(),
                    symlink_target: "".into(),
                    sha_hash: [2u8; 20],
                    file_flags: 0,
                    install_tags: vec!["highres".into()],
                    chunk_parts: vec![ChunkPart {
                        guid: g2,
                        offset: 0,
                        size: 2000,
                        file_offset: 0,
                    }],
                    file_size: 2000,
                },
            ],
            custom_fields: HashMap::new(),
        };

        let raw = encode_binary_manifest(&orig);
        let parsed = Manifest::parse(&raw).expect("parse binary manifest");
        assert_eq!(parsed.meta.app_name, "Fortnite");
        assert_eq!(parsed.meta.build_version, "++Fortnite+Release-34.00");
        assert_eq!(parsed.chunks.len(), 2);
        assert_eq!(
            parsed.chunks[&g1].cdn_relative_path(parsed.meta.feature_level),
            "ChunksV4/07/C9696E33277B9DC3_112233445566778899AABBCCDDEEFF00.chunk"
        );

        // Without "highres" selected, only core file should be included
        let empty_tags = HashSet::new();
        let (disk, dl) = parsed.calculate_sizes_for_tags(&empty_tags);
        assert_eq!(disk, 1000);
        assert_eq!(dl, 512_000);

        // With "highres" selected, both files included
        let mut with_hr = HashSet::new();
        with_hr.insert("highres".to_string());
        let (disk2, dl2) = parsed.calculate_sizes_for_tags(&with_hr);
        assert_eq!(disk2, 3000);
        assert_eq!(dl2, 1_412_000);
    }

    #[test]
    fn parses_json_manifest_feature_level_for_chunks_v3() {
        let raw = serde_json::json!({
            "ManifestFileVersion": "013000000000",
            "bIsFileData": false,
            "AppID": "000000000000",
            "AppNameString": "3206dba3f9b14fd3b01c18f9dcbc864a",
            "BuildVersionString": "1.820.5.1v5",
            "LaunchExeString": "Deathloop.exe",
            "LaunchCommand": "",
            "ChunkHashList": {
                "FCE3C7AB407FC1847ECD28B1D6B65D2A": "229129063167098164139073"
            },
            "DataGroupList": {
                "FCE3C7AB407FC1847ECD28B1D6B65D2A": "096"
            },
            "ChunkFilesizeList": {
                "FCE3C7AB407FC1847ECD28B1D6B65D2A": "038235013000000000000000"
            },
            "FileManifestList": []
        });
        let bytes = serde_json::to_vec(&raw).unwrap();
        let parsed = Manifest::parse(&bytes).unwrap();
        assert_eq!(parsed.meta.feature_level, 13);
        let guid = ChunkGuid::from_hex("FCE3C7AB407FC1847ECD28B1D6B65D2A").unwrap();
        let rel = parsed.chunks[&guid].cdn_relative_path(parsed.meta.feature_level);
        assert_eq!(
            rel,
            "ChunksV3/96/498BA462A73F81E5_FCE3C7AB407FC1847ECD28B1D6B65D2A.chunk"
        );
    }

    #[test]
    fn parse_meta_only_and_from_file_extract_obfuscationid() {
        let orig = Manifest {
            meta: ManifestMeta {
                data_version: 2,
                feature_level: 18,
                is_file_data: false,
                app_id: 100,
                app_name: "Fortnite".into(),
                build_version: "++Fortnite+Release-44.10-CL-61568780-Windows".into(),
                launch_exe: "FortniteGame/Binaries/Win64/FortniteBootstrapper.exe".into(),
                launch_command: " -obfuscationid=euet46UsYvBN9pQPOkeAyZqkRp5sog".into(),
                prereq_ids: vec![],
                prereq_name: "".into(),
                prereq_path: "".into(),
                prereq_args: "".into(),
                build_id: "build-4410".into(),
                uninstall_action_path: "".into(),
                uninstall_action_args: "".into(),
            },
            chunks: HashMap::new(),
            files: vec![],
            custom_fields: HashMap::new(),
        };
        let raw = encode_binary_manifest(&orig);
        let meta = Manifest::parse_meta_only(&raw).expect("parse binary meta only");
        assert_eq!(meta.app_name, "Fortnite");
        assert_eq!(meta.build_version, "++Fortnite+Release-44.10-CL-61568780-Windows");
        assert_eq!(
            meta.launch_command,
            " -obfuscationid=euet46UsYvBN9pQPOkeAyZqkRp5sog"
        );

        let tmp = std::env::temp_dir().join(format!(
            "nexus_meta_test_{}.manifest",
            std::process::id()
        ));
        std::fs::write(&tmp, &raw).unwrap();
        let meta_file = Manifest::parse_meta_from_file(&tmp).expect("parse meta from file");
        let _ = std::fs::remove_file(&tmp);
        assert_eq!(meta_file.app_name, "Fortnite");
        assert_eq!(
            meta_file.launch_command,
            " -obfuscationid=euet46UsYvBN9pQPOkeAyZqkRp5sog"
        );
    }
}
