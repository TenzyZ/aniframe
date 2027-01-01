//! The screen-only pixel filter and solid backing. Neither may change what a flatten gives.

use crate::brush::{CspBrushCombineMode, GpuBrushDab, NativeBrushConfig};
use crate::compositor::{CompositorDisplayConfig, DocBounds, FlattenOptions, PixelFilter};
use crate::cpu::viewport::{CpuViewParams, CpuViewportRenderer, SampleQuality};
use crate::document::{CanvasColorMode, CanvasDimensions, Document, LayerNode, LayerNodeMeta};
use crate::gpu::GpuRenderer;
use crate::tiles::{RectI32, SparseLayerGrid, TileFormat};
use crate::types::{CameraState, CursorConfig, SurfaceTarget, ViewportRect};
use std::collections::{BTreeSet, HashMap};

const DOC: u32 = 64;
const VIEW: u32 = 256;
const GREEN: [u8; 4] = [0, 255, 0, 255];

fn blank(id: &str, paper: &str) -> Document {
    let size = CanvasDimensions { width: DOC, height: DOC, dpi: 72 };
    Document::new_blank(id, "Test", size, CanvasColorMode::Color, paper, 60.0, 20)
}

/// Layers from the bottom up; the last one is active.
fn layered(id: &str, names: &[&str]) -> Document {
    let mut doc = blank(id, "#00000000");
    doc.layers.clear();
    for name in names {
        doc.layers.insert(0, LayerNode {
            meta: LayerNodeMeta::new_raster(*name, *name),
            grid: SparseLayerGrid::new(TileFormat::Color32Bit),
        });
    }
    doc.active_layer_id = names.last().map(|n| (*n).to_string());
    doc
}

fn fill(doc: &mut Document, layer: &str, rect: RectI32, rgba: [u8; 4]) {
    let buf = rgba.repeat((rect.width * rect.height) as usize);
    doc.ingest_dirty_rect(layer, rect, &buf, false, false, "test", "fill", None, None, None)
        .expect("fill");
}

fn renderer() -> Option<GpuRenderer> {
    GpuRenderer::new_with_vram(
        SurfaceTarget::Headless { width: VIEW, height: VIEW },
        VIEW,
        VIEW,
        64 * 1024 * 1024,
    )
    .map_err(|e| eprintln!("Skipping DX12 GPU test (no adapter available): {e}"))
    .ok()
}

fn display(filter: PixelFilter) -> CompositorDisplayConfig {
    CompositorDisplayConfig { show_checkerboard: false, pixel_filter: filter, ..Default::default() }
}

const VIEWPORT: ViewportRect = ViewportRect { x_px: 0, y_px: 0, width_px: VIEW, height_px: VIEW, dpr: 1.0 };

fn camera(zoom: f32) -> CameraState {
    CameraState { pan_x: VIEW as f32 / 2.0, pan_y: VIEW as f32 / 2.0, zoom, ..Default::default() }
}

fn frame(r: &mut GpuRenderer, doc: &Document, display: &CompositorDisplayConfig, zoom: f32) -> Vec<u8> {
    r.render_document_frame(doc, None, display, &VIEWPORT, &camera(zoom), &[], false, false, &CursorConfig::default(), None, true);
    r.readback_headless_rgba8().expect("readback").2
}

fn at(rgba: &[u8], x: u32, y: u32) -> [u8; 4] {
    let o = ((y * VIEW + x) * 4) as usize;
    [rgba[o], rgba[o + 1], rgba[o + 2], rgba[o + 3]]
}

/// The distinct red levels around the middle of screen row `y`, where the hard edge is.
fn levels(rgba: &[u8], y: u32) -> BTreeSet<u8> {
    (VIEW / 2 - 12..VIEW / 2 + 12).map(|x| at(rgba, x, y)[0]).collect()
}

/// A hard black edge at x = 32 over white: its top half on a layer below the active one (the
/// cached slice), its bottom half on the active layer.
fn edge_doc(id: &str) -> Document {
    let mut doc = layered(id, &["paper", "under", "ink"]);
    fill(&mut doc, "paper", RectI32::new(0, 0, 64, 64), [255, 255, 255, 255]);
    fill(&mut doc, "under", RectI32::new(0, 0, 32, 32), [0, 0, 0, 255]);
    fill(&mut doc, "ink", RectI32::new(0, 32, 32, 32), [0, 0, 0, 255]);
    doc
}

