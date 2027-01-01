//! Agent strokes: real layer pixels, one undo step, and refusals that change nothing.

use crate::agent_strokes::*;
use crate::brush::{BrushTextureKind, NativeBrushConfig};
use crate::stroke::CspTaperSettings;
use crate::cpu::stroke::CpuTipStore;
use crate::document::{CanvasColorMode, CanvasDimensions, Document, LayerNodeMeta};
use crate::selection::SparseSelectionMask;

const RED: [u8; 3] = [208, 47, 65];

fn new_doc(w: u32, h: u32) -> (Document, String) {
    let doc = Document::new_blank(
        "agent",
        "Agent",
        CanvasDimensions {
            width: w,
            height: h,
            dpi: 72,
        },
        CanvasColorMode::Color,
        "#ffffff",
        60.0,
        50,
    );
    let layer = doc.active_layer_id.clone().unwrap();
    (doc, layer)
}

fn line(
    color: [u8; 3],
    size: f32,
    opacity: f32,
    y: f64,
    x0: f64,
    x1: f64,
    pressure: f32,
) -> AgentStroke {
    let points = (0..=20)
        .map(|i| AgentPoint {
            x: x0 + (x1 - x0) * f64::from(i) / 20.0,
            y,
            pressure,
        })
        .collect();
    AgentStroke {
        color,
        size,
        opacity,
        points,
        ..Default::default()
    }
}

fn px(doc: &Document, layer: &str, x: i32, y: i32) -> [u8; 4] {
    doc.layer(layer).unwrap().grid.get_pixel_rgba8(x, y, None)
}

fn close(a: [u8; 4], b: [u8; 4]) -> bool {
    a.iter().zip(b.iter()).all(|(x, y)| x.abs_diff(*y) <= 2)
}

/// Rows painted (alpha > 0) in column `x`.
fn thickness(doc: &Document, layer: &str, x: i32, h: i32) -> usize {
    (0..h).filter(|&y| px(doc, layer, x, y)[3] > 0).count()
}

#[test]
fn agent_batch_paints_real_pixels_and_undoes_in_one_step() {
    let (mut doc, layer) = new_doc(300, 200);
    let start = doc.history.index();
    let batch = [
        line(RED, 12.0, 1.0, 50.0, 20.0, 280.0, 1.0),
        // Second stroke crosses the first and must paint over it.
        AgentStroke {
            color: [20, 90, 200],
            size: 8.0,
            opacity: 1.0,
            points: vec![
                AgentPoint {
                    x: 150.0,
                    y: 10.0,
                    pressure: 1.0,
                },
                AgentPoint {
                    x: 150.0,
                    y: 120.0,
                    pressure: 1.0,
                },
            ],
            ..Default::default()
        },
    ];
    let entry = paint_agent_strokes(&mut doc, &layer, &batch, "Agent strokes")
        .unwrap()
        .expect("pixels changed");
    assert_eq!(
        doc.history.index(),
        start + 1,
        "one undo step for the whole batch"
    );
    let last = doc.history.entries().last().unwrap();
    assert_eq!(last.meta.id, entry);
    assert_eq!(last.meta.layer_id.as_deref(), Some(layer.as_str()));
    assert_eq!(
        last.peer_id.as_deref(),
        Some("local"),
        "the artist's Undo must reach it"
    );
    assert!(last.stroke_id.as_deref().unwrap().starts_with("agent-"));
    assert!(doc.history.snapshot().can_undo);

    assert!(
        close(px(&doc, &layer, 60, 50), [208, 47, 65, 255]),
        "{:?}",
        px(&doc, &layer, 60, 50)
    );
    assert!(
        close(px(&doc, &layer, 150, 50), [20, 90, 200, 255]),
        "later stroke on top"
    );
    assert!(close(px(&doc, &layer, 150, 100), [20, 90, 200, 255]));
    assert_eq!(
        px(&doc, &layer, 60, 80)[3],
        0,
        "outside the stroke stays transparent"
    );
    assert_eq!(px(&doc, &layer, 5, 50)[3], 0, "before the stroke starts");
    let t = thickness(&doc, &layer, 60, 200);
    assert!((10..=16).contains(&t), "12 px brush painted {t} rows");

    doc.undo();
    assert_eq!(doc.history.index(), start);
    assert_eq!(px(&doc, &layer, 60, 50)[3], 0);
    assert_eq!(
        px(&doc, &layer, 150, 100)[3],
        0,
        "undo removes every stroke of the batch"
    );
    doc.redo();
    assert!(close(px(&doc, &layer, 60, 50), [208, 47, 65, 255]));
    assert!(close(px(&doc, &layer, 150, 100), [20, 90, 200, 255]));
}

#[test]
fn agent_pressure_and_opacity_shape_the_stroke() {
    let (mut doc, layer) = new_doc(256, 256);
    let batch = [
        line(RED, 40.0, 1.0, 60.0, 30.0, 220.0, 1.0),
        line(RED, 40.0, 1.0, 180.0, 30.0, 220.0, 0.25),
    ];
    paint_agent_strokes(&mut doc, &layer, &batch, "Pressure")
        .unwrap()
        .unwrap();
    let full = (0..120)
        .filter(|&y| px(&doc, &layer, 120, y)[3] > 0)
        .count();
    let light = (120..256)
        .filter(|&y| px(&doc, &layer, 120, y)[3] > 0)
        .count();
    assert!(full >= 36, "full pressure width {full}");
    assert!(
        light < full / 2,
        "quarter pressure is thinner: {light} vs {full}"
    );
    assert!(light > 0);

    let (mut doc, layer) = new_doc(128, 64);
    paint_agent_strokes(
        &mut doc,
        &layer,
        &[line(RED, 16.0, 0.5, 32.0, 10.0, 118.0, 1.0)],
        "Half",
    )
    .unwrap()
    .unwrap();
    let p = px(&doc, &layer, 64, 32);
    assert!(p[3].abs_diff(128) <= 3, "half opacity alpha {}", p[3]);
    assert!(
        p[0].abs_diff(208) <= 3 && p[1].abs_diff(47) <= 3,
        "straight color kept: {p:?}"
    );
}

#[test]
fn agent_single_point_paints_a_dot() {
    let (mut doc, layer) = new_doc(64, 64);
    let dot = AgentStroke {
        color: [0, 0, 0],
        size: 10.0,
        opacity: 1.0,
        points: vec![AgentPoint {
            x: 32.0,
            y: 32.0,
            pressure: 1.0,
        }],
        ..Default::default()
    };
    paint_agent_strokes(&mut doc, &layer, &[dot], "Dot")
        .unwrap()
        .unwrap();
    assert!(close(px(&doc, &layer, 32, 32), [0, 0, 0, 255]));
    assert_eq!(px(&doc, &layer, 32, 45)[3], 0);
}

#[test]
fn agent_invisible_batch_records_no_history() {
    let (mut doc, layer) = new_doc(64, 64);
    let start = doc.history.index();
    let r = paint_agent_strokes(
        &mut doc,
        &layer,
        &[line(RED, 8.0, 0.0, 32.0, 4.0, 60.0, 1.0)],
        "None",
    );
    assert_eq!(r, Ok(None));
    assert_eq!(doc.history.index(), start);
    assert_eq!(px(&doc, &layer, 32, 32)[3], 0);
}

