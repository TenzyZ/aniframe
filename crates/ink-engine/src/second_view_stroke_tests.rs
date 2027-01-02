//! End-to-end tests for Second View document-space strokes (`backend = 5`).

use crate::brush::NativeBrushConfig;
use crate::document::{CanvasColorMode, CanvasDimensions};
use crate::engine::{EngineConfig, EngineHandle};
use crate::ring::InputProducers;
use crate::tiles::RectI32;
use crate::types::{
    CameraState, EngineCommand, EngineEvent, GpuInitPreferences, InteractionPolicy,
    NativeInputSample, NativeNavEvent, NativeToolKind, SurfaceTarget, UiRect, ViewportRect,
    INPUT_BACKEND_SECOND_VIEW,
};
use std::time::{Duration, Instant};

const TEST_VIEW_BACKEND: u8 = INPUT_BACKEND_SECOND_VIEW;

fn spawn_test_cpu_engine(doc_w: u32, doc_h: u32) -> (EngineHandle, InputProducers) {
    let (handle, producers) = EngineHandle::spawn(
        SurfaceTarget::Headless {
            width: doc_w,
            height: doc_h,
        },
        EngineConfig {
            doc_width: doc_w,
            doc_height: doc_h,
            gpu_preferences: GpuInitPreferences {
                force_cpu_renderer: true,
                ..Default::default()
            },
            ..Default::default()
        },
    )
    .expect("CPU renderer must start without any GPU");
    {
        let docs = handle.documents();
        let mut mgr = docs.write();
        mgr.create_document(
            "sv-doc",
            "Second View Doc",
            CanvasDimensions {
                width: doc_w,
                height: doc_h,
                dpi: 72,
            },
            CanvasColorMode::Color,
            "#ffffff",
            60.0,
        );
    }
    handle.send_command(EngineCommand::SyncActiveDocument);
    handle.send_command(EngineCommand::SetVisible(true));
    handle.send_command(EngineCommand::SetViewport(ViewportRect {
        x_px: 0,
        y_px: 0,
        width_px: doc_w,
        height_px: doc_h,
        dpr: 1.0,
    }));
    handle.send_command(EngineCommand::SetCamera(CameraState {
        pan_x: doc_w as f32 * 0.5,
        pan_y: doc_h as f32 * 0.5,
        zoom: 1.0,
        rotation: 0.0,
        flip_x: false,
        flip_y: false,
    }));
    handle.send_command(EngineCommand::SetFullBrushConfig(Box::new(NativeBrushConfig {
        fg_color: [0.1, 0.45, 0.9],
        size: 20.0,
        hardness: 0.9,
        spacing: 0.15,
        stabilization: 0.35,
        smoothing: false,
        post_correction: 0,
        ..Default::default()
    })));
    std::thread::sleep(Duration::from_millis(60));
    (handle, producers)
}

fn read_active_layer_rgba(handle: &EngineHandle, w: u32, h: u32) -> Vec<u8> {
    let docs = handle.documents();
    let mgr = docs.read();
    let doc = mgr.active_document().expect("active doc");
    let layer = doc.active_layer().expect("active layer");
    layer
        .grid
        .read_rgba8_rect(RectI32::new(0, 0, w, h), false, None)
        .expect("read rgba")
}

fn read_pixel(handle: &EngineHandle, x: i32, y: i32) -> [u8; 4] {
    let docs = handle.documents();
    let mgr = docs.read();
    let doc = mgr.active_document().expect("active doc");
    let layer = doc.active_layer().expect("active layer");
    let rgba = layer
        .grid
        .read_rgba8_rect(RectI32::new(x, y, 1, 1), false, None)
        .expect("read pixel");
    [rgba[0], rgba[1], rgba[2], rgba[3]]
}

fn wait_for_commit(handle: &EngineHandle, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if handle
            .events()
            .try_iter()
            .any(|ev| matches!(ev, EngineEvent::StrokeCommitted { .. }))
        {
            return true;
        }
        std::thread::sleep(Duration::from_millis(8));
    }
    false
}

fn wait_for_stroke_active(handle: &EngineHandle, expected: bool, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if handle.is_stroke_active() == expected {
            return true;
        }
        std::thread::sleep(Duration::from_millis(6));
    }
    handle.is_stroke_active() == expected
}

