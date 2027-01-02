//! Local Library storage in the app-data folder (`<app_local_data_dir>/library/`)
//! with atomic writes, backup recovery, strict path/size/quota limits, and atomic
//! one-undo-step layer template insertion (including custom 8-bit painted masks).

use crate::local_storage::{check_dir, check_file, read_bounded};
use crate::{native_docs, native_engine, save_dialog};
use ink_engine::{
    Document, DocumentMetaSnapshot, LayerNodeMeta, RectI32, SparseLayerGrid, TileFormat,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use tauri::{Emitter, Manager};

pub const MAX_LIBRARY_INDEX_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_LIBRARY_ASSET_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_LIBRARY_TOTAL_BYTES: u64 = 512 * 1024 * 1024;
const ALLOWED_ASSET_EXTS: &[&str] = &["json", "bin", "png", "webp"];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LibraryDiskStats {
    pub total_bytes: u64,
    pub asset_count: usize,
    pub root_path: String,
}

fn resolve_library_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_local_data_dir()
        .ok()
        .or_else(|| app.path().app_data_dir().ok())
        .ok_or_else(|| "Could not resolve the application data directory.".to_string())?;
    Ok(base.join("library"))
}

pub fn validate_asset_id(raw: &str) -> Result<&str, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 96 {
        return Err("Invalid library asset ID length.".to_string());
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err("Invalid characters in library asset ID.".to_string());
    }
    Ok(trimmed)
}

pub fn validate_asset_ext(raw: &str) -> Result<&str, String> {
    let lower = raw.trim();
    if ALLOWED_ASSET_EXTS.contains(&lower) {
        Ok(lower)
    } else {
        Err("Unsupported library asset extension.".to_string())
    }
}

fn assets_dir_in(root: &Path) -> Result<PathBuf, String> {
    check_dir(root)?;
    let assets = root.join("assets");
    check_dir(&assets)?;
    Ok(assets)
}

fn asset_path_in(root: &Path, asset_id: &str, ext: &str) -> Result<PathBuf, String> {
    let clean_id = validate_asset_id(asset_id)?;
    let clean_ext = validate_asset_ext(ext)?;
    let path = assets_dir_in(root)?.join(format!("{clean_id}.{clean_ext}"));
    check_file(&path)?;
    Ok(path)
}

fn compute_assets_stats_in(root: &Path) -> Result<(u64, usize), String> {
    let assets_dir = assets_dir_in(root)?;
    if !assets_dir.exists() {
        return Ok((0, 0));
    }
    let mut total_bytes: u64 = 0;
    let mut count: usize = 0;
    let entries = std::fs::read_dir(&assets_dir)
        .map_err(|e| format!("Failed to scan library assets folder: {e}"))?;
    for entry in entries.flatten() {
        if let Ok(meta) = entry.metadata() {
            if meta.is_file() && !meta.file_type().is_symlink() {
                total_bytes = total_bytes.saturating_add(meta.len());
                count += 1;
            }
        }
    }
    Ok((total_bytes, count))
}

pub fn load_index_in(root: &Path) -> Result<Option<String>, String> {
    check_dir(root)?;
    let primary = root.join("index.json");
    let backup = root.join("index.json.bak");
    let mut saw_existing = false;
    for candidate in [&primary, &backup] {
        let bytes = match read_bounded(candidate, MAX_LIBRARY_INDEX_BYTES) {
            Ok(None) => continue,
            Ok(Some(bytes)) => bytes,
            Err(_) => {
                saw_existing = true;
                continue;
            }
        };
        saw_existing = true;
        if let Ok(raw) = String::from_utf8(bytes) {
            if serde_json::from_str::<serde_json::Value>(&raw).is_ok() {
                return Ok(Some(raw));
            }
        }
    }
    if saw_existing {
        return Err("Library index is damaged and could not be read.".to_string());
    }
    Ok(None)
}