#[test]
fn agent_invalid_batches_change_nothing() {
    let (mut doc, layer) = new_doc(100, 100);
    let ok = line(RED, 8.0, 1.0, 50.0, 10.0, 90.0, 1.0);
    let with = |f: &dyn Fn(&mut AgentStroke)| {
        let mut s = ok.clone();
        f(&mut s);
        vec![ok.clone(), s]
    };
    let cases: Vec<(&str, Vec<AgentStroke>)> = vec![
        ("empty", vec![]),
        ("too many strokes", vec![ok.clone(); MAX_AGENT_STROKES + 1]),
        ("too many points", {
            let mut s = ok.clone();
            s.points = vec![
                AgentPoint {
                    x: 1.0,
                    y: 1.0,
                    pressure: 1.0
                };
                MAX_AGENT_POINTS
            ];
            vec![ok.clone(), s]
        }),
        ("no points", with(&|s| s.points.clear())),
        ("NaN x", with(&|s| s.points[3].x = f64::NAN)),
        ("infinite y", with(&|s| s.points[3].y = f64::INFINITY)),
        ("x far off the canvas", with(&|s| s.points[3].x = 200.5)),
        ("y far above the canvas", with(&|s| s.points[3].y = -100.5)),
        ("pressure > 1", with(&|s| s.points[3].pressure = 1.5)),
        ("NaN pressure", with(&|s| s.points[3].pressure = f32::NAN)),
        ("size < 1", with(&|s| s.size = 0.5)),
        ("size > 256", with(&|s| s.size = 257.0)),
        ("NaN size", with(&|s| s.size = f32::NAN)),
        ("opacity > 1", with(&|s| s.opacity = 1.01)),
    ];
    let version = doc.layer(&layer).unwrap().grid.layer_version;
    let start = doc.history.index();
    for (name, batch) in cases {
        assert!(
            paint_agent_strokes(&mut doc, &layer, &batch, "x").is_err(),
            "{name} accepted"
        );
        assert_eq!(doc.history.index(), start, "{name}");
        assert_eq!(
            doc.layer(&layer).unwrap().grid.layer_version,
            version,
            "{name}"
        );
        assert_eq!(px(&doc, &layer, 50, 50)[3], 0, "{name} painted");
    }
    assert_eq!(parse_hex_color("#D02f41"), Some(RED));
    for bad in ["D02F41", "#D02F4", "#D02F411", "#G02F41", "#+1+2+3", ""] {
        assert_eq!(parse_hex_color(bad), None, "{bad}");
    }
}

#[test]
fn agent_work_is_bounded() {
    let (mut doc, layer) = new_doc(4000, 4000);
    let points = (0..2000)
        .map(|i| AgentPoint {
            x: if i % 2 == 0 { 0.0 } else { 4000.0 },
            y: 2000.0,
            pressure: 1.0,
        })
        .collect();
    let huge = AgentStroke {
        color: RED,
        size: 256.0,
        opacity: 1.0,
        points,
        ..Default::default()
    };
    let start = doc.history.index();
    let err = paint_agent_strokes(&mut doc, &layer, &[huge], "x").unwrap_err();
    assert!(err.contains("split"), "{err}");
    assert_eq!(doc.history.index(), start);
}

#[test]
fn agent_refuses_unsafe_targets() {
    let (mut doc, layer) = new_doc(64, 64);
    let s = [line(RED, 8.0, 1.0, 32.0, 4.0, 60.0, 1.0)];
    let start = doc.history.index();
    let bg = doc
        .layers
        .iter()
        .find(|l| l.meta.id != layer)
        .unwrap()
        .meta
        .id
        .clone();

    // The background is locked, and is not the active layer.
    assert!(paint_agent_strokes(&mut doc, &bg, &s, "x").is_err());
    assert!(paint_agent_strokes(&mut doc, "missing", &s, "x").is_err());

    doc.layer_mut(&layer).unwrap().meta.locked = true;
    assert!(paint_agent_strokes(&mut doc, &layer, &s, "x")
        .unwrap_err()
        .contains("locked"));
    doc.layer_mut(&layer).unwrap().meta.locked = false;

    doc.layer_mut(&layer).unwrap().meta.visible = false;
    assert!(paint_agent_strokes(&mut doc, &layer, &s, "x")
        .unwrap_err()
        .contains("hidden"));
    doc.layer_mut(&layer).unwrap().meta.visible = true;

    let mut folder = LayerNodeMeta::new_folder("folder", "Folder");
    folder.visible = false;
    doc.add_layer(folder, None, false, false);
    doc.layer_mut(&layer).unwrap().meta.parent_id = Some("folder".into());
    assert!(paint_agent_strokes(&mut doc, &layer, &s, "x")
        .unwrap_err()
        .contains("hidden"));
    doc.layer_mut("folder").unwrap().meta.visible = true;
    doc.layer_mut("folder").unwrap().meta.locked = true;
    assert!(paint_agent_strokes(&mut doc, &layer, &s, "x")
        .unwrap_err()
        .contains("locked"));
    doc.layer_mut("folder").unwrap().meta.locked = false;
    assert!(
        paint_agent_strokes(&mut doc, "folder", &s, "x").is_err(),
        "folders are not raster"
    );

    doc.selection = Some(SparseSelectionMask::new_all(64, 64));
    assert!(paint_agent_strokes(&mut doc, &layer, &s, "x")
        .unwrap_err()
        .contains("selection"));
    doc.selection = None;

    let other = doc.add_layer(
        LayerNodeMeta::new_raster("other", "Other"),
        None,
        false,
        false,
    );
    assert!(paint_agent_strokes(&mut doc, &other.id, &s, "x")
        .unwrap_err()
        .contains("active"));

    assert_eq!(doc.history.index(), start);
    assert_eq!(px(&doc, &layer, 32, 32)[3], 0);
    assert!(paint_agent_strokes(&mut doc, &layer, &s, "x")
        .unwrap()
        .is_some());
}

#[test]
fn agent_commit_refuses_a_layer_edited_after_rendering() {
    let (mut doc, layer) = new_doc(64, 64);
    let s = [line(RED, 8.0, 1.0, 32.0, 4.0, 60.0, 1.0)];
    let rendered = render_agent_strokes(&doc, &layer, &s, &mut CpuTipStore::new(), None).unwrap();
    assert!(rendered.touched_tiles() > 0);
    // A human edit lands between rendering and committing.
    doc.layer_mut(&layer)
        .unwrap()
        .grid
        .fill_solid_layer(64, 64, [0, 255, 0, 255]);
    let start = doc.history.index();
    let err = commit_agent_strokes(&mut doc, rendered, "x").unwrap_err();
    assert!(err.contains("changed"), "{err}");
    assert_eq!(doc.history.index(), start);
    assert_eq!(
        px(&doc, &layer, 32, 32),
        [0, 255, 0, 255],
        "the human edit is untouched"
    );
}

/// Scratch disk that serves `inner` or, when `fail` is set, refuses every read. Counts reads.
struct FlakyScratch {
    inner: crate::memory::InMemoryScratchBackend,
    fail: std::sync::atomic::AtomicBool,
    reads: std::sync::atomic::AtomicUsize,
}

impl crate::memory::ScratchBackend for FlakyScratch {
    fn init_session(&self, s: &str) -> Result<(), String> {
        self.inner.init_session(s)
    }
    fn write_tiles(
        &self,
        s: &str,
        tiles: Vec<crate::memory::ScratchTileWrite>,
    ) -> Result<usize, String> {
        self.inner.write_tiles(s, tiles)
    }
    fn read_tile(&self, s: &str, k: &str, tx: i32, ty: i32) -> Result<Vec<u8>, String> {
        self.read_tile_versioned(s, k, tx, ty, 0)
    }
    fn read_tile_versioned(
        &self,
        s: &str,
        k: &str,
        tx: i32,
        ty: i32,
        v: u64,
    ) -> Result<Vec<u8>, String> {
        use std::sync::atomic::Ordering;
        self.reads.fetch_add(1, Ordering::SeqCst);
        if self.fail.load(Ordering::SeqCst) {
            return Err("scratch disk unavailable".into());
        }
        self.inner.read_tile_versioned(s, k, tx, ty, v)
    }
    fn clear_session(&self, s: &str) -> Result<(), String> {
        self.inner.clear_session(s)
    }
}

/// A doc whose single tile holds a red line and is paged out to `scratch`.
fn doc_with_paged_tile(scratch: &FlakyScratch) -> (Document, String) {
    use crate::tiles::TileCoord;
    let (mut doc, layer) = new_doc(64, 64);
    paint_agent_strokes(
        &mut doc,
        &layer,
        &[line(RED, 6.0, 1.0, 10.0, 4.0, 60.0, 1.0)],
        "setup",
    )
    .unwrap()
    .unwrap();
    let grid = &mut doc.layer_mut(&layer).unwrap().grid;
    let c = TileCoord::new(0, 0);
    let paged = grid.tiles[&c]
        .to_demoted_disk("s", &layer, c, scratch)
        .unwrap()
        .expect("tile paged out")
        .0;
    grid.tiles.insert(c, std::sync::Arc::new(paged));
    (doc, layer)
}

