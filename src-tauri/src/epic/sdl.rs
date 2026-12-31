use std::collections::{HashMap, HashSet};
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::epic::manifest::{safe_join_install_path, Manifest};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SdlComponent {
    pub id: String,
    pub name: String,
    pub description: String,
    pub tags: Vec<String>,
    /// True only when unconditionally required (e.g. core game files).
    pub required: bool,
    /// True when dynamically required by another currently-selected component
    /// (e.g. High Quality Assets while Epic Quality Assets is toggled on).
    #[serde(default)]
    pub locked_by_dependency: bool,
    /// True for optional Fortnite content modes (Save the World / LEGO) that Epic
    /// normally installs on-demand via the in-game Install API.
    #[serde(default)]
    pub is_addon_mode: bool,
    pub default_selected: bool,
    pub selected: bool,
    pub disk_size_bytes: u64,
    pub download_size_bytes: u64,
}

#[derive(Debug, Clone)]
struct ParsedSdMetaItem {
    unique_id: String,
    title: String,
    description: String,
    tags: Vec<String>,
    /// Raw expression or `"true"` / `"false"` for `IsRequired`.
    required_expr: Option<String>,
    unconditionally_required: bool,
    default_selected: bool,
    invisible: bool,
    invisible_selected_expr: Option<String>,
    invisible_size_count_cond: Option<String>,
    invisible_size_count_towards: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
struct RemoteSdlEntry {
    #[serde(default)]
    name: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    tags: Vec<String>,
}

/// Builds the user-visible Selective Download (SDL) component list AND computes the exact
/// final `HashSet<String>` of manifest `install_tags` to install/verify.
///
/// Priority order (matching official Epic Games Launcher):
/// 1. Official Epic `.sdmeta` JSON returned by `GetAssetV2` (`elements[0].selectiveDownload`).
///    When `.sdmeta` is present, ONLY visible `.sdmeta` components are shown (internal/add-on
///    manifest tags like LEGO/STW/cosmetic pools are NEVER dumped as bogus checkboxes).
/// 2. Fallback to Legendary SDL metadata if a title has no `.sdmeta`.
/// 3. Final fallback to raw manifest `install_tags` only if neither metadata source exists.
pub async fn build_and_resolve_sdl(
    http: &reqwest::Client,
    app_name: &str,
    manifest: &Manifest,
    sd_meta: Option<&Value>,
    existing_install_dir: Option<&Path>,
    previous_selected_tags: Option<&[String]>,
    override_tags: Option<&[String]>,
) -> (Vec<SdlComponent>, HashSet<String>) {
    if let Some(meta) = sd_meta {
        if let Some(res) = build_from_official_sdmeta(
            manifest,
            meta,
            existing_install_dir,
            previous_selected_tags,
            override_tags,
        ) {
            return res;
        }
    }

    build_from_fallback_sdl(
        http,
        app_name,
        manifest,
        existing_install_dir,
        previous_selected_tags,
        override_tags,
    )
    .await
}

/// Parses Epic's official `SelDlMeta` JSON and evaluates all `IsRequired` and `Invisible` rules.
fn build_from_official_sdmeta(
    manifest: &Manifest,
    sd_meta: &Value,
    existing_install_dir: Option<&Path>,
    previous_selected_tags: Option<&[String]>,
    override_tags: Option<&[String]>,
) -> Option<(Vec<SdlComponent>, HashSet<String>)> {
    let data = sd_meta.get("Data")?.as_array()?;
    if data.is_empty() {
        return None;
    }

    let manifest_tags: HashSet<String> = manifest.all_install_tags().into_iter().collect();
    let mut parsed_items: Vec<ParsedSdMetaItem> = Vec::with_capacity(data.len());

    for raw in data {
        let unique_id = raw
            .get("UniqueId")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .trim()
            .to_string();
        if unique_id.is_empty() {
            continue;
        }

        let en_title = raw
            .get("Title")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .trim();
        let tr_title = raw
            .get("Title_tr")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .trim();
        let en_desc = raw
            .get("Description")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .trim();
        let tr_desc = raw
            .get("Description_tr")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .trim();

        let (title, description) = resolve_turkish_sdmeta_text(en_title, tr_title, en_desc, tr_desc);

        let required_expr = raw.get("IsRequired").and_then(json_value_as_expr_string);
        let unconditionally_required = required_expr
            .as_deref()
            .map(|e| e.trim().eq_ignore_ascii_case("true"))
            .unwrap_or(false);

        let default_selected = raw
            .get("IsDefaultSelected")
            .map(json_value_is_true)
            .unwrap_or(false);

        let invisible = raw
            .get("Invisible")
            .map(json_value_is_true)
            .unwrap_or(false);

        let invisible_selected_expr = raw
            .get("InvisibleSelectedExpression")
            .and_then(json_value_as_expr_string);
        let invisible_size_count_cond = raw
            .get("InvisibleSizeCountCondition")
            .and_then(json_value_as_expr_string);
        let invisible_size_count_towards = raw
            .get("InvisibleSizeCountTowards")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let tags: Vec<String> = raw
            .get("Tags")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(|s| s.to_string()))
                    .filter(|t| t.is_empty() || manifest_tags.contains(t))
                    .collect()
            })
            .unwrap_or_default();

        parsed_items.push(ParsedSdMetaItem {
            unique_id,
            title,
            description,
            tags,
            required_expr,
            unconditionally_required,
            default_selected,
            invisible,
            invisible_selected_expr,
            invisible_size_count_cond,
            invisible_size_count_towards,
        });
    }

    if parsed_items.is_empty() {
        return None;
    }

    // 1. Collect unconditionally required tags (base install)
    let mut base_required_tags: HashSet<String> = HashSet::new();
    for item in &parsed_items {
        if item.unconditionally_required {
            for t in &item.tags {
                base_required_tags.insert(t.clone());
            }
        }
    }

    // 2. Determine initial user-selected component IDs (before applying dynamic IsRequired rules)
    let override_set: Option<HashSet<String>> = override_tags.map(|s| s.iter().cloned().collect());
    let mut selected_ids: HashSet<String> = HashSet::new();

    for item in &parsed_items {
        if item.invisible {
            continue;
        }
        if item.unconditionally_required {
            selected_ids.insert(item.unique_id.clone());
            continue;
        }

        let is_sel = if let Some(ref custom) = override_set {
            // Check non-empty tags (excluding base required tags to avoid false positives)
            let exclusive_tags: Vec<&String> = item
                .tags
                .iter()
                .filter(|t| !t.is_empty() && !base_required_tags.contains(*t))
                .collect();
            if exclusive_tags.is_empty() {
                item.tags.iter().any(|t| !t.is_empty() && custom.contains(t))
            } else {
                exclusive_tags.iter().any(|t| custom.contains(*t))
            }
        } else {
            determine_initial_selection(
                manifest,
                &item.tags,
                &base_required_tags,
                item.default_selected,
                existing_install_dir,
                previous_selected_tags,
            )
        };

        if is_sel {
            selected_ids.insert(item.unique_id.clone());
        }
    }

    // 3. Fixed-point evaluation of dynamic `IsRequired` expressions (e.g. `IsComponentSelected(EPIC_UID)`)
    let mut dynamic_required_ids: HashSet<String> = HashSet::new();
    for _ in 0..4 {
        let mut changed = false;
        for item in &parsed_items {
            if item.invisible || item.unconditionally_required {
                continue;
            }
            if let Some(ref expr) = item.required_expr {
                if eval_sdmeta_expr(expr, &selected_ids) {
                    if dynamic_required_ids.insert(item.unique_id.clone()) {
                        changed = true;
                    }
                    if selected_ids.insert(item.unique_id.clone()) {
                        changed = true;
                    }
                }
            }
        }
        if !changed {
            break;
        }
    }

    // 4. Evaluate invisible components (e.g. helper tag packs triggered by InvisibleSelectedExpression)
    let mut active_invisible_ids: HashSet<String> = HashSet::new();
    for item in &parsed_items {
        if !item.invisible {
            continue;
        }
        let active = item.unconditionally_required
            || item
                .invisible_selected_expr
                .as_deref()
                .map(|e| eval_sdmeta_expr(e, &selected_ids))
                .unwrap_or(false)
            || item
                .required_expr
                .as_deref()
                .map(|e| eval_sdmeta_expr(e, &selected_ids))
                .unwrap_or(false);
        if active {
            active_invisible_ids.insert(item.unique_id.clone());
        }
    }

    // 5. Build visible SdlComponent list with exact incremental sizes matching Epic Games Launcher
    let (base_disk, base_dl) = manifest.calculate_sizes_for_tags(&base_required_tags);
    let mut components: Vec<SdlComponent> = Vec::new();

    for item in &parsed_items {
        if item.invisible {
            continue;
        }

        let (disk_size_bytes, download_size_bytes) = if item.unconditionally_required {
            // Required core component shows the full mandatory base size
            let req_set: HashSet<String> = item.tags.iter().cloned().collect();
            manifest.calculate_sizes_for_tags(&req_set)
        } else {
            // Optional component shows its exact incremental size on top of the required base
            let mut combined = base_required_tags.clone();
            for t in &item.tags {
                combined.insert(t.clone());
            }
            // If an invisible helper counts its size towards this component under current selection
            for inv in &parsed_items {
                if inv.invisible
                    && inv.invisible_size_count_towards.as_deref() == Some(item.unique_id.as_str())
                {
                    let cond_ok = inv
                        .invisible_size_count_cond
                        .as_deref()
                        .map(|e| eval_sdmeta_expr(e, &selected_ids))
                        .unwrap_or(false);
                    if cond_ok {
                        for t in &inv.tags {
                            combined.insert(t.clone());
                        }
                    }
                }
            }
            let (comb_disk, comb_dl) = manifest.calculate_sizes_for_tags(&combined);
            (
                comb_disk.saturating_sub(base_disk),
                comb_dl.saturating_sub(base_dl),
            )
        };

        let is_selected = selected_ids.contains(&item.unique_id);
        let locked_by_dependency = dynamic_required_ids.contains(&item.unique_id);

        components.push(SdlComponent {
            id: item.unique_id.clone(),
            name: if item.title.is_empty() {
                item.unique_id.clone()
            } else {
                item.title.clone()
            },
            description: item.description.clone(),
            tags: item.tags.clone(),
            required: item.unconditionally_required,
            locked_by_dependency,
            is_addon_mode: false,
            default_selected: item.default_selected,
            selected: item.unconditionally_required || is_selected,
            disk_size_bytes,
            download_size_bytes,
        });
    }

    // 6. Resolve final tag set (union of all selected visible + active invisible components)
    let mut final_tags: HashSet<String> = HashSet::new();
    for item in &parsed_items {
        let include = if item.invisible {
            active_invisible_ids.contains(&item.unique_id)
        } else {
            item.unconditionally_required || selected_ids.contains(&item.unique_id)
        };
        if include {
            for t in &item.tags {
                final_tags.insert(t.clone());
            }
        }
    }

    // 7. Expose Fortnite on-demand content modes (Save the World / LEGO Fortnite) cleanly as
    //    optional `is_addon_mode` toggles (default OFF; auto-detected & preserved if on disk!).
    let already_covered: HashSet<String> = parsed_items
        .iter()
        .flat_map(|i| i.tags.iter().cloned())
        .collect();
    let known_modes = [
        (
            "__addon_stw",
            "GFP_SaveTheWorldRoot",
            "Dünyayı Kurtar (Save the World)",
            "Fortnite PvE Dünyayı Kurtar modu içerikleri. Oyun içinden veya buradan yönetebilirsin.",
        ),
        (
            "__addon_lego",
            "GFP_JunoRoot",
            "LEGO Fortnite İçeriği",
            "LEGO Fortnite modları için ek içerik paketi. Oyun içinden veya buradan yönetebilirsin.",
        ),
    ];

    for (mode_id, mode_tag, mode_name, mode_desc) in known_modes {
        if !manifest_tags.contains(mode_tag) || already_covered.contains(mode_tag) {
            continue;
        }
        let tags_vec = vec![mode_tag.to_string()];
        let (mode_disk, mode_dl) = exclusive_component_sizes(manifest, &base_required_tags, &tags_vec);
        if mode_disk == 0 {
            continue;
        }
        let mode_selected = if let Some(ref custom) = override_set {
            custom.contains(mode_tag)
        } else {
            determine_initial_selection(
                manifest,
                &tags_vec,
                &base_required_tags,
                false,
                existing_install_dir,
                previous_selected_tags,
            )
        };
        if mode_selected {
            final_tags.insert(mode_tag.to_string());
        }
        components.push(SdlComponent {
            id: mode_id.to_string(),
            name: mode_name.to_string(),
            description: mode_desc.to_string(),
            tags: tags_vec,
            required: false,
            locked_by_dependency: false,
            is_addon_mode: true,
            default_selected: false,
            selected: mode_selected,
            disk_size_bytes: mode_disk,
            download_size_bytes: mode_dl,
        });
    }

    Some((components, final_tags))
}