pub fn backup_and_reset_index_in(root: &Path) -> Result<String, String> {
    check_dir(root)?;
    std::fs::create_dir_all(root)
        .map_err(|e| format!("Failed to create library folder: {e}"))?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let primary = root.join("index.json");
    let backup = root.join("index.json.bak");
    let mut renamed_path = root.join(format!("index.json.corrupt-{stamp}"));

    if std::fs::symlink_metadata(&primary).is_ok() {
        std::fs::rename(&primary, &renamed_path)
            .map_err(|e| format!("Failed to preserve damaged library index: {e}"))?;
    } else if std::fs::symlink_metadata(&backup).is_ok() {
        renamed_path = root.join(format!("index.json.bak.corrupt-{stamp}"));
        std::fs::rename(&backup, &renamed_path)
            .map_err(|e| format!("Failed to preserve damaged library backup: {e}"))?;
    }
    if std::fs::symlink_metadata(&backup).is_ok() {
        let bak_renamed = root.join(format!("index.json.bak.corrupt-{stamp}"));
        let _ = std::fs::rename(&backup, &bak_renamed);
    }

    let empty = r#"{"version":1,"folders":[],"items":[]}"#;
    save_dialog::write_file_atomic(&primary, empty.as_bytes())?;
    Ok(renamed_path.to_string_lossy().to_string())
}

pub fn save_index_in(root: &Path, index_json: &str) -> Result<(), String> {
    check_dir(root)?;
    let bytes = index_json.as_bytes();
    if bytes.len() > MAX_LIBRARY_INDEX_BYTES {
        return Err("Library index exceeds the 16 MB safety limit.".to_string());
    }
    if serde_json::from_slice::<serde_json::Value>(bytes).is_err() {
        return Err("Refusing to persist malformed library index JSON.".to_string());
    }
    std::fs::create_dir_all(root)
        .map_err(|e| format!("Failed to create library folder: {e}"))?;
    let primary = root.join("index.json");
    let backup = root.join("index.json.bak");
    check_file(&primary)?;
    check_file(&backup)?;
    // After recovery, never rotate a damaged primary over the last readable backup.
    if let Ok(Some(prev)) = read_bounded(&primary, MAX_LIBRARY_INDEX_BYTES) {
        if serde_json::from_slice::<serde_json::Value>(&prev).is_ok() {
            save_dialog::write_file_atomic(&backup, &prev)?;
        }
    }
    save_dialog::write_file_atomic(&primary, bytes)
}

pub fn write_asset_in(
    root: &Path,
    asset_id: &str,
    ext: &str,
    data: &[u8],
    max_total_bytes: u64,
) -> Result<u64, String> {
    if data.len() > MAX_LIBRARY_ASSET_BYTES {
        return Err("Library item exceeds the 32 MB per-item limit.".to_string());
    }
    let path = asset_path_in(root, asset_id, ext)?;
    let (current_total, _) = compute_assets_stats_in(root)?;
    let existing_len = std::fs::symlink_metadata(&path)
        .ok()
        .filter(|m| m.is_file() && !m.file_type().is_symlink())
        .map(|m| m.len())
        .unwrap_or(0);
    let next_total = current_total
        .saturating_sub(existing_len)
        .saturating_add(data.len() as u64);
    if next_total > max_total_bytes {
        return Err(
            "Library storage quota limit exceeded. Delete unused items to free space.".to_string(),
        );
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create library assets folder: {e}"))?;
    }
    save_dialog::write_file_atomic(&path, data)?;
    Ok(next_total)
}

pub fn read_asset_in(root: &Path, asset_id: &str, ext: &str) -> Result<Option<Vec<u8>>, String> {
    let path = asset_path_in(root, asset_id, ext)?;
    read_bounded(&path, MAX_LIBRARY_ASSET_BYTES)
}

pub fn delete_asset_in(root: &Path, asset_id: &str, ext: &str) -> Result<(), String> {
    let path = asset_path_in(root, asset_id, ext)?;
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("Failed to delete library asset: {e}")),
    }
}