#[test]
fn agent_batch_on_an_unreadable_paged_tile_changes_nothing() {
    use crate::memory::ScratchBackend;
    use std::sync::atomic::Ordering;
    let scratch = FlakyScratch {
        inner: crate::memory::InMemoryScratchBackend::new(),
        fail: false.into(),
        reads: 0.into(),
    };
    let (doc, layer) = doc_with_paged_tile(&scratch);
    let start = doc.history.index();
    let version = doc.layer(&layer).unwrap().grid.layer_version;
    let s = [line([0, 0, 255], 6.0, 1.0, 40.0, 4.0, 60.0, 1.0)];

    // No backend at all, and a backend whose reads fail: both refuse the whole batch.
    for backend in [None, Some(&scratch as &dyn ScratchBackend)] {
        scratch.fail.store(true, Ordering::SeqCst);
        let err = render_agent_strokes(&doc, &layer, &s, &mut CpuTipStore::new(), backend)
            .err()
            .expect("an unreadable tile must refuse the batch");
        assert!(err.contains("nothing was drawn"), "{err}");
    }
    assert_eq!(doc.history.index(), start, "no history entry");
    let grid = &doc.layer(&layer).unwrap().grid;
    assert_eq!(grid.layer_version, version, "layer untouched");
    assert!(grid.tiles[&crate::tiles::TileCoord::new(0, 0)].is_paged_to_disk());
    scratch.fail.store(false, Ordering::SeqCst);
    assert!(
        close(
            grid.get_pixel_rgba8(30, 10, Some(&scratch)),
            [208, 47, 65, 255]
        ),
        "the existing line survives"
    );
}

#[test]
fn agent_batch_on_a_readable_paged_tile_keeps_its_pixels() {
    use std::sync::atomic::Ordering;
    let scratch = FlakyScratch {
        inner: crate::memory::InMemoryScratchBackend::new(),
        fail: false.into(),
        reads: 0.into(),
    };
    let (mut doc, layer) = doc_with_paged_tile(&scratch);
    let start = doc.history.index();
    let s = [line([0, 0, 255], 6.0, 1.0, 40.0, 4.0, 60.0, 1.0)];
    let rendered =
        render_agent_strokes(&doc, &layer, &s, &mut CpuTipStore::new(), Some(&scratch)).unwrap();
    assert_eq!(
        scratch.reads.load(Ordering::SeqCst),
        1,
        "the paged tile is read once"
    );
    commit_agent_strokes(&mut doc, rendered, "x")
        .unwrap()
        .expect("pixels changed");
    assert_eq!(doc.history.index(), start + 1);
    assert!(
        close(px(&doc, &layer, 30, 10), [208, 47, 65, 255]),
        "earlier line kept: {:?}",
        px(&doc, &layer, 30, 10)
    );
    assert!(close(px(&doc, &layer, 30, 40), [0, 0, 255, 255]));
    doc.undo();
    assert!(close(
        doc.layer(&layer)
            .unwrap()
            .grid
            .get_pixel_rgba8(30, 10, Some(&scratch)),
        [208, 47, 65, 255]
    ));
    assert_eq!(px(&doc, &layer, 30, 40)[3], 0);
}

#[test]
fn eraser_removes_paint_and_undoes() {
    let (mut doc, layer) = new_doc(200, 100);
    paint_agent_strokes(
        &mut doc,
        &layer,
        &[line(RED, 30.0, 1.0, 50.0, 20.0, 180.0, 1.0)],
        "p",
    )
    .unwrap()
    .unwrap();
    let erase = AgentStroke {
        eraser: true,
        ..line([0, 255, 0], 14.0, 1.0, 50.0, 90.0, 110.0, 1.0)
    };
    paint_agent_strokes(&mut doc, &layer, &[erase], "e")
        .unwrap()
        .expect("erasing changes pixels");
    assert_eq!(px(&doc, &layer, 100, 50)[3], 0, "erased through");
    assert!(
        close(px(&doc, &layer, 50, 50), [208, 47, 65, 255]),
        "the rest stays"
    );
    assert!(
        close(px(&doc, &layer, 100, 62), [208, 47, 65, 255]),
        "beside the eraser"
    );
    doc.undo();
    assert!(close(px(&doc, &layer, 100, 50), [208, 47, 65, 255]));
}

#[test]
fn a_soft_low_flow_stroke_fades_towards_its_edge() {
    let (mut doc, layer) = new_doc(200, 100);
    let soft = AgentStroke {
        hardness: 0.0,
        flow: 0.2,
        ..line(RED, 60.0, 1.0, 50.0, 40.0, 160.0, 1.0)
    };
    paint_agent_strokes(&mut doc, &layer, &[soft], "s")
        .unwrap()
        .unwrap();
    let a = |y| px(&doc, &layer, 100, y)[3];
    assert!(
        a(50) > a(62) && a(62) > a(74),
        "{} {} {}",
        a(50),
        a(62),
        a(74)
    );
    assert!(
        a(74) > 0 && a(74) < 128,
        "a soft edge, not a cut one: {}",
        a(74)
    );
}

#[test]
fn a_brush_preset_uses_its_own_tip_with_the_requested_colour_and_size() {
    let (mut doc, layer) = new_doc(200, 100);
    // An 8x8 tip that is opaque in its left half only.
    let mut tip = vec![255u8; 8 * 8 * 4];
    for (i, p) in tip.chunks_exact_mut(4).enumerate() {
        p[3] = if i % 8 < 4 { 255 } else { 0 };
    }
    let mut tips = CpuTipStore::new();
    tips.upload("tip:half".into(), BrushTextureKind::Tip, false, 8, 8, tip)
        .unwrap();
    let preset = NativeBrushConfig {
        fg_color: [0.0, 1.0, 0.0],
        size: 3.0,
        tip_key: Some("tip:half".into()),
        use_pressure: false,
        ..NativeBrushConfig::default()
    };
    let dot = AgentStroke {
        color: RED,
        size: 40.0,
        points: vec![AgentPoint {
            x: 100.0,
            y: 50.0,
            pressure: 1.0,
        }],
        brush: Some(Box::new(preset)),
        ..Default::default()
    };
    let rendered = render_agent_strokes(&doc, &layer, &[dot], &mut tips, None).unwrap();
    commit_agent_strokes(&mut doc, rendered, "t")
        .unwrap()
        .unwrap();
    assert!(
        close(px(&doc, &layer, 90, 50), [208, 47, 65, 255]),
        "{:?}",
        px(&doc, &layer, 90, 50)
    );
    assert_eq!(px(&doc, &layer, 112, 50)[3], 0, "the empty half of the tip");
}

#[test]
fn preset_limits_are_checked_before_painting() {
    let (mut doc, layer) = new_doc(4096, 4096);
    let dense = AgentStroke {
        brush: Some(Box::new(NativeBrushConfig {
            spacing: 0.0,
            ..NativeBrushConfig::default()
        })),
        ..line(RED, 256.0, 1.0, 2000.0, 0.0, 4096.0, 1.0)
    };
    let many = vec![dense; 8];
    assert!(paint_agent_strokes(&mut doc, &layer, &many, "d").is_err());
    let bad = AgentStroke {
        flow: f32::NAN,
        ..line(RED, 5.0, 1.0, 5.0, 1.0, 9.0, 1.0)
    };
    assert!(paint_agent_strokes(&mut doc, &layer, &[bad], "b").is_err());
}

#[test]
fn a_fill_bounded_by_the_line_layer_ignores_other_colours() {
    use crate::document::LayerType;
    use crate::tools::{flood_fill_document, FloodFillParams};
    let (mut doc, lines) = new_doc(200, 100);
    // A closed box of line art, and a flat layer that already has a colour edge through it.
    let edge = |x0, y0, x1, y1| AgentStroke {
        size: 5.0,
        points: vec![
            AgentPoint {
                x: x0,
                y: y0,
                pressure: 1.0,
            },
            AgentPoint {
                x: x1,
                y: y1,
                pressure: 1.0,
            },
        ],
        ..Default::default()
    };
    let sides = [
        edge(40.0, 20.0, 160.0, 20.0),
        edge(160.0, 20.0, 160.0, 80.0),
        edge(160.0, 80.0, 40.0, 80.0),
        edge(40.0, 80.0, 40.0, 20.0),
    ];
    paint_agent_strokes(&mut doc, &lines, &sides, "box")
        .unwrap()
        .unwrap();
    let flat = "flat".to_string();
    let meta = LayerNodeMeta {
        id: flat.clone(),
        layer_type: LayerType::Raster,
        ..doc.layer(&lines).unwrap().meta.clone()
    };
    doc.add_layer(meta, None, true, false);
    let patch = line([0, 0, 255], 30.0, 1.0, 50.0, 100.0, 199.0, 1.0);
    paint_agent_strokes(&mut doc, &flat, &[patch], "patch")
        .unwrap()
        .unwrap();

    let mut params: FloodFillParams =
        serde_json::from_value(serde_json::json!({ "x": 60, "y": 50, "color": "#D02F41" }))
            .unwrap();
    params.layer_id = Some(flat.clone());
    params.boundary_layer_id = Some(lines);
    assert!(
        flood_fill_document(&mut doc, &params, None)
            .unwrap()
            .modified
    );
    assert!(close(px(&doc, &flat, 60, 50), [208, 47, 65, 255]));
    assert!(
        close(px(&doc, &flat, 130, 50), [208, 47, 65, 255]),
        "past the other colour"
    );
    assert_eq!(px(&doc, &flat, 20, 50)[3], 0, "outside the line art");
}