#[test]
fn second_view_stroke_paints_exact_doc_position_pixel_identical_and_undoes_in_one_step() {
    let doc_w = 512u32;
    let doc_h = 512u32;
    let base_ts = 10_000.0f64;

    // 1. Reference stroke drawn from the main view at zoom 1, unrotated, unflipped.
    let (main_handle, mut main_prod) = spawn_test_cpu_engine(doc_w, doc_h);
    for _ in main_handle.events().try_iter() {}

    let pts: Vec<(f32, f32, f32, u8)> = (0..=10)
        .map(|i| {
            let t = i as f32 / 10.0;
            let x = 80.0 + t * 280.0;
            let y = 90.0 + t * 200.0;
            let p = if i == 10 { 0.0 } else { 0.4 + 0.5 * (t * std::f32::consts::PI).sin() };
            let phase = if i == 0 {
                1
            } else if i == 10 {
                3
            } else {
                2
            };
            (x, y, p, phase)
        })
        .collect();

    for (i, &(x, y, p, phase)) in pts.iter().enumerate() {
        assert!(main_prod.wintab.push(NativeInputSample {
            phys_x: x,
            phys_y: y,
            pressure: p,
            tilt_x: 20.0,
            tilt_y: -15.0,
            twist: 35.0,
            timestamp_ms: base_ts + i as f64 * 8.0,
            buttons: if phase == 3 { 0 } else { 1 },
            phase,
            backend: 1,
        }));
    }
    assert!(
        wait_for_commit(&main_handle, Duration::from_secs(5)),
        "main-view reference stroke must commit"
    );
    let rgba_main = read_active_layer_rgba(&main_handle, doc_w, doc_h);
    assert!(
        rgba_main.iter().any(|&b| b > 0),
        "reference stroke must paint non-empty pixels"
    );
    main_handle.shutdown();

    // 2. Backend-5 stroke while main view is heavily zoomed, rotated, flipped, panned, AND occluded.
    let (view_handle, mut view_prod) = spawn_test_cpu_engine(doc_w, doc_h);
    view_handle.send_command(EngineCommand::SetCamera(CameraState {
        pan_x: 920.0,
        pan_y: -410.0,
        zoom: 3.75,
        rotation: 47.5,
        flip_x: true,
        flip_y: true,
    }));
    // Cover the entire main viewport with an occlusion rect (simulating docked/floating Second View).
    view_handle.send_command(EngineCommand::SetOccludedRects(vec![UiRect {
        x: 0.0,
        y: 0.0,
        width: doc_w as f32,
        height: doc_h as f32,
    }]));
    std::thread::sleep(Duration::from_millis(60));
    for _ in view_handle.events().try_iter() {}

    for (i, &(x, y, p, phase)) in pts.iter().enumerate() {
        assert!(view_prod.winink.push(NativeInputSample {
            phys_x: x,
            phys_y: y,
            pressure: p,
            tilt_x: 20.0,
            tilt_y: -15.0,
            twist: 35.0,
            timestamp_ms: base_ts + i as f64 * 8.0,
            buttons: if phase == 3 { 0 } else { 1 },
            phase,
            backend: TEST_VIEW_BACKEND,
        }));
    }
    assert!(
        wait_for_commit(&view_handle, Duration::from_secs(5)),
        "second-view backend-5 stroke must commit even when main viewport is occluded/transformed"
    );

    let rgba_view = read_active_layer_rgba(&view_handle, doc_w, doc_h);
    assert_eq!(
        rgba_view, rgba_main,
        "backend-5 stroke with main view zoomed/rotated/flipped must be pixel-identical to main-view stroke at zoom 1"
    );

    // 3. One-step undo removes the entire stroke cleanly.
    {
        let docs = view_handle.documents();
        let mut mgr = docs.write();
        let doc = mgr.active_document_mut().expect("active doc");
        let change = doc.undo();
        assert!(
            !change.changed_layer_ids.is_empty(),
            "single undo must revert the backend-5 stroke"
        );
    }
    let rgba_after_undo = read_active_layer_rgba(&view_handle, doc_w, doc_h);
    assert!(
        rgba_after_undo.iter().all(|&b| b == 0),
        "single undo must restore completely blank layer"
    );

    view_handle.shutdown();
}

