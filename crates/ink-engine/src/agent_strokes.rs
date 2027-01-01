//! Strokes from a connected agent, painted with the same CPU brush pipeline as a manual stroke.
//!
//! A batch is validated completely, rendered without touching the document
//! ([`render_agent_strokes`], read access only), then committed in one step
//! ([`commit_agent_strokes`]) that writes the layer tiles and records a single undo entry.
//! Rendering and committing are separate so callers can render under a read lock; the commit
//! refuses if the layer changed in between, so a batch is applied completely or not at all.

use crate::agent_transaction::PaintGuard;
use crate::brush::{CspPaperTextureMode, NativeBrushConfig, StrokeDabEmitter};
use crate::compositor::layer_tree::{
    build_layer_tree, folder_is_true_pass_through, group_tree_nodes_for_compositing,
    is_node_visible, LayerTreeNode,
};
use crate::cpu::preview::simplify_agent_brush_for_cpu;
use crate::cpu::ink::ink_coverage;
use crate::cpu::stroke::{CpuColorMixStroke, CpuStroke, CpuStrokeTarget, CpuTipStore};
use crate::document::{BlendMode, Document, LayerNode, LayerType};
use crate::io::compositor_cpu::{
    apply_layer_color_tint_tile, blend_rgba8_atop, blend_rgba8_over, extract_layer_tint,
    read_layer_mask_tile_8bit, read_layer_tile_rgba8,
};
use crate::io::ink_format::drawings_shown_with;
use crate::memory::ScratchBackend;
use crate::stroke::{
    apply_pen_pressure_input_calibration, calculate_stroke_width, polyline_to_bezier_segments,
    CompiledCurveLut, StrokePoint,
};
use crate::tiles::{allocate_tile_version, TileCoord, TileData, TileFormat, TileKind, BYTES_32BIT};
use std::collections::HashMap;
use std::sync::Arc;

#[cfg(test)]
#[path = "agent_transaction_tests.rs"]
mod agent_transaction_tests;

pub const MAX_AGENT_STROKES: usize = 64;
pub const MAX_AGENT_POINTS: usize = 4096;
pub const MIN_AGENT_SIZE: f32 = 1.0;
pub const MAX_AGENT_SIZE: f32 = 256.0;
/// Upper bound on brush dabs in one batch.
pub const MAX_AGENT_DABS: usize = 200_000;
/// Upper bound on the estimated pixels the dabs of one batch cover (sum of dab areas).
pub const MAX_AGENT_DAB_AREA: f64 = 400_000_000.0;
/// The same bounds for wet paint, where every dab first picks up the canvas under it and takes
/// about 0.6 ms: a full call stays near ten seconds. 40 px strokes may still run 80 000 px.
pub const MAX_AGENT_MIXING_DABS: usize = 20_000;
pub const MAX_AGENT_MIXING_AREA: f64 = 100_000_000.0;

/// Brush spacing of agent strokes, as a fraction of the diameter.
const AGENT_SPACING: f32 = 0.1;
/// Thinnest pressure width, as a fraction of the stroke size.
const AGENT_MIN_SIZE_FACTOR: f32 = 0.05;
/// Closest dab spacing allowed from a brush preset.
const MIN_PRESET_SPACING: f32 = 0.02;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct AgentPoint {
    pub x: f64,
    pub y: f64,
    pub pressure: f32,
}

#[derive(Clone, Debug)]
pub struct AgentStroke {
    /// Straight sRGB color, 0..=255 per channel.
    pub color: [u8; 3],
    /// Brush diameter in document pixels at full pressure.
    pub size: f32,
    pub opacity: f32,
    pub points: Vec<AgentPoint>,
    /// Removes paint instead of adding it.
    pub eraser: bool,
    /// Edge hardness of the round brush, 0 (soft) to 1. Ignored with `brush`.
    pub hardness: f32,
    /// Paint laid down per dab of the round brush, 0..=1. Ignored with `brush`.
    pub flow: f32,
    /// How much the round brush catches on the paper like graphite, 0..=1. Ignored with `brush`.
    pub grain: f32,
    /// One of the artist's brush presets. `None` paints with the plain round brush.
    pub brush: Option<Box<NativeBrushConfig>>,
    /// The ink pen: a solid line `size Ã— pressure` wide with a crisp edge. Ignored with `brush`.
    pub ink: bool,
}

