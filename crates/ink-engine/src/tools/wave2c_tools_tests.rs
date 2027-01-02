//! Wave 2C Comprehensive Native Tools Verification Suite (`wave2c_tools_tests.rs`).
//!
//! Deterministically verifies every mathematical, visual, and GPU upgrade across all 5 native tool
//! engines: Liquify, Retouch (Smudge/Blur/Clone/Heal), Flood/Smart Fill & Eyedropper,
//! Transform live premultiplied preview, and Vector splines / Shape dashed perimeter continuity.

use crate::compositor::CompositorDisplayConfig;
use crate::GpuTilePool;
use crate::document::{
    CanvasColorMode, CanvasDimensions, Document, ExpressionColor, LayerNodeMeta, LayerType,
};
use crate::gpu::GpuRenderer;
use crate::tiles::{RectI32, TileCoord, TileData, TileFormat, TileKind, TILE_SIZE};
use crate::tools::shape::rounded_rect_perimeter_arc;
use crate::tools::vector::tessellate_vector_stroke;
use crate::tools::{
    enclose_and_fill_document, flood_fill_document, paint_unfilled_document,
    pick_color_document_for_layer_with_radius, rasterize_bezier_path, rasterize_vector_layer,
    render_shape_rgba8, AffineState, BezierAnchor, BezierPathParams, CloneSampleMode,
    EncloseFillParams, EncloseTarget, FillReferMode, FloodFillParams, GpuLiquifyEngine,
    LiquifyMode, LiquifySettings, LiquifyStepParams, PaintUnfilledParams, RetouchKind,
    RetouchSession, RetouchSettings, RetouchStepParams, ShapeKind, ShapeMode, ShapeParams,
    TransformMode, TransformUpdatePayload, VectorStrokePath, VectorStrokePoint,
};
use crate::types::{CameraState, CursorConfig, SurfaceTarget, ViewportRect};
use std::f32::consts::PI;
use std::sync::Arc;
use std::time::Instant;

fn make_doc(id: &str, w: u32, h: u32, bg: &str) -> Document {
    Document::new_blank(
        id,
        id,
        CanvasDimensions {
            width: w,
            height: h,
            dpi: 300,
        },
        CanvasColorMode::Color,
        bg,
        60.0,
        50,
    )
}

fn fill_layer_rect(
    doc: &mut Document,
    layer_id: &str,
    x: i32,
    y: i32,
    w: u32,
    h: u32,
    rgba: [u8; 4],
) {
    let mut pixels = vec![0u8; (w as usize) * (h as usize) * 4];
    for px in pixels.as_chunks_mut::<4>().0 {
        px.copy_from_slice(&rgba);
    }
    if let Some(layer) = doc.layer_mut(layer_id) {
        let _ = layer
            .grid
            .write_rgba8_rect(&pixels, RectI32::new(x, y, w, h), 128, None);
    }
}

fn set_mask_tile_0_0(doc: &mut Document, layer_id: &str, fill_fn: impl Fn(usize, usize) -> u8) {
    let mut mask8 = vec![255u8; TILE_SIZE * TILE_SIZE];
    for y in 0..TILE_SIZE {
        for x in 0..TILE_SIZE {
            mask8[y * TILE_SIZE + x] = fill_fn(x, y);
        }
    }
    if let Some(layer) = doc.layer_mut(layer_id) {
        layer.meta.has_mask = true;
        layer.meta.mask_enabled = Some(true);
        layer.grid.has_mask = true;
        let td = TileData::from_raw_auto_compact(TileFormat::Grayscale8Bit, TileKind::Mask, mask8);
        layer.grid.mask_tiles.insert(TileCoord::new(0, 0), Arc::new(td));
        layer.grid.bump_mask_version();
    }
}

fn read_pixel(doc: &Document, layer_id: &str, x: i32, y: i32) -> [u8; 4] {
    let Some(layer) = doc.layer(layer_id) else {
        return [0, 0, 0, 0];
    };
    let buf = layer
        .grid
        .read_rgba8_rect(RectI32::new(x, y, 1, 1), false, None)
        .unwrap_or_else(|_| vec![0, 0, 0, 0]);
    [buf[0], buf[1], buf[2], buf[3]]
}

fn make_headless_renderer(w: u32, h: u32, doc_w: u32, doc_h: u32) -> Option<GpuRenderer> {
    match GpuRenderer::new(
        SurfaceTarget::Headless {
            width: w,
            height: h,
        },
        doc_w,
        doc_h,
    ) {
        Ok(r) => Some(r),
        Err(err) => {
            eprintln!("Skipping Wave 2C headless DX12 test (no adapter): {err}");
            None
        }
    }
}

fn make_headless_wgpu_device() -> Option<(wgpu::Device, wgpu::Queue)> {
    // Reuse the process-wide DX12 test device so creating a second `wgpu::Instance::default()`
    // never calls `ID3D12Debug::EnableDebugLayer()` mid-process (which triggers DXGI_ERROR_DEVICE_REMOVED
    // on all pre-existing ID3D12Device instances in the process!).
    GpuRenderer::shared_test_device_and_queue()
}

// ============================================================================
// 1. LIQUIFY TESTS (PushLeft/PushRight, Lagrangian Advection, Rate Independence, O(1) Grid + Bayer)
// ============================================================================

#[test]
fn test_wave2c_liquify_push_left_and_push_right_exact_y_down_direction() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut renderer) = make_headless_renderer(256, 256, 256, 256) else {
        return;
    };

    // 1. PushLeft while dragging RIGHT (+X) must shift pixels UP (-Y, left of motion in Y-down screen space)
    let mut doc_left = make_doc("liq-push-left", 256, 256, "transparent");
    let lid_left = doc_left.active_layer_id.clone().unwrap();
    fill_layer_rect(&mut doc_left, &lid_left, 40, 120, 176, 16, [255, 20, 20, 255]);

    renderer.liquify_begin(&doc_left, false, None).unwrap();
    renderer
        .liquify_step(
            &doc_left,
            None,
            LiquifyStepParams {
                from_x: 90.0,
                from_y: 128.0,
                to_x: 150.0,
                to_y: 128.0,
                pressure: 1.0,
                settings: LiquifySettings {
                    mode: LiquifyMode::PushLeft,
                    size: 96.0,
                    strength: 0.9,
                    hardness: 0.6,
                    use_pressure: false,
                    multi_layer: false,
                },
            },
        )
        .unwrap();
    renderer.liquify_commit(&mut doc_left, None).unwrap();

    let mut red_above = 0u32;
    let mut red_below = 0u32;
    for y in 95..118 {
        if read_pixel(&doc_left, &lid_left, 130, y)[0] > 120 {
            red_above += 1;
        }
    }
    for y in 139..162 {
        if read_pixel(&doc_left, &lid_left, 130, y)[0] > 120 {
            red_below += 1;
        }
    }
    assert!(
        red_above >= 5 && red_below == 0,
        "PushLeft dragging right must shift pixels UP (-Y): above={red_above}, below={red_below}"
    );

    // 2. PushRight while dragging RIGHT (+X) must shift pixels DOWN (+Y, right of motion in Y-down screen space)
    let mut doc_right = make_doc("liq-push-right", 256, 256, "transparent");
    let lid_right = doc_right.active_layer_id.clone().unwrap();
    fill_layer_rect(&mut doc_right, &lid_right, 40, 120, 176, 16, [20, 80, 255, 255]);

    renderer.liquify_begin(&doc_right, false, None).unwrap();
    renderer
        .liquify_step(
            &doc_right,
            None,
            LiquifyStepParams {
                from_x: 90.0,
                from_y: 128.0,
                to_x: 150.0,
                to_y: 128.0,
                pressure: 1.0,
                settings: LiquifySettings {
                    mode: LiquifyMode::PushRight,
                    size: 96.0,
                    strength: 0.9,
                    hardness: 0.6,
                    use_pressure: false,
                    multi_layer: false,
                },
            },
        )
        .unwrap();
    renderer.liquify_commit(&mut doc_right, None).unwrap();

    let mut blue_above = 0u32;
    let mut blue_below = 0u32;
    for y in 95..118 {
        if read_pixel(&doc_right, &lid_right, 130, y)[2] > 120 {
            blue_above += 1;
        }
    }
    for y in 139..162 {
        if read_pixel(&doc_right, &lid_right, 130, y)[2] > 120 {
            blue_below += 1;
        }
    }
    assert!(
        blue_below >= 5 && blue_above == 0,
        "PushRight dragging right must shift pixels DOWN (+Y): above={blue_above}, below={blue_below}"
    );
}

#[test]
fn test_wave2c_liquify_lagrangian_advection_preserves_prior_warp() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut renderer) = make_headless_renderer(256, 256, 256, 256) else {
        return;
    };

    // Vertical stripe at x=[60..84], y=[50..200]. Three consecutive overlapping Push drags carry
    // the stripe cleanly from x=72 -> 102 -> 132 -> 162 via Lagrangian advection!
    let mut doc = make_doc("liq-lagrangian", 256, 256, "transparent");
    let lid = doc.active_layer_id.clone().unwrap();
    fill_layer_rect(&mut doc, &lid, 60, 50, 24, 150, [250, 40, 20, 255]);

    renderer.liquify_begin(&doc, false, None).unwrap();
    let settings = LiquifySettings {
        mode: LiquifyMode::Push,
        size: 88.0,
        strength: 0.95,
        hardness: 0.75,
        use_pressure: false,
        multi_layer: false,
    };
    for &(x0, x1) in &[(72.0, 102.0), (102.0, 132.0), (132.0, 162.0)] {
        renderer
            .liquify_step(
                &doc,
                None,
                LiquifyStepParams {
                    from_x: x0,
                    from_y: 125.0,
                    to_x: x1,
                    to_y: 125.0,
                    pressure: 1.0,
                    settings,
                },
            )
            .unwrap();
    }
    renderer.liquify_commit(&mut doc, None).unwrap();

    // Under Eulerian `cur + step`, the second and third pushes miss the original stripe location
    // and pull empty pixels instead; under Lagrangian advection, the red stripe arrives at x~155+!
    let mut max_red_far_right = 0u8;
    for x in 145..175 {
        max_red_far_right = max_red_far_right.max(read_pixel(&doc, &lid, x, 125)[0]);
    }
    assert!(
        max_red_far_right > 180,
        "Lagrangian advection must transport stripe across sequential pushes to x=[145..175], max R={max_red_far_right}"
    );
}

#[test]
fn test_wave2c_liquify_rate_independent_expand_and_twirl() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some((device, queue)) = make_headless_wgpu_device() else {
        return;
    };

    for mode in [LiquifyMode::Expand, LiquifyMode::TwirlCw] {
        // Build identical crisp cross pattern on two docs
        let make_pattern_doc = || {
            let mut doc = make_doc("liq-rate", 256, 256, "transparent");
            let lid = doc.active_layer_id.clone().unwrap();
            fill_layer_rect(&mut doc, &lid, 120, 60, 16, 136, [240, 60, 30, 255]);
            fill_layer_rect(&mut doc, &lid, 60, 120, 136, 16, [30, 120, 240, 255]);
            (doc, lid)
        };

        // 1 × 60Hz event (16.6667 ms)
        let (mut doc_60, lid_60) = make_pattern_doc();
        let mut pool_60 = GpuTilePool::new(&device, 64 * 1024 * 1024);
        let mut eng_60 = GpuLiquifyEngine::new(&device);
        eng_60.begin_session(&device, &doc_60, false, None).unwrap();
        let params = LiquifyStepParams {
            from_x: 128.0,
            from_y: 128.0,
            to_x: 128.0,
            to_y: 128.0,
            pressure: 1.0,
            settings: LiquifySettings {
                mode,
                size: 112.0,
                strength: 0.7,
                hardness: 0.5,
                use_pressure: false,
                multi_layer: false,
            },
        };
        eng_60
            .apply_step_with_dt(
                &device,
                &queue,
                &mut pool_60,
                &doc_60,
                None,
                None,
                params,
                Some(16.6667),
            )
            .unwrap();
        eng_60
            .commit_session(&device, &queue, &mut pool_60, &mut doc_60, None)
            .unwrap();

        // 4 × 240Hz events (4.1667 ms each -> identical total duration 16.6667 ms)
        let (mut doc_240, lid_240) = make_pattern_doc();
        let mut pool_240 = GpuTilePool::new(&device, 64 * 1024 * 1024);
        let mut eng_240 = GpuLiquifyEngine::new(&device);
        eng_240.begin_session(&device, &doc_240, false, None).unwrap();
        for _ in 0..4 {
            eng_240
                .apply_step_with_dt(
                    &device,
                    &queue,
                    &mut pool_240,
                    &doc_240,
                    None,
                    None,
                    params,
                    Some(4.1667),
                )
                .unwrap();
        }
        eng_240
            .commit_session(&device, &queue, &mut pool_240, &mut doc_240, None)
            .unwrap();

        let rect = RectI32::new(64, 64, 128, 128);
        let img_60 = doc_60
            .layer(&lid_60)
            .unwrap()
            .grid
            .read_rgba8_rect(rect, false, None)
            .unwrap();
        let img_240 = doc_240
            .layer(&lid_240)
            .unwrap()
            .grid
            .read_rgba8_rect(rect, false, None)
            .unwrap();

        let mut total_abs = 0u64;
        let mut max_abs = 0i32;
        for (&a, &b) in img_60.iter().zip(img_240.iter()) {
            let d = (a as i32 - b as i32).abs();
            total_abs += d as u64;
            max_abs = max_abs.max(d);
        }
        let mean_abs = total_abs as f64 / img_60.len() as f64;
        assert!(
            mean_abs < 1.2 && max_abs <= 12,
            "{mode:?} must be rate-independent (1×60Hz == 4×240Hz): mean_abs={mean_abs:.3}, max_abs={max_abs}"
        );
    }
}