/// Cleans up Epic's `.sdmeta` Turkish strings: uses official `Title_tr` / `Description_tr`
/// while fixing Epic's known duplicate translation where "High Quality Assets" accidentally
/// got prefixed with "Epic " in Turkish.
fn resolve_turkish_sdmeta_text(
    en_title: &str,
    tr_title: &str,
    en_desc: &str,
    tr_desc: &str,
) -> (String, String) {
    let mut title = if !tr_title.is_empty() {
        tr_title.to_string()
    } else {
        en_title.to_string()
    };

    let mut desc = if !tr_desc.is_empty() {
        tr_desc.to_string()
    } else {
        en_desc.to_string()
    };

    let en_lower = en_title.to_lowercase();
    if en_lower.starts_with("high quality assets") && title.starts_with("Epic ") {
        title = title.trim_start_matches("Epic ").to_string();
        if desc.starts_with("Epic yüksek kalite") {
            desc = desc.replacen("Epic yüksek kalite", "Yüksek kalite", 1);
        }
    } else if en_lower.starts_with("epic quality assets") {
        if en_desc.to_lowercase().contains("high quality assets")
            && !desc.to_lowercase().contains("yüksek kalite öğeler")
        {
            desc.push_str(" Yüksek Kalite Öğeler paketini de otomatik olarak dahil eder.");
        }
    }

    (title, desc)
}