#[test]
fn graphite_catches_on_the_paper_and_fills_it_when_pressed_hard() {
    let patch = |grain: f32, pressure: f32| {
        let (mut doc, layer) = new_doc(240, 120);
        let s = AgentStroke {
            grain,
            flow: 0.7,
            ..line([30, 30, 30], 40.0, 1.0, 60.0, 30.0, 210.0, pressure)
        };
        paint_agent_strokes(&mut doc, &layer, &[s], "g")
            .unwrap()
            .unwrap();
        let a: Vec<f64> = (60..180)
            .flat_map(|x| (56..64).map(move |y| (x, y)))
            .map(|(x, y)| f64::from(px(&doc, &layer, x, y)[3]))
            .collect();
        let mean = a.iter().sum::<f64>() / a.len() as f64;
        let spread = (a.iter().map(|v| (v - mean).powi(2)).sum::<f64>() / a.len() as f64).sqrt();
        (mean, spread)
    };
    let (_, smooth) = patch(0.0, 0.5);
    let (light, textured) = patch(0.8, 0.5);
    let (hard, _) = patch(0.8, 1.0);
    assert!(smooth < 1.0, "a plain brush lays down flat paint: {smooth}");
    assert!(textured > 8.0, "graphite shows the paper: {textured}");
    assert!(
        hard > light,
        "pressing harder fills the paper: {light} {hard}"
    );
}

#[test]
fn strokes_may_run_off_the_canvas_but_not_far_away() {
    let (mut doc, layer) = new_doc(200, 100);
    let off = line(RED, 10.0, 1.0, 50.0, -60.0, 260.0, 1.0);
    paint_agent_strokes(&mut doc, &layer, &[off], "off")
        .unwrap()
        .unwrap();
    assert!(close(px(&doc, &layer, 0, 50), [208, 47, 65, 255]));
    assert!(close(px(&doc, &layer, 199, 50), [208, 47, 65, 255]));
    let far = line(RED, 10.0, 1.0, 50.0, 0.0, 900.0, 1.0);
    assert!(paint_agent_strokes(&mut doc, &layer, &[far], "far").is_err());
}

#[test]
fn agent_color_mixing_blends_blue_over_yellow_into_green_and_respects_params() {
    let run_mix = |amount: f32, density: f32, stretch: f32| {
        let (mut doc, layer) = new_doc(320, 160);
        // Yellow base stroke on the left half [40..150]
        let yellow = AgentStroke {
            hardness: 1.0,
            flow: 1.0,
            ..line([245, 225, 25], 60.0, 1.0, 80.0, 40.0, 150.0, 1.0)
        };
        paint_agent_strokes(&mut doc, &layer, &[yellow], "yellow")
            .unwrap()
            .unwrap();

        // Blue wet color-mixing stroke crossing from yellow [80..150] onto blank canvas [165..260]
        let mix_brush = NativeBrushConfig {
            color_mixing: true,
            amount_of_paint: amount,
            density_of_paint: density,
            color_stretch: stretch,
            perceptual_mixing: true,
            spacing: 0.10,
            hardness: 0.9,
            flow: 1.0,
            use_pressure: false,
            ..NativeBrushConfig::default()
        };
        let blue = AgentStroke {
            brush: Some(Box::new(mix_brush)),
            ..line([20, 75, 235], 40.0, 1.0, 80.0, 80.0, 260.0, 1.0)
        };
        paint_agent_strokes(&mut doc, &layer, &[blue], "blue-mix")
            .unwrap()
            .unwrap();
        let overlap = px(&doc, &layer, 120, 80);
        let carried = px(&doc, &layer, 195, 80);
        (overlap, carried)
    };

    let (mid_overlap, mid_carried) = run_mix(0.25, 0.70, 0.75);
    // Blue mixed with yellow via Kubelka-Munk pigment physics must yield genuine green
    // (green channel dramatically higher than plain blue's g=75 and red suppressed).
    assert!(
        mid_overlap[3] > 200
            && mid_overlap[1] > 120
            && mid_overlap[1] > mid_overlap[0] + 50
            && mid_overlap[2] < 200,
        "blue over yellow with color_mixing must mix into green, got {mid_overlap:?}"
    );

    // Higher color_stretch carries picked-up yellow paint dramatically further onto blank canvas
    // (tested with amount=0 so foreground paint doesn't mask carry decay).
    let (_, low_stretch_carried) = run_mix(0.0, 0.90, 0.05);
    let (_, high_stretch_carried) = run_mix(0.0, 0.90, 0.90);
    assert!(
        high_stretch_carried[3] > low_stretch_carried[3] + 40
            && high_stretch_carried[0] > 180
            && high_stretch_carried[1] > 160,
        "higher color_stretch must carry picked-up yellow further onto blank canvas: low={low_stretch_carried:?} high={high_stretch_carried:?} mid={mid_carried:?}"
    );

    // Higher amount_of_paint stays closer to fresh foreground blue than lower amount_of_paint.
    let (low_amt_overlap, _) = run_mix(0.15, 0.90, 0.65);
    let (high_amt_overlap, _) = run_mix(0.95, 0.90, 0.65);
    assert!(
        high_amt_overlap[2] > low_amt_overlap[2] + 15,
        "higher amount_of_paint should be bluer: low={low_amt_overlap:?} high={high_amt_overlap:?}"
    );

    // Lower density_of_paint deposits less pigment onto the yellow base than higher density_of_paint.
    let (low_den_overlap, _) = run_mix(0.85, 0.15, 0.50);
    let (high_den_overlap, _) = run_mix(0.85, 0.95, 0.50);
    assert!(
        low_den_overlap[0] > high_den_overlap[0] + 15 || low_den_overlap[1] > high_den_overlap[1] + 15,
        "lower density_of_paint should leave more underlying yellow visible: low={low_den_overlap:?} high={high_den_overlap:?}"
    );
}

#[test]
fn agent_color_mixing_honours_mix_ground_color_from_lower_layer() {
    let run_ground = |mix_ground: bool| {
        let (mut doc, bottom) = new_doc(240, 140);
        // Paint bright yellow on the lower layer
        let yellow = line([245, 225, 20], 60.0, 1.0, 70.0, 40.0, 200.0, 1.0);
        paint_agent_strokes(&mut doc, &bottom, &[yellow], "yellow-bg")
            .unwrap()
            .unwrap();

        // Add an empty upper layer above it
        let top = doc
            .add_layer(LayerNodeMeta::new_raster("top", "Top"), None, true, false)
            .id;
        doc.set_active_layer(Some(top.clone()));

        let brush = NativeBrushConfig {
            color_mixing: true,
            mix_ground_color: mix_ground,
            amount_of_paint: 0.35,
            density_of_paint: 0.90,
            color_stretch: 0.70,
            perceptual_mixing: true,
            spacing: 0.10,
            hardness: 0.9,
            flow: 1.0,
            use_pressure: false,
            ..NativeBrushConfig::default()
        };
        let blue = AgentStroke {
            brush: Some(Box::new(brush)),
            ..line([20, 70, 235], 40.0, 1.0, 70.0, 60.0, 180.0, 1.0)
        };
        paint_agent_strokes(&mut doc, &top, &[blue], "blue-top")
            .unwrap()
            .unwrap();
        px(&doc, &top, 140, 70)
    };

    let without_ground = run_ground(false);
    let with_ground = run_ground(true);
    // Without ground sampling, upper layer stays near foreground blue [20, 70, 235]
    assert!(
        without_ground[2] > 180 && without_ground[1] < 100,
        "without mix_ground_color upper layer should stay blue, got {without_ground:?}"
    );
    // With mix_ground_color, upper layer picks up yellow from lower layer and turns green!
    assert!(
        with_ground[3] > 180 && with_ground[1] > without_ground[1] + 35,
        "with mix_ground_color upper layer must mix lower layer yellow into green: without={without_ground:?} with={with_ground:?}"
    );
}