pub fn get_stats_in(root: &Path) -> Result<LibraryDiskStats, String> {
    let (total_bytes, asset_count) = compute_assets_stats_in(root)?;
    Ok(LibraryDiskStats {
        total_bytes,
        asset_count,
        root_path: root.to_string_lossy().to_string(),
    })
}

// ============================================================================
// Atomic one-undo-step layer + paint + custom 8-bit mask insertion
// ============================================================================

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RasterPatch {
    layer_id: String,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MaskPatch {
    layer_id: String,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    #[serde(default = "default_mask_value")]
    default_value: u8,
}

fn default_mask_value() -> u8 {
    255
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LibraryLayerInsertEdit {
    layers: Vec<LayerNodeMeta>,
    active_layer_id: Option<String>,
    history_label: String,
    #[serde(default)]
    replacements: Vec<RasterPatch>,
    #[serde(default)]
    mask_replacements: Vec<MaskPatch>,
}

fn apply_library_insert(
    doc: &mut Document,
    edit: LibraryLayerInsertEdit,
    mut payload: &[u8],
) -> Result<Vec<String>, String> {
    let incoming: HashMap<_, _> = edit.layers.iter().map(|l| (l.id.as_str(), l)).collect();
    if incoming.len() != edit.layers.len()
        || edit
            .active_layer_id
            .as_ref()
            .is_some_and(|id| !incoming.contains_key(id.as_str()))
    {
        return Err("Invalid layer list or active layer.".to_string());
    }

    let mut staged: HashMap<String, SparseLayerGrid> = HashMap::new();
    let mut touched_ids: Vec<String> = Vec::new();

    for patch in edit.replacements {
        let meta = incoming
            .get(patch.layer_id.as_str())
            .ok_or_else(|| "Unknown replacement layer.".to_string())?;
        let size = (patch.width as usize)
            .checked_mul(patch.height as usize)
            .and_then(|n| n.checked_mul(4))
            .ok_or_else(|| "Invalid layer dimensions.".to_string())?;
        if size > payload.len() || (patch.width == 0) != (patch.height == 0) {
            return Err("Invalid raster pixel payload.".to_string());
        }
        let grid = staged.entry(patch.layer_id.clone()).or_insert_with(|| {
            let mut g = doc
                .layer(&meta.id)
                .map(|layer| layer.grid.clone_cow())
                .unwrap_or_else(|| SparseLayerGrid::new(TileFormat::Color32Bit));
            g.clear_raster();
            if meta.has_mask && !g.has_mask {
                g.init_mask(255);
            }
            g
        });
        if size != 0 {
            let rect = RectI32::new(patch.x, patch.y, patch.width, patch.height);
            grid.write_rgba8_rect(
                &payload[..size],
                rect,
                meta.mono_threshold.unwrap_or(128),
                None,
            )?;
            payload = &payload[size..];
        }
        touched_ids.push(patch.layer_id);
    }

    for mpatch in edit.mask_replacements {
        let meta = incoming
            .get(mpatch.layer_id.as_str())
            .ok_or_else(|| "Unknown mask replacement layer.".to_string())?;
        let size = (mpatch.width as usize)
            .checked_mul(mpatch.height as usize)
            .ok_or_else(|| "Invalid mask dimensions.".to_string())?;
        if size > payload.len() || (mpatch.width == 0) != (mpatch.height == 0) {
            return Err("Invalid mask pixel payload.".to_string());
        }
        let grid = staged.entry(mpatch.layer_id.clone()).or_insert_with(|| {
            doc.layer(&meta.id)
                .map(|layer| layer.grid.clone_cow())
                .unwrap_or_else(|| SparseLayerGrid::new(TileFormat::Color32Bit))
        });
        grid.init_mask(mpatch.default_value);
        if size != 0 {
            let rect = RectI32::new(mpatch.x, mpatch.y, mpatch.width, mpatch.height);
            grid.write_mask8_rect(&payload[..size], rect, None)?;
            payload = &payload[size..];
        }
        touched_ids.push(mpatch.layer_id);
    }

    if !payload.is_empty() {
        return Err("Unexpected trailing bytes in library layer payload.".to_string());
    }

    // Also ensure any new layer with `has_mask == true` and no explicit mask patch starts initialized
    for meta in &edit.layers {
        if meta.has_mask && doc.layer(&meta.id).is_none() && !staged.contains_key(&meta.id) {
            let mut g = SparseLayerGrid::new(TileFormat::Color32Bit);
            g.init_mask(255);
            staged.insert(meta.id.clone(), g);
        }
    }

    let before: Vec<LayerNodeMeta> = doc.layers.iter().map(|l| l.meta.clone()).collect();
    let old_grids = doc
        .layers
        .iter()
        .filter(|l| !incoming.contains_key(l.meta.id.as_str()) || staged.contains_key(&l.meta.id))
        .map(|l| (l.meta.id.clone(), l.grid.clone_cow()))
        .collect();
    let active = doc.active_layer_id.clone();

    doc.sync_layers_metadata(edit.layers, edit.active_layer_id);
    let mut new_grids = Vec::with_capacity(staged.len());
    for layer in &mut doc.layers {
        if let Some(grid) = staged.remove(&layer.meta.id) {
            new_grids.push((layer.meta.id.clone(), grid.clone_cow()));
            layer.grid = grid;
        }
    }

    doc.record_tree_history(
        "layer",
        edit.history_label,
        doc.active_layer_id.clone(),
        before,
        active,
        old_grids,
        new_grids,
        vec![],
        None,
    );
    Ok(touched_ids)
}

fn header_decoded(request: &tauri::ipc::Request<'_>, name: &str) -> Result<String, String> {
    let raw = request
        .headers()
        .get(name)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| format!("Missing header {name}"))?;
    crate::percent_decode(raw)
}

fn raw_body_bytes<'a>(request: &'a tauri::ipc::Request<'_>) -> Result<&'a [u8], String> {
    match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => Ok(bytes.as_slice()),
        _ => Err("Expected raw binary request body.".to_string()),
    }
}