impl Default for AgentStroke {
    fn default() -> Self {
        Self {
            color: [0, 0, 0],
            size: 8.0,
            opacity: 1.0,
            points: Vec::new(),
            eraser: false,
            hardness: 1.0,
            flow: 1.0,
            grain: 0.0,
            brush: None,
            ink: false,
        }
    }
}

/// Parses `#RRGGBB`.
pub fn parse_hex_color(s: &str) -> Option<[u8; 3]> {
    let hex = s.strip_prefix('#')?;
    if hex.len() != 6 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let ch = |i: usize| u8::from_str_radix(&hex[i..i + 2], 16).ok();
    Some([ch(0)?, ch(2)?, ch(4)?])
}

/// Checks counts, ranges and the estimated rendering work of a batch on a `doc_w × doc_h`
/// canvas. Points may run off the canvas like a pen does, up to one canvas size away.
pub fn validate_agent_strokes(
    strokes: &[AgentStroke],
    doc_w: u32,
    doc_h: u32,
) -> Result<(), String> {
    if strokes.is_empty() {
        return Err("At least one stroke is required".into());
    }
    if strokes.len() > MAX_AGENT_STROKES {
        return Err(format!(
            "At most {MAX_AGENT_STROKES} strokes are allowed per call"
        ));
    }
    let total: usize = strokes.iter().map(|s| s.points.len()).sum();
    if total > MAX_AGENT_POINTS {
        return Err(format!(
            "At most {MAX_AGENT_POINTS} points are allowed per call"
        ));
    }
    let (w, h) = (f64::from(doc_w), f64::from(doc_h));
    let mut area = 0.0f64;
    for (i, s) in strokes.iter().enumerate() {
        if !(s.size.is_finite() && (MIN_AGENT_SIZE..=MAX_AGENT_SIZE).contains(&s.size)) {
            return Err(format!(
                "Stroke {i}: size must be between {MIN_AGENT_SIZE} and {MAX_AGENT_SIZE} px"
            ));
        }
        if !(s.opacity.is_finite() && (0.0..=1.0).contains(&s.opacity)) {
            return Err(format!("Stroke {i}: opacity must be between 0 and 1"));
        }
        for (name, v) in [
            ("hardness", s.hardness),
            ("flow", s.flow),
            ("grain", s.grain),
        ] {
            if !(v.is_finite() && (0.0..=1.0).contains(&v)) {
                return Err(format!("Stroke {i}: {name} must be between 0 and 1"));
            }
        }
        if s.points.is_empty() {
            return Err(format!("Stroke {i}: at least one point is required"));
        }
        let mut len = 0.0f64;
        for (j, p) in s.points.iter().enumerate() {
            if !(p.x.is_finite()
                && p.y.is_finite()
                && (-w..=2.0 * w).contains(&p.x)
                && (-h..=2.0 * h).contains(&p.y))
            {
                return Err(format!(
                    "Stroke {i}, point {j}: too far outside the {doc_w}x{doc_h} canvas"
                ));
            }
            if !(p.pressure.is_finite() && (0.0..=1.0).contains(&p.pressure)) {
                return Err(format!(
                    "Stroke {i}, point {j}: pressure must be between 0 and 1"
                ));
            }
            if j > 0 {
                let q = s.points[j - 1];
                len += (p.x - q.x).hypot(p.y - q.y);
            }
        }
        // One dab every `spacing × size` px at worst (full pressure), each covering size².
        let d = f64::from(s.size);
        let spacing = s.brush.as_deref().map_or(AGENT_SPACING, preset_spacing);
        let dabs = len / (d * f64::from(spacing)).max(0.5) + 2.0;
        area += dabs * d * d;
    }
    if area > MAX_AGENT_DAB_AREA {
        return Err("The strokes are too long or too large for one call; split them".into());
    }
    Ok(())
}

