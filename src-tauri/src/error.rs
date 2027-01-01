use serde::Serialize;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum LauncherError {
    #[error("Ağ hatası: {0}")]
    Network(#[from] reqwest::Error),

    #[error("Dosya sistemi hatası: {0}")]
    Io(#[from] std::io::Error),

    #[error("Veri ayrıştırma hatası: {0}")]
    Json(#[from] serde_json::Error),

    #[error("Epic API hatası ({status}): {message}")]
    EpicApi { status: u16, message: String },

    #[error("Kimlik doğrulama hatası: {0}")]
    Auth(String),

    #[error("Hesap bulunamadı: {0}")]
    AccountNotFound(String),

    #[error("Manifest hatası: {0}")]
    Manifest(String),

    #[error("Chunk doğrulama hatası: {0}")]
    Chunk(String),

    #[error("İndirme hatası: {0}")]
    Download(String),

    #[error("İndirme iptal edildi")]
    Cancelled,

    #[error("Şifreleme hatası: {0}")]
    Crypto(String),

    #[error("Başlatma hatası: {0}")]
    Launch(String),

    #[error("{0}")]
    Remote(String),
}

pub type Result<T> = std::result::Result<T, LauncherError>;

impl Serialize for LauncherError {
    fn serialize<S>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_str(&self.to_string())
    }
}