#[test]
fn test_wave2c_liquify_multitile_o1_grid_and_bayer_dither() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut renderer) = make_headless_renderer(256, 256, 640, 640) else {
        return;
    };

    // Paint a bright stripe straddling the 256×256 tile boundaries (x=256 and y=256)
    let mut doc = make_doc("liq-multitile", 640, 640, "transparent");
    let lid = doc.active_layer_id.clone().unwrap();
    fill_layer_rect(&mut doc, &lid, 236, 216, 40, 80, [40, 220, 120, 255]);

    renderer.liquify_begin(&doc, false, None).unwrap();
    renderer
        .liquify_step(
            &doc,
            None,
            LiquifyStepParams {
                from_x: 256.0,
                from_y: 256.0,
                to_x: 292.0,
                to_y: 280.0,
                pressure: 1.0,
                settings: LiquifySettings {
                    mode: LiquifyMode::Push,
                    size: 110.0,
                    strength: 0.9,
                    hardness: 0.6,
                    use_pressure: false,
                    multi_layer: false,
                },
            },
        )
        .unwrap();
    renderer.liquify_commit(&mut doc, None).unwrap();

    // Across the tile boundary (256 -> 290, 256 -> 278), the green stripe must flow seamlessly!
    let px = read_pixel(&doc, &lid, 286, 274);
    assert!(
        px[1] > 170 && px[3] > 200,
        "Multi-tile O(1) dense lookup should warp seamlessly across 256px tile seams, got {px:?}"
    );

    // Verify GPU zero-mean 4×4 Bayer dithering on RGBA8 commit:
    // Paint a solid flat block `[200, 100, 50, 255]` AND a 1-LSB vertical gradient (`100` -> `101` -> `102`)
    // and gently expand inside the gradient so fractional sub-LSB values are committed through `pack_rgba8`.
    let mut grad_doc = make_doc("liq-bayer-gpu", 256, 256, "transparent");
    let glid = grad_doc.active_layer_id.clone().unwrap();
    let mut grad = vec![0u8; 256 * 256 * 4];
    for y in 0..256 {
        for x in 0..256 {
            let o = (y * 256 + x) * 4;
            if y < 64 {
                grad[o..o + 4].copy_from_slice(&[200, 100, 50, 255]);
            } else {
                // Smooth 1-LSB/px horizontal ramp so a sub-pixel horizontal shift (`2.55px`)
                // produces exact fractional `.45` values across every 4×4 Bayer cell!
                let r = x as u8;
                grad[o..o + 4].copy_from_slice(&[r, r, r, 255]);
            }
        }
    }
    grad_doc
        .layer_mut(&glid)
        .unwrap()
        .grid
        .write_rgba8_rect(&grad, RectI32::new(0, 0, 256, 256), 128, None)
        .unwrap();

    renderer.liquify_begin(&grad_doc, false, None).unwrap();
    renderer
        .liquify_step(
            &grad_doc,
            None,
            LiquifyStepParams {
                from_x: 128.0,
                from_y: 160.0,
                to_x: 131.0,
                to_y: 160.0,
                pressure: 1.0,
                settings: LiquifySettings {
                    mode: LiquifyMode::Push,
                    size: 96.0,
                    strength: 1.0,
                    hardness: 0.7,
                    use_pressure: false,
                    multi_layer: false,
                },
            },
        )
        .unwrap();
    renderer.liquify_commit(&mut grad_doc, None).unwrap();

    // 1. Flat untouched swatch `[200, 100, 50, 255]` commits bit-exact (zero noise on exact 8-bit integers!)
    for y in 16..24 {
        for x in 16..24 {
            assert_eq!(
                read_pixel(&grad_doc, &glid, x, y),
                [200, 100, 50, 255],
                "Zero-mean 4×4 Bayer must preserve exact 8-bit integer flats bit-exactly"
            );
        }
    }
    // 2. Inside the sub-pixel-shifted horizontal ramp (where every column has identical source y),
    // vertical differences across consecutive rows prove 2D 4×4 Bayer spatial dithering is active!
    let mut vertical_dither_transitions = 0usize;
    for x in 108..148 {
        for y in 148..172 {
            let r0 = read_pixel(&grad_doc, &glid, x, y)[0];
            let r1 = read_pixel(&grad_doc, &glid, x, y + 1)[0];
            if r0 != r1 && (r0 as i32 - r1 as i32).abs() == 1 {
                vertical_dither_transitions += 1;
            }
        }
    }
    assert!(
        vertical_dither_transitions >= 16,
        "GPU 4×4 Bayer dithering should produce 1-LSB spatial transitions across rows on sub-LSB warped ramp (found {vertical_dither_transitions})"
    );
}

// ============================================================================
// 2. RETOUCH TESTS (Premul Smudge/Blur Zero Black Halo, Spacing Carry, AllVisible Clone)
// ============================================================================

#[test]
fn test_wave2c_retouch_smudge_and_blur_premul_zero_black_halo() {
    for (label, kind, pigment) in [
        ("standard-smudge", RetouchKind::Smudge, false),
        ("km-smudge", RetouchKind::Smudge, true),
        ("blur", RetouchKind::Blur, false),
    ] {
        let mut doc = make_doc("retouch-premul", 160, 120, "transparent");
        let lid = doc.active_layer_id.clone().unwrap();
        // Left half: pure bright red; right half: fully transparent `(0, 0, 0, 0)`
        fill_layer_rect(&mut doc, &lid, 10, 20, 70, 80, [255, 0, 0, 255]);

        let mut sess = RetouchSession::default();
        let settings = RetouchSettings {
            kind,
            size: 36.0,
            hardness: 0.5,
            strength: 0.75,
            use_pressure: false,
            pigment_blending: pigment,
            pigment_strength: 0.85,
            ..Default::default()
        };
        let p0 = RetouchStepParams {
            x: if kind == RetouchKind::Blur { 80.0 } else { 70.0 },
            y: 60.0,
            pressure: 1.0,
            settings: settings.clone(),
            clone_source: None,
        };
        sess.begin(&doc, &p0, None).unwrap();
        sess.apply_step(&mut doc, &p0, None).unwrap();
        let p1 = RetouchStepParams {
            x: if kind == RetouchKind::Blur { 80.0 } else { 110.0 },
            y: 60.0,
            pressure: 1.0,
            settings,
            clone_source: None,
        };
        sess.apply_step(&mut doc, &p1, None).unwrap();
        let res = sess.commit(&mut doc);
        assert!(res.modified, "{label} should modify canvas");

        let mut semi_count = 0usize;
        for y in 42..78 {
            for x in 76..120 {
                let px = read_pixel(&doc, &lid, x, y);
                if px[3] > 8 && px[3] < 248 {
                    semi_count += 1;
                    assert!(
                        px[0] >= 250 && px[1] <= 3 && px[2] <= 3,
                        "{label}: premul blend into transparent must NEVER darken red at ({x},{y}), got {px:?}"
                    );
                }
            }
        }
        assert!(
            semi_count >= 10,
            "{label}: expected semi-transparent gradient pixels across edge, found {semi_count}"
        );
    }
}

#[test]
fn test_wave2c_retouch_spacing_remainder_invariance() {
    let make_scene = || {
        let mut doc = make_doc("retouch-spacing", 160, 100, "transparent");
        let lid = doc.active_layer_id.clone().unwrap();
        fill_layer_rect(&mut doc, &lid, 10, 10, 60, 80, [240, 40, 40, 255]);
        fill_layer_rect(&mut doc, &lid, 70, 10, 80, 80, [40, 60, 240, 255]);
        (doc, lid)
    };

    let settings = RetouchSettings {
        kind: RetouchKind::Smudge,
        size: 32.0,
        hardness: 0.6,
        strength: 0.55,
        use_pressure: false,
        pigment_blending: false,
        ..Default::default()
    };

    // Single drag segment 50 -> 110
    let (mut doc_single, lid_single) = make_scene();
    let mut s1 = RetouchSession::default();
    let p_start = RetouchStepParams {
        x: 50.0,
        y: 50.0,
        pressure: 1.0,
        settings: settings.clone(),
        clone_source: None,
    };
    s1.begin(&doc_single, &p_start, None).unwrap();
    s1.apply_step(&mut doc_single, &p_start, None).unwrap();
    s1.apply_step(
        &mut doc_single,
        &RetouchStepParams {
            x: 110.0,
            y: 50.0,
            pressure: 1.0,
            settings: settings.clone(),
            clone_source: None,
        },
        None,
    )
    .unwrap();
    s1.commit(&mut doc_single);

    // 60 × 1px micro-steps 51, 52, ..., 110 (simulating 240Hz stylus!)
    let (mut doc_micro, lid_micro) = make_scene();
    let mut s2 = RetouchSession::default();
    s2.begin(&doc_micro, &p_start, None).unwrap();
    s2.apply_step(&mut doc_micro, &p_start, None).unwrap();
    for x in 51..=110 {
        s2.apply_step(
            &mut doc_micro,
            &RetouchStepParams {
                x: x as f32,
                y: 50.0,
                pressure: 1.0,
                settings: settings.clone(),
                clone_source: None,
            },
            None,
        )
        .unwrap();
    }
    s2.commit(&mut doc_micro);

    let rect = RectI32::new(30, 20, 100, 60);
    let a = doc_single
        .layer(&lid_single)
        .unwrap()
        .grid
        .read_rgba8_rect(rect, false, None)
        .unwrap();
    let b = doc_micro
        .layer(&lid_micro)
        .unwrap()
        .grid
        .read_rgba8_rect(rect, false, None)
        .unwrap();
    let max_diff = a
        .iter()
        .zip(b.iter())
        .map(|(&x, &y)| (x as i32 - y as i32).abs())
        .max()
        .unwrap_or(0);
    assert!(
        max_diff <= 2,
        "Carrying spacing remainder across 60×1px moves must match 1×60px move (max_diff={max_diff})"
    );
}

#[test]
fn test_wave2c_retouch_clone_all_visible_honors_clip_mask_folder_and_adjustment() {
    let mut doc = make_doc("clone-all-vis", 220, 140, "transparent");
    let dst_id = doc.active_layer_id.clone().unwrap();

    // Folder at 50% opacity containing Base + Clipped layer (placed cleanly above dst_id in stack)
    let mut folder = LayerNodeMeta::new_folder("folder-1", "Folder");
    folder.opacity = 0.5;
    doc.add_layer(folder, Some(0), false, false);

    let mut base = LayerNodeMeta::new_raster("base-1", "Base");
    base.parent_id = Some("folder-1".to_string());
    doc.add_layer(base, Some(1), false, false);
    fill_layer_rect(&mut doc, "base-1", 20, 20, 40, 40, [0, 200, 0, 255]);

    let mut clipped = LayerNodeMeta::new_raster("clip-1", "Clipped Red");
    clipped.parent_id = Some("folder-1".to_string());
    clipped.clipped = Some(true);
    doc.add_layer(clipped, Some(1), false, false); // directly above base-1 inside folder-1
    fill_layer_rect(&mut doc, "clip-1", 10, 10, 90, 60, [255, 0, 0, 255]);

    // Masked blue layer at x=120..160: left half mask=255, right half mask=0
    let masked = LayerNodeMeta::new_raster("masked-1", "Masked Blue");
    doc.add_layer(masked, Some(0), false, false);
    fill_layer_rect(&mut doc, "masked-1", 120, 20, 40, 40, [0, 0, 240, 255]);
    set_mask_tile_0_0(&mut doc, "masked-1", |x, _y| if x < 140 { 255 } else { 0 });

    // Ensure dst_id is active and at bottom so we clone onto it cleanly
    doc.active_layer_id = Some(dst_id.clone());

    let clone_spot = |doc: &mut Document, src: [f32; 2], dst_xy: [f32; 2]| {
        let mut sess = RetouchSession::default();
        let params = RetouchStepParams {
            x: dst_xy[0],
            y: dst_xy[1],
            pressure: 1.0,
            settings: RetouchSettings {
                kind: RetouchKind::CloneStamp,
                size: 10.0,
                hardness: 1.0,
                strength: 1.0,
                use_pressure: false,
                clone_aligned: false,
                clone_sample_mode: CloneSampleMode::AllVisible,
                ..Default::default()
            },
            clone_source: Some(src),
        };
        sess.begin(doc, &params, None).unwrap();
        sess.apply_step(doc, &params, None).unwrap();
        sess.commit(doc);
    };

    // 1. Overhang of clipped red at (80, 40) is outside base-1 -> must clone NOTHING (alpha == 0)!
    clone_spot(&mut doc, [80.0, 40.0], [30.0, 100.0]);
    assert_eq!(
        read_pixel(&doc, &dst_id, 30, 100)[3],
        0,
        "AllVisible Clone must NOT sample clipped pixels outside base alpha"
    );

    // 2. Inside base at (40, 40) -> clipped red with parent folder opacity 0.5 -> [255, 0, 0, ~128]
    clone_spot(&mut doc, [40.0, 40.0], [80.0, 100.0]);
    let p_in = read_pixel(&doc, &dst_id, 80, 100);
    assert!(
        p_in[0] >= 245 && p_in[1] <= 5 && (p_in[3] as i32 - 128).abs() <= 4,
        "AllVisible Clone must honor clipping + parent folder 50% opacity, got {p_in:?}"
    );

    // 3. Masked-out right half (150, 40) vs visible left half (130, 40)
    clone_spot(&mut doc, [150.0, 40.0], [130.0, 100.0]);
    assert_eq!(
        read_pixel(&doc, &dst_id, 130, 100)[3],
        0,
        "AllVisible Clone must respect layer mask=0 region"
    );
    clone_spot(&mut doc, [130.0, 40.0], [170.0, 100.0]);
    let p_vis = read_pixel(&doc, &dst_id, 170, 100);
    assert!(
        p_vis[2] >= 230 && p_vis[3] == 255,
        "AllVisible Clone must sample visible mask=255 region, got {p_vis:?}"
    );

    // 4. Add a Levels Adjustment layer at the top (halving brightness to 0..128) -> Clone honors it!
    let mut adj = LayerNodeMeta::new_raster("adj-clone", "Half Bright");
    adj.layer_type = LayerType::Adjustment;
    adj.adjustment_data = Some(serde_json::json!({
        "type": "levels",
        "blackPoint": 0.0,
        "whitePoint": 255.0,
        "gamma": 1.0,
        "outputMin": 0.0,
        "outputMax": 128.0,
        "channel": "rgb"
    }));
    doc.add_layer(adj, Some(0), false, false);
    clone_spot(&mut doc, [130.0, 40.0], [200.0, 100.0]);
    let p_adj = read_pixel(&doc, &dst_id, 200, 100);
    assert!(
        (p_adj[2] as i32 - 120).abs() <= 6 && p_adj[3] == 255,
        "AllVisible Clone must reflect Adjustment layers above source pixels, got {p_adj:?}"
    );
}