/// Checks that `layer_id` is a raster layer an agent may paint on right now.
pub fn check_agent_paint_target(doc: &Document, layer_id: &str) -> Result<(), String> {
    let layer = doc
        .layer(layer_id)
        .ok_or_else(|| format!("Layer not found: {layer_id}"))?;
    if layer.meta.layer_type != LayerType::Raster {
        return Err("Only raster layers can be painted".into());
    }
    if layer.meta.is_tone_layer == Some(true) {
        return Err("Tone layers cannot be painted".into());
    }
    if layer_id.starts_with("layer-bg") {
        return Err("The background is reserved for the artist".into());
    }
    let mut node = Some(layer);
    let mut depth = 0;
    while let Some(n) = node {
        if !n.meta.visible {
            return Err("The layer or a folder containing it is hidden".into());
        }
        if n.meta.locked {
            return Err("The layer or a folder containing it is locked".into());
        }
        depth += 1;
        if depth > 256 {
            return Err("The layer tree is malformed".into());
        }
        node = match n.meta.parent_id.as_deref() {
            Some(id) => Some(doc.layer(id).ok_or("The layer's folder is missing")?),
            None => None,
        };
    }
    if doc.selection.as_ref().is_some_and(|s| !s.is_empty()) {
        return Err("A selection is active; clear it before an agent draws".into());
    }
    Ok(())
}

/// A rendered batch, ready for [`commit_agent_strokes`].
pub struct RenderedAgentStrokes {
    layer_id: String,
    guard: PaintGuard,
    /// Final straight-RGBA8 pixels of every touched tile.
    tiles: Vec<(TileCoord, Vec<u8>)>,
    before: HashMap<TileCoord, Option<Arc<TileData>>>,
    before_epochs: HashMap<TileCoord, u64>,
}

impl RenderedAgentStrokes {
    pub fn touched_tiles(&self) -> usize {
        self.tiles.len()
    }
}

fn preset_spacing(brush: &NativeBrushConfig) -> f32 {
    if brush.spacing.is_finite() {
        brush.spacing.clamp(MIN_PRESET_SPACING, 4.0)
    } else {
        AGENT_SPACING
    }
}

fn agent_brush(stroke: &AgentStroke) -> NativeBrushConfig {
    let mut brush = match &stroke.brush {
        Some(preset) => {
            let mut b = (**preset).clone();
            b.spacing = preset_spacing(&b);
            b.opacity = (b.opacity.clamp(0.0, 1.0) * stroke.opacity).clamp(0.0, 1.0);
            b
        }
        None => NativeBrushConfig {
            opacity: stroke.opacity,
            hardness: stroke.hardness,
            flow: stroke.flow,
            spacing: AGENT_SPACING,
            use_pressure: true,
            min_size_factor: AGENT_MIN_SIZE_FACTOR,
            pressure_curve_gamma: 1.0,
            pressure_curve: None,
            grain: stroke.grain,
            surface_texture_id: (stroke.grain > 0.0).then(|| "sketch-tooth".to_string()),
            paper_texture_mode: CspPaperTextureMode::Height,
            paper_texture_scale: 0.82,
            paper_texture_contrast: 26.0,
            emphasize_density: true,
            ..NativeBrushConfig::default()
        },
    };
    brush.fg_color = stroke.color.map(|c| f32::from(c) / 255.0);
    brush.size = stroke.size;
    brush.is_eraser = stroke.eraser;
    brush.is_transparent_ink = false;
    brush.is_bg_eraser = false;
    // The agent's points are final: no stabilizing, smoothing or flick past the last one.
    brush.smoothing = false;
    brush.stabilization = 0.0;
    brush.enable_flick_taper = false;
    simplify_agent_brush_for_cpu(&mut brush);
    brush
}

