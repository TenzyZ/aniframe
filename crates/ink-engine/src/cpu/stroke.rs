//! CPU stroke rasterizer for the compatibility backend.
//!
//! Mirrors the GPU brush pipeline closely enough that a stroke looks the same in both modes:
//! - dabs (`GpuBrushDab`, produced by the shared `StrokeDabEmitter`) are composited into a
//!   per-tile premultiplied stroke accumulator with the exact `composite_dab` math of
//!   `brush::shaders` (analytical ellipse SDF + hardness, R8 white / R8 black / RGBA tips with
//!   mipmaps, opacity ceiling, blend-tips modes Normal / Darken / Compare, subpixel footprint);
//! - the stroke is merged onto the layer's original pixels with the `cs_commit` math (all
//!   brush combine modes, eraser, background eraser, alpha lock, selection, 1-bit layers,
//!   4×4 ordered dither).
//!
//! Simplified compared to the GPU: paper texture / grain, dual brush, wet edge, natural paint,
//! colour mixing and ribbons are painted as plain stamps.

use super::grain::CpuGrain;
use crate::brush::tip_cache::downscale_tip_rgba8_for_upload;
use crate::brush::{
    evaluate_csp_sensor, BrushTextureKind, CompiledSensorLuts, CspBlendTipsMode, DabPaintTelemetry,
    GpuBrushDab, NativeBrushConfig, Xoshiro256StarStar,
};
use crate::document::BlendMode;
use crate::io::compositor_cpu::blend_channel;
use crate::io::png_codec::decode_png_rgba8;
use crate::memory::ScratchBackend;
use crate::natural_paint::pigment::{
    linear_rgb_to_oklab, linear_to_srgb, mix_oklab_srgb, mix_pigments_srgb, oklab_to_linear_rgb,
    srgb_to_linear,
};
use crate::selection::SparseSelectionMask;
use crate::tiles::{TileCoord, TileData, BYTES_32BIT, TILE_SIZE};
use rayon::prelude::*;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

const TS: usize = TILE_SIZE;
const TPX: usize = TS * TS;
const MIN_DAB_HALF_PX: f32 = 0.7;
const MAX_CPU_TIPS: usize = 64;
const MAX_CPU_TIP_BYTES: usize = 32 * 1024 * 1024;
const MAX_CPU_TIP_SETS: usize = 16;

// ---------------------------------------------------------------------------------------------
// Brush tips
// ---------------------------------------------------------------------------------------------

#[derive(Clone)]
enum TipPx {
    /// Alpha mask, white ink.
    R8White(Arc<Vec<u8>>),
    /// Alpha mask, black ink (Clip Studio alpha-only tips).
    R8Black(Arc<Vec<u8>>),
    /// Straight RGBA8 colour / dual-tone tip.
    Rgba8(Arc<Vec<u8>>),
}

#[derive(Clone)]
struct TipImage {
    w: u32,
    h: u32,
    px: TipPx,
}

impl TipImage {
    fn bytes(&self) -> usize {
        match &self.px {
            TipPx::R8White(b) | TipPx::R8Black(b) | TipPx::Rgba8(b) => b.len(),
        }
    }
}

/// One mip level of one tip layer: R8 (1 byte/px) or premultiplied RGBA8 (4 bytes/px).
pub struct TipMip {
    pub w: u32,
    pub h: u32,
    pub data: Vec<u8>,
}

/// A resolved tip set (1..N sub-tips of identical size, each with a full mip chain).
pub struct CpuTipSet {
    /// Shader tip mode: 1 = premultiplied RGBA8, 2 = R8 white ink, 3 = R8 black ink.
    pub mode: u32,
    pub w: u32,
    pub h: u32,
    pub layers: Vec<Vec<TipMip>>,
}

impl CpuTipSet {
    #[inline]
    pub fn is_r8(&self) -> bool {
        self.mode >= 2
    }

    /// Bilinear sample (clamp-to-edge) of `layer` at mip `level`.
    /// Returns premultiplied `[r, g, b, a]` (R8 sets return `[a, a, a, a]`).
    #[inline]
    fn sample(&self, layer: usize, level: usize, u: f32, v: f32) -> [f32; 4] {
        let lv = &self.layers[layer.min(self.layers.len() - 1)];
        let mip = &lv[level.min(lv.len() - 1)];
        let w = mip.w as i32;
        let h = mip.h as i32;
        let x = u * mip.w as f32 - 0.5;
        let y = v * mip.h as f32 - 0.5;
        let x0f = x.floor();
        let y0f = y.floor();
        let fx = x - x0f;
        let fy = y - y0f;
        let x0 = (x0f as i32).clamp(0, w - 1) as usize;
        let y0 = (y0f as i32).clamp(0, h - 1) as usize;
        let x1 = (x0f as i32 + 1).clamp(0, w - 1) as usize;
        let y1 = (y0f as i32 + 1).clamp(0, h - 1) as usize;
        let wu = mip.w as usize;
        let w00 = (1.0 - fx) * (1.0 - fy);
        let w10 = fx * (1.0 - fy);
        let w01 = (1.0 - fx) * fy;
        let w11 = fx * fy;
        if self.is_r8() {
            let d = &mip.data;
            let a = (f32::from(d[y0 * wu + x0]) * w00
                + f32::from(d[y0 * wu + x1]) * w10
                + f32::from(d[y1 * wu + x0]) * w01
                + f32::from(d[y1 * wu + x1]) * w11)
                * (1.0 / 255.0);
            [a, a, a, a]
        } else {
            let d = &mip.data;
            let mut out = [0.0f32; 4];
            for (c, o) in out.iter_mut().enumerate() {
                *o = (f32::from(d[(y0 * wu + x0) * 4 + c]) * w00
                    + f32::from(d[(y0 * wu + x1) * 4 + c]) * w10
                    + f32::from(d[(y1 * wu + x0) * 4 + c]) * w01
                    + f32::from(d[(y1 * wu + x1) * 4 + c]) * w11)
                    * (1.0 / 255.0);
            }
            out
        }
    }
}

/// Uploaded custom tips (+ built-in procedural tips on demand), bounded LRU like the GPU cache.
#[derive(Default)]
pub struct CpuTipStore {
    tips: HashMap<String, (TipImage, u64)>,
    sets: HashMap<String, (Arc<CpuTipSet>, u64)>,
    tick: u64,
    evicted: Vec<String>,
}

impl CpuTipStore {
    pub fn new() -> Self {
        Self::default()
    }

    fn next_tick(&mut self) -> u64 {
        self.tick += 1;
        self.tick
    }

    pub fn tip_count(&self) -> usize {
        self.tips.len()
    }

    /// `UploadBrushTexture` handler. Paper textures are accepted and ignored (no paper grain on
    /// the CPU path).
    pub fn upload(
        &mut self,
        hash: String,
        kind: BrushTextureKind,
        is_png: bool,
        width: u32,
        height: u32,
        data: Vec<u8>,
    ) -> Result<(), String> {
        if kind == BrushTextureKind::Paper {
            return Ok(());
        }
        let (w, h, rgba) = if is_png {
            decode_png_rgba8(&data)?
        } else {
            let expected = (width as usize)
                .checked_mul(height as usize)
                .and_then(|n| n.checked_mul(4))
                .ok_or_else(|| "Texture size overflow".to_string())?;
            if width == 0 || height == 0 || data.len() != expected {
                return Err(format!(
                    "Invalid RGBA8 texture dimensions {width}x{height} for {} bytes",
                    data.len()
                ));
            }
            (width, height, data)
        };
        let (w, h, rgba) = downscale_tip_rgba8_for_upload(w, h, rgba);
        let img = TipImage {
            w,
            h,
            px: classify_tip(rgba),
        };
        // Any assembled set that contains this key is stale now.
        self.sets
            .retain(|joined, _| !joined.split('|').any(|k| k == hash));
        let tick = self.next_tick();
        self.tips.insert(hash, (img, tick));
        self.evict_tips_if_needed();
        Ok(())
    }

    fn evict_tips_if_needed(&mut self) {
        loop {
            let bytes: usize = self.tips.values().map(|(t, _)| t.bytes()).sum();
            if self.tips.len() <= MAX_CPU_TIPS && bytes <= MAX_CPU_TIP_BYTES {
                break;
            }
            let Some(oldest) = self
                .tips
                .iter()
                .min_by_key(|(_, (_, t))| *t)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            self.tips.remove(&oldest);
            self.sets
                .retain(|joined, _| !joined.split('|').any(|k| k == oldest));
            self.evicted.push(oldest);
        }
    }

    /// Hashes evicted since the last call (the UI re-uploads them when needed).
    pub fn drain_evicted(&mut self) -> Vec<String> {
        std::mem::take(&mut self.evicted)
    }

    /// Resolves the brush's tip set (`None` = analytical round/elliptical tip).
    pub fn resolve(&mut self, brush: &NativeBrushConfig) -> Option<Arc<CpuTipSet>> {
        let mut keys: Vec<&str> = Vec::new();
        if !brush.sub_tip_keys.is_empty() {
            keys.extend(brush.sub_tip_keys.iter().map(String::as_str).filter(|k| !k.is_empty()));
        } else if let Some(k) = brush.tip_key.as_deref() {
            if !k.is_empty() {
                keys.push(k);
            }
        }
        if keys.is_empty() {
            return None;
        }
        let joined = keys.join("|");
        let tick = self.next_tick();
        if let Some(entry) = self.sets.get_mut(&joined) {
            entry.1 = tick;
            for k in &keys {
                if let Some(t) = self.tips.get_mut(*k) {
                    t.1 = tick;
                }
            }
            return Some(Arc::clone(&entry.0));
        }
        let mut images: Vec<TipImage> = Vec::with_capacity(keys.len());
        for k in &keys {
            if let Some(t) = self.tips.get_mut(*k) {
                t.1 = tick;
                images.push(t.0.clone());
            } else if let Some(b) = crate::brush::procedural_tips::cached_builtin_tip_r8(k) {
                images.push(TipImage {
                    w: b.0,
                    h: b.1,
                    px: TipPx::R8White(Arc::new(b.2.clone())),
                });
            }
        }
        if images.is_empty() {
            return None;
        }
        let set = Arc::new(build_tip_set(&images));
        if self.sets.len() >= MAX_CPU_TIP_SETS {
            if let Some(oldest) = self
                .sets
                .iter()
                .min_by_key(|(_, (_, t))| *t)
                .map(|(k, _)| k.clone())
            {
                self.sets.remove(&oldest);
            }
        }
        self.sets.insert(joined, (Arc::clone(&set), tick));
        Some(set)
    }

    /// `(layer_count, aspect_w_over_h)` exactly like `GpuRenderer::resolve_brush_tip_metrics`.
    pub fn metrics(&mut self, brush: &NativeBrushConfig) -> (usize, f32) {
        match self.resolve(brush) {
            Some(set) => (
                set.layers.len().max(1),
                set.w as f32 / set.h.max(1) as f32,
            ),
            None => (1, 1.0),
        }
    }
}

fn classify_tip(rgba8: Vec<u8>) -> TipPx {
    let mut white = true;
    let mut black = true;
    for px in rgba8.chunks_exact(4) {
        if px[3] == 0 {
            continue;
        }
        if px[0] != 255 || px[1] != 255 || px[2] != 255 {
            white = false;
        }
        if px[0] != 0 || px[1] != 0 || px[2] != 0 {
            black = false;
        }
        if !white && !black {
            return TipPx::Rgba8(Arc::new(rgba8));
        }
    }
    let r8: Vec<u8> = rgba8.chunks_exact(4).map(|p| p[3]).collect();
    if white {
        TipPx::R8White(Arc::new(r8))
    } else {
        TipPx::R8Black(Arc::new(r8))
    }
}

fn resize_bilinear(src: &[u8], sw: u32, sh: u32, dw: u32, dh: u32, ch: usize) -> Vec<u8> {
    let mut out = vec![0u8; dw as usize * dh as usize * ch];
    let sx = sw as f32 / dw as f32;
    let sy = sh as f32 / dh as f32;
    for y in 0..dh as usize {
        let fy = ((y as f32 + 0.5) * sy - 0.5).max(0.0);
        let y0 = (fy as usize).min(sh as usize - 1);
        let y1 = (y0 + 1).min(sh as usize - 1);
        let ty = fy - y0 as f32;
        for x in 0..dw as usize {
            let fx = ((x as f32 + 0.5) * sx - 0.5).max(0.0);
            let x0 = (fx as usize).min(sw as usize - 1);
            let x1 = (x0 + 1).min(sw as usize - 1);
            let tx = fx - x0 as f32;
            for c in 0..ch {
                let p = |xx: usize, yy: usize| f32::from(src[(yy * sw as usize + xx) * ch + c]);
                let v = (p(x0, y0) * (1.0 - tx) + p(x1, y0) * tx) * (1.0 - ty)
                    + (p(x0, y1) * (1.0 - tx) + p(x1, y1) * tx) * ty;
                out[(y * dw as usize + x) * ch + c] = (v + 0.5).clamp(0.0, 255.0) as u8;
            }
        }
    }
    out
}