// ============================================================================
// 3. FLOOD FILL, ENCLOSE & FILL, PAINT UNFILLED & EYEDROPPER TESTS
// ============================================================================

#[test]
fn test_wave2c_flood_fill_premul_transparent_hidden_rgb_unified() {
    let mut doc = make_doc("fill-premul", 64, 64, "transparent");
    let lid = doc.active_layer_id.clone().unwrap();

    // Left half: transparent with hidden bright red; right half: transparent with hidden green
    let mut pixels = vec![0u8; 64 * 64 * 4];
    for y in 0..64 {
        for x in 0..64 {
            let o = (y * 64 + x) * 4;
            if x < 32 {
                pixels[o..o + 4].copy_from_slice(&[255, 0, 0, 0]);
            } else {
                pixels[o..o + 4].copy_from_slice(&[0, 255, 0, 0]);
            }
        }
    }
    doc.layer_mut(&lid)
        .unwrap()
        .grid
        .write_rgba8_rect(&pixels, RectI32::new(0, 0, 64, 64), 128, None)
        .unwrap();

    let outcome = flood_fill_document(
        &mut doc,
        &FloodFillParams {
            x: 10,
            y: 10,
            color: "#3366ff".to_string(),
            tolerance: 0,
            anti_alias: false,
            area_scale: 0,
            close_gap: 0,
            opacity: 1.0,
            refer_mode: FillReferMode::ReferActive,
            boundary_layer_id: None,
            layer_id: Some(lid.clone()),
            hidden_layer_ids: Vec::new(),
        },
        None,
    )
    .unwrap();
    assert!(outcome.modified);
    assert_eq!(read_pixel(&doc, &lid, 10, 10), [0x33, 0x66, 0xff, 255]);
    assert_eq!(
        read_pixel(&doc, &lid, 50, 50),
        [0x33, 0x66, 0xff, 255],
        "Premul flood fill must treat hidden RGB behind alpha==0 as identical"
    );
}

#[test]
fn test_wave2c_flood_fill_smooth_aa_straight_and_diagonal() {
    let mut doc = make_doc("fill-aa", 96, 96, "transparent");
    let lid = doc.active_layer_id.clone().unwrap();

    // Draw an anti-aliased vertical barrier at x=48..52 (with a soft 50% alpha edge at x=47)
    // AND a gentle 1:3 diagonal barrier across the bottom half.
    let mut buf = vec![0u8; 96 * 96 * 4];
    for y in 0..96 {
        for x in 0..96 {
            let o = (y * 96 + x) * 4;
            if (48..=51).contains(&x) {
                buf[o..o + 4].copy_from_slice(&[0, 0, 0, 255]);
            } else if x == 47 && y < 48 {
                // Straight AA fringe (alpha 110 -> tolerance-graded partial coverage!)
                buf[o..o + 4].copy_from_slice(&[0, 0, 0, 110]);
            }
            // Gentle 1:3 slope line in lower half: y_line = 60 + x/3
            let dy = (y as f32) - (60.0 + (x as f32) / 3.0);
            if dy.abs() <= 1.2 {
                let a = ((1.2 - dy.abs()) / 1.2 * 255.0).round().clamp(0.0, 255.0) as u8;
                if a > buf[o + 3] {
                    buf[o..o + 4].copy_from_slice(&[0, 0, 0, a]);
                }
            }
        }
    }
    doc.layer_mut(&lid)
        .unwrap()
        .grid
        .write_rgba8_rect(&buf, RectI32::new(0, 0, 96, 96), 128, None)
        .unwrap();

    // Put fill onto a separate layer using ReferAll so we can inspect exact fill alpha cleanly!
    let fill_lid = "fill-out".to_string();
    doc.add_layer(LayerNodeMeta::new_raster(&fill_lid, "Fill"), Some(0), false, false);

    let res = flood_fill_document(
        &mut doc,
        &FloodFillParams {
            x: 10,
            y: 10,
            color: "#ff4400".to_string(),
            tolerance: 25,
            anti_alias: true,
            area_scale: 0,
            close_gap: 0,
            opacity: 1.0,
            refer_mode: FillReferMode::ReferAll,
            boundary_layer_id: None,
            layer_id: Some(fill_lid.clone()),
            hidden_layer_ids: Vec::new(),
        },
        None,
    )
    .unwrap();
    assert!(res.modified);

    // 1. Straight AA boundary at x=47, y=20 must get smooth partial coverage (0 < a < 255)
    let straight_edge = read_pixel(&doc, &fill_lid, 47, 20);
    assert!(
        straight_edge[3] > 20 && straight_edge[3] < 245,
        "Straight AA boundary must have smooth partial alpha, got {straight_edge:?}"
    );

    // 2. Gentle 1:3 diagonal boundary pixels must also receive partial AA alpha
    let mut diag_partial = 0usize;
    for x in 5..42 {
        let y_approx = (60.0 + (x as f32) / 3.0).round() as i32;
        for yy in (y_approx - 2)..=(y_approx + 2) {
            let a = read_pixel(&doc, &fill_lid, x, yy)[3];
            if a > 10 && a < 245 {
                diag_partial += 1;
            }
        }
    }
    assert!(
        diag_partial >= 10,
        "Gentle 1:3 diagonal boundary must receive smooth AA coverage, found {diag_partial} partial pixels"
    );
}

#[test]
fn test_wave2c_flood_fill_close_gap_no_nub_protrusion_and_vtip_recovery() {
    let mut doc = make_doc("fill-close-gap", 128, 128, "transparent");
    let line_id = doc.active_layer_id.clone().unwrap();
    let fill_id = "fill-layer".to_string();
    doc.add_layer(LayerNodeMeta::new_raster(&fill_id, "Fill"), Some(0), false, false);

    // Draw an enclosed polygon:
    // - Right vertical wall at x=90 with a 6px gap at y=[61..=66]
    // - Top wall y=30, bottom wall y=98 from x=50..90
    // - Acute V-tip wedge on the left converging cleanly to a sharp tip at (24, 64)
    let mut buf = vec![0u8; 128 * 128 * 4];
    let mut set_black = |x: i32, y: i32| {
        if (0..128).contains(&x) && (0..128).contains(&y) {
            let o = (y as usize * 128 + x as usize) * 4;
            buf[o..o + 4].copy_from_slice(&[0, 0, 0, 255]);
        }
    };
    for x in 50..=90 {
        for t in 0..2 {
            set_black(x, 30 - t);
            set_black(x, 98 + t);
        }
    }
    for y in 30..=98 {
        if (61..=66).contains(&y) {
            continue; // 6px lineart gap!
        }
        set_black(90, y);
        set_black(91, y);
    }
    // Left V-wedge walls connecting (24, 64) to (50, 30) and (50, 98)
    for step in 0..=80 {
        let t = step as f32 / 80.0;
        let x = (24.0 + (50.0 - 24.0) * t).round() as i32;
        let yt = (64.0 + (30.0 - 64.0) * t).round() as i32;
        let yb = (64.0 + (98.0 - 64.0) * t).round() as i32;
        for d in -1..=0 {
            set_black(x, yt + d);
            set_black(x, yb - d);
        }
    }

    doc.layer_mut(&line_id)
        .unwrap()
        .grid
        .write_rgba8_rect(&buf, RectI32::new(0, 0, 128, 128), 128, None)
        .unwrap();

    let res = flood_fill_document(
        &mut doc,
        &FloodFillParams {
            x: 65,
            y: 64,
            color: "#00cc66".to_string(),
            tolerance: 10,
            anti_alias: false,
            area_scale: 0,
            close_gap: 6,
            opacity: 1.0,
            refer_mode: FillReferMode::ReferAll,
            boundary_layer_id: None,
            layer_id: Some(fill_id.clone()),
            hidden_layer_ids: Vec::new(),
        },
        None,
    )
    .unwrap();
    assert!(res.modified);

    // 1. Interior fills cleanly
    assert_eq!(read_pixel(&doc, &fill_id, 65, 64), [0, 0xcc, 0x66, 255]);

    // 2. Narrow interior V-tip wedge (around x=28, y=64, well inside pinched zone) IS recovered!
    assert_eq!(
        read_pixel(&doc, &fill_id, 28, 64),
        [0, 0xcc, 0x66, 255],
        "Narrow interior V-tip bounded by original barrier must be recovered"
    );

    // 3. ZERO pixels protrude outside past the bridged right-wall gap (x >= 92)!
    let mut leaked = 0usize;
    for y in 0..128 {
        for x in 92..128 {
            if read_pixel(&doc, &fill_id, x, y)[3] > 0 {
                leaked += 1;
            }
        }
    }
    assert_eq!(
        leaked, 0,
        "close_gap V-tip recovery must NEVER protrude nubs past a bridged lineart gap"
    );
}

#[test]
fn test_wave2c_enclose_and_paint_unfilled_when_origin_is_painted() {
    // White-background document where pixel (0,0) and top-left corner are painted dark purple!
    let mut doc = make_doc("enclose-origin-painted", 160, 160, "#ffffff");
    let line_id = doc.active_layer_id.clone().unwrap();
    let fill_id = "fill-smart".to_string();
    doc.add_layer(LayerNodeMeta::new_raster(&fill_id, "Fill"), Some(0), false, false);

    // Paint (0, 0)..(40, 40) solid dark color so naive (0, 0) background sampling would break!
    fill_layer_rect(&mut doc, &line_id, 0, 0, 40, 40, [45, 20, 75, 255]);

    // Draw closed black circle lineart centered at (100, 100), radius 24
    let mut circle_buf = vec![0u8; 64 * 64 * 4];
    for ry in 0..64i32 {
        for rx in 0..64i32 {
            let d = ((rx - 32) as f32).hypot((ry - 32) as f32);
            if (d - 24.0).abs() <= 1.8 {
                let o = (ry as usize * 64 + rx as usize) * 4;
                circle_buf[o..o + 4].copy_from_slice(&[0, 0, 0, 255]);
            }
        }
    }
    doc.layer_mut(&line_id)
        .unwrap()
        .grid
        .write_rgba8_rect(&circle_buf, RectI32::new(68, 68, 64, 64), 128, None)
        .unwrap();

    // Enclose & Fill lasso encircling (60..140, 60..140)
    let res = enclose_and_fill_document(
        &mut doc,
        &EncloseFillParams {
            points: vec![[60.0, 60.0], [140.0, 60.0], [140.0, 140.0], [60.0, 140.0]],
            color: "#ffaa00".to_string(),
            tolerance: 25,
            area_scale: 0,
            close_gap: 0,
            anti_alias: true,
            opacity: 1.0,
            enclose_target: EncloseTarget::AllEnclosed,
            refer_mode: FillReferMode::ReferAll,
            layer_id: Some(fill_id.clone()),
            hidden_layer_ids: Vec::new(),
        },
        None,
    )
    .unwrap();
    assert!(res.modified, "Enclose & Fill must succeed even when (0,0) is painted");
    assert_eq!(
        read_pixel(&doc, &fill_id, 100, 100),
        [0xff, 0xaa, 0x00, 255],
        "Circle interior should be filled"
    );
    assert_eq!(
        read_pixel(&doc, &fill_id, 65, 65)[3],
        0,
        "Exterior inside lasso outside circle must remain unfilled"
    );

    // Clear fill layer and test Paint Unfilled brush dab over the same enclosed circle
    doc.layer_mut(&fill_id).unwrap().grid.clear_all();
    let pu = paint_unfilled_document(
        &mut doc,
        &PaintUnfilledParams {
            points: vec![[95.0, 100.0], [105.0, 100.0]],
            brush_radius: 16.0,
            color: "#22aaff".to_string(),
            tolerance: 25,
            area_scale: 0,
            close_gap: 0,
            anti_alias: true,
            opacity: 1.0,
            refer_mode: FillReferMode::ReferAll,
            layer_id: Some(fill_id.clone()),
            hidden_layer_ids: Vec::new(),
        },
        None,
    )
    .unwrap();
    assert!(pu.modified, "Paint Unfilled must succeed even when (0,0) is painted");
    assert_eq!(read_pixel(&doc, &fill_id, 100, 100), [0x22, 0xaa, 0xff, 255]);
}