fn stroke_points(stroke: &AgentStroke, brush: &NativeBrushConfig) -> Vec<StrokePoint> {
    let lut = brush
        .effective_pressure_curve()
        .map(CompiledCurveLut::compile);
    stroke
        .points
        .iter()
        .enumerate()
        .map(|(i, p)| {
            let pressure = apply_pen_pressure_input_calibration(
                p.pressure,
                brush.pressure_input_min,
                brush.pressure_input_max,
                brush.pressure_curve_gamma,
            );
            StrokePoint {
                x: p.x,
                y: p.y,
                pressure,
                width: calculate_stroke_width(
                    pressure,
                    brush.size,
                    brush.use_pressure,
                    brush.min_size_factor,
                    1.0,
                    lut.as_ref(),
                ),
                tilt_x: 0.0,
                tilt_y: 0.0,
                twist: 0.0,
                velocity: 0.0,
                timestamp_ms: i as f64 * 8.0,
                is_corner: false,
            }
        })
        .collect()
}

/// The ink pen's points: the width is the pressure's share of the size, and sharp turns stay sharp.
fn ink_points(stroke: &AgentStroke) -> Vec<StrokePoint> {
    // The same 70 degrees as the interface's `strokeShape.ts`.
    let sharp = 70.0f64.to_radians().cos();
    let p = &stroke.points;
    (0..p.len())
        .map(|i| {
            let is_corner = i > 0 && i + 1 < p.len() && {
                let (ax, ay) = (p[i].x - p[i - 1].x, p[i].y - p[i - 1].y);
                let (bx, by) = (p[i + 1].x - p[i].x, p[i + 1].y - p[i].y);
                let (la, lb) = (ax.hypot(ay), bx.hypot(by));
                la > 1e-3 && lb > 1e-3 && (ax * bx + ay * by) / (la * lb) < sharp
            };
            StrokePoint {
                x: p[i].x,
                y: p[i].y,
                pressure: p[i].pressure,
                width: stroke.size * p[i].pressure.max(AGENT_MIN_SIZE_FACTOR),
                tilt_x: 0.0,
                tilt_y: 0.0,
                twist: 0.0,
                velocity: 0.0,
                timestamp_ms: i as f64 * 8.0,
                is_corner,
            }
        })
        .collect()
}