fn build_mips(w: u32, h: u32, data: Vec<u8>, ch: usize) -> Vec<TipMip> {
    let mut mips = vec![TipMip { w, h, data }];
    while {
        let last = mips.last().expect("mip");
        last.w > 1 || last.h > 1
    } {
        let last = mips.last().expect("mip");
        let (sw, sh) = (last.w as usize, last.h as usize);
        let dw = (sw / 2).max(1);
        let dh = (sh / 2).max(1);
        let mut d = vec![0u8; dw * dh * ch];
        for y in 0..dh {
            for x in 0..dw {
                for c in 0..ch {
                    let mut s = 0u32;
                    let mut n = 0u32;
                    for oy in 0..2 {
                        for ox in 0..2 {
                            let xx = (x * 2 + ox).min(sw - 1);
                            let yy = (y * 2 + oy).min(sh - 1);
                            s += u32::from(last.data[(yy * sw + xx) * ch + c]);
                            n += 1;
                        }
                    }
                    d[(y * dw + x) * ch + c] = ((s + n / 2) / n) as u8;
                }
            }
        }
        mips.push(TipMip {
            w: dw as u32,
            h: dh as u32,
            data: d,
        });
    }
    mips
}

fn build_tip_set(images: &[TipImage]) -> CpuTipSet {
    let tw = images.iter().map(|i| i.w).max().unwrap_or(256).clamp(1, 1024);
    let th = images.iter().map(|i| i.h).max().unwrap_or(256).clamp(1, 1024);
    let all_white = images.iter().all(|i| matches!(i.px, TipPx::R8White(_)));
    let all_black = images.iter().all(|i| matches!(i.px, TipPx::R8Black(_)));
    if all_white || all_black {
        let layers = images
            .iter()
            .map(|img| {
                let (TipPx::R8White(ref r8) | TipPx::R8Black(ref r8)) = img.px else {
                    unreachable!()
                };
                let base = if img.w == tw && img.h == th {
                    r8.as_ref().clone()
                } else {
                    resize_bilinear(r8, img.w, img.h, tw, th, 1)
                };
                build_mips(tw, th, base, 1)
            })
            .collect();
        CpuTipSet {
            mode: if all_black { 3 } else { 2 },
            w: tw,
            h: th,
            layers,
        }
    } else {
        let layers = images
            .iter()
            .map(|img| {
                let premul: Vec<u8> = match &img.px {
                    TipPx::R8White(r8) => r8.iter().flat_map(|&a| [a, a, a, a]).collect(),
                    TipPx::R8Black(r8) => r8.iter().flat_map(|&a| [0, 0, 0, a]).collect(),
                    TipPx::Rgba8(rgba) => rgba
                        .chunks_exact(4)
                        .flat_map(|p| {
                            let a = u32::from(p[3]);
                            let m = |c: u8| ((u32::from(c) * a + 127) / 255) as u8;
                            [m(p[0]), m(p[1]), m(p[2]), p[3]]
                        })
                        .collect(),
                };
                let base = if img.w == tw && img.h == th {
                    premul
                } else {
                    resize_bilinear(&premul, img.w, img.h, tw, th, 4)
                };
                build_mips(tw, th, base, 4)
            })
            .collect();
        CpuTipSet {
            mode: 1,
            w: tw,
            h: th,
            layers,
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Dab rasterization
// ---------------------------------------------------------------------------------------------

#[inline(always)]
fn smoothstep(e0: f32, e1: f32, x: f32) -> f32 {
    let t = ((x - e0) / (e1 - e0)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

/// `eval_analytical_ellipse_shape` from `brush::shaders`.
#[inline(always)]
fn ellipse_shape(ux: f32, uy: f32, hw: f32, hh: f32, hardness: f32, aa: u32, mono: bool) -> f32 {
    let r = (ux * ux + uy * uy).sqrt();
    if aa == 0 || mono {
        return if r <= 1.0 { 1.0 } else { 0.0 };
    }
    let shx = hw.max(0.125);
    let shy = hh.max(0.125);
    let gx = ux / shx;
    let gy = uy / shy;
    let grad_len = (gx * gx + gy * gy).sqrt();
    let pixel_dist = if r > 1e-5 {
        (r - 1.0) * r / grad_len.max(1e-5)
    } else {
        -shx.min(shy)
    };
    let aa_w = if aa >= 3 {
        2.1
    } else if aa == 2 {
        1.35
    } else {
        0.85
    };
    let half = aa_w * 0.5;
    if pixel_dist > half + 0.25 {
        return 0.0;
    }
    let aa_mask = 1.0 - smoothstep(-half, half, pixel_dist);
    let h = hardness.clamp(0.0, 1.0);
    let soft = 1.0 - h;
    if soft <= 1e-4 {
        return aa_mask;
    }
    let soft_edge = 1.0 - smoothstep(h, 1.0, r);
    let bell = soft_edge.clamp(0.0, 1.0).powf(1.0 + soft * 0.85);
    let hard_blend = smoothstep(0.0, 0.06, soft);
    aa_mask * (1.0 + (bell - 1.0) * hard_blend)
}

/// Per-dab constants hoisted out of the pixel loop.
struct PreDab {
    cx: f32,
    cy: f32,
    hw: f32,
    hh: f32,
    c: f32,
    s: f32,
    gain: f32,
    ex: f32,
    ey: f32,
    layer: usize,
    level: usize,
    hardness: f32,
    rgb: [f32; 3],
    bg: [f32; 3],
    alpha: f32,
    op_cap: f32,
    flip_x: f32,
    flip_y: f32,
    grain: f32,
    pressure: f32,
}

/// Stroke-wide raster settings (the `DabComputeUniforms` flags).
#[derive(Clone)]
struct RasterCfg {
    tips: Option<Arc<CpuTipSet>>,
    aa: u32,
    mono: bool,
    footprint_on: bool,
    pad: f32,
    blend: u32,
    is_color_tip: bool,
    is_dual_tone: bool,
    grain: Option<Arc<CpuGrain>>,
}

impl RasterCfg {
    fn prepare(&self, d: &GpuBrushDab) -> PreDab {
        let h = [d.pos_size[2].max(0.125), d.pos_size[3].max(0.125)];
        let (hw, hh, gain) = if self.footprint_on {
            let ew = h[0].max(MIN_DAB_HALF_PX);
            let eh = h[1].max(MIN_DAB_HALF_PX);
            (ew, eh, (h[0] * h[1]) / (ew * eh))
        } else {
            (h[0], h[1], 1.0)
        };
        let c = d.rot_tip[0];
        let s = d.rot_tip[1];
        let ex = hw * c.abs() + hh * s.abs() + self.pad;
        let ey = hw * s.abs() + hh * c.abs() + self.pad;
        let (layer, level) = match &self.tips {
            Some(t) => {
                let max_layer = t.layers.len().max(1) - 1;
                let layer = (d.rot_tip[2].round().max(0.0) as usize).min(max_layer);
                let dw = (hw * 2.0).max(0.5);
                let dh = (hh * 2.0).max(0.5);
                let lod = (t.w as f32 / dw).max(t.h as f32 / dh).log2().max(0.0);
                (layer, lod.round() as usize)
            }
            None => (0, 0),
        };
        PreDab {
            cx: d.pos_size[0],
            cy: d.pos_size[1],
            hw,
            hh,
            c,
            s,
            gain,
            ex,
            ey,
            layer,
            level,
            hardness: d.rot_tip[3],
            rgb: [d.color_rgba[0], d.color_rgba[1], d.color_rgba[2]],
            bg: [d.bg_grain[0], d.bg_grain[1], d.bg_grain[2]],
            alpha: d.color_rgba[3],
            op_cap: d.extra[0].abs().clamp(0.004, 1.0),
            flip_x: if d.extra[0] >= 0.0 { 1.0 } else { -1.0 },
            flip_y: d.extra[1],
            grain: d.bg_grain[3],
            pressure: d.extra[2],
        }
    }

    /// `composite_dab` for one pixel center (`doc_x`, `doc_y`) onto premultiplied `acc`.
    #[inline(always)]
    fn composite(&self, acc: &mut [f32; 4], d: &PreDab, doc_x: f32, doc_y: f32) {
        let dx = doc_x - d.cx;
        let dy = doc_y - d.cy;
        if dx.abs() > d.ex || dy.abs() > d.ey {
            return;
        }
        let lx = dx * d.c + dy * d.s;
        let ly = -dx * d.s + dy * d.c;
        let ux = lx / d.hw;
        let uy = ly / d.hh;
        let mut rgb = d.rgb;
        let mut shape_a;
        if let Some(ref tips) = self.tips {
            let u = ux * d.flip_x * 0.5 + 0.5;
            let v = uy * d.flip_y * 0.5 + 0.5;
            if !(0.0..=1.0).contains(&u) || !(0.0..=1.0).contains(&v) {
                return;
            }
            let tex = tips.sample(d.layer, d.level, u, v);
            let r8 = tips.is_r8();
            shape_a = if r8 { tex[0] } else { tex[3] };
            if self.is_color_tip || self.is_dual_tone {
                let straight = if r8 {
                    if tips.mode == 3 {
                        [0.0; 3]
                    } else {
                        [1.0; 3]
                    }
                } else if tex[3] > 1e-5 {
                    [
                        (tex[0] / tex[3]).clamp(0.0, 1.0),
                        (tex[1] / tex[3]).clamp(0.0, 1.0),
                        (tex[2] / tex[3]).clamp(0.0, 1.0),
                    ]
                } else {
                    [0.0; 3]
                };
                if self.is_color_tip {
                    rgb = straight;
                } else {
                    let lum = straight[0] * 0.299 + straight[1] * 0.587 + straight[2] * 0.114;
                    for i in 0..3 {
                        rgb[i] = d.rgb[i] + (d.bg[i] - d.rgb[i]) * lum;
                    }
                }
            }
            if self.aa == 0 || self.mono {
                shape_a = if shape_a >= 0.5 { 1.0 } else { 0.0 };
            } else if self.aa == 1 {
                shape_a = smoothstep(0.28, 0.72, shape_a);
            }
        } else {
            shape_a = ellipse_shape(ux, uy, d.hw, d.hh, d.hardness, self.aa, self.mono);
        }
        if shape_a <= 0.0005 {
            return;
        }
        let mut alpha = (shape_a * d.alpha * d.gain).clamp(0.0, 1.0);
        if let Some(paper) = &self.grain {
            alpha = paper.apply(alpha, d.grain, d.pressure, doc_x, doc_y);
        }
        if self.aa == 0 || self.mono {
            alpha = if alpha >= 0.5 { 1.0 } else { 0.0 };
        }
        if alpha <= 0.0005 {
            return;
        }
        let op_cap = d.op_cap;
        match self.blend {
            2 => {
                let target_a = acc[3].max(alpha);
                if acc[3] <= 0.0005 {
                    *acc = [rgb[0] * target_a, rgb[1] * target_a, rgb[2] * target_a, target_a];
                } else {
                    let inv = 1.0 / acc[3];
                    let delta_a = (alpha - acc[3]).max(0.0);
                    let t = ((delta_a + alpha * 0.25) / (target_a + alpha * 0.25).max(1e-5)).clamp(0.0, 1.0);
                    for i in 0..3 {
                        let dc = (acc[i] * inv).clamp(0.0, 1.0);
                        acc[i] = (dc + (rgb[i] - dc) * t) * target_a;
                    }
                    acc[3] = target_a;
                }
            }
            1 => {
                if acc[3] <= 0.0005 {
                    let out_a = alpha.min(op_cap);
                    *acc = [rgb[0] * out_a, rgb[1] * out_a, rgb[2] * out_a, out_a];
                } else {
                    let a0 = acc[3];
                    let inv = 1.0 / a0;
                    let raw_over_a = (alpha + a0 * (1.0 - alpha)).clamp(0.0, 1.0);
                    let cap_a = a0.max(op_cap);
                    let out_a = raw_over_a.min(cap_a);
                    let eff_a = if raw_over_a > cap_a + 1e-6 {
                        ((out_a - a0) / (1.0 - a0).max(1e-5)).clamp(0.0, alpha)
                    } else {
                        alpha
                    };
                    for i in 0..3 {
                        let dc = (acc[i] * inv).clamp(0.0, 1.0);
                        let dark = dc.min(rgb[i]);
                        let v = dark * (eff_a * a0) + rgb[i] * (eff_a * (1.0 - a0)) + dc * (a0 * (1.0 - eff_a));
                        acc[i] = v.min(out_a);
                    }
                    acc[3] = out_a;
                }
            }
            _ => {
                let a0 = acc[3];
                let raw_over_a = (a0 + alpha * (1.0 - a0)).clamp(0.0, 1.0);
                let cap_a = a0.max(op_cap);
                let out_a = raw_over_a.min(cap_a);
                let eff_a = if raw_over_a > cap_a + 1e-6 {
                    ((out_a - a0) / (1.0 - a0).max(1e-5)).clamp(0.0, alpha)
                } else {
                    alpha
                };
                for i in 0..3 {
                    acc[i] = (rgb[i] * eff_a + acc[i] * (1.0 - eff_a)).min(out_a);
                }
                acc[3] = out_a;
            }
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Stroke
// ---------------------------------------------------------------------------------------------

/// What the stroke paints into.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CpuStrokeTarget {
    Raster,
    /// 8-bit layer mask (painted as luminance).
    Mask,
    /// Select pen / select eraser (alpha goes into the document selection on pen-up).
    Selection,
}

/// Inputs of the commit formula that are fixed for the whole stroke.
#[derive(Clone)]
struct CommitCfg {
    combine: u32,
    is_eraser: bool,
    is_bg_eraser: bool,
    alpha_locked: bool,
    mono_layer: bool,
    opacity: f32,
    bg: [f32; 3],
}

/// Parameters for the watercolor wet-edge inner-rim post-pass (`build_wet_edge_tile_wgsl` parity).
#[derive(Clone, Copy)]
struct WetEdgeCfg {
    strength: f32,
    radius_px: i32,
    alpha_power: f32,
    value_power: f32,
}

impl WetEdgeCfg {
    fn from_brush(brush: &NativeBrushConfig) -> Option<Self> {
        if brush.wet_edge <= 0.01 || brush.is_effective_eraser() {
            return None;
        }
        Some(Self {
            strength: brush.wet_edge.clamp(0.0, 1.0),
            radius_px: (brush.wet_edge_radius.round() as i32).clamp(1, 30),
            alpha_power: brush.wet_edge_alpha_power.max(0.0),
            value_power: brush.wet_edge_value_power.max(0.0),
        })
    }
}

/// Accumulated premultiplied stroke pixels of one tile (`u16` per channel, 0..=65535).
type AccTile = Box<[u16]>;

pub struct CpuStroke {
    pub target: CpuStrokeTarget,
    raster: RasterCfg,
    commit: CommitCfg,
    wet_edge: Option<WetEdgeCfg>,
    doc_w: u32,
    doc_h: u32,
    acc: HashMap<TileCoord, AccTile>,
    /// Tiles stamped since the last `take_live_tiles`.
    pending: HashSet<TileCoord>,
    /// Decoded straight-RGBA8 pixels of each touched tile before the stroke (`None` = empty /
    /// mask default).
    base: HashMap<TileCoord, Option<Arc<Vec<u8>>>>,
    selection: Option<SparseSelectionMask>,
    sel_cache: HashMap<TileCoord, Option<Arc<Vec<u8>>>>,
    mask_default: u8,
    selection_erase: bool,
    acc_version: u64,
}

impl CpuStroke {
    /// Paints with the brush's paper grain. Off for the artist's strokes in CPU mode, which are
    /// drawn live and stay as fast as they were.
    pub fn with_paper_grain(mut self, brush: &NativeBrushConfig) -> Self {
        self.raster.grain = CpuGrain::for_brush(brush).map(Arc::new);
        self
    }

    /// Applies the brush's watercolor wet-edge inner-rim pooling pass on commit (exact OKLab +
    /// 3×3-neighbor Gaussian alpha blur parity with `build_wet_edge_tile_wgsl`).
    pub fn with_wet_edge(mut self, brush: &NativeBrushConfig) -> Self {
        if self.target == CpuStrokeTarget::Raster && !self.commit.is_eraser {
            self.wet_edge = WetEdgeCfg::from_brush(brush);
        }
        self
    }

    #[allow(clippy::too_many_arguments)]
    pub fn new(
        brush: &NativeBrushConfig,
        tips: Option<Arc<CpuTipSet>>,
        target: CpuStrokeTarget,
        mono_layer: bool,
        alpha_locked: bool,
        selection: Option<SparseSelectionMask>,
        mask_default: u8,
        doc_w: u32,
        doc_h: u32,
    ) -> Self {
        let aa = u32::from(brush.anti_alias.min(3));
        let mono = mono_layer || brush.anti_alias == 0;
        let pad = if aa == 0 || mono {
            1.0
        } else if aa >= 3 {
            2.75
        } else if aa == 2 {
            2.0
        } else {
            1.5
        };
        let blend = match brush.blend_tips_mode {
            CspBlendTipsMode::Normal => 0,
            CspBlendTipsMode::Darken => 1,
            CspBlendTipsMode::Compare => 2,
        };
        let combine = brush.brush_combine_mode.as_u32();
        Self {
            target,
            raster: RasterCfg {
                tips,
                aa,
                mono,
                footprint_on: aa != 0 && !mono,
                pad,
                blend,
                is_color_tip: brush.is_color_tip,
                is_dual_tone: brush.is_dual_tone_tip,
                grain: None,
            },
            commit: CommitCfg {
                combine,
                is_eraser: brush.is_eraser || brush.is_transparent_ink || combine == 30,
                is_bg_eraser: brush.is_bg_eraser,
                alpha_locked,
                mono_layer: mono_layer && target == CpuStrokeTarget::Raster,
                opacity: brush.opacity.clamp(0.0, 1.0),
                bg: brush.bg_color,
            },
            wet_edge: None,
            doc_w,
            doc_h,
            acc: HashMap::new(),
            pending: HashSet::new(),
            base: HashMap::new(),
            selection: selection.filter(|s| !s.is_empty()),
            sel_cache: HashMap::new(),
            mask_default,
            selection_erase: false,
            acc_version: 0,
        }
    }

    #[inline]
    pub fn set_selection_erase(&mut self, erase: bool) {
        self.selection_erase = erase;
    }

    #[inline]
    pub fn is_selection_stroke(&self) -> bool {
        self.target == CpuStrokeTarget::Selection
    }

    #[inline]
    pub fn is_selection_erase(&self) -> bool {
        self.target == CpuStrokeTarget::Selection && self.selection_erase
    }

    #[inline]
    pub fn acc_version(&self) -> u64 {
        self.acc_version
    }

    #[inline]
    pub fn acc_tile(&self, coord: TileCoord) -> Option<&[u16]> {
        self.acc.get(&coord).map(|b| &b[..])
    }

    #[inline]
    pub fn acc_tile_coords(&self) -> impl Iterator<Item = TileCoord> + '_ {
        self.acc.keys().copied()
    }

    pub fn touched_coords(&self) -> Vec<TileCoord> {
        self.acc.keys().copied().collect()
    }

    pub fn has_pending(&self) -> bool {
        !self.pending.is_empty()
    }

    /// Drops all accumulated pixels (finalize re-raster). Every previously touched tile is
    /// marked pending so the next live update restores it before the new dabs land.
    pub fn reset_accumulation(&mut self) {
        let coords: Vec<TileCoord> = self.acc.keys().copied().collect();
        for c in coords {
            if let Some(t) = self.acc.get_mut(&c) {
                t.fill(0);
            }
            self.pending.insert(c);
        }
        self.acc_version = self.acc_version.wrapping_add(1);
    }

    /// Lays one tile of a coverage mask down as the stroke, in one colour (the ink pen).
    pub fn set_coverage(&mut self, coord: TileCoord, coverage: &[u16], rgb: [f32; 3]) {
        let mut tile = vec![0u16; TPX * 4].into_boxed_slice();
        for (px, &cover) in tile.chunks_exact_mut(4).zip(coverage) {
            for (channel, value) in px.iter_mut().zip(rgb) {
                *channel = (value.clamp(0.0, 1.0) * f32::from(cover) + 0.5) as u16;
            }
            px[3] = cover;
        }
        self.acc.insert(coord, tile);
        self.pending.insert(coord);
        self.acc_version = self.acc_version.wrapping_add(1);
    }

    /// Composites `dabs` (in order) into the accumulator. Returns tiles touched for the first time.
    pub fn stamp(&mut self, dabs: &[GpuBrushDab]) -> Vec<TileCoord> {
        if dabs.is_empty() {
            return Vec::new();
        }
        let pre: Vec<PreDab> = dabs.iter().map(|d| self.raster.prepare(d)).collect();
        let doc_w = self.doc_w as f32;
        let doc_h = self.doc_h as f32;
        let max_tx = ((self.doc_w as usize).div_ceil(TS) as i32 - 1).max(0);
        let max_ty = ((self.doc_h as usize).div_ceil(TS) as i32 - 1).max(0);
        // Bucket dab indices per tile, preserving submission order.
        let mut buckets: HashMap<TileCoord, Vec<u32>> = HashMap::new();
        for (i, d) in pre.iter().enumerate() {
            let x0 = (d.cx - d.ex).max(0.0);
            let y0 = (d.cy - d.ey).max(0.0);
            let x1 = (d.cx + d.ex).min(doc_w);
            let y1 = (d.cy + d.ey).min(doc_h);
            if x1 <= x0 || y1 <= y0 {
                continue;
            }
            let tx0 = ((x0 as i32) / TS as i32).clamp(0, max_tx);
            let ty0 = ((y0 as i32) / TS as i32).clamp(0, max_ty);
            let tx1 = ((x1 as i32) / TS as i32).clamp(0, max_tx);
            let ty1 = ((y1 as i32) / TS as i32).clamp(0, max_ty);
            for ty in ty0..=ty1 {
                for tx in tx0..=tx1 {
                    buckets.entry(TileCoord::new(tx, ty)).or_default().push(i as u32);
                }
            }
        }
        let mut newly = Vec::new();
        let mut work: Vec<(TileCoord, AccTile, Vec<u32>)> = Vec::with_capacity(buckets.len());
        for (coord, idx) in buckets {
            let tile = match self.acc.remove(&coord) {
                Some(t) => t,
                None => {
                    newly.push(coord);
                    vec![0u16; TPX * 4].into_boxed_slice()
                }
            };
            work.push((coord, tile, idx));
        }
        let raster = &self.raster;
        let pre = &pre;
        let done: Vec<(TileCoord, AccTile)> = work
            .into_par_iter()
            .map(|(coord, mut tile, idx)| {
                rasterize_tile(raster, pre, &idx, coord, &mut tile, doc_w, doc_h);
                (coord, tile)
            })
            .collect();
        if !done.is_empty() {
            self.acc_version = self.acc_version.wrapping_add(1);
        }
        for (coord, tile) in done {
            self.pending.insert(coord);
            self.acc.insert(coord, tile);
        }
        newly
    }

    /// Remembers the pre-stroke pixels of `coord` (call once per newly touched tile, BEFORE any
    /// live tile of the stroke is written into the layer).
    pub fn set_base_tile(&mut self, coord: TileCoord, before: Option<&Arc<TileData>>, scratch: Option<&dyn ScratchBackend>) {
        if self.base.contains_key(&coord) {
            return;
        }
        let px = match self.target {
            CpuStrokeTarget::Selection => None,
            CpuStrokeTarget::Raster => before.and_then(|t| t.to_rgba8(scratch, false).ok()).filter(|v| v.len() == BYTES_32BIT),
            CpuStrokeTarget::Mask => {
                let raw: Vec<u8> = match before {
                    Some(t) => match t.solid_rgba8() {
                        Some(p) => vec![p[0]; TPX],
                        None => t.materialize_raw(scratch).unwrap_or_else(|_| vec![self.mask_default; TPX]),
                    },
                    None => vec![self.mask_default; TPX],
                };
                let raw = if raw.len() == TPX { raw } else { vec![self.mask_default; TPX] };
                Some(raw.iter().flat_map(|&v| [v, v, v, 255]).collect())
            }
        };
        self.base.insert(coord, px.map(Arc::new));
    }

    /// Like [`Self::set_base_tile`], but a raster tile that cannot be read (paged out with no or a
    /// failing scratch backend, corrupt data, wrong size) is an error instead of an empty base,
    /// so the caller can abandon the stroke rather than erase those pixels. Mask and selection
    /// strokes behave exactly as in [`Self::set_base_tile`].
    pub fn try_set_base_tile(
        &mut self,
        coord: TileCoord,
        before: Option<&Arc<TileData>>,
        scratch: Option<&dyn ScratchBackend>,
    ) -> Result<(), String> {
        if self.target != CpuStrokeTarget::Raster {
            self.set_base_tile(coord, before, scratch);
            return Ok(());
        }
        if self.base.contains_key(&coord) {
            return Ok(());
        }
        let px = match before {
            None => None,
            Some(t) => {
                let v = t.to_rgba8(scratch, false).map_err(|e| {
                    format!("Could not read tile ({}, {}): {e}", coord.tx, coord.ty)
                })?;
                if v.len() != BYTES_32BIT {
                    return Err(format!(
                        "Tile ({}, {}) has {} bytes instead of {BYTES_32BIT}",
                        coord.tx,
                        coord.ty,
                        v.len()
                    ));
                }
                Some(Arc::new(v))
            }
        };
        self.base.insert(coord, px);
        Ok(())
    }

    fn selection_tile(&mut self, coord: TileCoord) -> Option<Arc<Vec<u8>>> {
        let sel = self.selection.as_ref()?;
        self.sel_cache
            .entry(coord)
            .or_insert_with(|| {
                let t = sel.materialize_tile(coord);
                (t.len() == TPX).then(|| Arc::new(t))
            })
            .clone()
    }

    /// Commits pending tiles (stamped since the last call) onto their base pixels.
    /// Returns straight RGBA8 tiles ready for `apply_gpu_committed_tiles` /
    /// `apply_gpu_committed_mask_tiles`.
    pub fn take_live_tiles(&mut self) -> Vec<(TileCoord, Vec<u8>)> {
        let coords: Vec<TileCoord> = self.pending.drain().collect();
        self.commit_coords(&coords)
    }

    /// Forgets which tiles changed since the last live update (no pixels are produced).
    pub fn discard_pending(&mut self) {
        self.pending.clear();
    }

    /// Final pixels of every tile the stroke touched (pen-up commit).
    pub fn commit_all_tiles(&mut self) -> Vec<(TileCoord, Vec<u8>)> {
        self.pending.clear();
        let coords: Vec<TileCoord> = self.acc.keys().copied().collect();
        self.commit_coords(&coords)
    }

    fn commit_coords(&mut self, coords: &[TileCoord]) -> Vec<(TileCoord, Vec<u8>)> {
        let jobs: Vec<(TileCoord, Option<Arc<Vec<u8>>>, Option<Arc<Vec<u8>>>)> = coords
            .iter()
            .map(|&c| {
                let sel = self.selection_tile(c);
                let base = self.base.get(&c).cloned().flatten();
                (c, base, sel)
            })
            .collect();
        let acc = &self.acc;
        let cfg = &self.commit;
        let wet = self.wet_edge;
        jobs.into_par_iter()
            .map(|(c, base, sel)| {
                let resolved_wet = wet.and_then(|w| {
                    acc.get(&c).map(|tile| resolve_wet_edge_acc_tile(c, tile, acc, w))
                });
                let acc_slice = resolved_wet
                    .as_deref()
                    .or_else(|| acc.get(&c).map(|t| &t[..]));
                let out = commit_tile(
                    cfg,
                    acc_slice,
                    base.as_deref().map(|v| &v[..]),
                    sel.as_deref().map(|v| &v[..]),
                );
                (c, out)
            })
            .collect()
    }

    /// Selection strokes: stroke alpha per touched tile (already scaled back to full strength).
    pub fn selection_alpha_tiles(&self) -> Vec<(TileCoord, Vec<u8>)> {
        self.acc
            .iter()
            .map(|(&c, t)| {
                let a: Vec<u8> = t
                    .chunks_exact(4)
                    .map(|p| ((u32::from(p[3]) * 255 + 32767) / 65535) as u8)
                    .collect();
                (c, a)
            })
            .collect()
    }
}

#[allow(clippy::too_many_arguments)]
fn rasterize_tile(
    raster: &RasterCfg,
    pre: &[PreDab],
    idx: &[u32],
    coord: TileCoord,
    tile: &mut [u16],
    doc_w: f32,
    doc_h: f32,
) {
    let ox = coord.tx as f32 * TS as f32;
    let oy = coord.ty as f32 * TS as f32;
    const SCALE: f32 = 65535.0;
    const INV: f32 = 1.0 / 65535.0;
    for &i in idx {
        let d = &pre[i as usize];
        // Pixel rect of this dab inside the tile (and the document).
        let px0 = ((d.cx - d.ex - ox).floor().max(0.0)) as usize;
        let py0 = ((d.cy - d.ey - oy).floor().max(0.0)) as usize;
        let px1 = ((d.cx + d.ex - ox).ceil().min(TS as f32).min(doc_w - ox)).max(0.0) as usize;
        let py1 = ((d.cy + d.ey - oy).ceil().min(TS as f32).min(doc_h - oy)).max(0.0) as usize;
        if px1 <= px0 || py1 <= py0 {
            continue;
        }
        for py in py0..py1 {
            let doc_y = oy + py as f32 + 0.5;
            let row = py * TS;
            for px in px0..px1 {
                let doc_x = ox + px as f32 + 0.5;
                let o = (row + px) * 4;
                let mut acc = [
                    f32::from(tile[o]) * INV,
                    f32::from(tile[o + 1]) * INV,
                    f32::from(tile[o + 2]) * INV,
                    f32::from(tile[o + 3]) * INV,
                ];
                let before = acc;
                raster.composite(&mut acc, d, doc_x, doc_y);
                if acc != before {
                    for k in 0..4 {
                        tile[o + k] = (acc[k].clamp(0.0, 1.0) * SCALE + 0.5) as u16;
                    }
                }
            }
        }
    }
}

const BAYER: [f32; 16] = [
    0.0, 8.0, 2.0, 10.0, 12.0, 4.0, 14.0, 6.0, 3.0, 11.0, 1.0, 9.0, 15.0, 7.0, 13.0, 5.0,
];

#[inline(always)]
fn dither_u8(v: f32, d: f32) -> u8 {
    if v <= 0.0001 {
        return 0;
    }
    if v >= 0.9999 {
        return 255;
    }
    (v * 255.0 + d).round().clamp(0.0, 255.0) as u8
}

const BLEND_BY_CODE: [BlendMode; 28] = [
    BlendMode::Normal,
    BlendMode::Multiply,
    BlendMode::Screen,
    BlendMode::Overlay,
    BlendMode::Darken,
    BlendMode::Lighten,
    BlendMode::ColorDodge,
    BlendMode::ColorBurn,
    BlendMode::HardLight,
    BlendMode::SoftLight,
    BlendMode::Difference,
    BlendMode::Exclusion,
    BlendMode::PassThrough,
    BlendMode::LinearBurn,
    BlendMode::AddGlow,
    BlendMode::ColorDodgeGlow,
    BlendMode::Divide,
    BlendMode::VividLight,
    BlendMode::LinearLight,
    BlendMode::PinLight,
    BlendMode::HardMix,
    BlendMode::Subtract,
    BlendMode::DarkerColor,
    BlendMode::LighterColor,
    BlendMode::Hue,
    BlendMode::Saturation,
    BlendMode::Color,
    BlendMode::Luminosity,
];

/// `cs_commit` for one tile. `acc` = premultiplied u16 stroke, `base` = straight RGBA8 layer
/// pixels before the stroke, `sel` = 8-bit selection alpha.
fn commit_tile(cfg: &CommitCfg, acc: Option<&[u16]>, base: Option<&[u8]>, sel: Option<&[u8]>) -> Vec<u8> {
    let mut out = match base {
        Some(b) => b.to_vec(),
        None => vec![0u8; BYTES_32BIT],
    };
    let Some(acc) = acc else {
        return out;
    };
    let blend_mode = BLEND_BY_CODE[(cfg.combine as usize).min(27)];
    const INV16: f32 = 1.0 / 65535.0;
    for i in 0..TPX {
        let sa16 = acc[i * 4 + 3];
        if sa16 == 0 {
            if cfg.mono_layer {
                let a = out[i * 4 + 3];
                if a >= 128 {
                    out[i * 4 + 3] = 255;
                } else {
                    out[i * 4..i * 4 + 4].fill(0);
                }
            }
            continue;
        }
        let s_a = f32::from(sa16) * INV16;
        let sel_a = sel.map_or(1.0, |s| f32::from(s[i]) * (1.0 / 255.0));
        let stroke_a = (s_a * cfg.opacity * sel_a).clamp(0.0, 1.0);
        let o = i * 4;
        let dst_rgb = [
            f32::from(out[o]) / 255.0,
            f32::from(out[o + 1]) / 255.0,
            f32::from(out[o + 2]) / 255.0,
        ];
        let dst_a = f32::from(out[o + 3]) / 255.0;
        let mut res = [dst_rgb[0], dst_rgb[1], dst_rgb[2], dst_a];
        if stroke_a > 0.0005 {
            let src_rgb = if s_a > 0.0005 {
                let inv = 1.0 / s_a;
                [
                    (f32::from(acc[o]) * INV16 * inv).clamp(0.0, 1.0),
                    (f32::from(acc[o + 1]) * INV16 * inv).clamp(0.0, 1.0),
                    (f32::from(acc[o + 2]) * INV16 * inv).clamp(0.0, 1.0),
                ]
            } else {
                [0.0; 3]
            };
            if cfg.is_bg_eraser {
                if cfg.alpha_locked {
                    if dst_a > 0.0005 {
                        for k in 0..3 {
                            res[k] = dst_rgb[k] + (cfg.bg[k] - dst_rgb[k]) * stroke_a;
                        }
                    }
                } else {
                    let out_a = (stroke_a + dst_a * (1.0 - stroke_a)).clamp(0.0, 1.0);
                    for k in 0..3 {
                        res[k] = ((cfg.bg[k] * stroke_a + dst_rgb[k] * dst_a * (1.0 - stroke_a)) / out_a.max(1e-5)).clamp(0.0, 1.0);
                    }
                    res[3] = out_a;
                }
            } else if cfg.is_eraser {
                if !cfg.alpha_locked {
                    let new_a = (dst_a * (1.0 - stroke_a)).clamp(0.0, 1.0);
                    res = if new_a > 0.0005 {
                        [dst_rgb[0], dst_rgb[1], dst_rgb[2], new_a]
                    } else {
                        [0.0; 4]
                    };
                }
            } else if cfg.combine == 29 {
                if !cfg.alpha_locked {
                    let inv_da = 1.0 - dst_a;
                    let out_a = (dst_a + stroke_a * inv_da).clamp(0.0, 1.0);
                    if out_a > 0.0005 {
                        for k in 0..3 {
                            res[k] = ((dst_rgb[k] * dst_a + src_rgb[k] * stroke_a * inv_da) / out_a).clamp(0.0, 1.0);
                        }
                        res[3] = out_a;
                    }
                }
            } else if cfg.combine == 31 {
                let target_a = if cfg.alpha_locked { dst_a } else { dst_a.max(stroke_a) };
                if target_a > 0.0005 {
                    let over_a = stroke_a + dst_a * (1.0 - stroke_a);
                    let t = if cfg.alpha_locked {
                        stroke_a
                    } else {
                        stroke_a / over_a.max(1e-5)
                    }
                    .clamp(0.0, 1.0);
                    for k in 0..3 {
                        res[k] = (dst_rgb[k] + (src_rgb[k] - dst_rgb[k]) * t).clamp(0.0, 1.0);
                    }
                    res[3] = target_a;
                }
            } else if cfg.combine == 28 {
                let out_a = if cfg.alpha_locked {
                    dst_a
                } else {
                    (stroke_a + dst_a * (1.0 - stroke_a)).clamp(0.0, 1.0)
                };
                if out_a > 0.0005 {
                    for k in 0..3 {
                        let add = (dst_rgb[k] * dst_a + src_rgb[k] * stroke_a).clamp(0.0, out_a);
                        res[k] = (add / out_a).clamp(0.0, 1.0);
                    }
                    res[3] = out_a;
                }
            } else {
                let plain = cfg.combine == 0 || dst_a <= 0.0005;
                let blended = if plain {
                    src_rgb
                } else {
                    [
                        blend_channel(blend_mode, dst_rgb[0], src_rgb[0]),
                        blend_channel(blend_mode, dst_rgb[1], src_rgb[1]),
                        blend_channel(blend_mode, dst_rgb[2], src_rgb[2]),
                    ]
                };
                if cfg.alpha_locked {
                    if dst_a > 0.0005 {
                        for k in 0..3 {
                            res[k] = (dst_rgb[k] + (blended[k] - dst_rgb[k]) * stroke_a).clamp(0.0, 1.0);
                        }
                    }
                } else {
                    let out_a = (stroke_a + dst_a * (1.0 - stroke_a)).clamp(0.0, 1.0);
                    if out_a > 0.0005 {
                        for k in 0..3 {
                            let premul = blended[k] * (stroke_a * dst_a)
                                + src_rgb[k] * (stroke_a * (1.0 - dst_a))
                                + dst_rgb[k] * (dst_a * (1.0 - stroke_a));
                            res[k] = (premul / out_a).clamp(0.0, 1.0);
                        }
                        res[3] = out_a;
                    }
                }
            }
        }
        if cfg.mono_layer {
            if res[3] >= 0.5 {
                res[3] = 1.0;
            } else {
                res = [0.0; 4];
            }
        }
        let x = i % TS;
        let y = i / TS;
        let d = if cfg.mono_layer {
            0.0
        } else {
            ((BAYER[(y & 3) * 4 + (x & 3)] + 0.5) / 16.0 - 0.5) * 0.875
        };
        out[o] = dither_u8(res[0], d);
        out[o + 1] = dither_u8(res[1], d);
        out[o + 2] = dither_u8(res[2], d);
        out[o + 3] = dither_u8(res[3], d);
    }
    out
}

// ---------------------------------------------------------------------------------------------
// Watercolor wet-edge inner-rim resolve (exact OKLab + 3×3-neighbor Gaussian parity with WGSL)
// ---------------------------------------------------------------------------------------------

#[inline]
fn apply_watercolor_wet_edge_color(orig_rgb: [f32; 3], strength: f32) -> [f32; 3] {
    let s = strength.clamp(0.0, 0.85);
    let mut lab = linear_rgb_to_oklab(
        srgb_to_linear(orig_rgb[0]),
        srgb_to_linear(orig_rgb[1]),
        srgb_to_linear(orig_rgb[2]),
    );
    lab[0] = (lab[0] * (1.0 - s * 0.34)).clamp(0.0, 1.0);
    let chroma = lab[1].hypot(lab[2]);
    let boost = 1.0 + s * 0.42;
    lab[1] *= boost;
    lab[2] *= boost;
    let yellow_w =
        smoothstep(0.06, 0.16, lab[2]) * (1.0 - smoothstep(0.06, 0.16, lab[1].abs()));
    lab[1] += yellow_w * s * 0.048 * (chroma * 5.0).clamp(0.0, 1.0);
    let lin = oklab_to_linear_rgb(lab[0], lab[1], lab[2]);
    [
        linear_to_srgb(lin[0]),
        linear_to_srgb(lin[1]),
        linear_to_srgb(lin[2]),
    ]
}

fn gaussian_weights_1d(r: i32) -> ([f32; 31], f32) {
    let r = r.clamp(1, 30);
    let sigma = (r as f32 * 0.5).max(0.8);
    let inv_2s2 = 1.0 / (2.0 * sigma * sigma);
    let mut w = [0.0f32; 31];
    w[0] = 1.0;
    let mut sum = 1.0f32;
    for d in 1..=r {
        let wd = (-((d * d) as f32) * inv_2s2).exp();
        w[d as usize] = wd;
        sum += 2.0 * wd;
    }
    (w, sum.max(1e-5))
}

/// 3×3-neighbor-aware separable Gaussian blur of a per-tile scalar field (`alpha` or `cov`),
/// matching `cs_wet_horiz` + `cs_wet_vert` / `cs_cmix_wet_horiz` + `cs_cmix_resolve` seamlessly
/// across `256×256` tile boundaries.
fn blur_scalar_tile_3x3<F>(coord: TileCoord, radius_px: i32, sample: F) -> Vec<f32>
where
    F: Fn(TileCoord, usize, usize) -> f32,
{
    let r = radius_px.clamp(1, 30);
    let ru = r as usize;
    let (w, sum_w) = gaussian_weights_1d(r);
    let inv_sum = 1.0 / sum_w;

    // Horizontal pass into `TS × (TS + 2r)` strip covering `y in [-r .. TS + r)`.
    let strip_h = TS + 2 * ru;
    let mut horiz = vec![0.0f32; strip_h * TS];
    let mut row_in = vec![0.0f32; TS + 2 * ru];

    for sy in 0..strip_h {
        let py = sy as i32 - r;
        let (ty_off, ly) = if py < 0 {
            (-1, (py + TS as i32) as usize)
        } else if py >= TS as i32 {
            (1, (py - TS as i32) as usize)
        } else {
            (0, py as usize)
        };
        let row_ty = coord.ty + ty_off;
        for sx in 0..(TS + 2 * ru) {
            let px = sx as i32 - r;
            let (tx_off, lx) = if px < 0 {
                (-1, (px + TS as i32) as usize)
            } else if px >= TS as i32 {
                (1, (px - TS as i32) as usize)
            } else {
                (0, px as usize)
            };
            row_in[sx] = sample(TileCoord::new(coord.tx + tx_off, row_ty), lx, ly);
        }
        let h_row = &mut horiz[sy * TS..(sy + 1) * TS];
        for x in 0..TS {
            let c = x + ru;
            let mut acc = row_in[c] * w[0];
            for d in 1..=ru {
                acc += (row_in[c - d] + row_in[c + d]) * w[d];
            }
            h_row[x] = acc * inv_sum;
        }
    }

    // Vertical pass into `TS × TS`.
    let mut out = vec![0.0f32; TPX];
    for y in 0..TS {
        let cy = y + ru;
        let o_row = &mut out[y * TS..(y + 1) * TS];
        let c_row = &horiz[cy * TS..(cy + 1) * TS];
        for x in 0..TS {
            o_row[x] = c_row[x] * w[0];
        }
        for d in 1..=ru {
            let wd = w[d];
            let lo = &horiz[(cy - d) * TS..(cy - d + 1) * TS];
            let hi = &horiz[(cy + d) * TS..(cy + d + 1) * TS];
            for x in 0..TS {
                o_row[x] += (lo[x] + hi[x]) * wd;
            }
        }
        for v in o_row.iter_mut() {
            *v *= inv_sum;
        }
    }
    out
}

/// Applies `build_wet_edge_tile_wgsl` (`cs_wet_horiz` + `cs_wet_vert`) to one premultiplied `u16`
/// stroke accumulator tile, reading 3×3 neighbor tiles from `acc` for zero tile-seam artifacts.
fn resolve_wet_edge_acc_tile(
    coord: TileCoord,
    center: &[u16],
    acc: &HashMap<TileCoord, AccTile>,
    wet: WetEdgeCfg,
) -> Vec<u16> {
    const INV: f32 = 1.0 / 65535.0;
    const SCALE: f32 = 65535.0;
    // Cache the 3×3 neighbor tile references once so the inner loop has zero HashMap lookups.
    let mut nb: [Option<&[u16]>; 9] = [None; 9];
    for dy in -1..=1i32 {
        for dx in -1..=1i32 {
            let idx = ((dy + 1) * 3 + (dx + 1)) as usize;
            nb[idx] = acc
                .get(&TileCoord::new(coord.tx + dx, coord.ty + dy))
                .map(|b| &b[..]);
        }
    }
    let blur = blur_scalar_tile_3x3(coord, wet.radius_px, |tc, lx, ly| {
        let dx = tc.tx - coord.tx;
        let dy = tc.ty - coord.ty;
        if !(-1..=1).contains(&dx) || !(-1..=1).contains(&dy) {
            return 0.0;
        }
        let Some(tile) = nb[((dy + 1) * 3 + (dx + 1)) as usize] else {
            return 0.0;
        };
        f32::from(tile[(ly * TS + lx) * 4 + 3]) * INV
    });

    let mut out = vec![0u16; TPX * 4];
    for i in 0..TPX {
        let o = i * 4;
        let src_a = f32::from(center[o + 3]) * INV;
        if src_a <= 0.001 {
            continue;
        }
        let blur_a = blur[i];
        let rim = ((src_a - blur_a) * 2.6).clamp(0.0, 1.0);
        let inv_a = 1.0 / src_a;
        let orig_rgb = [
            (f32::from(center[o]) * INV * inv_a).clamp(0.0, 1.0),
            (f32::from(center[o + 1]) * INV * inv_a).clamp(0.0, 1.0),
            (f32::from(center[o + 2]) * INV * inv_a).clamp(0.0, 1.0),
        ];
        let rim_rgb = if rim > 1e-4 {
            apply_watercolor_wet_edge_color(orig_rgb, wet.strength * wet.value_power * rim * 0.58)
        } else {
            orig_rgb
        };
        let rim_a =
            (src_a + wet.strength * wet.alpha_power * rim * 0.42 * (1.0 - src_a * 0.35))
                .clamp(0.0, 1.0);
        out[o] = ((rim_rgb[0] * rim_a).clamp(0.0, 1.0) * SCALE + 0.5) as u16;
        out[o + 1] = ((rim_rgb[1] * rim_a).clamp(0.0, 1.0) * SCALE + 0.5) as u16;
        out[o + 2] = ((rim_rgb[2] * rim_a).clamp(0.0, 1.0) * SCALE + 0.5) as u16;
        out[o + 3] = (rim_a * SCALE + 0.5) as u16;
    }
    out
}

// ---------------------------------------------------------------------------------------------
// CPU Color-Mixing Stamp Engine (1:1 parity with `cs_color_mix_pickup` + `cs_color_mix_stamp` +
// `cs_cmix_wet_horiz` + `cs_cmix_resolve`)
// ---------------------------------------------------------------------------------------------

#[inline(always)]
fn cr_weights(t: f32) -> [f32; 4] {
    let t2 = t * t;
    let t3 = t2 * t;
    [
        -0.5 * t + t2 - 0.5 * t3,
        1.0 - 2.5 * t2 + 1.5 * t3,
        0.5 * t + 2.0 * t2 - 1.5 * t3,
        -0.5 * t2 + 0.5 * t3,
    ]
}

#[inline(always)]
fn sample_tip_grid_smooth(tip_straight: &[[f32; 4]; 256], tip_premul: &[[f32; 4]; 256], uv: [f32; 2]) -> [f32; 4] {
    let gx = (uv[0] * 16.0 - 0.5).clamp(0.0, 15.0);
    let gy = (uv[1] * 16.0 - 0.5).clamp(0.0, 15.0);
    let x0 = gx.floor() as i32;
    let y0 = gy.floor() as i32;
    let fx = gx - x0 as f32;
    let fy = gy - y0 as f32;
    let wx = cr_weights(fx);
    let wy = cr_weights(fy);

    let cx0 = x0.clamp(0, 15) as usize;
    let cx1 = (x0 + 1).clamp(0, 15) as usize;
    let cy0 = y0.clamp(0, 15) as usize;
    let cy1 = (y0 + 1).clamp(0, 15) as usize;
    let n00 = tip_straight[cy0 * 16 + cx0];
    let n10 = tip_straight[cy0 * 16 + cx1];
    let n01 = tip_straight[cy1 * 16 + cx0];
    let n11 = tip_straight[cy1 * 16 + cx1];
    let mut lo = [0.0f32; 4];
    let mut hi = [0.0f32; 4];
    for k in 0..4 {
        lo[k] = n00[k].min(n10[k]).min(n01[k].min(n11[k]));
        hi[k] = n00[k].max(n10[k]).max(n01[k].max(n11[k]));
    }

    let load_p = |ix: i32, iy: i32| -> [f32; 4] {
        tip_premul[(iy.clamp(0, 15) as usize) * 16 + (ix.clamp(0, 15) as usize)]
    };
    let mut acc = [0.0f32; 4];
    for j in 0..4 {
        let ry = y0 + j as i32 - 1;
        let p0 = load_p(x0 - 1, ry);
        let p1 = load_p(x0, ry);
        let p2 = load_p(x0 + 1, ry);
        let p3 = load_p(x0 + 2, ry);
        let wyj = wy[j];
        for k in 0..4 {
            let row = p0[k] * wx[0] + p1[k] * wx[1] + p2[k] * wx[2] + p3[k] * wx[3];
            acc[k] += row * wyj;
        }
    }
    let out_a = acc[3].clamp(lo[3], hi[3]);
    if out_a <= 1e-5 {
        let mut rgb = [0.0f32; 3];
        for k in 0..3 {
            let top = n00[k] + (n10[k] - n00[k]) * fx;
            let bot = n01[k] + (n11[k] - n01[k]) * fx;
            rgb[k] = (top + (bot - top) * fy).clamp(0.0, 1.0);
        }
        return [rgb[0], rgb[1], rgb[2], 0.0];
    }
    let inv_a = 1.0 / acc[3].max(1e-5);
    [
        (acc[0] * inv_a).clamp(lo[0], hi[0]).clamp(0.0, 1.0),
        (acc[1] * inv_a).clamp(lo[1], hi[1]).clamp(0.0, 1.0),
        (acc[2] * inv_a).clamp(lo[2], hi[2]).clamp(0.0, 1.0),
        out_a.clamp(0.0, 1.0),
    ]
}

#[inline(always)]
fn composite_pigment_over_cpu(dst: [f32; 4], src: [f32; 4], strength: f32) -> [f32; 4] {
    let sa = src[3].clamp(0.0, 1.0);
    if sa <= 1e-5 {
        return dst;
    }
    let da = dst[3].clamp(0.0, 1.0);
    if da <= 1e-5 {
        return [src[0], src[1], src[2], sa];
    }
    let out_a = sa + da * (1.0 - sa);
    if out_a <= 1e-5 {
        return [0.0; 4];
    }
    let t = (sa / out_a).clamp(0.0, 1.0);
    let mixed = mix_pigments_srgb([dst[0], dst[1], dst[2]], [src[0], src[1], src[2]], t, strength);
    [mixed[0], mixed[1], mixed[2], out_a]
}

fn rgba8_tile_to_f32(bytes: Option<&[u8]>) -> Vec<[f32; 4]> {
    let mut out = vec![[0.0f32; 4]; TPX];
    if let Some(src) = bytes {
        if src.len() == BYTES_32BIT {
            for (dst, px) in out.iter_mut().zip(src.chunks_exact(4)) {
                *dst = [
                    f32::from(px[0]) * (1.0 / 255.0),
                    f32::from(px[1]) * (1.0 / 255.0),
                    f32::from(px[2]) * (1.0 / 255.0),
                    f32::from(px[3]) * (1.0 / 255.0),
                ];
            }
        }
    }
    out
}

/// The pixels under and around one dab as they were before it.
struct DabHalo {
    x0: i32,
    y0: i32,
    w: usize,
    h: usize,
    px: Vec<[f32; 4]>,
}

impl DabHalo {
    /// `bounds` is the dab's box in document pixels, `[x0, y0, x1, y1]`; `max_tile` the last tile.
    fn copy(
        tiles: &HashMap<TileCoord, Vec<[f32; 4]>>,
        bounds: [i32; 4],
        pad: i32,
        max_tile: [i32; 2],
    ) -> Self {
        let ts = TS as i32;
        let end = |last: i32| (last + 1) * ts;
        let x0 = (bounds[0] - pad).clamp(0, end(max_tile[0]) - 1);
        let y0 = (bounds[1] - pad).clamp(0, end(max_tile[1]) - 1);
        let x1 = (bounds[2] + pad + 1).clamp(x0 + 1, end(max_tile[0]));
        let y1 = (bounds[3] + pad + 1).clamp(y0 + 1, end(max_tile[1]));
        let (w, h) = ((x1 - x0) as usize, (y1 - y0) as usize);
        let mut px = vec![[0.0f32; 4]; w * h];
        for ty in y0 / ts..=(y1 - 1) / ts {
            for tx in x0 / ts..=(x1 - 1) / ts {
                let Some(tile) = tiles.get(&TileCoord::new(tx, ty)) else { continue };
                let (from, to) = (x0.max(tx * ts), x1.min((tx + 1) * ts));
                let len = (to - from) as usize;
                for y in y0.max(ty * ts)..y1.min((ty + 1) * ts) {
                    let src = ((y - ty * ts) * ts + from - tx * ts) as usize;
                    let dst = (y - y0) as usize * w + (from - x0) as usize;
                    px[dst..dst + len].copy_from_slice(&tile[src..src + len]);
                }
            }
        }
        Self { x0, y0, w, h, px }
    }

    /// The pixel at a document position; the nearest one beyond the canvas edge.
    #[inline]
    fn at(&self, x: i32, y: i32) -> [f32; 4] {
        let x = (x - self.x0).clamp(0, self.w as i32 - 1) as usize;
        let y = (y - self.y0).clamp(0, self.h as i32 - 1) as usize;
        self.px[y * self.w + x]
    }
}

/// CPU port of the Phase 5 GPU Compute Color-Mixing Stamp engine for agent strokes.
pub struct CpuColorMixStroke;

impl CpuColorMixStroke {
    /// Renders `dabs` (in order) using the brush's `16×16` SpatialTipMixer, Kubelka-Munk / OKLab
    /// pigment pickup & deposition, optional `mix_ground_color`, optional 13-tap `use_blur`,
    /// optional `CpuGrain`, and optional `wet_edge` + stroke `opacity` resolve.
    ///
    /// Returns the final straight-RGBA8 pixels of every tile touched by the stroke.
    #[allow(clippy::too_many_arguments)]
    pub fn render<FB, FG>(
        brush: &NativeBrushConfig,
        tips: Option<Arc<CpuTipSet>>,
        dabs: &[GpuBrushDab],
        telemetry: &[DabPaintTelemetry],
        alpha_locked: bool,
        doc_w: u32,
        doc_h: u32,
        mut load_base_tile: FB,
        mut load_ground_tile: FG,
    ) -> Result<Vec<(TileCoord, Vec<u8>)>, String>
    where
        FB: FnMut(TileCoord) -> Result<Option<Vec<u8>>, String>,
        FG: FnMut(TileCoord) -> Result<Option<Vec<u8>>, String>,
    {
        if dabs.is_empty() {
            return Ok(Vec::new());
        }

        let grain = CpuGrain::for_brush(brush);
        let aa = u32::from(brush.anti_alias.min(3));
        let mono = brush.anti_alias == 0;
        let wet_cfg = WetEdgeCfg::from_brush(brush);
        let track_cov = wet_cfg.is_some();
        let opacity = brush.opacity.clamp(0.0, 1.0);
        let need_post = track_cov || opacity < 0.999;
        let pigment_str = brush.effective_pigment_strength();
        let wetness = brush
            .natural_paint
            .as_ref()
            .map(|n| n.wetness)
            .unwrap_or((1.0 - brush.amount_of_paint * 0.5).clamp(0.2, 0.95));
        let mix_mode = brush.mixing_mode.as_u32();
        let perceptual = brush.perceptual_mixing;
        let mix_ground = brush.mix_ground_color;
        let use_blur = brush.use_blur && brush.blur_strength > 0.01;
        let blur_str = if use_blur {
            brush.blur_strength.clamp(0.0, 1.0)
        } else {
            0.0
        };

        let amount_luts = CompiledSensorLuts::from_sensor(brush.amount_of_paint_sensor.as_ref());
        let density_luts = CompiledSensorLuts::from_sensor(brush.density_of_paint_sensor.as_ref());
        let stretch_luts = CompiledSensorLuts::from_sensor(brush.color_stretch_sensor.as_ref());
        let mut sensor_rng = Xoshiro256StarStar::seed_from_u64(0xC010_5EED);

        let max_tx = (doc_w.max(1).saturating_sub(1) / TILE_SIZE as u32) as i32;
        let max_ty = (doc_h.max(1).saturating_sub(1) / TILE_SIZE as u32) as i32;
        let has_matching_tel = telemetry.len() == dabs.len();

        // Active working tiles (straight RGBA f32), pre-stroke base tiles (RGBA8), ground tiles,
        // and coverage tiles (for wet_edge).
        let mut color_tiles: HashMap<TileCoord, Vec<[f32; 4]>> = HashMap::new();
        let mut base_tiles: HashMap<TileCoord, Option<Vec<u8>>> = HashMap::new();
        let mut ground_tiles: HashMap<TileCoord, Option<Vec<[f32; 4]>>> = HashMap::new();
        let mut cov_tiles: HashMap<TileCoord, Vec<f32>> = HashMap::new();
        let mut touched: HashSet<TileCoord> = HashSet::new();

        // Initialize the 16×16 SpatialTipMixer identically to `DirtyBrushGpuBank::acquire_tip_mixer_buffer_with_id`.
        let mut tip_rgba = [[brush.fg_color[0], brush.fg_color[1], brush.fg_color[2], 0.0f32]; 256];
        let mut tip_has_p = [0.0f32; 256];
        let mut tip_premul = [[0.0f32; 4]; 256];

        let mut prev_pos: Option<[f32; 2]> = None;
        for (dab_idx, &dab) in dabs.iter().enumerate() {
            let cx = dab.pos_size[0];
            let cy = dab.pos_size[1];
            let rx = dab.pos_size[2].max(0.15);
            let ry = dab.pos_size[3].max(0.15);
            let diam = (rx.max(ry) * 2.0).max(2.0);
            let tel = if has_matching_tel {
                telemetry[dab_idx]
            } else {
                DabPaintTelemetry::default()
            };
            let step_dist = if has_matching_tel {
                if tel.spine_step_dist > 1e-4 {
                    tel.spine_step_dist
                } else if prev_pos.is_none() {
                    diam * 0.25
                } else {
                    0.0
                }
            } else {
                match prev_pos {
                    Some([px, py]) => (cx - px).hypot(cy - py),
                    None => diam * 0.25,
                }
            };
            prev_pos = Some([cx, cy]);

            let (dx0, dy0, dx1, dy1) = dab.doc_bounds();
            if !dx0.is_finite() || !dy0.is_finite() || !dx1.is_finite() || !dy1.is_finite() {
                continue;
            }
            let tx0 = (dx0.floor() as i32).div_euclid(TILE_SIZE as i32).clamp(0, max_tx);
            let ty0 = (dy0.floor() as i32).div_euclid(TILE_SIZE as i32).clamp(0, max_ty);
            let tx1 = (dx1.ceil() as i32).div_euclid(TILE_SIZE as i32).clamp(0, max_tx);
            let ty1 = (dy1.ceil() as i32).div_euclid(TILE_SIZE as i32).clamp(0, max_ty);

            // Ensure touched tiles plus any 1-tile border touched by 9-tap pickup / 13-tap blur.
            let pad_px = if use_blur { 12.0 } else { (rx.max(ry) / 16.0).clamp(0.35, 14.0) + 2.0 };
            let ptx0 = ((dx0 - pad_px).floor() as i32).div_euclid(TILE_SIZE as i32).clamp(0, max_tx);
            let pty0 = ((dy0 - pad_px).floor() as i32).div_euclid(TILE_SIZE as i32).clamp(0, max_ty);
            let ptx1 = ((dx1 + pad_px).ceil() as i32).div_euclid(TILE_SIZE as i32).clamp(0, max_tx);
            let pty1 = ((dy1 + pad_px).ceil() as i32).div_euclid(TILE_SIZE as i32).clamp(0, max_ty);
            for ty in pty0..=pty1 {
                for tx in ptx0..=ptx1 {
                    let is_stamp = tx >= tx0 && tx <= tx1 && ty >= ty0 && ty <= ty1;
                    let coord = TileCoord::new(tx, ty);
                    if is_stamp {
                        touched.insert(coord);
                    }
                    if !color_tiles.contains_key(&coord) {
                        let raw = load_base_tile(coord)?;
                        let f32_tile = rgba8_tile_to_f32(raw.as_deref());
                        color_tiles.insert(coord, f32_tile);
                        base_tiles.insert(coord, raw);
                    }
                    if mix_ground && !ground_tiles.contains_key(&coord) {
                        let graw = load_ground_tile(coord)?;
                        ground_tiles
                            .insert(coord, graw.as_deref().map(|b| rgba8_tile_to_f32(Some(b))));
                    }
                    if track_cov && is_stamp && !cov_tiles.contains_key(&coord) {
                        cov_tiles.insert(coord, vec![0.0f32; TPX]);
                    }
                }
            }

            let pressure = dab.extra[2].clamp(0.002, 1.0);
            let ca = dab.rot_tip[0];
            let sa = dab.rot_tip[1];
            let step_ratio = (step_dist / diam).clamp(0.02, 1.0);
            let step_norm = (step_ratio / 0.25).clamp(0.08, 2.5);
            let r_amt = sensor_rng.next_f32();
            let r_den = sensor_rng.next_f32();
            let r_str = sensor_rng.next_f32();

            let eff_amount = (brush
                .amount_of_paint_sensor
                .as_ref()
                .map(|s| {
                    brush.amount_of_paint
                        * evaluate_csp_sensor(
                            s,
                            Some(&amount_luts),
                            pressure,
                            tel.tilt_mag,
                            tel.velocity_screen,
                            tel.arc_distance,
                            r_amt,
                        )
                })
                .unwrap_or(brush.amount_of_paint)
                * tel.taper_amount)
                .clamp(0.0, 1.0);
            let eff_density = (brush
                .density_of_paint_sensor
                .as_ref()
                .map(|s| {
                    brush.density_of_paint
                        * evaluate_csp_sensor(
                            s,
                            Some(&density_luts),
                            pressure,
                            tel.tilt_mag,
                            tel.velocity_screen,
                            tel.arc_distance,
                            r_den,
                        )
                })
                .unwrap_or(brush.density_of_paint)
                * tel.taper_density)
                .clamp(0.01, 1.0);
            let eff_stretch = brush
                .color_stretch_sensor
                .as_ref()
                .map(|s| {
                    brush.color_stretch
                        * evaluate_csp_sensor(
                            s,
                            Some(&stretch_luts),
                            pressure,
                            tel.tilt_mag,
                            tel.velocity_screen,
                            tel.arc_distance,
                            r_str,
                        )
                })
                .unwrap_or(brush.color_stretch)
                .clamp(0.0, 1.0);

            let fg = [dab.color_rgba[0], dab.color_rgba[1], dab.color_rgba[2]];
            let dab_alpha = dab.color_rgba[3].clamp(0.002, 1.0);
            let hardness = dab.rot_tip[3].clamp(0.0, 1.0);
            let dab_grain = if dab.bg_grain[3] > 0.001 {
                dab.bg_grain[3]
            } else {
                brush.effective_grain_strength()
            };
            let flip_x = dab.flip_x_sign();
            let flip_y = if dab.extra[1].abs() > 0.5 {
                dab.extra[1]
            } else {
                1.0
            };

            // 1. `cs_color_mix_pickup`: 16×16 spatial tip cells with 9-tap Gaussian canvas pickup.
            let sample_canvas = |px: f32, py: f32| -> [f32; 4] {
                let ix = px.floor() as i32;
                let iy = py.floor() as i32;
                let tx = ix.div_euclid(TILE_SIZE as i32);
                let ty = iy.div_euclid(TILE_SIZE as i32);
                let c = TileCoord::new(tx, ty);
                let lx = (ix - tx * TILE_SIZE as i32).clamp(0, 255) as usize;
                let ly = (iy - ty * TILE_SIZE as i32).clamp(0, 255) as usize;
                let idx = ly * TS + lx;
                let active = color_tiles
                    .get(&c)
                    .map(|t| t[idx])
                    .unwrap_or([0.0; 4]);
                if !mix_ground {
                    return active;
                }
                let Some(Some(gt)) = ground_tiles.get(&c) else {
                    return active;
                };
                let ground = gt[idx];
                let sa_c = active[3].clamp(0.0, 1.0);
                let ga_c = ground[3].clamp(0.0, 1.0);
                let out_a = sa_c + ga_c * (1.0 - sa_c);
                if out_a <= 1e-5 {
                    return [0.0; 4];
                }
                let inv = 1.0 / out_a;
                [
                    ((active[0] * sa_c + ground[0] * ga_c * (1.0 - sa_c)) * inv).clamp(0.0, 1.0),
                    ((active[1] * sa_c + ground[1] * ga_c * (1.0 - sa_c)) * inv).clamp(0.0, 1.0),
                    ((active[2] * sa_c + ground[2] * ga_c * (1.0 - sa_c)) * inv).clamp(0.0, 1.0),
                    out_a,
                ]
            };

            let ox = (rx / 16.0).clamp(0.35, 14.0);
            let oy = (ry / 16.0).clamp(0.35, 14.0);
            let ax_x = [ox * ca, ox * sa];
            let ax_y = [-oy * sa, oy * ca];
            let d1 = [(ax_x[0] + ax_y[0]) * 0.52, (ax_x[1] + ax_y[1]) * 0.52];
            let d2 = [(ax_x[0] - ax_y[0]) * 0.52, (ax_x[1] - ax_y[1]) * 0.52];
            let o1 = [ax_x[0] * 0.95, ax_x[1] * 0.95];
            let o2 = [ax_y[0] * 0.95, ax_y[1] * 0.95];
            let offs: [[f32; 2]; 9] = [
                [0.0, 0.0],
                d1,
                [-d1[0], -d1[1]],
                d2,
                [-d2[0], -d2[1]],
                o1,
                [-o1[0], -o1[1]],
                o2,
                [-o2[0], -o2[1]],
            ];
            const TAP_W: [f32; 9] = [2.5, 1.2, 1.2, 1.2, 1.2, 0.9, 0.9, 0.9, 0.9];
            const SUM_W: f32 = 10.9;

            for gy in 0..16usize {
                let v_norm = (gy as f32 + 0.5) / 16.0 * 2.0 - 1.0;
                let ly = v_norm * ry;
                for gx in 0..16usize {
                    let u_norm = (gx as f32 + 0.5) / 16.0 * 2.0 - 1.0;
                    let lx = u_norm * rx;
                    let wx = cx + lx * ca - ly * sa;
                    let wy = cy + lx * sa + ly * ca;

                    let mut sum_rgb = [0.0f32; 3];
                    let mut sum_a = 0.0f32;
                    for k in 0..9 {
                        let c = sample_canvas(wx + offs[k][0], wy + offs[k][1]);
                        let ca_w = c[3] * TAP_W[k];
                        sum_rgb[0] += c[0] * ca_w;
                        sum_rgb[1] += c[1] * ca_w;
                        sum_rgb[2] += c[2] * ca_w;
                        sum_a += ca_w;
                    }
                    let canvas = if sum_a <= 1e-4 {
                        [0.0; 4]
                    } else {
                        [
                            (sum_rgb[0] / sum_a).clamp(0.0, 1.0),
                            (sum_rgb[1] / sum_a).clamp(0.0, 1.0),
                            (sum_rgb[2] / sum_a).clamp(0.0, 1.0),
                            (sum_a / SUM_W).clamp(0.0, 1.0),
                        ]
                    };

                    let cell_idx = gy * 16 + gx;
                    let mut cur_rgb = [tip_rgba[cell_idx][0], tip_rgba[cell_idx][1], tip_rgba[cell_idx][2]];
                    let mut cur_a = tip_rgba[cell_idx][3];
                    let mut has_p = tip_has_p[cell_idx];

                    if canvas[3] > 0.015 {
                        let base_pick = if mix_mode == 2 {
                            (0.08 + (1.0 - eff_stretch).powf(1.35) * 0.72).clamp(0.08, 0.85)
                        } else {
                            ((1.0 - eff_amount) * 0.55 + wetness * 0.35).clamp(0.08, 0.85)
                        };
                        let raw_pick = (base_pick * canvas[3]).clamp(0.0, 0.96);
                        let eff_pick = (1.0 - (1.0 - raw_pick).powf(step_norm)).clamp(0.0, 0.96);
                        let can_rgb = [canvas[0], canvas[1], canvas[2]];
                        if has_p < 0.5 && mix_mode == 2 {
                            cur_rgb = can_rgb;
                        } else if pigment_str > 0.01 {
                            cur_rgb = mix_pigments_srgb(cur_rgb, can_rgb, eff_pick, pigment_str);
                        } else if perceptual {
                            cur_rgb = mix_oklab_srgb(cur_rgb, can_rgb, eff_pick);
                        } else {
                            for k in 0..3 {
                                let l0 = srgb_to_linear(cur_rgb[k]);
                                let l1 = srgb_to_linear(can_rgb[k]);
                                cur_rgb[k] = linear_to_srgb(l0 + (l1 - l0) * eff_pick);
                            }
                        }
                        cur_a = cur_a.max(canvas[3] * (0.55 + 0.45 * eff_stretch));
                        has_p = 1.0;
                    } else {
                        let decay_ref = (0.68 + 0.30 * eff_stretch).clamp(0.0, 0.985);
                        cur_a *= decay_ref.powf(step_norm);
                    }

                    if mix_mode != 2 && eff_amount > 0.005 {
                        let base_fresh = (eff_amount * (0.28 + 0.45 * pressure)).clamp(0.0, 0.95);
                        let fresh_w = (1.0 - (1.0 - base_fresh).powf(step_norm)).clamp(0.0, 0.95);
                        if pigment_str > 0.01 {
                            cur_rgb = mix_pigments_srgb(cur_rgb, fg, fresh_w, pigment_str);
                        } else if perceptual {
                            cur_rgb = mix_oklab_srgb(cur_rgb, fg, fresh_w);
                        } else {
                            for k in 0..3 {
                                let l0 = srgb_to_linear(cur_rgb[k]);
                                let l1 = srgb_to_linear(fg[k]);
                                cur_rgb[k] = linear_to_srgb(l0 + (l1 - l0) * fresh_w);
                            }
                        }
                        cur_a = cur_a.max(smoothstep(0.0, 0.75, eff_amount));
                    }

                    let ca_clamped = cur_a.clamp(0.0, 1.0);
                    tip_rgba[cell_idx] = [cur_rgb[0], cur_rgb[1], cur_rgb[2], ca_clamped];
                    tip_has_p[cell_idx] = has_p;
                    tip_premul[cell_idx] = [
                        cur_rgb[0] * ca_clamped,
                        cur_rgb[1] * ca_clamped,
                        cur_rgb[2] * ca_clamped,
                        ca_clamped,
                    ];
                }
            }

            // 2. `cs_color_mix_stamp`: deposit mixed tip onto touched tile sub-rects.
            let tip_layer_lod = tips.as_ref().map(|t| {
                let max_layer = t.layers.len().max(1) - 1;
                let layer = (dab.rot_tip[2].round().max(0.0) as usize).min(max_layer);
                let dw = (rx * 2.0).max(1.0);
                let dh = (ry * 2.0).max(1.0);
                let lod = (t.w as f32 / dw).max(t.h as f32 / dh).log2().max(0.0);
                (layer, lod.round() as usize)
            });

            let is_smear = mix_mode == 2;
            let paint_boost = 1.0 + smoothstep(0.35, 0.85, eff_amount) * 0.85;
            let s_dep = (step_norm * if is_smear { 2.1 } else { paint_boost }).clamp(0.22, 1.5);
            let blur_r1 = (1.5 + blur_str * 2.5).round().clamp(1.0, 4.0) as i32;
            let blur_r2 = (3.5 + blur_str * 5.5).round().clamp(3.0, 10.0) as i32;

            // `use_blur` reads the pixels from before this dab, also across tile seams.
            let blur_snap = use_blur.then(|| {
                DabHalo::copy(
                    &color_tiles,
                    [dx0, dy0, dx1, dy1].map(|v| v.floor() as i32),
                    blur_r2 + 1,
                    [max_tx, max_ty],
                )
            });

            for ty in ty0..=ty1 {
                for tx in tx0..=tx1 {
                    let coord = TileCoord::new(tx, ty);
                    let tile_ox = tx * TILE_SIZE as i32;
                    let tile_oy = ty * TILE_SIZE as i32;
                    let x0 = ((dx0.floor() as i32) - tile_ox).clamp(0, TILE_SIZE as i32) as usize;
                    let y0 = ((dy0.floor() as i32) - tile_oy).clamp(0, TILE_SIZE as i32) as usize;
                    let x1 = ((dx1.ceil() as i32) - tile_ox)
                        .clamp(0, (doc_w as i32 - tile_ox).clamp(0, TILE_SIZE as i32))
                        as usize;
                    let y1 = ((dy1.ceil() as i32) - tile_oy)
                        .clamp(0, (doc_h as i32 - tile_oy).clamp(0, TILE_SIZE as i32))
                        as usize;
                    if x0 >= x1 || y0 >= y1 {
                        continue;
                    }
                    let Some(tile) = color_tiles.get_mut(&coord) else {
                        continue;
                    };
                    let mut cov_tile = cov_tiles.get_mut(&coord);
                    let tip_ref = tips.as_deref();
                    let grain_ref = grain.as_ref();
                    let blur_snap_ref = blur_snap.as_ref();
                    let bg_rgb = [dab.bg_grain[0], dab.bg_grain[1], dab.bg_grain[2]];
                    let is_color_tip = brush.is_color_tip;
                    let is_dual_tone_tip = brush.is_dual_tone_tip;

                    let process_row = |py: usize, tile_row: &mut [[f32; 4]], mut cov_row: Option<&mut [f32]>| {
                        let doc_y = tile_oy as f32 + py as f32 + 0.5;
                        let rel_y = doc_y - cy;
                        for px in x0..x1 {
                            let doc_x = tile_ox as f32 + px as f32 + 0.5;
                            let rel_x = doc_x - cx;
                            let lx = rel_x * ca + rel_y * sa;
                            let ly = -rel_x * sa + rel_y * ca;
                            let ux = lx / rx;
                            let uy = ly / ry;

                            let mut mask_a;
                            let mut tip_tex_rgb = [1.0f32; 3];
                            if let (Some(tip_set), Some((t_layer, t_lod))) =
                                (tip_ref, tip_layer_lod)
                            {
                                if ux.abs() > 1.0 || uy.abs() > 1.0 {
                                    continue;
                                }
                                let u = ux * flip_x * 0.5 + 0.5;
                                let v = uy * flip_y * 0.5 + 0.5;
                                let tex = tip_set.sample(t_layer, t_lod, u, v);
                                let r8 = tip_set.is_r8();
                                mask_a = if r8 { tex[0] } else { tex[3] };
                                if is_color_tip || is_dual_tone_tip {
                                    tip_tex_rgb = if r8 {
                                        if tip_set.mode == 3 {
                                            [0.0; 3]
                                        } else {
                                            [1.0; 3]
                                        }
                                    } else if tex[3] > 1e-5 {
                                        [
                                            (tex[0] / tex[3]).clamp(0.0, 1.0),
                                            (tex[1] / tex[3]).clamp(0.0, 1.0),
                                            (tex[2] / tex[3]).clamp(0.0, 1.0),
                                        ]
                                    } else {
                                        [0.0; 3]
                                    };
                                }
                                if aa == 0 || mono {
                                    mask_a = if mask_a >= 0.5 { 1.0 } else { 0.0 };
                                } else if aa == 1 {
                                    mask_a = smoothstep(0.28, 0.72, mask_a);
                                }
                            } else {
                                mask_a = ellipse_shape(ux, uy, rx, ry, hardness, aa, mono);
                            }

                            if mask_a <= 1e-4 {
                                continue;
                            }
                            if let Some(paper) = grain_ref {
                                if dab_grain > 0.005 {
                                    mask_a = paper.apply(mask_a, dab_grain, pressure, doc_x, doc_y);
                                }
                            }
                            if aa == 0 || mono {
                                mask_a = if mask_a >= 0.5 { 1.0 } else { 0.0 };
                            }
                            if mask_a <= 1e-4 {
                                continue;
                            }

                            let mut cur_col = tile_row[px];

                            // Optional 13-tap cross-tile isotropic Gaussian blur (`use_blur`)
                            if let Some(snap) = blur_snap_ref {
                                let pxi = tile_ox + px as i32;
                                let pyi = tile_oy + py as i32;
                                let mut sum_p = [0.0f32; 4];
                                let add_tap = |acc: &mut [f32; 4], c: [f32; 4], w: f32| {
                                    let a = c[3].clamp(0.0, 1.0);
                                    acc[0] += c[0] * a * w;
                                    acc[1] += c[1] * a * w;
                                    acc[2] += c[2] * a * w;
                                    acc[3] += a * w;
                                };
                                add_tap(&mut sum_p, snap.at(pxi, pyi), 4.0);
                                for (dx, dy) in
                                    [(-blur_r1, 0), (blur_r1, 0), (0, -blur_r1), (0, blur_r1)]
                                {
                                    add_tap(
                                        &mut sum_p,
                                        snap.at(pxi + dx, pyi + dy),
                                        2.5,
                                    );
                                }
                                for (dx, dy) in [
                                    (-blur_r1, -blur_r1),
                                    (blur_r1, -blur_r1),
                                    (-blur_r1, blur_r1),
                                    (blur_r1, blur_r1),
                                ] {
                                    add_tap(
                                        &mut sum_p,
                                        snap.at(pxi + dx, pyi + dy),
                                        1.5,
                                    );
                                }
                                for (dx, dy) in
                                    [(-blur_r2, 0), (blur_r2, 0), (0, -blur_r2), (0, blur_r2)]
                                {
                                    add_tap(
                                        &mut sum_p,
                                        snap.at(pxi + dx, pyi + dy),
                                        1.0,
                                    );
                                }
                                let bf = (blur_str * mask_a * dab_alpha.powf(0.55) * 1.15)
                                    .clamp(0.0, 0.92);
                                let cur_a = cur_col[3].clamp(0.0, 1.0);
                                let mut out_p = [0.0f32; 4];
                                for k in 0..3 {
                                    let cp = cur_col[k] * cur_a;
                                    out_p[k] = cp + (sum_p[k] / 24.0 - cp) * bf;
                                }
                                out_p[3] = cur_a + (sum_p[3] / 24.0 - cur_a) * bf;
                                cur_col = if out_p[3] <= 1e-5 {
                                    [0.0; 4]
                                } else {
                                    [
                                        (out_p[0] / out_p[3]).clamp(0.0, 1.0),
                                        (out_p[1] / out_p[3]).clamp(0.0, 1.0),
                                        (out_p[2] / out_p[3]).clamp(0.0, 1.0),
                                        out_p[3].clamp(0.0, 1.0),
                                    ]
                                };
                            }

                            let grid_uv = [
                                (ux * 0.5 + 0.5).clamp(0.0, 1.0),
                                (uy * 0.5 + 0.5).clamp(0.0, 1.0),
                            ];
                            let mixed = sample_tip_grid_smooth(&tip_rgba, &tip_premul, grid_uv);
                            let mut dep_rgb = [mixed[0], mixed[1], mixed[2]];
                            if tip_ref.is_some() {
                                if is_color_tip {
                                    let amt = eff_amount.clamp(0.25, 1.0);
                                    for k in 0..3 {
                                        dep_rgb[k] = mixed[k] + (tip_tex_rgb[k] - mixed[k]) * amt;
                                    }
                                } else if is_dual_tone_tip {
                                    let lum = tip_tex_rgb[0] * 0.299
                                        + tip_tex_rgb[1] * 0.587
                                        + tip_tex_rgb[2] * 0.114;
                                    for k in 0..3 {
                                        dep_rgb[k] = mixed[k] + (bg_rgb[k] - mixed[k]) * lum;
                                    }
                                }
                            }

                            let mut raw_dep =
                                (mask_a * dab_alpha * eff_density * mixed[3]).clamp(0.0, 1.0);
                            if is_smear {
                                raw_dep = (raw_dep * 1.25).clamp(0.0, 1.0);
                            }
                            let dep_a = (raw_dep * s_dep
                                / (1.0 - raw_dep * (1.0 - s_dep) * 0.76))
                                .clamp(0.0, 1.0);
                            if dep_a > 1e-4 {
                                let old_a = cur_col[3];
                                let next = composite_pigment_over_cpu(
                                    cur_col,
                                    [dep_rgb[0], dep_rgb[1], dep_rgb[2], dep_a],
                                    pigment_str,
                                );
                                cur_col = if alpha_locked {
                                    [next[0], next[1], next[2], old_a]
                                } else {
                                    next
                                };
                                if let Some(ref mut cr) = cov_row {
                                    cr[px] = (cr[px] + dep_a * (1.0 - cr[px])).clamp(0.0, 1.0);
                                }
                            }
                            tile_row[px] = cur_col;
                        }
                    };

                    let rect_px = (x1 - x0) * (y1 - y0);
                    let tile_slice = &mut tile[y0 * TS..y1 * TS];
                    if rect_px >= 512 {
                        match cov_tile.as_deref_mut() {
                            Some(cov) => {
                                tile_slice
                                    .par_chunks_mut(TS)
                                    .zip(cov[y0 * TS..y1 * TS].par_chunks_mut(TS))
                                    .enumerate()
                                    .for_each(|(dy, (tr, cr))| process_row(y0 + dy, tr, Some(cr)));
                            }
                            None => {
                                tile_slice
                                    .par_chunks_mut(TS)
                                    .enumerate()
                                    .for_each(|(dy, tr)| process_row(y0 + dy, tr, None));
                            }
                        }
                    } else {
                        match cov_tile.as_deref_mut() {
                            Some(cov) => {
                                for (dy, (tr, cr)) in tile_slice
                                    .chunks_mut(TS)
                                    .zip(cov[y0 * TS..y1 * TS].chunks_mut(TS))
                                    .enumerate()
                                {
                                    process_row(y0 + dy, tr, Some(cr));
                                }
                            }
                            None => {
                                for (dy, tr) in tile_slice.chunks_mut(TS).enumerate() {
                                    process_row(y0 + dy, tr, None);
                                }
                            }
                        }
                    }
                }
            }
        }

        // 3. Finalize touched tiles: optional `cs_cmix_wet_horiz` + `cs_cmix_resolve` + Bayer dither.
        let touched_vec: Vec<TileCoord> = touched.into_iter().collect();
        let results: Vec<(TileCoord, Vec<u8>)> = touched_vec
            .into_par_iter()
            .filter_map(|coord| {
                let mix_tile = color_tiles.get(&coord)?;
                let base_raw = base_tiles.get(&coord).and_then(|b| b.as_deref());
                let blur_cov = wet_cfg.map(|w| {
                    blur_scalar_tile_3x3(coord, w.radius_px, |tc, lx, ly| {
                        cov_tiles.get(&tc).map(|t| t[ly * TS + lx]).unwrap_or(0.0)
                    })
                });
                let cov_tile = cov_tiles.get(&coord);

                let mut out = vec![0u8; BYTES_32BIT];
                for i in 0..TPX {
                    let o = i * 4;
                    let base_col = match base_raw {
                        Some(b) if b.len() == BYTES_32BIT => [
                            f32::from(b[o]) * (1.0 / 255.0),
                            f32::from(b[o + 1]) * (1.0 / 255.0),
                            f32::from(b[o + 2]) * (1.0 / 255.0),
                            f32::from(b[o + 3]) * (1.0 / 255.0),
                        ],
                        _ => [0.0; 4],
                    };
                    let mut col = mix_tile[i];

                    if need_post {
                        let mut rim = 0.0f32;
                        if let (Some(w), Some(cov), Some(ref blur)) =
                            (wet_cfg, cov_tile, &blur_cov)
                        {
                            let c = cov[i];
                            if c > 0.001 {
                                rim = ((c - blur[i]) * 2.6).clamp(0.0, 1.0);
                                let wet_rgb = apply_watercolor_wet_edge_color(
                                    [col[0], col[1], col[2]],
                                    w.strength * w.value_power * rim * 0.58,
                                );
                                col = [
                                    wet_rgb[0].clamp(0.0, 1.0),
                                    wet_rgb[1].clamp(0.0, 1.0),
                                    wet_rgb[2].clamp(0.0, 1.0),
                                    (col[3]
                                        + w.strength * w.alpha_power * rim * 0.42
                                            * (1.0 - col[3] * 0.35))
                                        .clamp(0.0, 1.0),
                                ];
                            }
                        }

                        let eff_op = match wet_cfg {
                            Some(w) if rim > 0.001 => (opacity
                                + w.strength
                                    * w.alpha_power
                                    * rim
                                    * 0.45
                                    * opacity.sqrt()
                                    * (1.0 - opacity * 0.35))
                                .clamp(0.0, 1.0),
                            _ => opacity,
                        };
                        if eff_op < 0.999 {
                            let ba = base_col[3].clamp(0.0, 1.0);
                            let ma = col[3].clamp(0.0, 1.0);
                            let out_a = ba + (ma - ba) * eff_op;
                            if out_a <= 1e-5 {
                                col = [0.0; 4];
                            } else {
                                let inv = 1.0 / out_a;
                                col = [
                                    ((base_col[0] * ba + (col[0] * ma - base_col[0] * ba) * eff_op)
                                        * inv)
                                        .clamp(0.0, 1.0),
                                    ((base_col[1] * ba + (col[1] * ma - base_col[1] * ba) * eff_op)
                                        * inv)
                                        .clamp(0.0, 1.0),
                                    ((base_col[2] * ba + (col[2] * ma - base_col[2] * ba) * eff_op)
                                        * inv)
                                        .clamp(0.0, 1.0),
                                    out_a.clamp(0.0, 1.0),
                                ];
                            }
                        }
                        if alpha_locked {
                            col[3] = base_col[3];
                        }
                    }

                    let x = i % TS;
                    let y = i / TS;
                    let d = ((BAYER[(y & 3) * 4 + (x & 3)] + 0.5) / 16.0 - 0.5) * 0.875;
                    out[o] = dither_u8(col[0], d);
                    out[o + 1] = dither_u8(col[1], d);
                    out[o + 2] = dither_u8(col[2], d);
                    out[o + 3] = dither_u8(col[3], d);
                }
                Some((coord, out))
            })
            .collect();

        Ok(results)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn round_brush(size: f32, color: [f32; 3]) -> NativeBrushConfig {
        let mut b = NativeBrushConfig::from_basic_params(&crate::types::BrushParams::default());
        b.size = size;
        b.fg_color = color;
        b.opacity = 1.0;
        b.hardness = 1.0;
        b.anti_alias = 2;
        b.tip_key = None;
        b.sub_tip_keys.clear();
        b
    }

    fn dab(cx: f32, cy: f32, r: f32, rgba: [f32; 4]) -> GpuBrushDab {
        GpuBrushDab {
            pos_size: [cx, cy, r, r],
            rot_tip: [1.0, 0.0, 0.0, 1.0],
            color_rgba: rgba,
            bg_grain: [1.0, 1.0, 1.0, 0.0],
            extra: [1.0, 1.0, 1.0, 0.0],
        }
    }

    #[test]
    fn round_dab_fills_center_and_leaves_outside_untouched() {
        let brush = round_brush(40.0, [1.0, 0.0, 0.0]);
        let mut s = CpuStroke::new(&brush, None, CpuStrokeTarget::Raster, false, false, None, 0, 512, 512);
        let newly = s.stamp(&[dab(100.0, 100.0, 20.0, [1.0, 0.0, 0.0, 1.0])]);
        assert_eq!(newly, vec![TileCoord::new(0, 0)]);
        s.set_base_tile(TileCoord::new(0, 0), None, None);
        let tiles = s.take_live_tiles();
        assert_eq!(tiles.len(), 1);
        let px = |x: usize, y: usize| {
            let o = (y * TS + x) * 4;
            [tiles[0].1[o], tiles[0].1[o + 1], tiles[0].1[o + 2], tiles[0].1[o + 3]]
        };
        assert_eq!(px(100, 100), [255, 0, 0, 255]);
        assert_eq!(px(100, 125)[3], 0, "outside the 20 px radius");
        let edge = px(119, 100)[3];
        assert!(edge > 0, "anti-aliased edge keeps coverage");
    }

    #[test]
    fn eraser_removes_alpha_from_base_pixels() {
        let mut brush = round_brush(40.0, [0.0, 0.0, 0.0]);
        brush.is_eraser = true;
        let mut s = CpuStroke::new(&brush, None, CpuStrokeTarget::Raster, false, false, None, 0, 512, 512);
        let base = Arc::new(TileData::new_solid(
            crate::tiles::TileFormat::Color32Bit,
            crate::tiles::TileKind::Raster,
            [0, 0, 255, 255],
        ));
        s.stamp(&[dab(50.0, 50.0, 10.0, [0.0, 0.0, 0.0, 1.0])]);
        s.set_base_tile(TileCoord::new(0, 0), Some(&base), None);
        let tiles = s.take_live_tiles();
        let o = (50 * TS + 50) * 4;
        assert_eq!(tiles[0].1[o + 3], 0, "erased center");
        let o2 = (200 * TS + 200) * 4;
        assert_eq!(&tiles[0].1[o2..o2 + 4], &[0, 0, 255, 255], "untouched pixel keeps base");
    }

    #[test]
    fn opacity_ceiling_caps_buildup_in_normal_mode() {
        let brush = round_brush(40.0, [0.0, 0.0, 0.0]);
        let mut s = CpuStroke::new(&brush, None, CpuStrokeTarget::Raster, false, false, None, 0, 256, 256);
        let mut d = dab(64.0, 64.0, 20.0, [0.0, 0.0, 0.0, 0.3]);
        d.extra[0] = 0.5; // opacity ceiling 50 %
        let dabs = vec![d; 20];
        s.stamp(&dabs);
        s.set_base_tile(TileCoord::new(0, 0), None, None);
        let tiles = s.take_live_tiles();
        let a = tiles[0].1[(64 * TS + 64) * 4 + 3];
        assert!((126..=129).contains(&a), "alpha {a} must stop at the 50 % ceiling");
    }

    #[test]
    fn black_r8_tip_mode_reports_mode_3() {
        let mut store = CpuTipStore::new();
        let mut rgba = vec![0u8; 8 * 8 * 4];
        for p in rgba.chunks_exact_mut(4) {
            p[3] = 255;
        }
        store
            .upload("blk".into(), BrushTextureKind::Tip, false, 8, 8, rgba)
            .unwrap();
        let mut brush = round_brush(10.0, [1.0, 0.0, 0.0]);
        brush.tip_key = Some("blk".into());
        let set = store.resolve(&brush).expect("tip set");
        assert_eq!(set.mode, 3);
        assert_eq!(store.metrics(&brush), (1, 1.0));
    }
}