#[test]
fn sharp_shows_only_the_two_colours_of_a_hard_edge_and_a_switch_refreshes_the_caches() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut r) = renderer() else { return };
    let doc = edge_doc("doc-sharp-edge");
    let two = BTreeSet::from([0u8, 255]);
    // Both halves of a 64 px document are on screen either side of the middle row.
    for zoom in [1.5f32, 2.0] {
        let (top, bottom) = (VIEW / 2 - 20, VIEW / 2 + 20);
        let auto = frame(&mut r, &doc, &display(PixelFilter::Auto), zoom);
        assert!(levels(&auto, top).len() > 2 && levels(&auto, bottom).len() > 2, "auto is smooth at {zoom}");
        let sharp = frame(&mut r, &doc, &display(PixelFilter::Sharp), zoom);
        assert_eq!(levels(&sharp, top), two, "cached slice at {zoom}");
        assert_eq!(levels(&sharp, bottom), two, "active layer at {zoom}");
        let again = frame(&mut r, &doc, &display(PixelFilter::Auto), zoom);
        assert!(again == auto, "auto after sharp is the first frame again at {zoom}");
    }
}

#[test]
fn auto_stays_nearest_at_400_percent_and_smooth_never_is() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut r) = renderer() else { return };
    let doc = edge_doc("doc-400");
    let row = VIEW / 2 + 20;
    let auto = frame(&mut r, &doc, &display(PixelFilter::Auto), 4.0);
    assert_eq!(levels(&auto, row), BTreeSet::from([0u8, 255]));
    let sharp = frame(&mut r, &doc, &display(PixelFilter::Sharp), 4.0);
    assert!(sharp == auto);
    let smooth = frame(&mut r, &doc, &display(PixelFilter::Smooth), 4.0);
    assert!(levels(&smooth, row).len() > 2);
}

#[test]
fn a_sharp_live_stroke_does_not_change_at_pen_up() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut r) = renderer() else { return };
    let mut doc = layered("doc-sharp-stroke", &["paper", "ink"]);
    fill(&mut doc, "paper", RectI32::new(0, 0, 64, 64), [255, 255, 255, 255]);
    let _ = r.sync_document(&mut doc, None);
    let sharp = display(PixelFilter::Sharp);
    frame(&mut r, &doc, &sharp, 2.0);

    let brush = NativeBrushConfig {
        size: 5.0,
        opacity: 1.0,
        anti_alias: 0,
        fg_color: [0.0, 0.0, 0.0],
        brush_combine_mode: CspBrushCombineMode::Normal,
        ..Default::default()
    };
    r.begin_gpu_stroke(DOC, DOC, false, brush, [0.0, 0.0]);
    let dabs: Vec<GpuBrushDab> = (0..40)
        .map(|i| {
            let p = 20.0 + i as f32 * 0.6;
            GpuBrushDab {
                pos_size: [p, 24.0 + i as f32 * 0.4, 2.5, 2.5],
                rot_tip: [1.0, 0.0, 0.0, 1.0],
                color_rgba: [0.0, 0.0, 0.0, 1.0],
                bg_grain: [0.0; 4],
                extra: [1.0, 1.0, 1.0, 0.0],
            }
        })
        .collect();
    let _ = r.stamp_gpu_stroke_dabs(&dabs, &[]);
    let _ = r.render_document_frame_with_brush(
        &doc,
        None,
        &sharp,
        &VIEWPORT,
        &camera(2.0),
        &[],
        false,
        true,
        &[],
        Some(DocBounds { min_x: 0, min_y: 0, max_x: 64, max_y: 64 }),
        &CursorConfig::default(),
        None,
        true,
    );
    let live = r.readback_headless_rgba8().expect("live").2;

    let batch = {
        let layer = doc.layer("ink").expect("ink");
        r.commit_gpu_stroke_to_layer(&doc.id, "ink", &layer.grid, None, false, false).expect("commit")
    };
    let id = doc.id.clone();
    let layer = doc.layer_mut("ink").expect("ink");
    let (_, cleared) = layer.grid.apply_gpu_committed_tiles("ink", batch.tiles, &HashMap::new(), 128);
    r.regenerate_layer_mipmaps(&id, "ink", &mut layer.grid, &cleared, None);
    r.clear_live_stroke();
    let committed = frame(&mut r, &doc, &sharp, 2.0);

    let ink = committed.chunks_exact(4).filter(|p| p[0] == 0).count();
    assert!(ink > 100, "the stroke is there ({ink} dark pixels)");
    let worst = live.iter().zip(&committed).map(|(a, b)| a.abs_diff(*b)).max().unwrap_or(0);
    assert!(worst <= 1, "pen-up changed a channel by {worst}");
}