/// Renders `strokes` (in order) onto `layer_id` without changing `doc`. `tips` holds the tip
/// images brush presets refer to.
pub fn render_agent_strokes(
    doc: &Document,
    layer_id: &str,
    strokes: &[AgentStroke],
    tips: &mut CpuTipStore,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<RenderedAgentStrokes, String> {
    let (doc_w, doc_h) = (doc.dimensions.width, doc.dimensions.height);
    validate_agent_strokes(strokes, doc_w, doc_h)?;
    let guard = PaintGuard::capture(doc, [layer_id])?;
    let layer = doc.layer(layer_id).ok_or("Layer not found")?;
    let mono = layer.grid.format == TileFormat::Monochrome1Bit;
    let alpha_locked = layer.meta.alpha_locked.unwrap_or(false);

    // Emit every dab first, so an oversized batch is refused before any rasterizing.
    let mut jobs = Vec::with_capacity(strokes.len());
    let mut dab_total = 0usize;
    let mut dab_area = 0.0f64;
    let (mut mixing_dabs, mut mixing_area) = (0usize, 0.0f64);
    for (i, s) in strokes.iter().enumerate() {
        let brush = agent_brush(s);
        if s.ink && s.brush.is_none() {
            let pts = ink_points(s);
            let coverage = ink_coverage(&pts[0], &polyline_to_bezier_segments(&pts, 0.0), mono, doc_w, doc_h);
            jobs.push((brush, Vec::new(), Default::default(), Some(coverage)));
            continue;
        }
        let pts = stroke_points(s, &brush);
        let (count, aspect) = tips.metrics(&brush);
        let mut emitter =
            StrokeDabEmitter::new(brush.clone(), 0xA6E7_0000 ^ i as u64, count, aspect);
        let mut dabs = Vec::new();
        // Presets may taper towards the end, which needs the length of the whole stroke.
        let length = s.brush.is_some().then(|| {
            pts.windows(2)
                .map(|w| (w[1].x - w[0].x).hypot(w[1].y - w[0].y))
                .sum::<f64>()
        });
        emitter.emit_initial_point(&pts[0], length, 0.0, &mut dabs);
        for seg in &polyline_to_bezier_segments(&pts, 0.0) {
            emitter.emit_segment(seg, length, 0.0, &mut dabs);
            if dab_total + dabs.len() > MAX_AGENT_DABS {
                return Err("The strokes need too many brush dabs for one call; split them".into());
            }
        }
        emitter.flush_pending_initial_point(length, 0.0, &mut dabs);
        dab_total += dabs.len();
        // Presets can spray or stretch dabs beyond the estimate made from the points.
        let area = dabs
            .iter()
            .map(|d| 4.0 * f64::from(d.pos_size[2].abs()) * f64::from(d.pos_size[3].abs()))
            .sum::<f64>();
        dab_area += area;
        if brush.is_color_mixing_stamp_brush() && !mono {
            mixing_dabs += dabs.len();
            mixing_area += area;
            if mixing_dabs > MAX_AGENT_MIXING_DABS || mixing_area > MAX_AGENT_MIXING_AREA {
                return Err("Wet paint mixes slowly, and this is too much for one call; split the strokes over several calls".into());
            }
        }
        if !dab_area.is_finite() || dab_area > MAX_AGENT_DAB_AREA * 2.0 {
            return Err("The strokes are too long or too large for one call; split them".into());
        }
        if dab_total > MAX_AGENT_DABS {
            return Err("The strokes need too many brush dabs for one call; split them".into());
        }
        let telemetry = emitter.take_telemetry();
        jobs.push((brush, dabs, telemetry, None));
    }

    let mut before: HashMap<TileCoord, Option<Arc<TileData>>> = HashMap::new();
    let mut before_epochs: HashMap<TileCoord, u64> = HashMap::new();
    // Pixels after the strokes so far; the next stroke paints over them.
    let mut working: HashMap<TileCoord, Arc<TileData>> = HashMap::new();
    // Lazily cached lower-layer ground composite tiles for `mix_ground_color` brushes.
    let mut ground_cache: HashMap<TileCoord, Option<Vec<u8>>> = HashMap::new();
    let ground = jobs
        .iter()
        .any(|(b, ..)| b.is_color_mixing_stamp_brush() && b.mix_ground_color)
        .then(|| Ground {
            doc,
            roots: build_layer_tree(&doc.layers),
            active_id: layer_id,
            shown: drawings_shown_with(doc.animation_timeline.as_ref(), layer_id),
            scratch,
        });

    for (brush, dabs, telemetry, ink) in &jobs {
        let set = tips.resolve(brush);
        if brush.is_color_mixing_stamp_brush() && !mono {
            let tiles_out = CpuColorMixStroke::render(
                brush,
                set,
                dabs,
                telemetry,
                alpha_locked,
                doc_w,
                doc_h,
                |c| {
                    let original = before
                        .entry(c)
                        .or_insert_with(|| layer.grid.tiles.get(&c).cloned())
                        .clone();
                    before_epochs
                        .entry(c)
                        .or_insert_with(|| layer.grid.remote_epochs.get(&c).copied().unwrap_or(0));
                    let base = working.get(&c).cloned().or(original);
                    match base {
                        None => Ok(None),
                        Some(t) => t
                            .to_rgba8(scratch, false)
                            .map_err(|e| format!("Could not read the layer; nothing was drawn. {e}"))
                            .and_then(|v| {
                                if v.len() == BYTES_32BIT {
                                    Ok(Some(v))
                                } else {
                                    Err("Could not read the layer; nothing was drawn. Tile size mismatch".into())
                                }
                            }),
                    }
                },
                |c| {
                    if let Some(cached) = ground_cache.get(&c) {
                        return Ok(cached.clone());
                    }
                    let g = match &ground {
                        Some(ground) => ground.tile(c)?,
                        None => None,
                    };
                    ground_cache.insert(c, g.clone());
                    Ok(g)
                },
            )?;
            for (c, px) in tiles_out {
                working.insert(
                    c,
                    Arc::new(TileData::from_raw_auto_compact(
                        TileFormat::Color32Bit,
                        TileKind::Raster,
                        px,
                    )),
                );
            }
            continue;
        }

        let mut stroke = CpuStroke::new(
            brush,
            set,
            CpuStrokeTarget::Raster,
            mono,
            alpha_locked,
            None,
            255,
            doc_w,
            doc_h,
        )
        .with_paper_grain(brush)
        .with_wet_edge(brush);
        let touched = match ink {
            Some(coverage) => coverage
                .iter()
                .map(|(&c, mask)| {
                    stroke.set_coverage(c, mask, brush.fg_color);
                    c
                })
                .collect(),
            None => stroke.stamp(dabs),
        };
        for c in touched {
            let original = before
                .entry(c)
                .or_insert_with(|| layer.grid.tiles.get(&c).cloned())
                .clone();
            before_epochs
                .entry(c)
                .or_insert_with(|| layer.grid.remote_epochs.get(&c).copied().unwrap_or(0));
            let base = working.get(&c).cloned().or(original);
            // An unreadable tile must stop the batch: painting it as empty would erase it on
            // commit. Nothing has been written yet, so returning leaves the document as it was.
            stroke
                .try_set_base_tile(c, base.as_ref(), scratch)
                .map_err(|e| format!("Could not read the layer; nothing was drawn. {e}"))?;
        }
        for (c, px) in stroke.commit_all_tiles() {
            working.insert(
                c,
                Arc::new(TileData::from_raw_auto_compact(
                    TileFormat::Color32Bit,
                    TileKind::Raster,
                    px,
                )),
            );
        }
    }

    let mut tiles = Vec::with_capacity(working.len());
    for (c, t) in working {
        let px = t
            .to_rgba8(None, false)
            .map_err(|e| format!("Could not read painted tile: {e}"))?;
        tiles.push((c, px));
    }
    tiles.sort_by_key(|(c, _)| (c.ty, c.tx));
    Ok(RenderedAgentStrokes {
        layer_id: layer_id.to_string(),
        guard,
        tiles,
        before,
        before_epochs,
    })
}

/// Writes a rendered batch into its layer as one undo step. Returns the history entry ID, or
/// `None` when no pixel changed. Refuses, changing nothing, if the layer was edited or became
/// unpaintable after rendering.
///
/// The entry belongs to the local artist's history (so their Undo reverts it); its stroke ID
/// starts with `agent-` to record who drew it.
pub fn commit_agent_strokes(
    doc: &mut Document,
    rendered: RenderedAgentStrokes,
    label: &str,
) -> Result<Option<String>, String> {
    rendered.guard.validate(doc)?;
    let layer_id = rendered.layer_id;
    let layer = doc.layer_mut(&layer_id).ok_or("Layer not found")?;
    let committed: Vec<(TileCoord, Vec<u8>, u64)> = rendered
        .tiles
        .into_iter()
        .map(|(c, px)| (c, px, allocate_tile_version()))
        .collect();
    let mono_thresh = layer.meta.mono_threshold.unwrap_or(128);
    let (deltas, _cleared) = layer.grid.apply_gpu_committed_tiles_with_epochs(
        &layer_id,
        committed,
        &rendered.before,
        Some(&rendered.before_epochs),
        mono_thresh,
    );
    // Tiles whose pixels are unchanged still got a new version; that only costs a re-upload.
    let changed: Vec<_> = deltas
        .into_iter()
        .filter(|d| !same_tile(d.before.as_deref(), d.after.as_deref()))
        .collect();
    if changed.is_empty() {
        return Ok(None);
    }
    let stroke_id = format!("agent-{}", allocate_tile_version());
    Ok(doc.record_stroke_deltas(
        &layer_id,
        "brush",
        label,
        changed,
        Some("local".into()),
        Some(stroke_id),
    ))
}

fn same_tile(a: Option<&TileData>, b: Option<&TileData>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(a), Some(b)) => match (a.to_rgba8(None, false), b.to_rgba8(None, false)) {
            (Ok(x), Ok(y)) => x == y,
            _ => false,
        },
        _ => false,
    }
}