#[test]
fn test_wave2c_eyedropper_and_fill_honor_clip_folder_adjustment_tint_and_radius() {
    // 1. Folder opacity + Clipping mask + Adjustment layer + ExpressionColor/LayerColorTint
    let mut doc = make_doc("eyedropper-pro", 128, 128, "#ffffff");
    let base_layer_id = doc.active_layer_id.clone().unwrap();

    // Put Folder(opacity=0.5) containing Base(20..60, blue) + Clipped(0..100, pure red)
    let mut folder = LayerNodeMeta::new_folder("fld", "Folder");
    folder.opacity = 0.5;
    doc.add_layer(folder, Some(0), false, false);

    let mut base = LayerNodeMeta::new_raster("base", "Base");
    base.parent_id = Some("fld".to_string());
    doc.add_layer(base, Some(1), false, false);
    fill_layer_rect(&mut doc, "base", 20, 20, 40, 40, [0, 0, 255, 255]);

    let mut clipped = LayerNodeMeta::new_raster("clip", "Clipped");
    clipped.parent_id = Some("fld".to_string());
    clipped.clipped = Some(true);
    doc.add_layer(clipped, Some(1), false, false); // directly above "base" inside "fld"
    fill_layer_rect(&mut doc, "clip", 0, 0, 100, 100, [255, 0, 0, 255]);

    // 1a. Picking outside base at (80, 40) must return WHITE background (NOT hidden clipped red!)
    let outside = pick_color_document_for_layer_with_radius(&doc, 80, 40, true, None, 0, None);
    assert_eq!(
        [outside.r, outside.g, outside.b, outside.a],
        [255, 255, 255, 255],
        "Eyedropper must never pick hidden clipped pixels outside base alpha"
    );

    // 1b. Picking inside base at (40, 40) must reflect clipped red at 50% folder opacity over white -> [255, 128, 128, 255]
    let inside = pick_color_document_for_layer_with_radius(&doc, 40, 40, true, None, 0, None);
    assert!(
        inside.r >= 250 && (inside.g as i32 - 128).abs() <= 3 && (inside.b as i32 - 128).abs() <= 3,
        "Eyedropper must honor clipped layer + parent folder 50% opacity, got {inside:?}"
    );

    // 1c. FloodFill ReferAll onto bottom empty layer starting at (80, 40) must NOT be blocked by hidden clipped pixels!
    let fill_res = flood_fill_document(
        &mut doc,
        &FloodFillParams {
            x: 80,
            y: 40,
            color: "#00aa44".to_string(),
            tolerance: 5,
            anti_alias: false,
            area_scale: 0,
            close_gap: 0,
            opacity: 1.0,
            refer_mode: FillReferMode::ReferAll,
            boundary_layer_id: None,
            layer_id: Some(base_layer_id.clone()),
            hidden_layer_ids: Vec::new(),
        },
        None,
    )
    .unwrap();
    assert!(fill_res.modified);
    assert_eq!(
        read_pixel(&doc, &base_layer_id, 115, 115),
        [0, 0xaa, 0x44, 255],
        "Fill ReferAll must flow freely past hidden clipped overhang pixels"
    );
    assert_eq!(
        read_pixel(&doc, &base_layer_id, 40, 40)[3],
        0,
        "Fill ReferAll must stop at visible clipped square boundary"
    );

    // 1d. Add Adjustment layer (Levels compressing output white to 128) at very top -> Eyedropper reflects it!
    let mut adj = LayerNodeMeta::new_raster("adj-levels", "Darken");
    adj.layer_type = LayerType::Adjustment;
    adj.adjustment_data = Some(serde_json::json!({
        "type": "levels",
        "blackPoint": 0.0,
        "whitePoint": 255.0,
        "gamma": 1.0,
        "outputMin": 0.0,
        "outputMax": 128.0,
        "channel": "rgb"
    }));
    doc.add_layer(adj, Some(0), false, false);

    let after_adj = pick_color_document_for_layer_with_radius(&doc, 40, 40, true, None, 0, None);
    assert!(
        (after_adj.r as i32 - 128).abs() <= 4 && (after_adj.g as i32 - 64).abs() <= 4,
        "Eyedropper must evaluate Adjustment layers above sampled pixels, got {after_adj:?}"
    );

    // 1e. ExpressionColor::Gray + Layer Color Tint on a single-layer pick
    let mut tint_doc = make_doc("eyedropper-tint", 32, 32, "transparent");
    let tint_lid = tint_doc.active_layer_id.clone().unwrap();
    fill_layer_rect(&mut tint_doc, &tint_lid, 0, 0, 32, 32, [0, 0, 0, 255]); // pure black ink
    {
        let meta = &mut tint_doc.layer_mut(&tint_lid).unwrap().meta;
        meta.expression_color = Some(ExpressionColor::Gray);
        meta.layer_color_enabled = Some(true);
        meta.layer_color = Some("#2288ff".to_string());
    }
    let tinted = pick_color_document_for_layer_with_radius(
        &tint_doc,
        16,
        16,
        false,
        Some(&tint_lid),
        0,
        None,
    );
    assert_eq!(
        [tinted.r, tinted.g, tinted.b, tinted.a],
        [0x22, 0x88, 0xff, 255],
        "Eyedropper must honor CSP Layer Color tint on dark ink"
    );

    // 2. Sample radius area-average (3×3 binomial on 1px checkerboard -> exact 50% gray!)
    let mut chk_doc = make_doc("eyedropper-radius", 32, 32, "transparent");
    let chk_lid = chk_doc.active_layer_id.clone().unwrap();
    let mut chk = vec![0u8; 32 * 32 * 4];
    for y in 0..32 {
        for x in 0..32 {
            let v = if (x + y) % 2 == 0 { 255u8 } else { 0u8 };
            let o = (y * 32 + x) * 4;
            chk[o..o + 4].copy_from_slice(&[v, v, v, 255]);
        }
    }
    chk_doc
        .layer_mut(&chk_lid)
        .unwrap()
        .grid
        .write_rgba8_rect(&chk, RectI32::new(0, 0, 32, 32), 128, None)
        .unwrap();

    let p0 = pick_color_document_for_layer_with_radius(&chk_doc, 16, 16, true, None, 0, None);
    assert_eq!([p0.r, p0.g, p0.b], [255, 255, 255]);
    let p3x3 = pick_color_document_for_layer_with_radius(&chk_doc, 16, 16, true, None, 1, None);
    assert!(
        (p3x3.r as i32 - 128).abs() <= 1
            && (p3x3.g as i32 - 128).abs() <= 1
            && (p3x3.b as i32 - 128).abs() <= 1,
        "3×3 sample_radius=1 on 1px checkerboard must produce exact 50% mix (~128), got {p3x3:?}"
    );
    let p5x5 = pick_color_document_for_layer_with_radius(&chk_doc, 16, 16, true, None, 2, None);
    assert!(
        (p5x5.r as i32 - 128).abs() <= 1,
        "5×5 sample_radius=2 on 1px checkerboard must produce exact 50% mix (~128), got {p5x5:?}"
    );

    // Latency check: 1×1 pick stays well under 100 µs
    let t0 = Instant::now();
    for i in 0..200 {
        let _ = pick_color_document_for_layer_with_radius(&doc, i % 120, 40, true, None, 0, None);
    }
    let avg_us = t0.elapsed().as_micros() as f64 / 200.0;
    assert!(
        avg_us < 100.0,
        "1×1 composited Eyedropper should stay <100 µs (got {avg_us:.1} µs)"
    );
}

// ============================================================================
// 4. TRANSFORM LIVE PREVIEW PREMULTIPLIED ALPHA TEST (HEADLESS DX12)
// ============================================================================

#[test]
fn test_wave2c_transform_preview_zero_dark_bilinear_halo() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut renderer) = make_headless_renderer(128, 128, 128, 128) else {
        return;
    };

    let mut doc = make_doc("xf-premul-halo", 128, 128, "transparent");
    let lid = doc.active_layer_id.clone().unwrap();
    // Bright yellow vertical bar x=[20..60) + small anchor dot at x=100 so the transform
    // source texture includes an internal yellow->transparent edge at x=60!
    fill_layer_rect(&mut doc, &lid, 20, 20, 40, 88, [255, 255, 0, 255]);
    fill_layer_rect(&mut doc, &lid, 100, 20, 8, 88, [255, 255, 0, 255]);

    let snap = renderer
        .transform_begin(&mut doc, TransformMode::Affine, None, None)
        .unwrap();
    assert!(snap.active);

    // Shift by +0.5px in X so GPU hardware bilinear samples exact 50/50 across the yellow|transparent edge!
    let mut aff = AffineState {
        x: snap.affine.x + 0.5,
        y: snap.affine.y,
        width: snap.affine.width,
        height: snap.affine.height,
        rotation: 0.0,
        skew_x: 0.0,
        skew_y: 0.0,
        flip_x: false,
        flip_y: false,
    };
    renderer
        .transform_update(TransformUpdatePayload {
            mode: TransformMode::Affine,
            affine: Some(aff),
            corners: None,
            mesh: None,
            puppet_pins: None,
            cage: None,
        })
        .unwrap();

    // Render live Transform preview over pure WHITE matte (1:1 zoom, centered)
    let vp = ViewportRect {
        x_px: 0,
        y_px: 0,
        width_px: 128,
        height_px: 128,
        dpr: 1.0,
    };
    let cam = CameraState {
        pan_x: 64.0,
        pan_y: 64.0,
        zoom: 1.0,
        rotation: 0.0,
        flip_x: false,
        flip_y: false,
    };
    let disp = CompositorDisplayConfig {
        show_checkerboard: false,
        matte_color: [1.0, 1.0, 1.0, 1.0],
        ..Default::default()
    };
    let cursor = CursorConfig::default();
    renderer.render_document_frame(&doc, None, &disp, &vp, &cam, &[], false, false, &cursor, None, true);
    let (rw, _rh, frame) = renderer.readback_headless_rgba8().unwrap();

    // At x=60, y=64 (exact 50/50 edge between yellow [255,255,0,255] and transparent over white):
    // Premultiplied bilinear yields R=255, G=255, B=128 (pure pastel yellow).
    // Straight-upload double-premul bug yielded R=191, G=191, B=128 (dark olive halo!).
    let o = (64 * rw as usize + 60) * 4;
    let edge_px = [frame[o], frame[o + 1], frame[o + 2], frame[o + 3]];
    assert!(
        edge_px[0] >= 245 && edge_px[1] >= 245 && (edge_px[2] as i32 - 128).abs() <= 16,
        "Live Transform preview must have ZERO dark bilinear halo on +0.5px edge over white, got {edge_px:?}"
    );

    // Also test mode switch (`Affine -> Mesh`, verifying `gpu_bg` invalidation!) and integer commit losslessness
    aff.x = snap.affine.x + 10.0;
    renderer
        .transform_update(TransformUpdatePayload {
            mode: TransformMode::Affine,
            affine: Some(aff),
            corners: None,
            mesh: None,
            puppet_pins: None,
            cage: None,
        })
        .unwrap();
    let mesh_snap = renderer.transform_switch_mode(TransformMode::Mesh).unwrap();
    assert_eq!(mesh_snap.mode, TransformMode::Mesh);
    renderer.render_document_frame(&doc, None, &disp, &vp, &cam, &[], false, false, &cursor, None, true);
    let res = renderer.transform_commit(&mut doc, None).unwrap();
    assert!(res.modified);
    assert_eq!(
        read_pixel(&doc, &lid, 45, 64),
        [255, 255, 0, 255],
        "Lanczos-3 commit must keep straight source colors exact"
    );
}