#[test]
fn agent_wet_edge_pools_darker_chroma_rim_without_outer_halo_across_tile_seam() {
    let (mut doc, layer) = new_doc(512, 256);
    let wc = NativeBrushConfig {
        wet_edge: 0.85,
        wet_edge_radius: 10.0,
        wet_edge_value_power: 1.4,
        wet_edge_alpha_power: 1.0,
        opacity: 0.75,
        hardness: 0.95,
        flow: 1.0,
        spacing: 0.08,
        use_pressure: false,
        ..NativeBrushConfig::default()
    };
    let s = AgentStroke {
        brush: Some(Box::new(wc)),
        ..line([255, 235, 30], 56.0, 1.0, 128.0, 160.0, 352.0, 1.0)
    };
    paint_agent_strokes(&mut doc, &layer, &[s], "wet-edge")
        .unwrap()
        .unwrap();

    // Stroke interior at y=128 vs inner rim near y=103 (stroke top edge is ~128-28=100)
    let center = px(&doc, &layer, 220, 128);
    let rim = px(&doc, &layer, 220, 103);
    let outside = px(&doc, &layer, 220, 92);

    assert_eq!(outside[3], 0, "wet_edge must not produce an outer halo: {outside:?}");
    assert!(center[3] > 150, "stroke interior must be painted: {center:?}");
    assert!(
        rim[3] > center[3] + 8 || rim[1] + 10 < center[1],
        "wet_edge must deepen value/alpha along inner rim vs interior: center={center:?} rim={rim:?}"
    );

    // Tile seam continuity at x=255 vs x=256 (both interior and inner rim!)
    let seam_l = px(&doc, &layer, 255, 103);
    let seam_r = px(&doc, &layer, 256, 103);
    assert!(
        seam_l[0].abs_diff(seam_r[0]) <= 3
            && seam_l[1].abs_diff(seam_r[1]) <= 3
            && seam_l[2].abs_diff(seam_r[2]) <= 3
            && seam_l[3].abs_diff(seam_r[3]) <= 3,
        "wet_edge rim must be seamless across x=255/256 tile boundary: left={seam_l:?} right={seam_r:?}"
    );
}

#[test]
fn agent_coloured_tip_preserves_embedded_rgba_pixels() {
    let (mut doc, layer) = new_doc(200, 100);
    // 16x16 coloured tip: left half bright green, right half bright blue
    let mut tip = vec![0u8; 16 * 16 * 4];
    for y in 0..16 {
        for x in 0..16 {
            let o = (y * 16 + x) * 4;
            if x < 8 {
                tip[o..o + 4].copy_from_slice(&[20, 210, 60, 255]);
            } else {
                tip[o..o + 4].copy_from_slice(&[30, 80, 230, 255]);
            }
        }
    }
    let mut tips = CpuTipStore::new();
    tips.upload("tip:color-two-tone".into(), BrushTextureKind::Tip, false, 16, 16, tip)
        .unwrap();
    let preset = NativeBrushConfig {
        tip_key: Some("tip:color-two-tone".into()),
        is_color_tip: true,
        use_pressure: false,
        ..NativeBrushConfig::default()
    };
    let dot = AgentStroke {
        color: RED,
        size: 48.0,
        points: vec![AgentPoint {
            x: 100.0,
            y: 50.0,
            pressure: 1.0,
        }],
        brush: Some(Box::new(preset)),
        ..Default::default()
    };
    let rendered = render_agent_strokes(&doc, &layer, &[dot], &mut tips, None).unwrap();
    commit_agent_strokes(&mut doc, rendered, "color-tip")
        .unwrap()
        .unwrap();

    let left = px(&doc, &layer, 88, 50);
    let right = px(&doc, &layer, 112, 50);
    assert!(
        left[1] > 180 && left[0] < 60 && left[3] > 230,
        "left half of coloured tip must preserve green (not red fg), got {left:?}"
    );
    assert!(
        right[2] > 190 && right[0] < 60 && right[3] > 230,
        "right half of coloured tip must preserve blue (not red fg), got {right:?}"
    );
}