/// Legacy active-layer convenience API. Explicit MCP targets use render/commit directly.
pub fn paint_agent_strokes(
    doc: &mut Document,
    layer_id: &str,
    strokes: &[AgentStroke],
    label: &str,
) -> Result<Option<String>, String> {
    if doc.active_layer_id.as_deref() != Some(layer_id) {
        return Err("The layer is not the active layer".into());
    }
    let rendered = render_agent_strokes(doc, layer_id, strokes, &mut CpuTipStore::new(), None)?;
    commit_agent_strokes(doc, rendered, label)
}

fn subtree_contains_layer(node: &LayerTreeNode, layers: &[LayerNode], target_id: &str) -> bool {
    if layers
        .get(node.layer_index)
        .is_some_and(|l| l.meta.id == target_id)
    {
        return true;
    }
    node.children
        .iter()
        .any(|c| subtree_contains_layer(c, layers, target_id))
}

fn apply_mask_to_rgba8(rgba: &mut [u8], mask: &[u8]) {
    for (px, &m) in rgba.chunks_exact_mut(4).zip(mask.iter()) {
        px[3] = ((u16::from(px[3]) * u16::from(m) + 127) / 255) as u8;
    }
}

fn read_masked_layer_tile(
    layer: &LayerNode,
    coord: TileCoord,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<Option<Vec<u8>>, String> {
    if !layer.meta.layer_type.has_tiles() {
        return Ok(None);
    }
    let Some(mut rgba) = read_layer_tile_rgba8(layer, coord, scratch)? else {
        return Ok(None);
    };
    if let Some(tint) = extract_layer_tint(layer) {
        apply_layer_color_tint_tile(&mut rgba, tint);
    }
    if let Some(mask) = read_layer_mask_tile_8bit(layer, coord, scratch)? {
        apply_mask_to_rgba8(&mut rgba, &mask);
    }
    Ok(Some(rgba))
}

/// The picture under the layer being painted, for brushes that also mix with lower layers.
struct Ground<'a> {
    doc: &'a Document,
    roots: Vec<LayerTreeNode>,
    active_id: &'a str,
    /// Which animation drawings are on screen with that layer; the others must not lend colour.
    shown: HashMap<String, bool>,
    scratch: Option<&'a dyn ScratchBackend>,
}

