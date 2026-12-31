use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use serde::{Deserialize, Serialize};

use crate::error::{LauncherError, Result};
use crate::storage::{atomic_write, dpapi_decrypt, dpapi_encrypt};
use crate::twitch::DEVICE_CLIENT_ID;

fn default_true() -> bool {
    true
}

fn default_client_id() -> String {
    DEVICE_CLIENT_ID.to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClaimedDropRecord {
    pub drop_id: String,
    pub game_name: String,
    pub campaign_name: String,
    pub drop_name: String,
    pub benefit_name: String,
    #[serde(default)]
    pub benefit_image: Option<String>,
    #[serde(default)]
    pub game_art: Option<String>,
    #[serde(default)]
    pub channel: Option<String>,
    pub required_minutes: u32,
    pub status_text: String,
    pub claimed_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredTwitchAccount {
    pub user_id: String,
    pub login: String,
    pub display_name: String,
    #[serde(default)]
    pub avatar_url: Option<String>,
    pub access_token: String,
    #[serde(default)]
    pub refresh_token: Option<String>,
    #[serde(default = "default_client_id")]
    pub client_id: String,
    #[serde(default)]
    pub unique_id: String,
    pub added_at: String,
    #[serde(default = "default_true")]
    pub session_valid: bool,
    /// Ordered game queue to watch/farm drops for this account.
    #[serde(default)]
    pub queue: Vec<String>,
    /// Automatically resume watching when Nexus Launcher starts.
    #[serde(default = "default_true")]
    pub auto_start: bool,
    /// Persistent set of drop IDs already claimed on this account.
    #[serde(default)]
    pub claimed_drop_ids: Vec<String>,
    /// History of drops claimed by Nexus Launcher (newest first).
    #[serde(default)]
    pub claimed_history: Vec<ClaimedDropRecord>,
}

/// Public-safe account view sent to the React UI (never exposes OAuth access/refresh tokens).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TwitchAccountSummary {
    pub user_id: String,
    pub login: String,
    pub display_name: String,
    pub avatar_url: Option<String>,
    pub added_at: String,
    pub session_valid: bool,
    pub queue: Vec<String>,
    pub auto_start: bool,
    pub claimed_count: usize,
    pub claimed_history: Vec<ClaimedDropRecord>,
}

impl StoredTwitchAccount {
    pub fn to_summary(&self) -> TwitchAccountSummary {
        TwitchAccountSummary {
            user_id: self.user_id.clone(),
            login: self.login.clone(),
            display_name: self.display_name.clone(),
            avatar_url: self.avatar_url.clone(),
            added_at: self.added_at.clone(),
            session_valid: self.session_valid,
            queue: self.queue.clone(),
            auto_start: self.auto_start,
            claimed_count: self
                .claimed_history
                .len()
                .max(self.claimed_drop_ids.len()),
            claimed_history: self.claimed_history.clone(),
        }
    }

    pub fn has_claimed_drop(&self, drop_id: &str) -> bool {
        !drop_id.is_empty() && self.claimed_drop_ids.iter().any(|id| id == drop_id)
    }

    pub fn record_claimed_drop_id(&mut self, drop_id: &str) -> bool {
        if drop_id.is_empty() || self.has_claimed_drop(drop_id) {
            return false;
        }
        self.claimed_drop_ids.push(drop_id.to_string());
        if self.claimed_drop_ids.len() > 2000 {
            let drain = self.claimed_drop_ids.len() - 2000;
            self.claimed_drop_ids.drain(0..drain);
        }
        true
    }

    pub fn record_claimed_history(&mut self, rec: ClaimedDropRecord) {
        self.record_claimed_drop_id(&rec.drop_id);
        self.claimed_history
            .retain(|existing| existing.drop_id != rec.drop_id);
        self.claimed_history.insert(0, rec);
        if self.claimed_history.len() > 250 {
            self.claimed_history.truncate(250);
        }
    }

    pub fn claimed_set(&self) -> HashSet<String> {
        self.claimed_drop_ids.iter().cloned().collect()
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TwitchVaultData {
    #[serde(default)]
    pub accounts: HashMap<String, StoredTwitchAccount>,
    #[serde(default)]
    pub order: Vec<String>,
}

impl TwitchVaultData {
    pub fn summaries(&self) -> Vec<TwitchAccountSummary> {
        self.order
            .iter()
            .filter_map(|id| self.accounts.get(id).map(StoredTwitchAccount::to_summary))
            .collect()
    }
}

#[derive(Debug, Serialize, Deserialize)]
struct EncryptedEnvelope {
    version: u32,
    encryption: String,
    payload_b64: String,
}

pub fn twitch_vault_path(base_dir: &Path) -> PathBuf {
    base_dir.join("twitch_vault.vault")
}

pub fn load_twitch_vault(base_dir: &Path) -> Result<TwitchVaultData> {
    let path = twitch_vault_path(base_dir);
    if !path.exists() {
        return Ok(TwitchVaultData::default());
    }
    let raw = fs::read_to_string(&path)?;
    let env: EncryptedEnvelope = serde_json::from_str(&raw)?;
    let cipher = BASE64
        .decode(env.payload_b64.as_bytes())
        .map_err(|e| LauncherError::Crypto(format!("Twitch kasası base64 çözülemedi: {e}")))?;
    let plaintext = match env.encryption.as_str() {
        "dpapi" => dpapi_decrypt(&cipher)?,
        "plain" => cipher,
        other => {
            return Err(LauncherError::Crypto(format!(
                "Desteklenmeyen şifreleme türü: {other}"
            )))
        }
    };
    let mut vault: TwitchVaultData = serde_json::from_slice(&plaintext)?;
    vault.order.retain(|id| vault.accounts.contains_key(id));
    for id in vault.accounts.keys() {
        if !vault.order.contains(id) {
            vault.order.push(id.clone());
        }
    }
    Ok(vault)
}

pub fn save_twitch_vault(base_dir: &Path, vault: &TwitchVaultData) -> Result<()> {
    let plaintext = serde_json::to_vec(vault)?;
    let (encryption, cipher) = match dpapi_encrypt(&plaintext) {
        Ok(enc) => ("dpapi".to_string(), enc),
        Err(_) => ("plain".to_string(), plaintext),
    };
    let env = EncryptedEnvelope {
        version: 1,
        encryption,
        payload_b64: BASE64.encode(&cipher),
    };
    let serialized = serde_json::to_string_pretty(&env)?;
    atomic_write(&twitch_vault_path(base_dir), serialized.as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn twitch_vault_dpapi_roundtrip() {
        let tmp = std::env::temp_dir().join(format!("nexus_twitch_vault_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();

        let mut vault = TwitchVaultData::default();
        vault.order.push("123456".into());
        vault.accounts.insert(
            "123456".into(),
            StoredTwitchAccount {
                user_id: "123456".into(),
                login: "testuser".into(),
                display_name: "TestUser".into(),
                avatar_url: None,
                access_token: "secret_twitch_oauth_token_xyz".into(),
                refresh_token: Some("refresh_xyz".into()),
                client_id: DEVICE_CLIENT_ID.into(),
                unique_id: "abcdef1234567890abcdef1234567890".into(),
                added_at: "2026-12-26T12:00:00Z".into(),
                session_valid: true,
                queue: vec!["Fortnite".into(), "Valorant".into()],
                auto_start: true,
                claimed_drop_ids: vec!["drop_1".into()],
                claimed_history: vec![],
            },
        );

        save_twitch_vault(&tmp, &vault).unwrap();
        let disk = fs::read_to_string(twitch_vault_path(&tmp)).unwrap();
        assert!(!disk.contains("secret_twitch_oauth_token_xyz"));

        let loaded = load_twitch_vault(&tmp).unwrap();
        assert_eq!(loaded.accounts["123456"].access_token, "secret_twitch_oauth_token_xyz");
        assert_eq!(loaded.accounts["123456"].queue, vec!["Fortnite", "Valorant"]);
        let _ = fs::remove_dir_all(&tmp);
    }
}