#[test]
fn gpu_cpu_parity_for_wet_edge_and_color_mixing_brushes() {
    let _dx12_guard = crate::lock_dx12_test();
    use crate::brush::StrokeDabEmitter;
    use crate::gpu::GpuRenderer;
    use crate::stroke::{polyline_to_bezier_segments, StrokePoint};
    use crate::types::SurfaceTarget;
    use std::collections::HashMap;

    const W: u32 = 512;
    const H: u32 = 256;
    let Ok(mut renderer) = GpuRenderer::new(SurfaceTarget::Headless { width: W, height: H }, W, H)
    else {
        eprintln!("Skipping GPU/CPU wet-paint parity test (no hardware GPU adapter)");
        return;
    };

    let make_pts = |x0: f64, x1: f64, y: f64, size: f32| -> (Vec<AgentPoint>, Vec<StrokePoint>) {
        let mut agent_pts = Vec::new();
        let mut stroke_pts = Vec::new();
        for i in 0..=20 {
            let t = f64::from(i) / 20.0;
            let x = x0 + (x1 - x0) * t;
            agent_pts.push(AgentPoint { x, y, pressure: 1.0 });
            stroke_pts.push(StrokePoint {
                x,
                y,
                pressure: 1.0,
                width: size,
                tilt_x: 0.0,
                tilt_y: 0.0,
                twist: 0.0,
                velocity: 0.0,
                timestamp_ms: f64::from(i) * 8.0,
                is_corner: false,
            });
        }
        (agent_pts, stroke_pts)
    };

    let read_rgba = |doc: &Document, lid: &str| -> Vec<u8> {
        let mut buf = vec![0u8; (W * H * 4) as usize];
        let grid = &doc.layer(lid).unwrap().grid;
        for y in 0..H {
            for x in 0..W {
                let c = grid.get_pixel_rgba8(x as i32, y as i32, None);
                let o = ((y * W + x) * 4) as usize;
                buf[o..o + 4].copy_from_slice(&c);
            }
        }
        buf
    };

    let compare = |label: &str, gpu: &[u8], cpu: &[u8], max_mean_err: f64| {
        let mut sum_err = 0.0f64;
        let mut active = 0usize;
        let mut max_err = 0u8;
        for (g, c) in gpu.chunks_exact(4).zip(cpu.chunks_exact(4)) {
            if g[3] > 8 || c[3] > 8 {
                active += 1;
                for k in 0..4 {
                    let d = g[k].abs_diff(c[k]);
                    sum_err += f64::from(d);
                    max_err = max_err.max(d);
                }
            }
        }
        assert!(active > 500, "[{label}] expected >500 painted pixels, got {active}");
        let mean_err = sum_err / (active as f64 * 4.0);
        eprintln!(
            "[GPU/CPU parity] {label}: active_px={active}, mean_ch_err={mean_err:.2}/255, max_ch_err={max_err}/255"
        );
        assert!(
            mean_err <= max_mean_err,
            "[{label}] GPU/CPU mean channel error {mean_err:.2}/255 exceeded tolerance {max_mean_err:.2}/255 (max={max_err})"
        );
    };

    // Case A: Wet-edge watercolor stamp brush crossing tile seam x=256
    {
        let mut wc = NativeBrushConfig {
            fg_color: [1.0, 235.0 / 255.0, 30.0 / 255.0],
            size: 52.0,
            opacity: 0.75,
            hardness: 0.92,
            flow: 1.0,
            spacing: 0.08,
            use_pressure: false,
            wet_edge: 0.80,
            wet_edge_radius: 10.0,
            wet_edge_value_power: 1.4,
            wet_edge_alpha_power: 1.0,
            ..NativeBrushConfig::default()
        };
        let (agent_pts, stroke_pts) = make_pts(150.0, 362.0, 128.0, wc.size);

        let (mut doc_cpu, lid_cpu) = new_doc(W, H);
        paint_agent_strokes(
            &mut doc_cpu,
            &lid_cpu,
            &[AgentStroke {
                color: [255, 235, 30],
                size: wc.size,
                opacity: 1.0,
                points: agent_pts,
                brush: Some(Box::new(wc.clone())),
                ..Default::default()
            }],
            "wc-cpu",
        )
        .unwrap()
        .unwrap();

        let (mut doc_gpu, lid_gpu) = new_doc(W, H);
        renderer.sync_document(&mut doc_gpu, None).unwrap();
        wc.smoothing = false;
        wc.stabilization = 0.0;
        wc.enable_flick_taper = false;
        let mut em = StrokeDabEmitter::new(wc.clone(), 0xA6E7_0000, 1, 1.0);
        let mut dabs = Vec::new();
        let len: f64 = stroke_pts
            .windows(2)
            .map(|w| (w[1].x - w[0].x).hypot(w[1].y - w[0].y))
            .sum();
        em.emit_initial_point(&stroke_pts[0], Some(len), 0.0, &mut dabs);
        for seg in &polyline_to_bezier_segments(&stroke_pts, 0.0) {
            em.emit_segment(seg, Some(len), 0.0, &mut dabs);
        }
        em.flush_pending_initial_point(Some(len), 0.0, &mut dabs);
        renderer.begin_gpu_stroke(W, H, false, wc.clone(), [0.0, 0.0]);
        let _ = renderer.stamp_gpu_stroke_dabs(&dabs, &[]);
        let committed = {
            let layer = doc_gpu.layer(&lid_gpu).unwrap();
            renderer
                .commit_gpu_stroke_to_layer_with_selection(
                    &doc_gpu.id,
                    &lid_gpu,
                    &layer.grid,
                    None,
                    None,
                    false,
                    false,
                )
                .unwrap()
        };
        let _ = doc_gpu
            .layer_mut(&lid_gpu)
            .unwrap()
            .grid
            .apply_gpu_committed_tiles(&lid_gpu, committed.tiles, &HashMap::new(), 128);
        renderer.clear_live_stroke();

        compare(
            "wet_edge_watercolor",
            &read_rgba(&doc_gpu, &lid_gpu),
            &read_rgba(&doc_cpu, &lid_cpu),
            4.0,
        );
    }

    // Case B: Color-mixing oil brush (blue over yellow) + Case C: Color-mixing + wet_edge
    for (label, wet_edge, opacity) in [
        ("color_mixing_oil", 0.0f32, 1.0f32),
        ("color_mixing_watercolor_wet_edge", 0.65f32, 0.78f32),
        ("color_mixing_blur", 0.0f32, 1.0f32),
    ] {
        let base_yellow = AgentStroke {
            hardness: 1.0,
            flow: 1.0,
            ..line([245, 225, 25], 64.0, 1.0, 128.0, 120.0, 270.0, 1.0)
        };
        let mut mix_brush = NativeBrushConfig {
            fg_color: [20.0 / 255.0, 75.0 / 255.0, 235.0 / 255.0],
            size: 44.0,
            opacity,
            hardness: 0.90,
            flow: 1.0,
            spacing: 0.10,
            use_pressure: false,
            color_mixing: true,
            amount_of_paint: 0.45,
            density_of_paint: 0.85,
            color_stretch: 0.65,
            perceptual_mixing: true,
            wet_edge,
            wet_edge_radius: 8.0,
            wet_edge_value_power: 1.3,
            wet_edge_alpha_power: 1.0,
            use_blur: label == "color_mixing_blur",
            blur_strength: 0.7,
            ..NativeBrushConfig::default()
        };
        let (agent_pts, stroke_pts) = make_pts(160.0, 360.0, 128.0, mix_brush.size);

        // CPU path: yellow base + mixing stroke
        let (mut doc_cpu, lid_cpu) = new_doc(W, H);
        paint_agent_strokes(&mut doc_cpu, &lid_cpu, &[base_yellow.clone()], "base")
            .unwrap()
            .unwrap();
        paint_agent_strokes(
            &mut doc_cpu,
            &lid_cpu,
            &[AgentStroke {
                color: [20, 75, 235],
                size: mix_brush.size,
                opacity: 1.0,
                points: agent_pts,
                brush: Some(Box::new(mix_brush.clone())),
                ..Default::default()
            }],
            "mix-cpu",
        )
        .unwrap()
        .unwrap();

        // GPU path: identical yellow base + GPU color_mixing compute dispatch
        let (mut doc_gpu, lid_gpu) = new_doc(W, H);
        paint_agent_strokes(&mut doc_gpu, &lid_gpu, &[base_yellow], "base")
            .unwrap()
            .unwrap();
        renderer.sync_document(&mut doc_gpu, None).unwrap();
        mix_brush.smoothing = false;
        mix_brush.stabilization = 0.0;
        mix_brush.enable_flick_taper = false;
        let mut em = StrokeDabEmitter::new(mix_brush.clone(), 0xA6E7_0000, 1, 1.0);
        let mut dabs = Vec::new();
        let len: f64 = stroke_pts
            .windows(2)
            .map(|w| (w[1].x - w[0].x).hypot(w[1].y - w[0].y))
            .sum();
        em.emit_initial_point(&stroke_pts[0], Some(len), 0.0, &mut dabs);
        for seg in &polyline_to_bezier_segments(&stroke_pts, 0.0) {
            em.emit_segment(seg, Some(len), 0.0, &mut dabs);
        }
        em.flush_pending_initial_point(Some(len), 0.0, &mut dabs);
        let tel = em.take_telemetry();
        let layer_snap = doc_gpu.layer(&lid_gpu).cloned().unwrap();
        renderer.begin_natural_paint_stroke(&doc_gpu.id, &lid_gpu, W, H, mix_brush.clone());
        renderer
            .brush_engine_mut()
            .natural_paint
            .set_pending_cmix_telemetry(tel);
        let _ = renderer.dispatch_color_mixing_dabs(&doc_gpu, &layer_snap, &dabs, None);
        let batch = renderer.commit_natural_paint_to_layer().unwrap();
        let _ = doc_gpu
            .layer_mut(&lid_gpu)
            .unwrap()
            .grid
            .apply_gpu_committed_tiles(&lid_gpu, batch.color_tiles, &HashMap::new(), 128);

        compare(
            label,
            &read_rgba(&doc_gpu, &lid_gpu),
            &read_rgba(&doc_cpu, &lid_cpu),
            5.0,
        );
    }

    // Case D: Color-mixing with `mix_ground_color: true` (upper layer picks up yellow from lower layer)
    {
        let base_yellow = AgentStroke {
            hardness: 1.0,
            flow: 1.0,
            ..line([245, 225, 25], 64.0, 1.0, 128.0, 120.0, 380.0, 1.0)
        };
        let mut ground_brush = NativeBrushConfig {
            fg_color: [20.0 / 255.0, 75.0 / 255.0, 235.0 / 255.0],
            size: 44.0,
            opacity: 1.0,
            hardness: 0.90,
            flow: 1.0,
            spacing: 0.10,
            use_pressure: false,
            color_mixing: true,
            mix_ground_color: true,
            amount_of_paint: 0.35,
            density_of_paint: 0.85,
            color_stretch: 0.65,
            perceptual_mixing: true,
            ..NativeBrushConfig::default()
        };
        let (agent_pts, stroke_pts) = make_pts(160.0, 340.0, 128.0, ground_brush.size);

        let (mut doc_cpu, bot_cpu) = new_doc(W, H);
        paint_agent_strokes(&mut doc_cpu, &bot_cpu, &[base_yellow.clone()], "base")
            .unwrap()
            .unwrap();
        let top_cpu = doc_cpu
            .add_layer(LayerNodeMeta::new_raster("top", "Top"), None, true, false)
            .id;
        doc_cpu.set_active_layer(Some(top_cpu.clone()));
        paint_agent_strokes(
            &mut doc_cpu,
            &top_cpu,
            &[AgentStroke {
                color: [20, 75, 235],
                size: ground_brush.size,
                opacity: 1.0,
                points: agent_pts,
                brush: Some(Box::new(ground_brush.clone())),
                ..Default::default()
            }],
            "ground-cpu",
        )
        .unwrap()
        .unwrap();

        let (mut doc_gpu, bot_gpu) = new_doc(W, H);
        paint_agent_strokes(&mut doc_gpu, &bot_gpu, &[base_yellow], "base")
            .unwrap()
            .unwrap();
        let top_gpu = doc_gpu
            .add_layer(LayerNodeMeta::new_raster("top", "Top"), None, true, false)
            .id;
        doc_gpu.set_active_layer(Some(top_gpu.clone()));
        renderer.sync_document(&mut doc_gpu, None).unwrap();
        ground_brush.smoothing = false;
        ground_brush.stabilization = 0.0;
        ground_brush.enable_flick_taper = false;
        let mut em = StrokeDabEmitter::new(ground_brush.clone(), 0xA6E7_0000, 1, 1.0);
        let mut dabs = Vec::new();
        let len: f64 = stroke_pts
            .windows(2)
            .map(|w| (w[1].x - w[0].x).hypot(w[1].y - w[0].y))
            .sum();
        em.emit_initial_point(&stroke_pts[0], Some(len), 0.0, &mut dabs);
        for seg in &polyline_to_bezier_segments(&stroke_pts, 0.0) {
            em.emit_segment(seg, Some(len), 0.0, &mut dabs);
        }
        em.flush_pending_initial_point(Some(len), 0.0, &mut dabs);
        let tel = em.take_telemetry();
        let layer_snap = doc_gpu.layer(&top_gpu).cloned().unwrap();
        renderer.begin_natural_paint_stroke(&doc_gpu.id, &top_gpu, W, H, ground_brush.clone());
        renderer
            .brush_engine_mut()
            .natural_paint
            .set_pending_cmix_telemetry(tel);
        let _ = renderer.dispatch_color_mixing_dabs(&doc_gpu, &layer_snap, &dabs, None);
        let batch = renderer.commit_natural_paint_to_layer().unwrap();
        let _ = doc_gpu
            .layer_mut(&top_gpu)
            .unwrap()
            .grid
            .apply_gpu_committed_tiles(&top_gpu, batch.color_tiles, &HashMap::new(), 128);

        compare(
            "color_mixing_mix_ground_color",
            &read_rgba(&doc_gpu, &top_gpu),
            &read_rgba(&doc_cpu, &top_cpu),
            5.0,
        );
    }
}