#[test]
fn second_view_stroke_refused_when_modal_open_and_allowed_when_closed() {
    let (handle, mut prod) = spawn_test_cpu_engine(512, 512);
    handle.send_command(EngineCommand::SetInteractionPolicy(InteractionPolicy {
        active_tool: NativeToolKind::Brush,
        native_stroke_enabled: true,
        modal_open: true,
        ..Default::default()
    }));
    std::thread::sleep(Duration::from_millis(60));
    for _ in handle.events().try_iter() {}

    let t0 = 20_000.0f64;
    for (i, phase) in [1u8, 2, 2, 3].into_iter().enumerate() {
        assert!(prod.winink.push(NativeInputSample {
            phys_x: 120.0 + i as f32 * 30.0,
            phys_y: 200.0,
            pressure: if phase == 3 { 0.0 } else { 0.9 },
            tilt_x: 0.0,
            tilt_y: 0.0,
            twist: 0.0,
            timestamp_ms: t0 + i as f64 * 8.0,
            buttons: if phase == 3 { 0 } else { 1 },
            phase,
            backend: TEST_VIEW_BACKEND,
        }));
    }

    assert!(
        !wait_for_commit(&handle, Duration::from_millis(250)),
        "backend-5 stroke must be refused while a modal is open"
    );
    assert_eq!(read_pixel(&handle, 150, 200)[3], 0, "no pixels may be painted while modal is open");

    // Closing the modal allows backend-5 drawing again.
    handle.send_command(EngineCommand::SetInteractionPolicy(InteractionPolicy {
        active_tool: NativeToolKind::Brush,
        native_stroke_enabled: true,
        modal_open: false,
        ..Default::default()
    }));
    std::thread::sleep(Duration::from_millis(60));
    for _ in handle.events().try_iter() {}

    let t1 = 21_000.0f64;
    for (i, phase) in [1u8, 2, 2, 3].into_iter().enumerate() {
        assert!(prod.winink.push(NativeInputSample {
            phys_x: 120.0 + i as f32 * 30.0,
            phys_y: 200.0,
            pressure: if phase == 3 { 0.0 } else { 0.9 },
            tilt_x: 0.0,
            tilt_y: 0.0,
            twist: 0.0,
            timestamp_ms: t1 + i as f64 * 8.0,
            buttons: if phase == 3 { 0 } else { 1 },
            phase,
            backend: TEST_VIEW_BACKEND,
        }));
    }
    assert!(
        wait_for_commit(&handle, Duration::from_secs(5)),
        "backend-5 stroke must commit once modal closes"
    );
    assert!(read_pixel(&handle, 150, 200)[3] > 180);

    handle.shutdown();
}

#[test]
fn other_backends_cannot_steal_or_end_active_second_view_stroke() {
    let (handle, mut prod) = spawn_test_cpu_engine(512, 512);
    for _ in handle.events().try_iter() {}

    let t0 = 30_000.0f64;
    assert!(prod.winink.push(NativeInputSample {
        phys_x: 80.0,
        phys_y: 180.0,
        pressure: 0.9,
        tilt_x: 0.0,
        tilt_y: 0.0,
        twist: 0.0,
        timestamp_ms: t0,
        buttons: 1,
        phase: 1,
        backend: TEST_VIEW_BACKEND,
    }));
    assert!(prod.winink.push(NativeInputSample {
        phys_x: 160.0,
        phys_y: 180.0,
        pressure: 0.9,
        tilt_x: 0.0,
        tilt_y: 0.0,
        twist: 0.0,
        timestamp_ms: t0 + 8.0,
        buttons: 1,
        phase: 2,
        backend: TEST_VIEW_BACKEND,
    }));
    assert!(
        wait_for_stroke_active(&handle, true, Duration::from_secs(3)),
        "backend-5 stroke must become active"
    );

    // Fire competing mouse, hover, WinTab, Windows Ink (including leave phase 4), and touch samples.
    assert!(prod.nav.push(NativeNavEvent::Hover {
        phys_x: 400.0,
        phys_y: 400.0,
        timestamp_ms: t0 + 12.0,
    }));
    for (j, phase) in [1u8, 2, 3].into_iter().enumerate() {
        assert!(prod.nav.push(NativeNavEvent::MouseDraw {
            phys_x: 400.0 + j as f32 * 10.0,
            phys_y: 400.0,
            phase,
            shift_held: false,
            alt_held: false,
            timestamp_ms: t0 + 16.0 + j as f64 * 4.0,
        }));
    }
    for (j, phase) in [1u8, 2, 3, 4].into_iter().enumerate() {
        assert!(prod.wintab.push(NativeInputSample {
            phys_x: 400.0 + j as f32 * 10.0,
            phys_y: 400.0,
            pressure: if phase >= 3 { 0.0 } else { 0.9 },
            tilt_x: 0.0,
            tilt_y: 0.0,
            twist: 0.0,
            timestamp_ms: t0 + 32.0 + j as f64 * 4.0,
            buttons: if phase >= 3 { 0 } else { 1 },
            phase,
            backend: 1,
        }));
    }
    for (j, phase) in [1u8, 2, 3, 4].into_iter().enumerate() {
        assert!(prod.winink.push(NativeInputSample {
            phys_x: 400.0 + j as f32 * 10.0,
            phys_y: 400.0,
            pressure: if phase >= 3 { 0.0 } else { 0.9 },
            tilt_x: 0.0,
            tilt_y: 0.0,
            twist: 0.0,
            timestamp_ms: t0 + 52.0 + j as f64 * 4.0,
            buttons: if phase >= 3 { 0 } else { 1 },
            phase,
            backend: 2,
        }));
    }
    assert!(prod.winink.push(NativeInputSample {
        phys_x: 400.0,
        phys_y: 400.0,
        pressure: 0.9,
        tilt_x: 0.0,
        tilt_y: 0.0,
        twist: 0.0,
        timestamp_ms: t0 + 72.0,
        buttons: 1,
        phase: 1,
        backend: 4,
    }));

    assert!(
        !wait_for_commit(&handle, Duration::from_millis(200)),
        "competing backends must NOT end or commit an active backend-5 stroke"
    );
    assert!(
        handle.is_stroke_active(),
        "backend-5 stroke must remain active after competing backend events"
    );

    // Finish the backend-5 stroke cleanly.
    assert!(prod.winink.push(NativeInputSample {
        phys_x: 340.0,
        phys_y: 180.0,
        pressure: 0.9,
        tilt_x: 0.0,
        tilt_y: 0.0,
        twist: 0.0,
        timestamp_ms: t0 + 88.0,
        buttons: 1,
        phase: 2,
        backend: TEST_VIEW_BACKEND,
    }));
    assert!(prod.winink.push(NativeInputSample {
        phys_x: 340.0,
        phys_y: 180.0,
        pressure: 0.0,
        tilt_x: 0.0,
        tilt_y: 0.0,
        twist: 0.0,
        timestamp_ms: t0 + 96.0,
        buttons: 0,
        phase: 3,
        backend: TEST_VIEW_BACKEND,
    }));
    assert!(
        wait_for_commit(&handle, Duration::from_secs(5)),
        "backend-5 stroke must commit on its own phase 3"
    );

    assert!(
        read_pixel(&handle, 300, 180)[3] > 180,
        "backend-5 continuation after competing events must be painted"
    );
    assert_eq!(
        read_pixel(&handle, 400, 400)[3],
        0,
        "competing mouse/pen/touch samples must not paint stray pixels"
    );

    handle.shutdown();
}

