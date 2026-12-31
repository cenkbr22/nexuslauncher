use std::io::{Cursor, Read};

use flate2::read::ZlibDecoder;
use sha1::{Digest, Sha1};

use crate::epic::manifest::ChunkGuid;
use crate::error::{LauncherError, Result};

/// Magic number identifying an Epic Games binary `.chunk` file (`0xB1FE3AA2` LE).
pub const CHUNK_HEADER_MAGIC: u32 = 0xB1FE3AA2;

#[derive(Debug, Clone)]
pub struct ParsedChunk {
    pub header_version: u32,
    pub guid: ChunkGuid,
    pub rolling_hash: u64,
    pub sha_hash: Option<[u8; 20]>,
    pub data: Vec<u8>,
}

/// Parses, decompresses (zlib if flagged), and integrity-verifies an Epic `.chunk` payload.
pub fn parse_and_verify_chunk(
    raw: &[u8],
    expected_guid: Option<ChunkGuid>,
    expected_sha1: Option<[u8; 20]>,
) -> Result<ParsedChunk> {
    if raw.len() < 41 {
        return Err(LauncherError::Chunk(format!(
            "Chunk verisi çok kısa ({} bayt)",
            raw.len()
        )));
    }

    let mut c = Cursor::new(raw);
    let magic = read_u32(&mut c)?;
    if magic != CHUNK_HEADER_MAGIC {
        return Err(LauncherError::Chunk(format!(
            "Geçersiz chunk magic: 0x{magic:08X}"
        )));
    }
    let header_version = read_u32(&mut c)?;
    let header_size = read_u32(&mut c)? as usize;
    let data_size_compressed = read_u32(&mut c)? as usize;
    let guid = ChunkGuid([
        read_u32(&mut c)?,
        read_u32(&mut c)?,
        read_u32(&mut c)?,
        read_u32(&mut c)?,
    ]);
    let rolling_hash = read_u64(&mut c)?;
    let stored_as = read_u8(&mut c)?;

    let (header_sha, hash_type) = if header_version >= 2 && header_size >= 62 && raw.len() >= 62 {
        let mut sha = [0u8; 20];
        c.read_exact(&mut sha)?;
        let ht = read_u8(&mut c)?;
        (Some(sha), ht)
    } else {
        (None, 1)
    };

    let expected_uncompressed = if header_version >= 3 && header_size >= 66 && raw.len() >= 66 {
        Some(read_u32(&mut c)? as usize)
    } else {
        None
    };

    if let Some(exp_g) = expected_guid {
        if guid != exp_g {
            return Err(LauncherError::Chunk(format!(
                "Chunk GUID uyuşmazlığı: beklenen {}, gelen {}",
                exp_g.to_hex_upper(),
                guid.to_hex_upper()
            )));
        }
    }

    if header_size > raw.len() || header_size + data_size_compressed > raw.len() {
        return Err(LauncherError::Chunk(format!(
            "Chunk boyutu bozuk: header={header_size}, compressed={data_size_compressed}, total={}",
            raw.len()
        )));
    }

    let payload = &raw[header_size..header_size + data_size_compressed];
    let data = if (stored_as & 0x01) != 0 {
        let mut decoder = ZlibDecoder::new(payload);
        let mut out = Vec::with_capacity(expected_uncompressed.unwrap_or(1024 * 1024));
        decoder
            .read_to_end(&mut out)
            .map_err(|e| LauncherError::Chunk(format!("Chunk zlib açma hatası: {e}")))?;
        out
    } else {
        payload.to_vec()
    };

    if let Some(exp_len) = expected_uncompressed {
        if data.len() != exp_len {
            return Err(LauncherError::Chunk(format!(
                "Chunk açılmış boyut uyuşmazlığı: beklenen {exp_len}, gelen {}",
                data.len()
            )));
        }
    }

    // Verify SHA-1 against header SHA-1 (if hash_type bit 1 set) and/or manifest SHA-1
    let need_header_sha = header_sha.filter(|s| (hash_type & 0x02) != 0 && s.iter().any(|&b| b != 0));
    let need_manifest_sha = expected_sha1.filter(|s| s.iter().any(|&b| b != 0));

    if need_header_sha.is_some() || need_manifest_sha.is_some() {
        let actual_sha: [u8; 20] = Sha1::digest(&data).into();
        if let Some(exp) = need_header_sha {
            if actual_sha != exp {
                return Err(LauncherError::Chunk(format!(
                    "Chunk header SHA-1 bozuk ({})",
                    guid.to_hex_upper()
                )));
            }
        }
        if let Some(exp) = need_manifest_sha {
            if actual_sha != exp {
                return Err(LauncherError::Chunk(format!(
                    "Chunk manifest SHA-1 bozuk ({})",
                    guid.to_hex_upper()
                )));
            }
        }
    }

    Ok(ParsedChunk {
        header_version,
        guid,
        rolling_hash,
        sha_hash: header_sha,
        data,
    })
}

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

fn read_u64(c: &mut Cursor<&[u8]>) -> Result<u64> {
    let mut b = [0u8; 8];
    c.read_exact(&mut b)?;
    Ok(u64::from_le_bytes(b))
}

#[cfg(test)]
pub mod test_helpers {
    use super::*;
    use flate2::write::ZlibEncoder;
    use flate2::Compression;
    use std::io::Write;

    /// Encodes a valid Epic v3 `.chunk` binary blob for testing.
    pub fn encode_chunk_v3(guid: ChunkGuid, rolling_hash: u64, uncompressed: &[u8]) -> Vec<u8> {
        let sha: [u8; 20] = Sha1::digest(uncompressed).into();
        let mut enc = ZlibEncoder::new(Vec::new(), Compression::default());
        enc.write_all(uncompressed).unwrap();
        let compressed = enc.finish().unwrap();

        let mut out = Vec::with_capacity(66 + compressed.len());
        out.extend_from_slice(&CHUNK_HEADER_MAGIC.to_le_bytes());
        out.extend_from_slice(&3u32.to_le_bytes()); // v3
        out.extend_from_slice(&66u32.to_le_bytes()); // header size
        out.extend_from_slice(&(compressed.len() as u32).to_le_bytes());
        for w in guid.0 {
            out.extend_from_slice(&w.to_le_bytes());
        }
        out.extend_from_slice(&rolling_hash.to_le_bytes());
        out.push(1u8); // zlib compressed
        out.extend_from_slice(&sha);
        out.push(3u8); // rolling + sha1
        out.extend_from_slice(&(uncompressed.len() as u32).to_le_bytes());
        out.extend_from_slice(&compressed);
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use test_helpers::encode_chunk_v3;

    #[test]
    fn chunk_v3_roundtrip_and_corruption_detection() {
        let guid = ChunkGuid([1, 2, 3, 4]);
        let payload = b"Fortnite chunk payload test data repeated ".repeat(100);
        let expected_sha: [u8; 20] = Sha1::digest(&payload).into();
        let encoded = encode_chunk_v3(guid, 0x123456789ABCDEF0, &payload);

        let parsed = parse_and_verify_chunk(&encoded, Some(guid), Some(expected_sha)).unwrap();
        assert_eq!(parsed.data, payload);

        // Corrupt manifest SHA must fail
        let bad_sha = [0xFFu8; 20];
        assert!(parse_and_verify_chunk(&encoded, Some(guid), Some(bad_sha)).is_err());
    }
}