/// Wet paint on a drawing of frame 1 must not pick up what another frame shows.
#[test]
fn ground_mixing_ignores_the_drawings_of_other_frames() {
    let painted = |timeline: serde_json::Value| {
        let (mut doc, other_frame) = new_doc(240, 140);
        let yellow = line([245, 225, 20], 60.0, 1.0, 70.0, 40.0, 200.0, 1.0);
        paint_agent_strokes(&mut doc, &other_frame, &[yellow], "yellow").unwrap().unwrap();
        let cel = doc.add_layer(LayerNodeMeta::new_raster("cel", "Cel"), None, true, false).id;
        doc.set_active_layer(Some(cel.clone()));
        let text = timeline.to_string().replace("OTHER", &other_frame).replace("CEL", &cel);
        doc.animation_timeline = Some(serde_json::from_str(&text).unwrap());
        let brush = NativeBrushConfig {
            color_mixing: true,
            mix_ground_color: true,
            amount_of_paint: 0.35,
            perceptual_mixing: true,
            use_pressure: false,
            ..NativeBrushConfig::default()
        };
        let blue = AgentStroke {
            brush: Some(Box::new(brush)),
            ..line([20, 70, 235], 40.0, 1.0, 70.0, 60.0, 180.0, 1.0)
        };
        paint_agent_strokes(&mut doc, &cel, &[blue], "blue").unwrap().unwrap();
        px(&doc, &cel, 140, 70)
    };
    let same = painted(serde_json::json!({
        "currentFrame": 0, "cels": { "0": "OTHER" }, "tracks": [{ "id": "t", "cels": { "0": "CEL" } }]
    }));
    let playhead_here = painted(serde_json::json!({ "currentFrame": 1, "cels": { "0": "OTHER", "1": "CEL" } }));
    let playhead_there = painted(serde_json::json!({ "currentFrame": 0, "cels": { "0": "OTHER", "1": "CEL" } }));
    // Yellow under the blue takes blue out of the mix; the white paper does not.
    assert!(
        playhead_here[2] > same[2].saturating_add(35),
        "only drawings shown together mix: {same:?} together, {playhead_here:?} apart"
    );
    assert_eq!(playhead_here, playhead_there, "the playhead does not change the drawing's own frame");
}

#[test]
fn too_much_wet_paint_for_one_call_is_refused_before_painting() {
    let (doc, layer) = new_doc(4000, 400);
    let wet = NativeBrushConfig {
        color_mixing: true,
        spacing: 0.02,
        use_pressure: false,
        ..NativeBrushConfig::default()
    };
    let stroke = |brush: NativeBrushConfig| AgentStroke {
        brush: Some(Box::new(brush)),
        ..line([20, 70, 235], 20.0, 1.0, 200.0, 20.0, 3980.0, 1.0)
    };
    let dry = NativeBrushConfig { color_mixing: false, ..wet.clone() };
    let many = |b: &NativeBrushConfig| vec![stroke(b.clone()); 8];
    let mut tips = CpuTipStore::new();
    let refused = render_agent_strokes(&doc, &layer, &many(&wet), &mut tips, None).err();
    assert!(refused.is_some_and(|e| e.contains("Wet paint")), "80 000 wet dabs are too many");
    assert!(render_agent_strokes(&doc, &layer, &many(&dry), &mut tips, None).is_ok());
}

#[test]
#[ignore = "timing, run by hand"]
fn benchmark_500px_mixing_stroke_timing() {
    use std::time::Instant;

    let (mut doc, layer) = new_doc(640, 256);
    let underpaint = line([245, 220, 40], 60.0, 1.0, 128.0, 40.0, 580.0, 1.0);
    paint_agent_strokes(&mut doc, &layer, &[underpaint], "underpaint")
        .unwrap()
        .unwrap();

    let brush = NativeBrushConfig {
        color_mixing: true,
        amount_of_paint: 0.55,
        density_of_paint: 0.85,
        color_stretch: 0.65,
        perceptual_mixing: true,
        spacing: 0.12,
        hardness: 0.85,
        flow: 1.0,
        use_pressure: false,
        ..NativeBrushConfig::default()
    };
    let stroke = AgentStroke {
        brush: Some(Box::new(brush)),
        ..line([25, 75, 230], 40.0, 1.0, 128.0, 60.0, 560.0, 1.0)
    };

    // Warmup
    let mut tips = CpuTipStore::new();
    let _ = render_agent_strokes(&doc, &layer, std::slice::from_ref(&stroke), &mut tips, None)
        .unwrap();

    const RUNS: usize = 5;
    let t0 = Instant::now();
    for _ in 0..RUNS {
        let rendered =
            render_agent_strokes(&doc, &layer, std::slice::from_ref(&stroke), &mut tips, None)
                .unwrap();
        assert!(rendered.touched_tiles() >= 2);
    }
    let avg_ms = t0.elapsed().as_secs_f64() * 1000.0 / RUNS as f64;
    eprintln!("[BENCH] 500px color-mixing stroke avg ({RUNS} runs): {avg_ms:.2} ms");
}

// The ink pen.

fn ink(size: f32, points: &[(f64, f64, f32)]) -> AgentStroke {
    AgentStroke {
        color: [0, 0, 0],
        size,
        points: points.iter().map(|&(x, y, pressure)| AgentPoint { x, y, pressure }).collect(),
        ink: true,
        ..Default::default()
    }
}

fn painted(stroke: AgentStroke) -> (Document, String) {
    let (mut doc, layer) = new_doc(300, 200);
    paint_agent_strokes(&mut doc, &layer, &[stroke], "ink").unwrap();
    (doc, layer)
}

/// The width of a horizontal line at column `x`, as the pixels it covers in all.
fn width_at(doc: &Document, layer: &str, x: i32) -> f64 {
    (0..200).map(|y| f64::from(px(doc, layer, x, y)[3]) / 255.0).sum()
}

fn distance_to(path: &[(f64, f64)], x: f64, y: f64) -> f64 {
    path.windows(2)
        .map(|w| {
            let ((ax, ay), (bx, by)) = (w[0], w[1]);
            let along = ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / ((bx - ax).powi(2) + (by - ay).powi(2));
            let t = along.clamp(0.0, 1.0);
            (x - ax - (bx - ax) * t).hypot(y - ay - (by - ay) * t)
        })
        .fold(f64::MAX, f64::min)
}