#[test]
fn green_backing_shows_holes_on_screen_and_never_in_a_flatten() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut r) = renderer() else { return };
    let mut doc = layered("doc-green", &["paint"]);
    // Solid paint with a 1 px hole, and a half-transparent strip beside it.
    fill(&mut doc, "paint", RectI32::new(8, 8, 20, 20), [0, 0, 0, 255]);
    fill(&mut doc, "paint", RectI32::new(18, 18, 1, 1), [0, 0, 0, 0]);
    fill(&mut doc, "paint", RectI32::new(28, 8, 8, 20), [0, 0, 0, 128]);
    let flat = |r: &mut GpuRenderer, doc: &Document| {
        r.render_document_flattened(doc, None, &FlattenOptions::default()).expect("flatten").2
    };
    let before = flat(&mut r, &doc);

    let plain = display(PixelFilter::Sharp);
    let green = CompositorDisplayConfig { backing_color: Some([0.0, 1.0, 0.0, 1.0]), ..plain.clone() };
    // At 400 % the 64 px document fills the 256 px view: screen 4n + 1 is document pixel n.
    let screen = |rgba: &[u8], x: u32, y: u32| at(rgba, x * 4 + 1, y * 4 + 1);
    let on = frame(&mut r, &doc, &green, 4.0);
    assert_eq!(screen(&on, 18, 18), GREEN, "the hole");
    assert_eq!(screen(&on, 2, 2), GREEN, "outside the paint");
    assert_eq!(screen(&on, 12, 12), [0, 0, 0, 255], "solid paint");
    let half = screen(&on, 30, 12);
    assert!(half[0] == 0 && (120..=136).contains(&half[1]), "half paint is a green mix: {half:?}");

    assert!(flat(&mut r, &doc) == before, "a flatten never sees the backing");
    let off = frame(&mut r, &doc, &plain, 4.0);
    assert_eq!(screen(&off, 18, 18), [255, 255, 255, 255]);
}

#[test]
fn cpu_mode_shows_the_backing_in_place_of_paper() {
    let mut doc = blank("doc-cpu-green", "#ffffff");
    let paint = doc.layers[0].meta.id.clone();
    fill(&mut doc, &paint, RectI32::new(0, 0, 32, 64), [0, 0, 0, 255]);
    let params = CpuViewParams {
        camera: camera(4.0),
        width_px: VIEW,
        height_px: VIEW,
        dpr: 1.0,
        show_checkerboard: false,
        matte_rgb: [10, 20, 30],
        quality: SampleQuality::Fast,
    };
    let mut cpu = CpuViewportRenderer::new();
    let pixels = |cpu: &mut CpuViewportRenderer| {
        cpu.render(Some(&doc), None, &params);
        (cpu.canvas[(128 * VIEW + 40) as usize], cpu.canvas[(128 * VIEW + 200) as usize])
    };
    assert_eq!(pixels(&mut cpu), (0xFF00_0000, 0xFFFF_FFFF));
    cpu.set_backing(Some([0, 255, 0]));
    assert_eq!(pixels(&mut cpu), (0xFF00_0000, 0xFF00_FF00));
    cpu.set_backing(None);
    assert_eq!(pixels(&mut cpu), (0xFF00_0000, 0xFFFF_FFFF));
}

#[test]
fn a_config_without_the_new_fields_behaves_as_before() {
    let old: CompositorDisplayConfig = serde_json::from_str("{}").expect("old config");
    assert_eq!((old.pixel_filter, old.backing_color), (PixelFilter::Auto, None));
    let new: CompositorDisplayConfig =
        serde_json::from_str(r#"{"pixelFilter":"sharp","backingColor":[0,1,0,1]}"#).expect("new config");
    assert_eq!((new.pixel_filter, new.backing_color), (PixelFilter::Sharp, Some([0.0, 1.0, 0.0, 1.0])));
}