#[test]
fn test_wave2c_transform_preview_aligned_on_slack_viewport() {
    let _dx12_guard = crate::lock_dx12_test();
    // Viewport 300x200 is NOT a multiple of RESIZE_SLACK_STEP (128), so CompositorTargets
    // allocates 384x256 slack (28% larger in both X and Y). Without explicit set_viewport
    // in GpuTransformEngine::encode_preview, the preview stretched & shifted down-right by 28%.
    let Some(mut renderer) = make_headless_renderer(300, 200, 300, 200) else {
        return;
    };

    let mut doc = make_doc("xf-slack-align", 300, 200, "transparent");
    let lid = doc.active_layer_id.clone().unwrap();
    // Solid crimson rect at doc [60..160, 40..120)
    fill_layer_rect(&mut doc, &lid, 60, 40, 100, 80, [200, 20, 40, 255]);

    let vp = ViewportRect {
        x_px: 0,
        y_px: 0,
        width_px: 300,
        height_px: 200,
        dpr: 1.0,
    };
    let cam = CameraState {
        pan_x: 150.0,
        pan_y: 100.0,
        zoom: 1.0,
        rotation: 0.0,
        flip_x: false,
        flip_y: false,
    };
    let disp = CompositorDisplayConfig {
        show_checkerboard: false,
        matte_color: [1.0, 1.0, 1.0, 1.0],
        ..Default::default()
    };
    let cursor = CursorConfig::default();

    // 1. Full-layer transform path (draws into slack ActiveUnit surface)
    let snap = renderer
        .transform_begin(&mut doc, TransformMode::Affine, None, None)
        .unwrap();
    assert!(snap.active);

    renderer.render_document_frame(&doc, None, &disp, &vp, &cam, &[], false, false, &cursor, None, true);
    let (rw, rh, frame) = renderer.readback_headless_rgba8().unwrap();
    assert_eq!((rw, rh), (300, 200));

    let sample = |x: usize, y: usize| -> [u8; 4] {
        let o = (y * rw as usize + x) * 4;
        [frame[o], frame[o + 1], frame[o + 2], frame[o + 3]]
    };

    // Inside [60..160, 40..120) near all 4 edges must be crimson (not shifted right/down!)
    for &(x, y) in &[(64, 44), (156, 44), (64, 116), (156, 116), (110, 80)] {
        let px = sample(x, y);
        assert!(
            px[0] >= 180 && px[1] <= 35 && px[2] <= 55,
            "Full-layer transform pixel ({x},{y}) expected crimson, got {px:?}"
        );
    }
    // Just outside [60..160, 40..120) on all 4 sides must be pure white matte (not stretched!)
    for &(x, y) in &[(55, 80), (165, 80), (110, 35), (110, 125), (185, 135)] {
        let px = sample(x, y);
        assert!(
            px[0] >= 245 && px[1] >= 245 && px[2] >= 245,
            "Full-layer transform outside pixel ({x},{y}) expected white matte, got {px:?}"
        );
    }
    renderer.transform_cancel(Some(&mut doc));

    // 2. Selection transform path (draws directly into slack FinalScene surface)
    crate::selection::select_rect(
        &mut doc,
        RectI32::new(60, 40, 100, 80),
        crate::selection::SelectionCombineMode::Replace,
    );

    let sel_snap = renderer
        .transform_begin(&mut doc, TransformMode::Affine, None, None)
        .unwrap();
    assert!(sel_snap.active);
    let mut moved = sel_snap.affine;
    moved.x += 20.0;
    moved.y += 10.0;
    renderer
        .transform_update(TransformUpdatePayload {
            mode: TransformMode::Affine,
            affine: Some(moved),
            corners: None,
            mesh: None,
            puppet_pins: None,
            cage: None,
        })
        .unwrap();

    renderer.render_document_frame(&doc, None, &disp, &vp, &cam, &[], false, false, &cursor, None, true);
    let (rw2, rh2, frame2) = renderer.readback_headless_rgba8().unwrap();
    assert_eq!((rw2, rh2), (300, 200));

    let sample2 = |x: usize, y: usize| -> [u8; 4] {
        let o = (y * rw2 as usize + x) * 4;
        [frame2[o], frame2[o + 1], frame2[o + 2], frame2[o + 3]]
    };

    // Translated rect must sit at exact [80..180, 50..130)
    for &(x, y) in &[(84, 54), (176, 54), (84, 126), (176, 126), (130, 90)] {
        let px = sample2(x, y);
        assert!(
            px[0] >= 180 && px[1] <= 35 && px[2] <= 55,
            "Selection transform pixel ({x},{y}) expected crimson, got {px:?}"
        );
    }
    for &(x, y) in &[(74, 90), (186, 90), (130, 44), (130, 136), (210, 145)] {
        let px = sample2(x, y);
        assert!(
            px[0] >= 245 && px[1] >= 245 && px[2] >= 245,
            "Selection transform outside pixel ({x},{y}) expected white matte, got {px:?}"
        );
    }
    renderer.transform_cancel(Some(&mut doc));
}

#[test]
fn gpu_transform_preserves_off_canvas_pixels_for_oversized_imported_image() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut renderer) = make_headless_renderer(200, 200, 200, 200) else {
        return;
    };
    let mut doc = make_doc("xf-oversized", 200, 200, "transparent");
    let lid = doc.active_layer_id.clone().unwrap();
    // Simulate a 300x300 imported image centered at (-50, -50) on a 200x200 canvas:
    // outer 50px rim is pure blue, inner 200x200 is pure red.
    let (img_w, img_h) = (300u32, 300u32);
    let mut rgba = vec![0u8; (img_w * img_h * 4) as usize];
    for y in 0..img_h {
        for x in 0..img_w {
            let rim = x < 50 || x >= 250 || y < 50 || y >= 250;
            let px: [u8; 4] = if rim { [0, 80, 255, 255] } else { [240, 20, 20, 255] };
            let off = ((y * img_w + x) * 4) as usize;
            rgba[off..off + 4].copy_from_slice(&px);
        }
    }
    doc.layer_mut(&lid)
        .unwrap()
        .grid
        .write_rgba8_rect(&rgba, RectI32::new(-50, -50, img_w, img_h), 128, None)
        .unwrap();

    // Active selection on canvas must be ignored when ignore_selection = true
    crate::selection::select_rect(
        &mut doc,
        RectI32::new(60, 60, 40, 40),
        crate::selection::SelectionCombineMode::Replace,
    );

    let snap = renderer
        .transform_begin_with_options(&mut doc, TransformMode::Affine, None, true, None)
        .unwrap();
    assert_eq!(snap.source_bounds, RectI32::new(-50, -50, 300, 300));

    // Scale 300x300 -> 200x200 fitted at (0, 0) and commit
    let mut fit = snap.affine;
    fit.x = 0.0;
    fit.y = 0.0;
    fit.width = 200.0;
    fit.height = 200.0;
    renderer
        .transform_update(TransformUpdatePayload {
            mode: TransformMode::Affine,
            affine: Some(fit),
            corners: None,
            mesh: None,
            puppet_pins: None,
            cage: None,
        })
        .unwrap();
    let res = renderer.transform_commit(&mut doc, None).unwrap();
    assert!(res.modified);

    let corner = doc
        .layer(&lid)
        .unwrap()
        .grid
        .read_rgba8_rect(RectI32::new(10, 10, 1, 1), false, None)
        .unwrap();
    assert!(
        corner[2] >= 200 && corner[0] <= 40 && corner[3] >= 240,
        "Expected outer blue border pixel preserved after fit-to-canvas, got {corner:?}"
    );
    let center = doc
        .layer(&lid)
        .unwrap()
        .grid
        .read_rgba8_rect(RectI32::new(100, 100, 1, 1), false, None)
        .unwrap();
    assert!(
        center[0] >= 200 && center[2] <= 40 && center[3] >= 240,
        "Expected inner red center pixel preserved, got {center:?}"
    );
}

// ============================================================================
// 5. VECTOR SPLINE & SHAPE DASHED PERIMETER TESTS
// ============================================================================

#[test]
fn test_wave2c_vector_centripetal_catmull_rom_no_overshoot_and_monotone_radius() {
    // Sharp uneven L-corner with extreme chord ratio (50:1) AND steep width taper (40px -> 2px):
    // Uniform Catmull-Rom wildly overshoots to x > 113, y < -10 and negative/bloated radii!
    let path = VectorStrokePath {
        id: "sharp-l".to_string(),
        points: vec![
            VectorStrokePoint {
                x: 0.0,
                y: 0.0,
                pressure: 1.0,
                width: Some(40.0),
            },
            VectorStrokePoint {
                x: 100.0,
                y: 0.0,
                pressure: 1.0,
                width: Some(40.0),
            },
            VectorStrokePoint {
                x: 102.0,
                y: 2.0,
                pressure: 1.0,
                width: Some(2.0),
            },
            VectorStrokePoint {
                x: 102.0,
                y: 100.0,
                pressure: 1.0,
                width: Some(2.0),
            },
        ],
        color: "#112233".to_string(),
        size: 40.0,
        opacity: 1.0,
        hardness: 0.95,
        closed: false,
    };

    let caps = tessellate_vector_stroke(&path);
    assert!(!caps.is_empty());

    let mut prev_r = caps[0][2];
    for c in &caps {
        for (x, y, r) in [(c[0], c[1], c[2]), (c[3], c[4], c[5])] {
            assert!(
                (-0.5..=104.5).contains(&x) && (-2.5..=100.5).contains(&y),
                "Centripetal Catmull-Rom must not loop/overshoot on uneven tight corner, got ({x:.2}, {y:.2})"
            );
            assert!(
                (1.0 - 1e-4..=20.0 + 1e-4).contains(&r),
                "Monotone PCHIP radius must stay strictly inside [1.0, 20.0], got {r:.4}"
            );
            assert!(
                r <= prev_r + 1e-4,
                "Radius along monotone decreasing taper must never bulge upward ({prev_r:.4} -> {r:.4})"
            );
            prev_r = r;
        }
    }

    // Verify tile-binned rasterization of multi-stroke vector layer (exact draw order) + Bézier fill/stroke
    let mut doc = make_doc("vector-binned", 256, 256, "transparent");
    let lid = doc.active_layer_id.clone().unwrap();
    let s1 = VectorStrokePath {
        id: "s1".to_string(),
        points: vec![
            VectorStrokePoint { x: 20.0, y: 128.0, pressure: 1.0, width: Some(18.0) },
            VectorStrokePoint { x: 230.0, y: 128.0, pressure: 1.0, width: Some(18.0) },
        ],
        color: "#ff0000".to_string(),
        size: 18.0,
        opacity: 1.0,
        hardness: 0.95,
        closed: false,
    };
    let s2 = VectorStrokePath {
        id: "s2".to_string(),
        points: vec![
            VectorStrokePoint { x: 128.0, y: 20.0, pressure: 1.0, width: Some(18.0) },
            VectorStrokePoint { x: 128.0, y: 230.0, pressure: 1.0, width: Some(18.0) },
        ],
        color: "#0000ff".to_string(),
        size: 18.0,
        opacity: 1.0,
        hardness: 0.95,
        closed: false,
    };
    let vres = rasterize_vector_layer(&mut doc, &lid, &[s1, s2], true, None).unwrap();
    assert!(vres.modified);
    assert_eq!(read_pixel(&doc, &lid, 50, 128), [255, 0, 0, 255]);
    assert_eq!(read_pixel(&doc, &lid, 128, 50), [0, 0, 255, 255]);
    assert_eq!(
        read_pixel(&doc, &lid, 128, 128),
        [0, 0, 255, 255],
        "Tile-binned vector rasterizer must preserve exact painter's order (blue over red)"
    );
    assert_eq!(read_pixel(&doc, &lid, 20, 20)[3], 0);

    // Tile-binned Bézier closed fill + stroke
    let bres = rasterize_bezier_path(
        &mut doc,
        &BezierPathParams {
            anchors: vec![
                BezierAnchor { x: 20.0, y: 20.0, handle_in: None, handle_out: None },
                BezierAnchor { x: 80.0, y: 20.0, handle_in: None, handle_out: None },
                BezierAnchor { x: 80.0, y: 80.0, handle_in: None, handle_out: None },
                BezierAnchor { x: 20.0, y: 80.0, handle_in: None, handle_out: None },
            ],
            closed: true,
            stroke_color: "#00ff00".to_string(),
            fill_color: Some("#ffff00".to_string()),
            stroke_width: 4.0,
            opacity: 1.0,
            stroke: true,
            fill: true,
            anti_alias: true,
            layer_id: Some(lid.clone()),
        },
        None,
    )
    .unwrap();
    assert!(bres.modified);
    assert_eq!(read_pixel(&doc, &lid, 50, 50), [255, 255, 0, 255]);
    assert_eq!(read_pixel(&doc, &lid, 20, 50), [0, 255, 0, 255]);
}