impl Ground<'_> {
    /// Composites `nodes_top_to_bottom` up to the painted layer. True once that layer was reached.
    fn siblings(
        &self,
        nodes_top_to_bottom: &[LayerTreeNode],
        coord: TileCoord,
        inherited_opacity: f32,
        dst: &mut Vec<u8>,
        written: &mut bool,
    ) -> Result<bool, String> {
        let Self { doc, active_id, scratch, .. } = *self;
        let hidden = |l: &LayerNode| !is_node_visible(l, &self.shown) || l.meta.opacity <= 0.001;
        let siblings_b2t: Vec<LayerTreeNode> = nodes_top_to_bottom.iter().rev().cloned().collect();
        let groups = group_tree_nodes_for_compositing(siblings_b2t, &doc.layers);

        for group in &groups {
            let Some(base_layer) = doc.layers.get(group.base_node.layer_index) else {
                continue;
            };
            if base_layer.meta.id == active_id {
                return Ok(true);
            }
            let base_has_active = subtree_contains_layer(&group.base_node, &doc.layers, active_id);
            let clipped_has_active = group
                .clipped_nodes
                .iter()
                .any(|cn| subtree_contains_layer(cn, &doc.layers, active_id));

            if hidden(base_layer) {
                if base_has_active || clipped_has_active {
                    return Ok(true);
                }
                continue;
            }

            if base_layer.meta.layer_type.is_folder_like() && base_has_active {
                self.siblings(
                    &group.base_node.children,
                    coord,
                    inherited_opacity * base_layer.meta.opacity,
                    dst,
                    written,
                )?;
                return Ok(true);
            }

            let eff_op = (base_layer.meta.opacity * inherited_opacity).clamp(0.0, 1.0);
            let blend = if base_layer.meta.blend_mode == BlendMode::PassThrough {
                BlendMode::Normal
            } else {
                base_layer.meta.blend_mode
            };

            if group.clipped_nodes.is_empty() {
                if base_layer.meta.layer_type == LayerType::Folder
                    && folder_is_true_pass_through(base_layer)
                {
                    if self.siblings(
                        &group.base_node.children,
                        coord,
                        eff_op,
                        dst,
                        written,
                    )? {
                        return Ok(true);
                    }
                } else if base_layer.meta.layer_type.is_folder_like() {
                    let mut gbuf = vec![0u8; BYTES_32BIT];
                    let mut gwritten = false;
                    self.siblings(
                        &group.base_node.children,
                        coord,
                        1.0,
                        &mut gbuf,
                        &mut gwritten,
                    )?;
                    if gwritten {
                        if let Some(mask) = read_layer_mask_tile_8bit(base_layer, coord, scratch)? {
                            apply_mask_to_rgba8(&mut gbuf, &mask);
                        }
                        blend_rgba8_over(dst, &gbuf, eff_op, blend);
                        *written = true;
                    }
                } else if let Some(tile_px) = read_masked_layer_tile(base_layer, coord, scratch)? {
                    blend_rgba8_over(dst, &tile_px, eff_op, blend);
                    *written = true;
                }
            } else {
                // Base + clipped layers composited atop base, stopping if active_id is one of the clipped layers.
                let mut gbuf = vec![0u8; BYTES_32BIT];
                let mut gwritten = false;
                if base_layer.meta.layer_type.is_folder_like() {
                    self.siblings(
                        &group.base_node.children,
                        coord,
                        1.0,
                        &mut gbuf,
                        &mut gwritten,
                    )?;
                    if gwritten {
                        if let Some(mask) = read_layer_mask_tile_8bit(base_layer, coord, scratch)? {
                            apply_mask_to_rgba8(&mut gbuf, &mask);
                        }
                    }
                } else if let Some(tile_px) = read_masked_layer_tile(base_layer, coord, scratch)? {
                    gbuf = tile_px;
                    gwritten = true;
                }

                let mut hit_active = false;
                for cn in &group.clipped_nodes {
                    let Some(cl) = doc.layers.get(cn.layer_index) else {
                        continue;
                    };
                    if cl.meta.id == active_id {
                        hit_active = true;
                        break;
                    }
                    if hidden(cl) {
                        if subtree_contains_layer(cn, &doc.layers, active_id) {
                            hit_active = true;
                            break;
                        }
                        continue;
                    }
                    if gwritten {
                        let cblend = if cl.meta.blend_mode == BlendMode::PassThrough {
                            BlendMode::Normal
                        } else {
                            cl.meta.blend_mode
                        };
                        if let Some(cpx) = read_masked_layer_tile(cl, coord, scratch)? {
                            blend_rgba8_atop(&mut gbuf, &cpx, cl.meta.opacity.clamp(0.0, 1.0), cblend);
                        }
                    }
                }
                if gwritten {
                    blend_rgba8_over(dst, &gbuf, eff_op, blend);
                    *written = true;
                }
                if hit_active {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }

    /// One tile of it, like `GroundCollectCtx` builds on the graphics card.
    fn tile(&self, coord: TileCoord) -> Result<Option<Vec<u8>>, String> {
        let mut dst = vec![0u8; BYTES_32BIT];
        let mut written = false;
        self.siblings(&self.roots, coord, 1.0, &mut dst, &mut written)?;
        Ok(written.then_some(dst))
    }
}