/// No pixel well inside the line is short of black, and none well outside it is inked.
fn assert_solid_along(doc: &Document, layer: &str, path: &[(f64, f64)], size: f64, slack: f64, name: &str) {
    for y in 0..200 {
        for x in 0..300 {
            let d = distance_to(path, f64::from(x) + 0.5, f64::from(y) + 0.5);
            let p = px(doc, layer, x, y);
            if d <= size / 2.0 - 0.5 - slack {
                assert_eq!(p, [0, 0, 0, 255], "{name} {size}: gap at {x},{y}");
            }
            if d >= size / 2.0 + 0.5 + slack {
                assert_eq!(p[3], 0, "{name} {size}: bulge at {x},{y}, {d:.2} from the path");
            }
        }
    }
}

#[test]
fn ink_straight_lines_are_black_as_wide_as_asked_and_crisp() {
    for size in [1.0f32, 4.0, 12.0] {
        for y in [50.0f64, 50.25, 50.5] {
            let (doc, layer) = painted(ink(size, &[(20.0, y, 1.0), (280.0, y, 1.0)]));
            assert!((width_at(&doc, &layer, 150) - f64::from(size)).abs() <= 0.5, "width {size} at y={y}");
            let soft = (0..200).filter(|&yy| !matches!(px(&doc, &layer, 150, yy)[3], 0 | 255)).count();
            assert!(soft <= 2, "{size} at y={y}: {soft} soft pixels");
            if size > 1.0 {
                assert_eq!(px(&doc, &layer, 150, 50), [0, 0, 0, 255]);
            }
        }
    }
}

#[test]
fn ink_curves_and_joins_have_no_gaps_or_bulges() {
    let arc: Vec<(f64, f64)> = (0..=16)
        .map(|i| {
            let a = std::f64::consts::PI * f64::from(i) / 16.0;
            (150.0 - 80.0 * a.cos(), 60.0 + 80.0 * a.sin())
        })
        .collect();
    // A right angle, and two lines meeting at 30 degrees.
    let right = vec![(40.0, 40.0), (150.0, 40.0), (150.0, 150.0)];
    let sharp = vec![(40.0, 100.0), (200.0, 100.0), (61.4, 180.0)];
    for size in [4.0f32, 12.0] {
        for (name, path, slack) in [("right", &right, 0.05), ("sharp", &sharp, 0.05), ("curve", &arc, 0.6)] {
            let points: Vec<_> = path.iter().map(|&(x, y)| (x, y, 1.0)).collect();
            let (doc, layer) = painted(ink(size, &points));
            // The curve runs through the points; between them it lies a little outside the chords.
            assert_solid_along(&doc, &layer, path, f64::from(size), slack, name);
        }
    }
}

#[test]
fn ink_width_follows_pressure_and_opacity_applies_once() {
    let taper = [(20.0, 50.0, 0.15), (60.0, 50.0, 1.0), (240.0, 50.0, 1.0), (280.0, 50.0, 0.15)];
    let (doc, layer) = painted(ink(12.0, &taper));
    assert!((width_at(&doc, &layer, 150) - 12.0).abs() <= 0.5);
    assert!(width_at(&doc, &layer, 21) < 3.5, "tip {}", width_at(&doc, &layer, 21));
    assert!((width_at(&doc, &layer, 40) - 6.9).abs() < 1.0, "half way up {}", width_at(&doc, &layer, 40));

    // A line that crosses itself stays one even shade, and a dot is as wide as the line.
    let mut half = ink(12.0, &[(50.0, 100.0, 1.0), (150.0, 100.0, 1.0), (100.0, 60.0, 1.0), (100.0, 150.0, 1.0)]);
    half.opacity = 0.5;
    let (doc, layer) = painted(half);
    let a = px(&doc, &layer, 100, 100)[3];
    assert!(a.abs_diff(128) <= 1 && a.abs_diff(px(&doc, &layer, 60, 100)[3]) <= 1);

    let (doc, layer) = painted(ink(12.0, &[(100.0, 100.0, 1.0)]));
    assert!((width_at(&doc, &layer, 99) - 12.0).abs() < 0.6);
}

#[test]
fn ink_undoes_in_one_step_and_crosses_tiles() {
    let (mut doc, layer) = new_doc(600, 300);
    let start = doc.history.index();
    paint_agent_strokes(&mut doc, &layer, &[ink(6.0, &[(10.0, 10.0, 1.0), (590.0, 290.0, 1.0)])], "ink").unwrap();
    assert_eq!(px(&doc, &layer, 256, 129)[3], 255);
    assert_eq!(doc.history.index(), start + 1);
    doc.undo();
    assert_eq!(px(&doc, &layer, 256, 129)[3], 0);
}

/// The settings of the "Solid Ink" brush, as the interface sends them.
#[test]
fn ink_by_brush_preset_is_as_solid() {
    for size in [4.0f32, 12.0] {
        let brush = NativeBrushConfig {
            hardness: 1.0,
            flow: 1.0,
            spacing: 0.03,
            anti_alias: 2,
            use_pressure: true,
            min_size_factor: 0.08,
            taper: Some(CspTaperSettings {
                use_in: true,
                in_length: 16.0,
                use_out: true,
                out_length: 16.0,
                min_size_ratio: 0.15,
                ..CspTaperSettings::default()
            }),
            ..NativeBrushConfig::default()
        };
        let mut s = line([0, 0, 0], size, 1.0, 50.0, 20.0, 280.0, 1.0);
        s.brush = Some(Box::new(brush));
        // A preset wins over the ink flag.
        s.ink = true;
        let (doc, layer) = painted(s);
        assert_eq!(px(&doc, &layer, 150, 49), [0, 0, 0, 255]);
        assert_eq!(px(&doc, &layer, 150, 50), [0, 0, 0, 255]);
        assert!((width_at(&doc, &layer, 150) - f64::from(size)).abs() <= 0.8, "{}", width_at(&doc, &layer, 150));
        // The brush's own taper thins both ends.
        for x in [21, 279] {
            assert!(width_at(&doc, &layer, x) < f64::from(size) * 0.6, "end at {x}: {}", width_at(&doc, &layer, x));
        }
    }
}

/// Live ink is a draft: showing it changes nothing in the document.
#[test]
fn live_drafts_never_reach_the_document() {
    use crate::collab::{CpuRemoteDraftManager, RemoteStrokePoint, RemoteStrokeStartParams};
    let (doc, layer) = new_doc(300, 200);
    let history = doc.history.index();
    let mut drafts = CpuRemoteDraftManager::new();
    drafts.start_stroke(RemoteStrokeStartParams::basic("agent-live", "s0", &layer, "#000000", 12.0));
    drafts.push_chunk("agent-live", "s0", &[RemoteStrokePoint::new(20.0, 50.0, 1.0), RemoteStrokePoint::new(280.0, 50.0, 1.0)]);
    assert!(drafts.has_active_drafts());
    assert_eq!(px(&doc, &layer, 150, 50)[3], 0);
    assert!(doc.layer(&layer).unwrap().grid.tiles.is_empty());
    assert_eq!(doc.history.index(), history);
    drafts.dispose_peer("agent-live");
    assert!(!drafts.has_active_drafts());
}

/// The artist's `solid-graphite` preset as it reaches the engine: a tipless round nib, no paper.
#[test]
fn solid_graphite_is_as_wide_as_asked_with_no_holes() {
    let graphite = NativeBrushConfig {
        opacity: 1.0,
        hardness: 1.0,
        flow: 1.0,
        spacing: 0.03,
        use_pressure: true,
        min_size_factor: 0.08,
        grain: 0.0,
        ..NativeBrushConfig::default()
    };
    for size in [3.0f32, 6.0, 24.0] {
        let mut stroke = line([40, 40, 48], size, 1.0, 50.0, 20.0, 280.0, 1.0);
        stroke.brush = Some(Box::new(graphite.clone()));
        let (doc, layer) = painted(stroke);
        let width = width_at(&doc, &layer, 150);
        assert!((width - f64::from(size)).abs() <= 1.0, "{size} px came out {width}");
        let half = (size / 2.0) as i32 - 1;
        for x in 30..270 {
            for y in 50 - half..50 + half {
                assert_eq!(px(&doc, &layer, x, y), [40, 40, 48, 255], "{size} px: paper speck at {x},{y}");
            }
        }
    }
}