#[test]
fn test_wave2c_shape_dashed_rect_and_rounded_rect_continuous_perimeter() {
    // 1. Direct mathematical monotonicity & corner continuity check for BOTH sharp Rect and RoundedRect
    for r in [0.0f32, 20.0f32] {
        let (cx, cy, hx, hy) = (100.0f32, 100.0f32, 50.0f32, 40.0f32);
        let sx = hx - r;
        let sy = hy - r;
        let expected_perim = 4.0 * sx + 4.0 * sy + 2.0 * PI * r;

        // Walk clockwise around the exact boundary: Top -> TR -> Right -> BR -> Bottom -> BL -> Left -> TL
        let mut boundary_pts: Vec<[f32; 2]> = Vec::new();
        for i in 0..=40 {
            let t = i as f32 / 40.0;
            boundary_pts.push([cx - sx + 2.0 * sx * t, cy - hy]);
        }
        if r > 0.0 {
            for i in 1..=20 {
                let th = (i as f32 / 20.0) * (PI * 0.5);
                boundary_pts.push([cx + sx + r * th.sin(), cy - sy - r * th.cos()]);
            }
        }
        for i in 1..=40 {
            let t = i as f32 / 40.0;
            boundary_pts.push([cx + hx, cy - sy + 2.0 * sy * t]);
        }
        if r > 0.0 {
            for i in 1..=20 {
                let th = (i as f32 / 20.0) * (PI * 0.5);
                boundary_pts.push([cx + sx + r * th.cos(), cy + sy + r * th.sin()]);
            }
        }
        for i in 1..=40 {
            let t = i as f32 / 40.0;
            boundary_pts.push([cx + sx - 2.0 * sx * t, cy + hy]);
        }
        if r > 0.0 {
            for i in 1..=20 {
                let th = (i as f32 / 20.0) * (PI * 0.5);
                boundary_pts.push([cx - sx - r * th.sin(), cy + sy + r * th.cos()]);
            }
        }
        let left_end = if r > 0.0 { 40 } else { 39 };
        for i in 1..=left_end {
            let t = i as f32 / 40.0;
            boundary_pts.push([cx - hx, cy + sy - 2.0 * sy * t]);
        }
        if r > 0.0 {
            for i in 1..20 {
                let th = (i as f32 / 20.0) * (PI * 0.5);
                boundary_pts.push([cx - sx - r * th.cos(), cy - sy - r * th.sin()]);
            }
        }

        let mut prev_arc = -1.0f32;
        let mut expected_acc = 0.0f32;
        for (idx, p) in boundary_pts.iter().enumerate() {
            let arc = rounded_rect_perimeter_arc(p[0], p[1], cx, cy, hx, hy, r);
            if idx > 0 {
                let seg = (p[0] - boundary_pts[idx - 1][0]).hypot(p[1] - boundary_pts[idx - 1][1]);
                expected_acc += seg;
                assert!(
                    arc >= prev_arc - 1e-3,
                    "Perimeter arc (r={r}) must increase monotonically clockwise at idx={idx}: {prev_arc} -> {arc}"
                );
            }
            assert!(
                (arc - expected_acc).abs() < 0.35,
                "Perimeter arc (r={r}) at idx={idx} should match true arc length {expected_acc:.2}, got {arc:.2}"
            );
            prev_arc = arc;
        }
        assert!(
            (expected_perim - prev_arc).abs() < 5.0,
            "Final clockwise arc should approach total perimeter {expected_perim:.2}, got {prev_arc:.2}"
        );
    }

    // 2. Render dashed Rectangle (100×100, dash=12, gap=12 -> cycle=24) and verify bottom edge
    // flows smoothly clockwise across the BR corner (100 + 100 = 200; 200 % 24 = 8, still INSIDE
    // dash [0..12], turning OFF at arc=204 -> x=116 on bottom edge rather than reversing!).
    let rect = RectI32::new(0, 0, 160, 160);
    let params = ShapeParams {
        kind: ShapeKind::Rectangle,
        start: [20.0, 20.0],
        end: [120.0, 120.0],
        mode: ShapeMode::Stroke,
        stroke_color: "#000000".to_string(),
        fill_color: "#000000".to_string(),
        stroke_width: 4.0,
        opacity: 1.0,
        dashed: true,
        dash_length: 12.0,
        dash_gap: 12.0,
        corner_radius: 0.0,
        polygon_sides: 6,
        star_inner_ratio: 0.45,
        anti_alias: false,
        layer_id: None,
    };
    let rgba = render_shape_rgba8(&params, rect);
    let px_alpha = |x: usize, y: usize| rgba[(y * 160 + x) * 4 + 3];

    // At BR corner: arc = 200 -> phase = 8.0 (< 12 -> ON).
    // 2px left of BR corner on bottom edge (x=118, y=120): arc = 202 -> phase = 10.0 (< 12 -> ON).
    // 8px left of BR corner on bottom edge (x=112, y=120): arc = 208 -> phase = 16.0 (> 12 -> OFF).
    // 18px left of BR corner on bottom edge (x=102, y=120): arc = 218 -> phase = 2.0 (< 12 -> ON).
    assert_eq!(px_alpha(118, 120), 255, "Bottom edge right after BR corner should continue the dash");
    assert_eq!(px_alpha(112, 120), 0, "Bottom edge gap should follow smoothly at arc=208");
    assert_eq!(px_alpha(102, 120), 255, "Next dash on bottom edge should start cleanly at arc=216");

    // Also render dashed RoundedRect (r=20) and confirm curved corner arc renders continuous dashes
    let mut rparams = params.clone();
    rparams.kind = ShapeKind::RoundedRect;
    rparams.corner_radius = 20.0;
    let r_rgba = render_shape_rgba8(&rparams, rect);
    let r_alpha = |x: usize, y: usize| r_rgba[(y * 160 + x) * 4 + 3];
    // Top straight length = 60 -> TR corner starts at arc=60 (60 % 24 = 12, switches to gap!).
    // Quarter circle arc = 10*PI ~= 31.42 -> ends at arc=91.42 (91.42 % 24 = 19.42, gap).
    // Mid-way around TR corner at theta = 0.9 rad -> arc = 60 + 18 = 78 -> phase = 6.0 (ON!).
    let mid_x = (100.0 + 20.0 * 0.9f32.sin()).round() as usize;
    let mid_y = (40.0 - 20.0 * 0.9f32.cos()).round() as usize;
    assert_eq!(
        r_alpha(mid_x, mid_y),
        255,
        "Dashed RoundedRect should paint smooth dash segment along curved corner arc"
    );
}

fn draw_box_outline(
    doc: &mut Document,
    layer_id: &str,
    x0: i32,
    y0: i32,
    x1: i32,
    y1: i32,
    thickness: u32,
    rgba: [u8; 4],
) {
    let w = (x1 - x0 + 1) as u32;
    let h = (y1 - y0 + 1) as u32;
    fill_layer_rect(doc, layer_id, x0, y0, w, thickness, rgba);
    fill_layer_rect(doc, layer_id, x0, y1 - thickness as i32 + 1, w, thickness, rgba);
    fill_layer_rect(doc, layer_id, x0, y0, thickness, h, rgba);
    fill_layer_rect(doc, layer_id, x1 - thickness as i32 + 1, y0, thickness, h, rgba);
}

fn read_sel_alpha(doc: &Document, x: i32, y: i32) -> u8 {
    doc.selection
        .as_ref()
        .map_or(0, |s| s.read_rect(RectI32::new(x, y, 1, 1))[0])
}

#[test]
fn m2_regression_all_four_tools_share_reference_folder_ink_and_none() {
    use crate::selection::{
        select_magic_wand_with_options, SelectionCombineMode, WandReferMode, WandSelectParams,
    };
    use crate::tools::fill::NO_REFERENCE_LAYER_ERROR;

    let build_stack = |folder_ref: bool, ink_ref: bool, folder_visible: bool| -> Document {
        let mut doc = make_doc("m2-ref-reg", 128, 128, "transparent");
        let flats_id = doc.active_layer_id.clone().unwrap();
        // Paint a vertical red strip on flats to prove active layer is NOT the reference boundary.
        fill_layer_rect(&mut doc, &flats_id, 52, 20, 4, 90, [220, 40, 40, 255]);

        // Ink inside a folder above flats.
        let mut folder = LayerNodeMeta::new_folder("ink-folder", "Ink Folder");
        folder.is_reference = Some(folder_ref);
        folder.visible = folder_visible;
        doc.add_layer(folder, Some(0), false, false);

        let mut ink = LayerNodeMeta::new_raster("ink", "Ink");
        ink.parent_id = Some("ink-folder".to_string());
        ink.is_reference = Some(ink_ref);
        doc.add_layer(ink, Some(1), false, false);
        draw_box_outline(&mut doc, "ink", 28, 28, 99, 99, 3, [0, 0, 0, 255]);

        // Unrelated visible guide ABOVE the ink folder splitting the box at x=64.
        let guide = LayerNodeMeta::new_raster("guide", "Guide");
        doc.add_layer(guide, Some(0), false, false);
        fill_layer_rect(&mut doc, "guide", 63, 10, 3, 108, [0, 120, 255, 255]);

        doc.active_layer_id = Some(flats_id);
        doc
    };

    for (label, folder_ref, ink_ref) in [
        ("folder-marked", true, false),
        ("ink-only-marked", false, true),
    ] {
        // 1. Magic Wand
        let mut d_wand = build_stack(folder_ref, ink_ref, true);
        let snap = select_magic_wand_with_options(
            &mut d_wand,
            &WandSelectParams {
                start_x: 42,
                start_y: 64,
                tolerance: 10.0,
                contiguous: true,
                anti_alias: false,
                refer_mode: WandReferMode::Reference,
                mode: SelectionCombineMode::Replace,
                ..Default::default()
            },
            None,
        )
        .unwrap_or_else(|e| panic!("{label}: wand failed: {e}"));
        assert!(snap.active, "{label}: wand should select interior");
        assert_eq!(read_sel_alpha(&d_wand, 42, 64), 255, "{label}: wand left interior");
        assert_eq!(
            read_sel_alpha(&d_wand, 80, 64),
            255,
            "{label}: wand must ignore unrelated guide at x=64 and flats strip at x=52"
        );
        assert_eq!(read_sel_alpha(&d_wand, 10, 10), 0, "{label}: wand must stop at ink box");

        // 2. Bucket Fill
        let mut d_bucket = build_stack(folder_ref, ink_ref, true);
        let target = d_bucket.active_layer_id.clone().unwrap();
        let bres = flood_fill_document(
            &mut d_bucket,
            &FloodFillParams {
                x: 42,
                y: 64,
                color: "#22cc66".to_string(),
                tolerance: 10,
                close_gap: 0,
                area_scale: 0,
                anti_alias: false,
                opacity: 1.0,
                refer_mode: FillReferMode::ReferReference,
                boundary_layer_id: None,
                layer_id: Some(target.clone()),
                hidden_layer_ids: Vec::new(),
            },
            None,
        )
        .unwrap_or_else(|e| panic!("{label}: bucket failed: {e}"));
        assert!(bres.modified, "{label}: bucket should modify");
        assert_eq!(read_pixel(&d_bucket, &target, 42, 64), [0x22, 0xcc, 0x66, 255]);
        assert_eq!(read_pixel(&d_bucket, &target, 80, 64), [0x22, 0xcc, 0x66, 255]);
        assert_eq!(read_pixel(&d_bucket, &target, 10, 10)[3], 0);

        // 3. Enclose & Fill
        let mut d_enc = build_stack(folder_ref, ink_ref, true);
        let target_enc = d_enc.active_layer_id.clone().unwrap();
        let eres = enclose_and_fill_document(
            &mut d_enc,
            &EncloseFillParams {
                points: vec![[18.0, 18.0], [110.0, 18.0], [110.0, 110.0], [18.0, 110.0]],
                color: "#22cc66".to_string(),
                tolerance: 10,
                close_gap: 0,
                area_scale: 0,
                anti_alias: false,
                opacity: 1.0,
                refer_mode: FillReferMode::ReferReference,
                enclose_target: EncloseTarget::AllEnclosed,
                layer_id: Some(target_enc.clone()),
                hidden_layer_ids: Vec::new(),
            },
            None,
        )
        .unwrap_or_else(|e| panic!("{label}: enclose failed: {e}"));
        assert!(eres.modified, "{label}: enclose should modify");
        assert_eq!(read_pixel(&d_enc, &target_enc, 42, 64), [0x22, 0xcc, 0x66, 255]);
        assert_eq!(read_pixel(&d_enc, &target_enc, 80, 64), [0x22, 0xcc, 0x66, 255]);
        assert_eq!(read_pixel(&d_enc, &target_enc, 10, 10)[3], 0);

        // 4. Paint Unfilled (clear the flats strip first so paint_unfilled treats interior as unfilled)
        let mut d_pu = build_stack(folder_ref, ink_ref, true);
        let target_pu = d_pu.active_layer_id.clone().unwrap();
        fill_layer_rect(&mut d_pu, &target_pu, 52, 20, 4, 90, [0, 0, 0, 0]);
        let pres = paint_unfilled_document(
            &mut d_pu,
            &PaintUnfilledParams {
                points: vec![[42.0, 46.0], [84.0, 84.0]],
                brush_radius: 10.0,
                color: "#22cc66".to_string(),
                tolerance: 10,
                close_gap: 0,
                area_scale: 0,
                anti_alias: false,
                opacity: 1.0,
                refer_mode: FillReferMode::ReferReference,
                layer_id: Some(target_pu.clone()),
                hidden_layer_ids: Vec::new(),
            },
            None,
        )
        .unwrap_or_else(|e| panic!("{label}: paint_unfilled failed: {e}"));
        assert!(pres.modified, "{label}: paint_unfilled should modify");
        assert_eq!(read_pixel(&d_pu, &target_pu, 42, 64), [0x22, 0xcc, 0x66, 255]);
        assert_eq!(read_pixel(&d_pu, &target_pu, 80, 64), [0x22, 0xcc, 0x66, 255]);
        assert_eq!(read_pixel(&d_pu, &target_pu, 10, 10)[3], 0);

        // Verify all four tools resolved the exact same interior pixels across the entire box.
        for y in 20..108 {
            for x in 20..108 {
                let w_in = read_sel_alpha(&d_wand, x, y) > 0;
                let b_in = read_pixel(&d_bucket, &target, x, y) == [0x22, 0xcc, 0x66, 255];
                let e_in = read_pixel(&d_enc, &target_enc, x, y) == [0x22, 0xcc, 0x66, 255];
                let p_in = read_pixel(&d_pu, &target_pu, x, y) == [0x22, 0xcc, 0x66, 255];
                assert!(
                    w_in == b_in && b_in == e_in && e_in == p_in,
                    "{label}: boundary mismatch at ({x},{y}): wand={w_in}, bucket={b_in}, enclose={e_in}, paint_unfilled={p_in}"
                );
            }
        }
    }

    // Neither marked Reference (and also hidden Reference folder): all four do nothing and return NO_REFERENCE_LAYER_ERROR!
    for (case_label, folder_ref, folder_visible) in [
        ("no-reference", false, true),
        ("hidden-reference-folder", true, false),
    ] {
        let mut doc = build_stack(folder_ref, false, folder_visible);
        let target = doc.active_layer_id.clone().unwrap();

        let w_err = select_magic_wand_with_options(
            &mut doc,
            &WandSelectParams {
                start_x: 42,
                start_y: 64,
                tolerance: 10.0,
                contiguous: true,
                anti_alias: false,
                refer_mode: WandReferMode::Reference,
                mode: SelectionCombineMode::Replace,
                ..Default::default()
            },
            None,
        )
        .expect_err(&format!("{case_label}: wand must refuse when no Reference layer is visible"));
        assert_eq!(w_err, NO_REFERENCE_LAYER_ERROR);
        assert!(doc.selection.is_none(), "{case_label}: wand must not create a selection");

        let b_err = flood_fill_document(
            &mut doc,
            &FloodFillParams {
                x: 42,
                y: 64,
                color: "#22cc66".to_string(),
                tolerance: 10,
                close_gap: 0,
                area_scale: 0,
                anti_alias: false,
                opacity: 1.0,
                refer_mode: FillReferMode::ReferReference,
                boundary_layer_id: None,
                layer_id: Some(target.clone()),
                hidden_layer_ids: Vec::new(),
            },
            None,
        )
        .expect_err(&format!("{case_label}: bucket must refuse"));
        assert_eq!(b_err, NO_REFERENCE_LAYER_ERROR);
        assert_eq!(read_pixel(&doc, &target, 42, 64)[3], 0);

        let e_err = enclose_and_fill_document(
            &mut doc,
            &EncloseFillParams {
                points: vec![[18.0, 18.0], [110.0, 18.0], [110.0, 110.0], [18.0, 110.0]],
                color: "#22cc66".to_string(),
                tolerance: 10,
                close_gap: 0,
                area_scale: 0,
                anti_alias: false,
                opacity: 1.0,
                refer_mode: FillReferMode::ReferReference,
                enclose_target: EncloseTarget::AllEnclosed,
                layer_id: Some(target.clone()),
                hidden_layer_ids: Vec::new(),
            },
            None,
        )
        .expect_err(&format!("{case_label}: enclose must refuse"));
        assert_eq!(e_err, NO_REFERENCE_LAYER_ERROR);
        assert_eq!(read_pixel(&doc, &target, 42, 64)[3], 0);

        let p_err = paint_unfilled_document(
            &mut doc,
            &PaintUnfilledParams {
                points: vec![[42.0, 46.0], [84.0, 84.0]],
                brush_radius: 10.0,
                color: "#22cc66".to_string(),
                tolerance: 10,
                close_gap: 0,
                area_scale: 0,
                anti_alias: false,
                opacity: 1.0,
                refer_mode: FillReferMode::ReferReference,
                layer_id: Some(target.clone()),
                hidden_layer_ids: Vec::new(),
            },
            None,
        )
        .expect_err(&format!("{case_label}: paint_unfilled must refuse"));
        assert_eq!(p_err, NO_REFERENCE_LAYER_ERROR);
        assert_eq!(read_pixel(&doc, &target, 42, 64)[3], 0);
    }
}