/// Fallback path for games that do not ship an official `.sdmeta` file.
async fn build_from_fallback_sdl(
    http: &reqwest::Client,
    app_name: &str,
    manifest: &Manifest,
    existing_install_dir: Option<&Path>,
    previous_selected_tags: Option<&[String]>,
    override_tags: Option<&[String]>,
) -> (Vec<SdlComponent>, HashSet<String>) {
    let remote = fetch_remote_sdl(http, app_name).await.unwrap_or_default();
    let manifest_tags: HashSet<String> = manifest.all_install_tags().into_iter().collect();
    let has_remote_sdl = !remote.is_empty();

    let mut components: Vec<SdlComponent> = Vec::new();
    let mut covered_tags: HashSet<String> = HashSet::new();

    // 1. Core component
    let mut required_tags: Vec<String> = Vec::new();
    if let Some(req) = remote.get("__required") {
        for t in &req.tags {
            if manifest_tags.contains(t) || t.is_empty() {
                if !t.is_empty() {
                    covered_tags.insert(t.clone());
                }
                required_tags.push(t.clone());
            }
        }
    }
    let req_tag_set: HashSet<String> = required_tags.iter().cloned().collect();
    let (core_disk, core_dl) = manifest.calculate_sizes_for_tags(&req_tag_set);
    components.push(SdlComponent {
        id: "__required".to_string(),
        name: "Temel Oyun Dosyaları".to_string(),
        description: "Oyunun çalışması için gereken ana dosyalar.".to_string(),
        tags: required_tags,
        required: true,
        locked_by_dependency: false,
        is_addon_mode: false,
        default_selected: true,
        selected: true,
        disk_size_bytes: core_disk,
        download_size_bytes: core_dl,
    });

    // 2. Remote SDL optional groups (do NOT strip overlapping tags across optional groups)
    let mut remote_keys: Vec<String> = remote
        .keys()
        .filter(|k| k.as_str() != "__required")
        .cloned()
        .collect();
    remote_keys.sort();

    for key in remote_keys {
        let entry = &remote[&key];
        let valid_tags: Vec<String> = entry
            .tags
            .iter()
            .filter(|t| manifest_tags.contains(*t) && !req_tag_set.contains(*t))
            .cloned()
            .collect();
        if valid_tags.is_empty() {
            continue;
        }
        for t in &valid_tags {
            covered_tags.insert(t.clone());
        }

        let (disk, dl) = exclusive_component_sizes(manifest, &req_tag_set, &valid_tags);
        if disk == 0 {
            continue;
        }

        let default_sel = is_default_recommended(&key, &valid_tags);
        let selected = determine_initial_selection(
            manifest,
            &valid_tags,
            &req_tag_set,
            default_sel,
            existing_install_dir,
            previous_selected_tags,
        );

        let (tr_name, tr_desc) = localize_sdl_group(&key, &entry.name, &entry.description);
        components.push(SdlComponent {
            id: key,
            name: tr_name,
            description: tr_desc,
            tags: valid_tags,
            required: false,
            locked_by_dependency: false,
            is_addon_mode: false,
            default_selected: default_sel,
            selected,
            disk_size_bytes: disk,
            download_size_bytes: dl,
        });
    }

    // 3. Only derive directly from manifest tags if NO external SDL config existed at all
    if !has_remote_sdl {
        let mut uncovered: Vec<String> = manifest_tags
            .difference(&covered_tags)
            .cloned()
            .collect();
        uncovered.sort();

        for tag in uncovered {
            let tags = vec![tag.clone()];
            let (disk, dl) = exclusive_component_sizes(manifest, &req_tag_set, &tags);
            if disk == 0 {
                continue;
            }
            let default_sel = is_default_recommended(&tag, &tags);
            let selected = determine_initial_selection(
                manifest,
                &tags,
                &req_tag_set,
                default_sel,
                existing_install_dir,
                previous_selected_tags,
            );
            let (tr_name, tr_desc) = localize_sdl_group(&tag, &tag, "");
            components.push(SdlComponent {
                id: tag.clone(),
                name: tr_name,
                description: tr_desc,
                tags,
                required: false,
                locked_by_dependency: false,
                is_addon_mode: false,
                default_selected: default_sel,
                selected,
                disk_size_bytes: disk,
                download_size_bytes: dl,
            });
        }
    }

    // Apply explicit user override if provided
    let mut final_tags: HashSet<String> = HashSet::new();
    if let Some(custom_tags) = override_tags {
        let custom_set: HashSet<String> = custom_tags.iter().cloned().collect();
        for comp in &mut components {
            if comp.required {
                comp.selected = true;
            } else {
                comp.selected = comp.tags.iter().any(|t| !t.is_empty() && custom_set.contains(t));
            }
            if comp.required || comp.selected {
                for t in &comp.tags {
                    final_tags.insert(t.clone());
                }
            }
        }
    } else {
        for comp in &components {
            if comp.required || comp.selected {
                for t in &comp.tags {
                    final_tags.insert(t.clone());
                }
            }
        }
    }

    (components, final_tags)
}