// ============================================================================
// Tauri commands
// ============================================================================

#[tauri::command]
pub async fn library_load_index(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let root = resolve_library_root(&app)?;
    tokio::task::spawn_blocking(move || load_index_in(&root))
        .await
        .map_err(|e| format!("Library index load worker failed: {e}"))?
}

#[tauri::command]
pub async fn library_save_index(app: tauri::AppHandle, index_json: String) -> Result<(), String> {
    let root = resolve_library_root(&app)?;
    tokio::task::spawn_blocking(move || save_index_in(&root, &index_json))
        .await
        .map_err(|e| format!("Library index save worker failed: {e}"))?
}

#[tauri::command]
pub async fn library_backup_and_reset_index(app: tauri::AppHandle) -> Result<String, String> {
    let root = resolve_library_root(&app)?;
    tokio::task::spawn_blocking(move || backup_and_reset_index_in(&root))
        .await
        .map_err(|e| format!("Library index backup worker failed: {e}"))?
}

#[tauri::command]
pub async fn library_write_asset(
    app: tauri::AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<u64, String> {
    let asset_id = header_decoded(&request, "x-asset-id")?;
    let ext = header_decoded(&request, "x-ext")?;
    let bytes = raw_body_bytes(&request)?.to_vec();
    let root = resolve_library_root(&app)?;
    tokio::task::spawn_blocking(move || {
        write_asset_in(&root, &asset_id, &ext, &bytes, MAX_LIBRARY_TOTAL_BYTES)
    })
    .await
    .map_err(|e| format!("Library asset write worker failed: {e}"))?
}

#[tauri::command]
pub async fn library_read_asset(
    app: tauri::AppHandle,
    asset_id: String,
    ext: String,
) -> Result<tauri::ipc::Response, String> {
    let root = resolve_library_root(&app)?;
    let maybe = tokio::task::spawn_blocking(move || read_asset_in(&root, &asset_id, &ext))
        .await
        .map_err(|e| format!("Library asset read worker failed: {e}"))??;
    match maybe {
        Some(bytes) => Ok(tauri::ipc::Response::new(bytes)),
        None => Ok(tauri::ipc::Response::new(Vec::<u8>::new())),
    }
}

#[tauri::command]
pub async fn library_delete_asset(
    app: tauri::AppHandle,
    asset_id: String,
    ext: String,
) -> Result<(), String> {
    let root = resolve_library_root(&app)?;
    tokio::task::spawn_blocking(move || delete_asset_in(&root, &asset_id, &ext))
        .await
        .map_err(|e| format!("Library asset delete worker failed: {e}"))?
}

#[tauri::command]
pub async fn library_get_stats(app: tauri::AppHandle) -> Result<LibraryDiskStats, String> {
    let root = resolve_library_root(&app)?;
    tokio::task::spawn_blocking(move || get_stats_in(&root))
        .await
        .map_err(|e| format!("Library stats worker failed: {e}"))?
}

#[tauri::command]
pub async fn library_insert_layers_atomic(
    app: tauri::AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<DocumentMetaSnapshot, String> {
    let doc_id = header_decoded(&request, "x-doc-id")?;
    let body = raw_body_bytes(&request)?.to_vec();
    let app_for_emit = app.clone();
    let doc_id_for_emit = doc_id.clone();

    let (snapshot, touched_ids) = tokio::task::spawn_blocking(move || {
        let header: [u8; 4] = body
            .get(..4)
            .ok_or_else(|| "Missing library layer header.".to_string())?
            .try_into()
            .unwrap();
        let len = u32::from_le_bytes(header) as usize;
        let data = &body[4..];
        let edit: LibraryLayerInsertEdit = serde_json::from_slice(
            data.get(..len)
                .ok_or_else(|| "Truncated library layer header.".to_string())?,
        )
        .map_err(|e| format!("Invalid library layer insert payload: {e}"))?;

        native_engine::barrier_flush_active_stroke(true)?;
        let docs = native_docs::documents_handle();
        let (snapshot, touched) = {
            let mut mgr = docs.write();
            let doc = mgr
                .get_document_mut(&doc_id)
                .ok_or_else(|| format!("Document not found: {doc_id}"))?;
            let touched = apply_library_insert(doc, edit, &data[len..])?;
            let snap = doc.snapshot_meta();
            let _ = mgr.enforce_memory_budget();
            (snap, touched)
        };
        native_engine::sync_active_document();
        Ok::<(DocumentMetaSnapshot, Vec<String>), String>((snapshot, touched))
    })
    .await
    .map_err(|e| format!("Library layer insert worker failed: {e}"))??;

    if !touched_ids.is_empty() {
        let _ = app_for_emit.emit(
            "native-engine://doc-pixels-changed",
            serde_json::json!({
                "docId": doc_id_for_emit,
                "layerIds": touched_ids,
            }),
        );
        native_docs::spawn_thumbnail_generation(app_for_emit, doc_id_for_emit, touched_ids);
    }
    Ok(snapshot)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ink_engine::{BlendMode, CanvasColorMode, CanvasDimensions};

    fn make_temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "aniframe_lib_test_{label}_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn atomic_index_save_load_and_backup_recovery() {
        let root = make_temp_dir("index_recovery");
        assert_eq!(load_index_in(&root).unwrap(), None);

        let v1 = r#"{"version":1,"folders":[],"items":[]}"#;
        save_index_in(&root, v1).unwrap();
        assert_eq!(load_index_in(&root).unwrap().as_deref(), Some(v1));

        let v2 = r#"{"version":1,"folders":[{"id":"lib_fld_1","name":"Manga"}],"items":[]}"#;
        save_index_in(&root, v2).unwrap();
        assert_eq!(load_index_in(&root).unwrap().as_deref(), Some(v2));

        // Corrupt primary index.json and verify automatic recovery from index.json.bak
        std::fs::write(root.join("index.json"), b"{corrupted").unwrap();
        assert_eq!(load_index_in(&root).unwrap().as_deref(), Some(v1));

        // Corrupt BOTH index.json and index.json.bak: must return Err (never silently Ok(None)!)
        std::fs::write(root.join("index.json.bak"), b"{also-corrupted").unwrap();
        assert!(load_index_in(&root).is_err());

        // Backup and reset preserves the damaged file beside it and writes a clean v1 index
        let kept = backup_and_reset_index_in(&root).unwrap();
        assert_eq!(std::fs::read(&kept).unwrap(), b"{corrupted");
        assert_eq!(
            load_index_in(&root).unwrap().as_deref(),
            Some(r#"{"version":1,"folders":[],"items":[]}"#)
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn saving_after_recovery_keeps_the_last_readable_backup() {
        let root = make_temp_dir("backup");
        let index = r#"{"version":1,"folders":[],"items":[]}"#;
        std::fs::write(root.join("index.json.bak"), index).unwrap();
        for damaged in [b"bad json".as_slice(), b""] {
            let path = root.join("index.json");
            std::fs::write(&path, damaged).unwrap();
            if damaged.is_empty() {
                std::fs::File::create(path).unwrap().set_len(MAX_LIBRARY_INDEX_BYTES as u64 + 1).unwrap();
            }
            assert_eq!(load_index_in(&root).unwrap().as_deref(), Some(index));
            save_index_in(&root, r#"{"version":2}"#).unwrap();
            assert_eq!(std::fs::read_to_string(root.join("index.json.bak")).unwrap(), index);
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn asset_storage_requires_regular_files_and_directories() {
        let root = make_temp_dir("asset_types");
        std::fs::write(root.join("assets"), b"").unwrap();
        assert!(get_stats_in(&root).is_err());
        assert!(write_asset_in(&root, "a", "bin", b"abc", 1024).is_err());
        std::fs::remove_file(root.join("assets")).unwrap();
        std::fs::create_dir_all(root.join("assets/a.bin")).unwrap();
        assert!(read_asset_in(&root, "a", "bin").is_err());
        assert!(delete_asset_in(&root, "a", "bin").is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn rejects_path_traversal_bad_ext_and_quota_overflow() {
        let root = make_temp_dir("limits");
        assert!(write_asset_in(&root, "../evil", "bin", b"123", 1024).is_err());
        assert!(write_asset_in(&root, "a/b", "bin", b"123", 1024).is_err());
        assert!(write_asset_in(&root, "a\\b", "bin", b"123", 1024).is_err());
        assert!(write_asset_in(&root, "good_id", "exe", b"123", 1024).is_err());

        let used = write_asset_in(&root, "lib_ast_1", "bin", &[7u8; 64], 100).unwrap();
        assert_eq!(used, 64);
        assert_eq!(
            read_asset_in(&root, "lib_ast_1", "bin").unwrap().as_deref(),
            Some(&[7u8; 64][..])
        );

        // Quota exceeded leaves existing asset untouched
        assert!(write_asset_in(&root, "lib_ast_2", "bin", &[9u8; 64], 100).is_err());
        assert_eq!(read_asset_in(&root, "lib_ast_2", "bin").unwrap(), None);
        assert_eq!(
            read_asset_in(&root, "lib_ast_1", "bin").unwrap().as_deref(),
            Some(&[7u8; 64][..])
        );

        delete_asset_in(&root, "lib_ast_1", "bin").unwrap();
        assert_eq!(read_asset_in(&root, "lib_ast_1", "bin").unwrap(), None);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn inserts_folder_template_with_paint_mask_and_is_picture_as_one_undo_step() {
        let mut doc = Document::new_blank(
            "doc-lib-test",
            "Test",
            CanvasDimensions {
                width: 64,
                height: 64,
                dpi: 300,
            },
            CanvasColorMode::Color,
            "#ffffff",
            60.0,
            50,
        );
        let initial_len = doc.layers.len();
        let initial_history_idx = doc.history.index();

        let mut folder_meta = LayerNodeMeta::new_folder("tpl-folder", "Shading");
        folder_meta.blend_mode = BlendMode::PassThrough;

        let mut paint_meta = LayerNodeMeta::new_raster("tpl-paint", "Painted + Mask");
        paint_meta.parent_id = Some("tpl-folder".to_string());
        paint_meta.blend_mode = BlendMode::Multiply;
        paint_meta.clipped = Some(true);
        paint_meta.has_mask = true;
        paint_meta.is_picture = Some(true);

        let mut next_layers = vec![folder_meta, paint_meta];
        next_layers.extend(doc.layers.iter().map(|l| l.meta.clone()));

        let mut payload = Vec::new();
        // 2x2 RGBA paint (red)
        payload.extend_from_slice(&[
            220, 40, 60, 255, 220, 40, 60, 255, 220, 40, 60, 255, 220, 40, 60, 255,
        ]);
        // 2x2 8-bit mask (custom values)
        payload.extend_from_slice(&[12, 64, 128, 240]);

        let edit = LibraryLayerInsertEdit {
            layers: next_layers,
            active_layer_id: Some("tpl-folder".to_string()),
            history_label: "Insert Template: Shading".to_string(),
            replacements: vec![RasterPatch {
                layer_id: "tpl-paint".to_string(),
                x: 4,
                y: 6,
                width: 2,
                height: 2,
            }],
            mask_replacements: vec![MaskPatch {
                layer_id: "tpl-paint".to_string(),
                x: 0,
                y: 0,
                width: 2,
                height: 2,
                default_value: 255,
            }],
        };

        apply_library_insert(&mut doc, edit, &payload).unwrap();

        // Exactly ONE history step added
        assert_eq!(doc.history.index(), initial_history_idx + 1);
        assert_eq!(doc.layers.len(), initial_len + 2);
        let inserted = doc.layer("tpl-paint").unwrap();
        assert_eq!(inserted.meta.is_picture, Some(true));
        assert_eq!(inserted.meta.clipped, Some(true));
        assert_eq!(inserted.meta.blend_mode, BlendMode::Multiply);
        let read_rgba = inserted
            .grid
            .read_rgba8_rect(RectI32::new(4, 6, 2, 2), false, None)
            .unwrap();
        assert_eq!(&read_rgba[0..4], &[220, 40, 60, 255]);
        let read_mask = inserted
            .grid
            .read_mask8_rect(RectI32::new(0, 0, 2, 2), None)
            .unwrap();
        assert_eq!(read_mask, vec![12, 64, 128, 240]);

        // Single Undo removes ALL inserted layers cleanly
        doc.undo();
        assert_eq!(doc.history.index(), initial_history_idx);
        assert_eq!(doc.layers.len(), initial_len);
        assert!(doc.layer("tpl-paint").is_none());

        // Single Redo brings back ALL layers, raster paint, custom mask pixels, AND is_picture!
        doc.redo();
        assert_eq!(doc.history.index(), initial_history_idx + 1);
        assert_eq!(doc.layers.len(), initial_len + 2);
        let redone = doc.layer("tpl-paint").unwrap();
        assert_eq!(redone.meta.is_picture, Some(true));
        let redone_rgba = redone
            .grid
            .read_rgba8_rect(RectI32::new(4, 6, 2, 2), false, None)
            .unwrap();
        assert_eq!(&redone_rgba[0..4], &[220, 40, 60, 255]);
        let redone_mask = redone
            .grid
            .read_mask8_rect(RectI32::new(0, 0, 2, 2), None)
            .unwrap();
        assert_eq!(redone_mask, vec![12, 64, 128, 240]);
    }
}