#[test]
fn m2_all_four_tools_honor_mask_clipping_opacity_and_adjustment_identically() {
    use crate::selection::{
        select_magic_wand_with_options, SelectionCombineMode, WandReferMode, WandSelectParams,
    };

    // Build a Reference folder with:
    // - An ancestor folder mask that hides a vertical divider at x=64 inside the box,
    // - A clipped overhang layer whose pixels extend across the entire interior (must NEVER block outside base!),
    // - A clipped adjustment layer (Levels) inside the folder.
    let build = || -> Document {
        let mut doc = make_doc("m2-parity", 128, 128, "transparent");
        let flats_id = doc.active_layer_id.clone().unwrap();

        let mut folder = LayerNodeMeta::new_folder("ref-fld", "Ref Folder");
        folder.is_reference = Some(true);
        folder.opacity = 0.8;
        doc.add_layer(folder, Some(0), false, false);
        // Folder mask hides ONLY the interior divider x in 60..68, y in 30..98 so top/bottom box walls stay sealed!
        set_mask_tile_0_0(&mut doc, "ref-fld", |x, y| {
            if (60..68).contains(&x) && (30..98).contains(&y) {
                0
            } else {
                255
            }
        });

        let mut base = LayerNodeMeta::new_raster("ink", "Ink");
        base.parent_id = Some("ref-fld".to_string());
        doc.add_layer(base, Some(1), false, false);
        draw_box_outline(&mut doc, "ink", 24, 24, 103, 103, 3, [0, 0, 0, 255]);
        // Vertical divider inside box masked out by the ancestor folder mask
        fill_layer_rect(&mut doc, "ink", 63, 30, 2, 68, [0, 0, 0, 255]);

        // Zero-opacity horizontal divider inside Reference folder must NOT block any of the four tools!
        let mut zero_op = LayerNodeMeta::new_raster("zero-op", "Zero Opacity");
        zero_op.parent_id = Some("ref-fld".to_string());
        zero_op.opacity = 0.0;
        doc.add_layer(zero_op, Some(1), false, false);
        fill_layer_rect(&mut doc, "zero-op", 26, 63, 76, 3, [0, 0, 0, 255]);

        // Clipped layer above ink paints full canvas red — outside ink's alpha it must NOT block!
        let mut clip = LayerNodeMeta::new_raster("clip", "Clip");
        clip.parent_id = Some("ref-fld".to_string());
        clip.clipped = Some(true);
        doc.add_layer(clip, Some(1), false, false);
        fill_layer_rect(&mut doc, "clip", 0, 0, 128, 128, [255, 0, 0, 255]);

        // Adjustment layer inside the reference folder (Levels)
        let mut adj = LayerNodeMeta::new_raster("adj", "Levels");
        adj.parent_id = Some("ref-fld".to_string());
        adj.layer_type = LayerType::Adjustment;
        adj.adjustment_data = Some(serde_json::json!({
            "type": "levels",
            "blackPoint": 0.0,
            "whitePoint": 255.0,
            "gamma": 1.0,
            "outputMin": 0.0,
            "outputMax": 200.0,
            "channel": "rgb"
        }));
        doc.add_layer(adj, Some(1), false, false);

        doc.active_layer_id = Some(flats_id);
        doc
    };

    // Wand
    let mut d_wand = build();
    let snap = select_magic_wand_with_options(
        &mut d_wand,
        &WandSelectParams {
            start_x: 40,
            start_y: 64,
            tolerance: 10.0,
            contiguous: true,
            anti_alias: false,
            refer_mode: WandReferMode::Reference,
            mode: SelectionCombineMode::Replace,
            ..Default::default()
        },
        None,
    )
    .unwrap();
    assert!(snap.active);
    assert_eq!(read_sel_alpha(&d_wand, 40, 64), 255, "wand must not be blocked by clipped overhang");
    assert_eq!(read_sel_alpha(&d_wand, 85, 64), 255, "wand must honor ancestor folder mask hiding divider");
    assert_eq!(read_sel_alpha(&d_wand, 10, 10), 0, "wand must still stop at unmasked ink box");

    // Bucket
    let mut d_bucket = build();
    let target = d_bucket.active_layer_id.clone().unwrap();
    assert!(
        flood_fill_document(
            &mut d_bucket,
            &FloodFillParams {
                x: 40,
                y: 64,
                color: "#1199dd".to_string(),
                tolerance: 10,
                close_gap: 0,
                area_scale: 0,
                anti_alias: false,
                opacity: 1.0,
                refer_mode: FillReferMode::ReferReference,
                boundary_layer_id: None,
                layer_id: Some(target.clone()),
                hidden_layer_ids: Vec::new(),
            },
            None,
        )
        .unwrap()
        .modified
    );
    assert_eq!(read_pixel(&d_bucket, &target, 85, 64), [0x11, 0x99, 0xdd, 255]);
    assert_eq!(read_pixel(&d_bucket, &target, 10, 10)[3], 0);

    // Enclose & Fill
    let mut d_enc = build();
    let target_e = d_enc.active_layer_id.clone().unwrap();
    assert!(
        enclose_and_fill_document(
            &mut d_enc,
            &EncloseFillParams {
                points: vec![[14.0, 14.0], [114.0, 14.0], [114.0, 114.0], [14.0, 114.0]],
                color: "#1199dd".to_string(),
                tolerance: 10,
                close_gap: 0,
                area_scale: 0,
                anti_alias: false,
                opacity: 1.0,
                refer_mode: FillReferMode::ReferReference,
                enclose_target: EncloseTarget::AllEnclosed,
                layer_id: Some(target_e.clone()),
                hidden_layer_ids: Vec::new(),
            },
            None,
        )
        .unwrap()
        .modified
    );
    assert_eq!(read_pixel(&d_enc, &target_e, 85, 64), [0x11, 0x99, 0xdd, 255]);
    assert_eq!(read_pixel(&d_enc, &target_e, 10, 10)[3], 0);

    // Paint Unfilled
    let mut d_pu = build();
    let target_p = d_pu.active_layer_id.clone().unwrap();
    assert!(
        paint_unfilled_document(
            &mut d_pu,
            &PaintUnfilledParams {
                points: vec![[40.0, 46.0], [88.0, 86.0]],
                brush_radius: 12.0,
                color: "#1199dd".to_string(),
                tolerance: 10,
                close_gap: 0,
                area_scale: 0,
                anti_alias: false,
                opacity: 1.0,
                refer_mode: FillReferMode::ReferReference,
                layer_id: Some(target_p.clone()),
                hidden_layer_ids: Vec::new(),
            },
            None,
        )
        .unwrap()
        .modified
    );
    assert_eq!(read_pixel(&d_pu, &target_p, 85, 64), [0x11, 0x99, 0xdd, 255]);
    assert_eq!(read_pixel(&d_pu, &target_p, 10, 10)[3], 0);
}

/// Sketches are often turned down to a faint guide. Picked as the boundary, alone or as a folder,
/// their lines hold as well as at full strength.
#[test]
fn a_faint_layer_or_folder_picked_as_the_boundary_still_holds() {
    use crate::selection::{select_magic_wand_with_options, WandReferMode, WandSelectParams};
    for (named, how) in ["sketch", "folder"].into_iter().flat_map(|n| ["named", "reference", "selected"].map(|h| (n, h))) {
        let mut doc = make_doc("faint", 128, 128, "transparent");
        let mut folder = LayerNodeMeta::new_folder("folder", "Rough");
        folder.opacity = 0.1;
        folder.is_reference = Some(how == "reference" && named == "folder");
        doc.add_layer(folder, Some(0), false, false);
        let mut sketch = LayerNodeMeta::new_raster("sketch", "Sketch");
        sketch.is_reference = Some(how == "reference" && named == "sketch");
        sketch.parent_id = Some("folder".to_string());
        // Inside a picked folder a layer's own opacity still counts.
        sketch.opacity = if named == "sketch" { 0.1 } else { 1.0 };
        doc.add_layer(sketch, Some(1), false, false);
        draw_box_outline(&mut doc, "sketch", 24, 24, 103, 103, 3, [0, 0, 0, 255]);
        let picked = select_magic_wand_with_options(
            &mut doc,
            &WandSelectParams {
                start_x: 64,
                start_y: 64,
                boundary_layer_id: (how == "named").then(|| named.to_string()),
                selected_layer_ids: vec![named.to_string()],
                refer_mode: if how == "reference" { WandReferMode::Reference } else { WandReferMode::Selected },
                ..Default::default()
            },
            None,
        )
        .unwrap();
        let bounds = picked.bounds;
        assert!(
            picked.active && bounds.x >= 24 && bounds.y >= 24 && bounds.width <= 80 && bounds.height <= 80,
            "{named}, {how}: the selection leaked out of the box: {bounds:?}"
        );
    }
}

#[test]
fn m2_wand_close_gap_closes_break_preserves_narrow_tips_and_grows_under_ink() {
    use crate::selection::{
        select_magic_wand_with_options, SelectionCombineMode, WandReferMode, WandSelectParams,
    };

    let mut doc = make_doc("m2-wand-gap", 128, 128, "transparent");
    let line_id = doc.active_layer_id.clone().unwrap();

    // Polygon with 4px top/bottom walls, 6px right-wall break at y=[61..=66], and sharp left V-tip at (24, 64).
    let mut buf = vec![0u8; 128 * 128 * 4];
    let mut set_black = |x: i32, y: i32| {
        if (0..128).contains(&x) && (0..128).contains(&y) {
            let o = (y as usize * 128 + x as usize) * 4;
            buf[o..o + 4].copy_from_slice(&[0, 0, 0, 255]);
        }
    };
    for x in 50..=90 {
        for t in 0..4 {
            set_black(x, 30 - t);
            set_black(x, 98 + t);
        }
    }
    for y in 27..=101 {
        if (61..=66).contains(&y) {
            continue;
        }
        set_black(90, y);
        set_black(91, y);
    }
    for step in 0..=80 {
        let t = step as f32 / 80.0;
        let x = (24.0 + (50.0 - 24.0) * t).round() as i32;
        let yt = (64.0 + (30.0 - 64.0) * t).round() as i32;
        let yb = (64.0 + (98.0 - 64.0) * t).round() as i32;
        for d in -1..=0 {
            set_black(x, yt + d);
            set_black(x, yb - d);
        }
    }
    doc.layer_mut(&line_id)
        .unwrap()
        .grid
        .write_rgba8_rect(&buf, RectI32::new(0, 0, 128, 128), 128, None)
        .unwrap();

    // 1. Default (close_gap=0, area_scale=0): leaks through the 6px break just like before.
    select_magic_wand_with_options(
        &mut doc,
        &WandSelectParams {
            start_x: 65,
            start_y: 64,
            tolerance: 10.0,
            contiguous: true,
            anti_alias: false,
            close_gap: 0,
            area_scale: 0,
            refer_mode: WandReferMode::Active,
            mode: SelectionCombineMode::Replace,
            ..Default::default()
        },
        None,
    )
    .unwrap();
    assert_eq!(read_sel_alpha(&doc, 110, 64), 255, "default close_gap=0 keeps legacy leak");

    // 2. close_gap=6: closes the 6px break, recovers narrow interior V-tip, zero exterior leak!
    select_magic_wand_with_options(
        &mut doc,
        &WandSelectParams {
            start_x: 65,
            start_y: 64,
            tolerance: 10.0,
            contiguous: true,
            anti_alias: false,
            close_gap: 6,
            area_scale: 0,
            refer_mode: WandReferMode::Active,
            mode: SelectionCombineMode::Replace,
            ..Default::default()
        },
        None,
    )
    .unwrap();
    assert_eq!(read_sel_alpha(&doc, 65, 64), 255, "interior selected");
    assert_eq!(
        read_sel_alpha(&doc, 28, 64),
        255,
        "narrow V-tip must stay selected with close_gap"
    );
    assert_eq!(read_sel_alpha(&doc, 70, 30), 0, "without area_scale, ink line itself is not selected");
    for y in 0..128 {
        for x in 92..128 {
            assert_eq!(
                read_sel_alpha(&doc, x, y),
                0,
                "close_gap must prevent leak or nub at ({x},{y})"
            );
        }
    }

    // 3. close_gap=6 + area_scale=2: grows under the 4px ink wall up to centerline, never bleeds past!
    select_magic_wand_with_options(
        &mut doc,
        &WandSelectParams {
            start_x: 65,
            start_y: 64,
            tolerance: 10.0,
            contiguous: true,
            anti_alias: false,
            close_gap: 6,
            area_scale: 2,
            refer_mode: WandReferMode::Active,
            mode: SelectionCombineMode::Replace,
            ..Default::default()
        },
        None,
    )
    .unwrap();
    assert_eq!(
        read_sel_alpha(&doc, 70, 30),
        255,
        "area_scale=+2 must grow selection under inner edge of ink"
    );
    assert_eq!(
        read_sel_alpha(&doc, 70, 29),
        255,
        "area_scale=+2 must reach medial centerline of 4px ink"
    );
    assert_eq!(
        read_sel_alpha(&doc, 70, 26),
        0,
        "centerline guard must never bleed past ink to exterior"
    );
    assert_eq!(read_sel_alpha(&doc, 110, 64), 0, "exterior still unselected");
}