/// Calculates incremental disk and compressed CDN download size added by `component_tags`
/// on top of `base_tags`.
fn exclusive_component_sizes(
    manifest: &Manifest,
    base_tags: &HashSet<String>,
    component_tags: &[String],
) -> (u64, u64) {
    let (base_disk, base_dl) = manifest.calculate_sizes_for_tags(base_tags);
    let mut combined = base_tags.clone();
    for t in component_tags {
        combined.insert(t.clone());
    }
    let (comb_disk, comb_dl) = manifest.calculate_sizes_for_tags(&combined);
    (
        comb_disk.saturating_sub(base_disk),
        comb_dl.saturating_sub(base_dl),
    )
}

fn is_default_recommended(id: &str, tags: &[String]) -> bool {
    let joined = format!(
        "{} {}",
        id.to_lowercase(),
        tags.iter()
            .map(|t| t.to_lowercase())
            .collect::<Vec<_>>()
            .join(" ")
    );
    let heavy_keywords = [
        "highres",
        "hires",
        "high_assets",
        "epic_assets",
        "hd",
        "streamed",
        "ondemand",
        "cosmetic",
        "campaign",
        "stw",
        "d3d12",
        "dx12",
        "shader",
        "lang_",
        "language",
        "de-de",
        "fr-fr",
        "es-es",
        "es-mx",
        "it-it",
        "ja-jp",
        "ko-kr",
        "pl-pl",
        "pt-br",
        "ru-ru",
        "ar",
        "zh-",
        "debug",
        "symbols",
    ];
    if heavy_keywords.iter().any(|kw| joined.contains(kw)) {
        return false;
    }
    joined.contains("core") || joined.contains("br") || joined == "tr" || joined.contains("tr-tr")
}