#[test]
fn second_view_cannot_start_while_another_backend_owns_stroke() {
    let (handle, mut prod) = spawn_test_cpu_engine(512, 512);
    for _ in handle.events().try_iter() {}

    let t0 = 40_000.0f64;
    assert!(prod.wintab.push(NativeInputSample {
        phys_x: 80.0,
        phys_y: 100.0,
        pressure: 0.9,
        tilt_x: 0.0,
        tilt_y: 0.0,
        twist: 0.0,
        timestamp_ms: t0,
        buttons: 1,
        phase: 1,
        backend: 1,
    }));
    assert!(prod.wintab.push(NativeInputSample {
        phys_x: 150.0,
        phys_y: 100.0,
        pressure: 0.9,
        tilt_x: 0.0,
        tilt_y: 0.0,
        twist: 0.0,
        timestamp_ms: t0 + 8.0,
        buttons: 1,
        phase: 2,
        backend: 1,
    }));
    assert!(
        wait_for_stroke_active(&handle, true, Duration::from_secs(3)),
        "wintab stroke must become active"
    );

    // Try to draw a backend-5 stroke while wintab owns the stroke.
    for (j, phase) in [1u8, 2, 3].into_iter().enumerate() {
        assert!(prod.winink.push(NativeInputSample {
            phys_x: 300.0 + j as f32 * 40.0,
            phys_y: 350.0,
            pressure: if phase == 3 { 0.0 } else { 0.9 },
            tilt_x: 0.0,
            tilt_y: 0.0,
            twist: 0.0,
            timestamp_ms: t0 + 16.0 + j as f64 * 8.0,
            buttons: if phase == 3 { 0 } else { 1 },
            phase,
            backend: TEST_VIEW_BACKEND,
        }));
    }
    assert!(
        !wait_for_commit(&handle, Duration::from_millis(200)),
        "backend-5 must not interrupt or commit an active wintab stroke"
    );

    // Now finish the wintab stroke cleanly.
    assert!(prod.wintab.push(NativeInputSample {
        phys_x: 220.0,
        phys_y: 100.0,
        pressure: 0.9,
        tilt_x: 0.0,
        tilt_y: 0.0,
        twist: 0.0,
        timestamp_ms: t0 + 48.0,
        buttons: 1,
        phase: 2,
        backend: 1,
    }));
    assert!(prod.wintab.push(NativeInputSample {
        phys_x: 220.0,
        phys_y: 100.0,
        pressure: 0.0,
        tilt_x: 0.0,
        tilt_y: 0.0,
        twist: 0.0,
        timestamp_ms: t0 + 56.0,
        buttons: 0,
        phase: 3,
        backend: 1,
    }));
    assert!(wait_for_commit(&handle, Duration::from_secs(5)));
    assert!(read_pixel(&handle, 160, 100)[3] > 180, "wintab stroke must finish normally");
    assert_eq!(read_pixel(&handle, 340, 350)[3], 0, "blocked backend-5 stroke must not paint");

    handle.shutdown();
}