#[test]
fn m2_selected_layers_and_folders_source_ignores_unrelated_visible_layers() {
    use crate::selection::{
        select_magic_wand_with_options, SelectionCombineMode, WandReferMode, WandSelectParams,
    };
    use crate::tools::fill::{
        enclose_and_fill_document_with_boundary, flood_fill_document_with_selected,
        paint_unfilled_document_with_boundary,
    };

    let build = || -> Document {
        let mut doc = make_doc("m2-selected", 128, 128, "transparent");
        let flats_id = doc.active_layer_id.clone().unwrap();

        let folder = LayerNodeMeta::new_folder("lines-folder", "Lines Folder");
        doc.add_layer(folder, Some(0), false, false);

        let mut ink = LayerNodeMeta::new_raster("ink", "Ink");
        ink.parent_id = Some("lines-folder".to_string());
        doc.add_layer(ink, Some(1), false, false);
        draw_box_outline(&mut doc, "ink", 28, 28, 99, 99, 3, [0, 0, 0, 255]);

        // Hidden draft inside the selected folder must NOT block!
        let mut hidden_draft = LayerNodeMeta::new_raster("draft", "Draft");
        hidden_draft.parent_id = Some("lines-folder".to_string());
        hidden_draft.visible = false;
        doc.add_layer(hidden_draft, Some(1), false, false);
        fill_layer_rect(&mut doc, "draft", 63, 20, 3, 90, [0, 0, 0, 255]);

        // Unrelated visible guide outside the selected folder must be ignored!
        let guide = LayerNodeMeta::new_raster("guide", "Guide");
        doc.add_layer(guide, Some(0), false, false);
        fill_layer_rect(&mut doc, "guide", 63, 10, 3, 108, [255, 0, 255, 255]);

        doc.active_layer_id = Some(flats_id);
        doc
    };

    let sel_ids = vec!["lines-folder".to_string()];

    // 1. Wand Selected
    let mut d_wand = build();
    select_magic_wand_with_options(
        &mut d_wand,
        &WandSelectParams {
            start_x: 42,
            start_y: 64,
            tolerance: 10.0,
            contiguous: true,
            anti_alias: false,
            refer_mode: WandReferMode::Selected,
            selected_layer_ids: sel_ids.clone(),
            mode: SelectionCombineMode::Replace,
            ..Default::default()
        },
        None,
    )
    .unwrap();
    assert_eq!(read_sel_alpha(&d_wand, 42, 64), 255);
    assert_eq!(read_sel_alpha(&d_wand, 80, 64), 255, "wand selected must ignore unrelated guide");
    assert_eq!(read_sel_alpha(&d_wand, 10, 10), 0);

    // 2. Bucket Selected
    let mut d_bucket = build();
    let target = d_bucket.active_layer_id.clone().unwrap();
    assert!(
        flood_fill_document_with_selected(
            &mut d_bucket,
            &FloodFillParams {
                x: 42,
                y: 64,
                color: "#33bb55".to_string(),
                tolerance: 10,
                close_gap: 0,
                area_scale: 0,
                anti_alias: false,
                opacity: 1.0,
                refer_mode: FillReferMode::ReferSelected,
                boundary_layer_id: None,
                layer_id: Some(target.clone()),
                hidden_layer_ids: Vec::new(),
            },
            &sel_ids,
            None,
        )
        .unwrap()
        .modified
    );
    assert_eq!(read_pixel(&d_bucket, &target, 80, 64), [0x33, 0xbb, 0x55, 255]);
    assert_eq!(read_pixel(&d_bucket, &target, 10, 10)[3], 0);

    // 3. Enclose & Fill Selected
    let mut d_enc = build();
    let target_e = d_enc.active_layer_id.clone().unwrap();
    assert!(
        enclose_and_fill_document_with_boundary(
            &mut d_enc,
            &EncloseFillParams {
                points: vec![[18.0, 18.0], [110.0, 18.0], [110.0, 110.0], [18.0, 110.0]],
                color: "#33bb55".to_string(),
                tolerance: 10,
                close_gap: 0,
                area_scale: 0,
                anti_alias: false,
                opacity: 1.0,
                refer_mode: FillReferMode::ReferSelected,
                enclose_target: EncloseTarget::AllEnclosed,
                layer_id: Some(target_e.clone()),
                hidden_layer_ids: Vec::new(),
            },
            None,
            &sel_ids,
            None,
        )
        .unwrap()
        .modified
    );
    assert_eq!(read_pixel(&d_enc, &target_e, 80, 64), [0x33, 0xbb, 0x55, 255]);
    assert_eq!(read_pixel(&d_enc, &target_e, 10, 10)[3], 0);

    // 4. Paint Unfilled Selected
    let mut d_pu = build();
    let target_p = d_pu.active_layer_id.clone().unwrap();
    assert!(
        paint_unfilled_document_with_boundary(
            &mut d_pu,
            &PaintUnfilledParams {
                points: vec![[42.0, 46.0], [84.0, 84.0]],
                brush_radius: 10.0,
                color: "#33bb55".to_string(),
                tolerance: 10,
                close_gap: 0,
                area_scale: 0,
                anti_alias: false,
                opacity: 1.0,
                refer_mode: FillReferMode::ReferSelected,
                layer_id: Some(target_p.clone()),
                hidden_layer_ids: Vec::new(),
            },
            None,
            &sel_ids,
            None,
        )
        .unwrap()
        .modified
    );
    assert_eq!(read_pixel(&d_pu, &target_p, 80, 64), [0x33, 0xbb, 0x55, 255]);
    assert_eq!(read_pixel(&d_pu, &target_p, 10, 10)[3], 0);
}

#[test]
fn m2_boundary_layer_id_folder_works_for_wand_bucket_enclose_and_paint_unfilled() {
    use crate::selection::{
        select_magic_wand_with_options, SelectionCombineMode, WandReferMode, WandSelectParams,
    };
    use crate::tools::fill::{
        enclose_and_fill_document_with_boundary, paint_unfilled_document_with_boundary,
    };

    let build = || -> Document {
        let mut doc = make_doc("m2-folder-boundary", 128, 128, "transparent");
        let flats_id = doc.active_layer_id.clone().unwrap();

        // Folder NOT marked Reference, containing two children that together enclose a box!
        let folder = LayerNodeMeta::new_folder("line-group", "Line Group");
        doc.add_layer(folder, Some(0), false, false);

        let mut top_half = LayerNodeMeta::new_raster("top-lines", "Top Lines");
        top_half.parent_id = Some("line-group".to_string());
        doc.add_layer(top_half, Some(1), false, false);
        fill_layer_rect(&mut doc, "top-lines", 28, 28, 72, 3, [0, 0, 0, 255]);
        fill_layer_rect(&mut doc, "top-lines", 28, 28, 3, 38, [0, 0, 0, 255]);
        fill_layer_rect(&mut doc, "top-lines", 97, 28, 3, 38, [0, 0, 0, 255]);

        let mut bot_half = LayerNodeMeta::new_raster("bot-lines", "Bot Lines");
        bot_half.parent_id = Some("line-group".to_string());
        doc.add_layer(bot_half, Some(1), false, false);
        fill_layer_rect(&mut doc, "bot-lines", 28, 97, 72, 3, [0, 0, 0, 255]);
        fill_layer_rect(&mut doc, "bot-lines", 28, 62, 3, 38, [0, 0, 0, 255]);
        fill_layer_rect(&mut doc, "bot-lines", 97, 62, 3, 38, [0, 0, 0, 255]);

        // Unrelated visible guide splitting the box at x=64
        let guide = LayerNodeMeta::new_raster("guide", "Guide");
        doc.add_layer(guide, Some(0), false, false);
        fill_layer_rect(&mut doc, "guide", 63, 10, 3, 108, [255, 80, 0, 255]);

        doc.active_layer_id = Some(flats_id);
        doc
    };

    // 1. Wand with boundary_layer_id = folder
    let mut d_wand = build();
    select_magic_wand_with_options(
        &mut d_wand,
        &WandSelectParams {
            start_x: 42,
            start_y: 64,
            tolerance: 10.0,
            contiguous: true,
            anti_alias: false,
            refer_mode: WandReferMode::Active,
            boundary_layer_id: Some("line-group".to_string()),
            mode: SelectionCombineMode::Replace,
            ..Default::default()
        },
        None,
    )
    .unwrap();
    assert_eq!(read_sel_alpha(&d_wand, 42, 64), 255);
    assert_eq!(read_sel_alpha(&d_wand, 80, 64), 255, "wand folder boundary ignores guide");
    assert_eq!(read_sel_alpha(&d_wand, 10, 10), 0, "wand folder boundary closes box across both children");

    // 2. Bucket Fill with boundary_layer_id = folder
    let mut d_bucket = build();
    let target = d_bucket.active_layer_id.clone().unwrap();
    assert!(
        flood_fill_document(
            &mut d_bucket,
            &FloodFillParams {
                x: 42,
                y: 64,
                color: "#dd5522".to_string(),
                tolerance: 10,
                close_gap: 0,
                area_scale: 0,
                anti_alias: false,
                opacity: 1.0,
                refer_mode: FillReferMode::ReferAll,
                boundary_layer_id: Some("line-group".to_string()),
                layer_id: Some(target.clone()),
                hidden_layer_ids: Vec::new(),
            },
            None,
        )
        .unwrap()
        .modified
    );
    assert_eq!(read_pixel(&d_bucket, &target, 80, 64), [0xdd, 0x55, 0x22, 255]);
    assert_eq!(read_pixel(&d_bucket, &target, 10, 10)[3], 0);

    // 3. Enclose & Fill with boundary_layer_id = folder
    let mut d_enc = build();
    let target_e = d_enc.active_layer_id.clone().unwrap();
    assert!(
        enclose_and_fill_document_with_boundary(
            &mut d_enc,
            &EncloseFillParams {
                points: vec![[18.0, 18.0], [110.0, 18.0], [110.0, 110.0], [18.0, 110.0]],
                color: "#dd5522".to_string(),
                tolerance: 10,
                close_gap: 0,
                area_scale: 0,
                anti_alias: false,
                opacity: 1.0,
                refer_mode: FillReferMode::ReferAll,
                enclose_target: EncloseTarget::AllEnclosed,
                layer_id: Some(target_e.clone()),
                hidden_layer_ids: Vec::new(),
            },
            Some("line-group"),
            &[],
            None,
        )
        .unwrap()
        .modified
    );
    assert_eq!(read_pixel(&d_enc, &target_e, 80, 64), [0xdd, 0x55, 0x22, 255]);
    assert_eq!(read_pixel(&d_enc, &target_e, 10, 10)[3], 0);

    // 4. Paint Unfilled (brushRadius) with boundary_layer_id = folder
    let mut d_pu = build();
    let target_p = d_pu.active_layer_id.clone().unwrap();
    assert!(
        paint_unfilled_document_with_boundary(
            &mut d_pu,
            &PaintUnfilledParams {
                points: vec![[42.0, 46.0], [84.0, 84.0]],
                brush_radius: 10.0,
                color: "#dd5522".to_string(),
                tolerance: 10,
                close_gap: 0,
                area_scale: 0,
                anti_alias: false,
                opacity: 1.0,
                refer_mode: FillReferMode::ReferAll,
                layer_id: Some(target_p.clone()),
                hidden_layer_ids: Vec::new(),
            },
            Some("line-group"),
            &[],
            None,
        )
        .unwrap()
        .modified
    );
    assert_eq!(read_pixel(&d_pu, &target_p, 80, 64), [0xdd, 0x55, 0x22, 255]);
    assert_eq!(read_pixel(&d_pu, &target_p, 10, 10)[3], 0);
}