fn determine_initial_selection(
    manifest: &Manifest,
    tags: &[String],
    base_required_tags: &HashSet<String>,
    default_selected: bool,
    existing_install_dir: Option<&Path>,
    previous_selected_tags: Option<&[String]>,
) -> bool {
    let exclusive_tags: Vec<&String> = tags
        .iter()
        .filter(|t| !t.is_empty() && !base_required_tags.contains(*t))
        .collect();

    // 1. Respect previously recorded SDL tags for this install
    if let Some(prev) = previous_selected_tags {
        if !prev.is_empty() {
            return exclusive_tags.iter().any(|t| prev.contains(*t));
        }
    }

    // 2. If updating/importing an existing folder on disk (e.g. from official EGL),
    // probe whether this optional component's exclusive files actually exist on disk
    if let Some(dir) = existing_install_dir {
        if dir.is_dir() && !exclusive_tags.is_empty() {
            let tag_set: HashSet<&String> = exclusive_tags.into_iter().collect();
            let matching_files: Vec<_> = manifest
                .files
                .iter()
                .filter(|f| {
                    !f.install_tags.is_empty()
                        && !f.matches_tags(base_required_tags)
                        && f.install_tags.iter().any(|t| tag_set.contains(t))
                })
                .collect();
            if !matching_files.is_empty() {
                let sample_step = (matching_files.len() / 50).max(1);
                let mut checked = 0usize;
                let mut present = 0usize;
                for f in matching_files.iter().step_by(sample_step) {
                    checked += 1;
                    if let Ok(p) = safe_join_install_path(dir, &f.filename) {
                        if p.exists() {
                            present += 1;
                        }
                    }
                }
                if checked > 0 {
                    return (present * 100 / checked) >= 60;
                }
            }
        }
    }

    default_selected
}

fn localize_sdl_group(id: &str, remote_name: &str, remote_desc: &str) -> (String, String) {
    let lower = id.to_lowercase();
    if lower.contains("highres") || lower.contains("hires") || lower == "high_assets" {
        return (
            "Yüksek Kalite Öğeler (Varsayılan olarak yayınlanır)".into(),
            "Yüksek kalite dokular varsayılan olarak talep üzerine yayınlanır. İsteğe bağlı olarak indirilebilir.".into(),
        );
    }
    if lower == "epic_assets" {
        return (
            "Epic Yüksek Kalite Öğeler (Varsayılan olarak yayınlanır)".into(),
            "Epic yüksek kalite dokular varsayılan olarak talep üzerine yayınlanır. İsteğe bağlı olarak indirilebilir.".into(),
        );
    }
    if lower.contains("campaign") || lower.contains("stw") {
        return (
            "Dünyayı Kurtar (Save the World)".into(),
            "Fortnite PvE Dünyayı Kurtar modu dosyaları.".into(),
        );
    }
    if lower.contains("d3d12") || lower.contains("dx12") {
        return (
            "DirectX 12 Gölgelendiricileri (Shaders)".into(),
            "Sadece DirectX 12 modunda oynuyorsanız gereklidir.".into(),
        );
    }
    let name = if remote_name.is_empty() {
        id.to_string()
    } else {
        remote_name.to_string()
    };
    let desc = if remote_desc.is_empty() {
        format!("İsteğe bağlı bileşen ({id})")
    } else {
        remote_desc.to_string()
    };
    (name, desc)
}

async fn fetch_remote_sdl(
    http: &reqwest::Client,
    app_name: &str,
) -> Option<HashMap<String, RemoteSdlEntry>> {
    let url = format!("https://api.legendary.gl/v1/sdl/{app_name}.json");
    let resp = http
        .get(&url)
        .timeout(std::time::Duration::from_secs(6))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let val: Value = resp.json().await.ok()?;
    let obj = val.as_object()?;
    let mut map = HashMap::new();
    for (k, v) in obj {
        if let Ok(entry) = serde_json::from_value::<RemoteSdlEntry>(v.clone()) {
            map.insert(k.clone(), entry);
        }
    }
    Some(map)
}

// ── Epic `.sdmeta` Expression Evaluator ──────────────────────────────────────

fn json_value_is_true(v: &Value) -> bool {
    match v {
        Value::Bool(b) => *b,
        Value::String(s) => s.trim().eq_ignore_ascii_case("true"),
        _ => false,
    }
}

fn json_value_as_expr_string(v: &Value) -> Option<String> {
    match v {
        Value::Bool(true) => Some("true".to_string()),
        Value::Bool(false) => Some("false".to_string()),
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
        _ => None,
    }
}

/// Evaluates Epic `.sdmeta` boolean expressions such as:
/// - `"true"` / `"false"`
/// - `"IsComponentSelected(BC27D46CFC5347479B3F118F9A31EA06)"`
/// - `"IsComponentSelected(A) && !IsComponentSelected(B)"`
/// - Parenthesized `||`, `&&`, `!` combinations.
pub fn eval_sdmeta_expr(expr: &str, selected_ids: &HashSet<String>) -> bool {
    let tokens = tokenize_expr(expr);
    if tokens.is_empty() {
        return false;
    }
    let mut pos = 0usize;
    parse_or(&tokens, &mut pos, selected_ids)
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ExprToken {
    And,
    Or,
    Not,
    LParen,
    RParen,
    BoolLit(bool),
    IsSelected(String),
}

fn tokenize_expr(input: &str) -> Vec<ExprToken> {
    let bytes = input.as_bytes();
    let mut tokens = Vec::new();
    let mut i = 0usize;
    while i < bytes.len() {
        let ch = bytes[i] as char;
        if ch.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if ch == '&' && i + 1 < bytes.len() && bytes[i + 1] == b'&' {
            tokens.push(ExprToken::And);
            i += 2;
            continue;
        }
        if ch == '|' && i + 1 < bytes.len() && bytes[i + 1] == b'|' {
            tokens.push(ExprToken::Or);
            i += 2;
            continue;
        }
        if ch == '!' {
            tokens.push(ExprToken::Not);
            i += 1;
            continue;
        }
        if ch == '(' {
            tokens.push(ExprToken::LParen);
            i += 1;
            continue;
        }
        if ch == ')' {
            tokens.push(ExprToken::RParen);
            i += 1;
            continue;
        }
        // Identifier or function call
        let start = i;
        while i < bytes.len()
            && ((bytes[i] as char).is_ascii_alphanumeric() || bytes[i] == b'_' || bytes[i] == b'-')
        {
            i += 1;
        }
        if i == start {
            // Skip unknown punctuation safely
            i += 1;
            continue;
        }
        let ident = &input[start..i];
        if ident.eq_ignore_ascii_case("true") {
            tokens.push(ExprToken::BoolLit(true));
        } else if ident.eq_ignore_ascii_case("false") {
            tokens.push(ExprToken::BoolLit(false));
        } else if ident.eq_ignore_ascii_case("IsComponentSelected") {
            // Skip whitespace then read `(ARG)`
            while i < bytes.len() && (bytes[i] as char).is_ascii_whitespace() {
                i += 1;
            }
            if i < bytes.len() && bytes[i] == b'(' {
                i += 1;
                let arg_start = i;
                while i < bytes.len() && bytes[i] != b')' {
                    i += 1;
                }
                let arg = input[arg_start..i].trim().trim_matches('"').trim_matches('\'');
                if i < bytes.len() && bytes[i] == b')' {
                    i += 1;
                }
                tokens.push(ExprToken::IsSelected(arg.to_string()));
            } else {
                tokens.push(ExprToken::BoolLit(false));
            }
        } else {
            // Unknown function/identifier (e.g. hardware rule) safely evaluates to false
            if i < bytes.len() && bytes[i] == b'(' {
                let mut depth = 1usize;
                i += 1;
                while i < bytes.len() && depth > 0 {
                    if bytes[i] == b'(' {
                        depth += 1;
                    } else if bytes[i] == b')' {
                        depth -= 1;
                    }
                    i += 1;
                }
            }
            tokens.push(ExprToken::BoolLit(false));
        }
    }
    tokens
}

fn parse_or(tokens: &[ExprToken], pos: &mut usize, selected: &HashSet<String>) -> bool {
    let mut left = parse_and(tokens, pos, selected);
    while tokens.get(*pos) == Some(&ExprToken::Or) {
        *pos += 1;
        let right = parse_and(tokens, pos, selected);
        left = left || right;
    }
    left
}

fn parse_and(tokens: &[ExprToken], pos: &mut usize, selected: &HashSet<String>) -> bool {
    let mut left = parse_unary(tokens, pos, selected);
    while tokens.get(*pos) == Some(&ExprToken::And) {
        *pos += 1;
        let right = parse_unary(tokens, pos, selected);
        left = left && right;
    }
    left
}

fn parse_unary(tokens: &[ExprToken], pos: &mut usize, selected: &HashSet<String>) -> bool {
    if tokens.get(*pos) == Some(&ExprToken::Not) {
        *pos += 1;
        return !parse_unary(tokens, pos, selected);
    }
    parse_primary(tokens, pos, selected)
}

fn parse_primary(tokens: &[ExprToken], pos: &mut usize, selected: &HashSet<String>) -> bool {
    match tokens.get(*pos) {
        Some(ExprToken::BoolLit(b)) => {
            *pos += 1;
            *b
        }
        Some(ExprToken::IsSelected(uid)) => {
            *pos += 1;
            selected.contains(uid)
        }
        Some(ExprToken::LParen) => {
            *pos += 1;
            let val = parse_or(tokens, pos, selected);
            if tokens.get(*pos) == Some(&ExprToken::RParen) {
                *pos += 1;
            }
            val
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::epic::manifest::{ChunkGuid, ChunkInfo, ChunkPart, FileManifest, ManifestMeta};
    use serde_json::json;

    fn make_test_manifest() -> Manifest {
        let g_core = ChunkGuid([1, 0, 0, 0]);
        let g_high = ChunkGuid([2, 0, 0, 0]);
        let g_epic = ChunkGuid([3, 0, 0, 0]);
        let g_addon = ChunkGuid([4, 0, 0, 0]);

        let mut chunks = HashMap::new();
        chunks.insert(
            g_core,
            ChunkInfo {
                guid: g_core,
                hash: 1,
                sha_hash: [1u8; 20],
                group_num: 0,
                window_size: 1000,
                file_size: 900,
            },
        );
        chunks.insert(
            g_high,
            ChunkInfo {
                guid: g_high,
                hash: 2,
                sha_hash: [2u8; 20],
                group_num: 0,
                window_size: 500,
                file_size: 450,
            },
        );
        chunks.insert(
            g_epic,
            ChunkInfo {
                guid: g_epic,
                hash: 3,
                sha_hash: [3u8; 20],
                group_num: 0,
                window_size: 2000,
                file_size: 1800,
            },
        );
        chunks.insert(
            g_addon,
            ChunkInfo {
                guid: g_addon,
                hash: 4,
                sha_hash: [4u8; 20],
                group_num: 0,
                window_size: 9999,
                file_size: 9000,
            },
        );

        Manifest {
            meta: ManifestMeta {
                data_version: 1,
                feature_level: 18,
                is_file_data: false,
                app_id: 1,
                app_name: "Fortnite".into(),
                build_version: "44.10".into(),
                launch_exe: "FortniteLauncher.exe".into(),
                launch_command: String::new(),
                prereq_ids: vec![],
                prereq_name: String::new(),
                prereq_path: String::new(),
                prereq_args: String::new(),
                build_id: "B1".into(),
                uninstall_action_path: String::new(),
                uninstall_action_args: String::new(),
            },
            chunks,
            files: vec![
                FileManifest {
                    filename: "core.pak".into(),
                    symlink_target: String::new(),
                    sha_hash: [1u8; 20],
                    file_flags: 0,
                    install_tags: vec!["FortniteBR".into()],
                    chunk_parts: vec![ChunkPart {
                        guid: g_core,
                        offset: 0,
                        size: 1000,
                        file_offset: 0,
                    }],
                    file_size: 1000,
                },
                FileManifest {
                    filename: "high.pak".into(),
                    symlink_target: String::new(),
                    sha_hash: [2u8; 20],
                    file_flags: 0,
                    install_tags: vec!["FortniteBRHighOptionalInstall".into()],
                    chunk_parts: vec![ChunkPart {
                        guid: g_high,
                        offset: 0,
                        size: 500,
                        file_offset: 0,
                    }],
                    file_size: 500,
                },
                FileManifest {
                    filename: "epic.pak".into(),
                    symlink_target: String::new(),
                    sha_hash: [3u8; 20],
                    file_flags: 0,
                    install_tags: vec!["FortniteBREpicOptionalInstall".into()],
                    chunk_parts: vec![ChunkPart {
                        guid: g_epic,
                        offset: 0,
                        size: 2000,
                        file_offset: 0,
                    }],
                    file_size: 2000,
                },
                FileManifest {
                    filename: "stw_addon.pak".into(),
                    symlink_target: String::new(),
                    sha_hash: [4u8; 20],
                    file_flags: 0,
                    install_tags: vec!["GFP_SaveTheWorldRoot".into()],
                    chunk_parts: vec![ChunkPart {
                        guid: g_addon,
                        offset: 0,
                        size: 9999,
                        file_offset: 0,
                    }],
                    file_size: 9999,
                },
            ],
            custom_fields: HashMap::new(),
        }
    }

    #[test]
    fn official_sdmeta_rules_and_no_addon_bloat() {
        let manifest = make_test_manifest();
        let sdmeta = json!({
            "DataType": "SelDlMeta",
            "Data": [
                {
                    "UniqueId": "CORE",
                    "Title": "Fortnite Core and Battle Royale",
                    "Title_tr": "Fortnite Ana Dosyalar ve Battle Royale",
                    "Description_tr": "Ana dosyalar.",
                    "IsRequired": "true",
                    "Tags": ["FortniteBR", ""]
                },
                {
                    "UniqueId": "HIGH",
                    "Title": "High Quality Assets (Streamed by default)",
                    "Title_tr": "Epic Yüksek Kalite Öğeler (Varsayılan olarak yayınlanır)",
                    "Description_tr": "Epic yüksek kalite dokular.",
                    "IsDefaultSelected": "false",
                    "IsRequired": "IsComponentSelected(EPIC)",
                    "Tags": ["FortniteBRHighOptionalInstall"]
                },
                {
                    "UniqueId": "EPIC",
                    "Title": "Epic Quality Assets (Streamed by default)",
                    "Title_tr": "Epic Yüksek Kalite Öğeler (Varsayılan olarak yayınlanır)",
                    "Description_tr": "Epic yüksek kalite dokular.",
                    "IsDefaultSelected": "false",
                    "IsRequired": "false",
                    "Tags": ["FortniteBREpicOptionalInstall"]
                },
                {
                    "UniqueId": "INV",
                    "Invisible": "true",
                    "InvisibleSelectedExpression": "IsComponentSelected(EPIC) && !IsComponentSelected(HIGH)",
                    "Tags": ["FortniteBRHighOptionalInstall"]
                }
            ]
        });

        // 1. Default selection: Core selected, High/Epic/STW all OFF by default, NO invisible item in UI
        let (comps, tags) =
            build_from_official_sdmeta(&manifest, &sdmeta, None, None, None).unwrap();
        assert_eq!(comps.len(), 4); // Core, High, Epic + optional STW addon mode
        assert_eq!(comps[0].disk_size_bytes, 1000);
        assert_eq!(comps[0].download_size_bytes, 900);
        assert!(comps[0].required && comps[0].selected);
        assert_eq!(comps[1].name, "Yüksek Kalite Öğeler (Varsayılan olarak yayınlanır)");
        assert_eq!(comps[1].disk_size_bytes, 500);
        assert!(!comps[1].selected && !comps[1].locked_by_dependency);
        assert_eq!(comps[2].disk_size_bytes, 2000);
        assert!(!comps[2].selected);
        assert!(comps[3].is_addon_mode && !comps[3].selected);
        assert_eq!(comps[3].disk_size_bytes, 9999);
        assert!(!tags.contains("GFP_SaveTheWorldRoot"));
        assert!(!tags.contains("FortniteBRHighOptionalInstall"));
        assert!(!tags.contains("FortniteBREpicOptionalInstall"));

        // 2. Selecting EPIC automatically locks HIGH via IsComponentSelected(EPIC)!
        let override_epic = vec!["FortniteBR".to_string(), "FortniteBREpicOptionalInstall".to_string()];
        let (comps_epic, tags_epic) =
            build_from_official_sdmeta(&manifest, &sdmeta, None, None, Some(&override_epic)).unwrap();
        assert!(comps_epic[2].selected);
        assert!(comps_epic[1].selected);
        assert!(comps_epic[1].locked_by_dependency);
        assert!(tags_epic.contains("FortniteBRHighOptionalInstall"));
        assert!(tags_epic.contains("FortniteBREpicOptionalInstall"));
        assert!(!tags_epic.contains("GFP_SaveTheWorldRoot"));

        // 3. Explicitly selecting STW includes GFP_SaveTheWorldRoot cleanly
        let override_stw = vec!["FortniteBR".to_string(), "GFP_SaveTheWorldRoot".to_string()];
        let (comps_stw, tags_stw) =
            build_from_official_sdmeta(&manifest, &sdmeta, None, None, Some(&override_stw)).unwrap();
        assert!(comps_stw[3].selected);
        assert!(tags_stw.contains("GFP_SaveTheWorldRoot"));
    }
}
