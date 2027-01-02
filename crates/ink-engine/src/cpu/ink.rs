//! The agents' ink pen: the line's exact shape as antialiased coverage, instead of round dabs.
//!
//! Each piece of the line is a capsule whose radius runs from one end's width to the other's, and
//! a pixel takes the largest coverage of any piece. So joins have no gaps or bulges, stroke
//! opacity is applied once, and the width is the asked width to a fraction of a pixel.

use crate::stroke::{CubicBezierSegment, StrokePoint};
use crate::tiles::{TileCoord, TILE_SIZE};
use std::collections::HashMap;

const TS: i32 = TILE_SIZE as i32;
/// Largest distance a curve piece may stray from the curve, in pixels.
const FLATNESS: f64 = 0.1;
/// Longest piece, unless the line is wider: keeps the pixels tested per piece few.
const PIECE_PX: f64 = 16.0;
const MAX_SPLIT_DEPTH: u32 = 12;

/// A point of the flattened line and half of its width there.
#[derive(Clone, Copy)]
struct Node {
    x: f64,
    y: f64,
    r: f64,
}

/// Distance from a point to the edge of the capsule `a`..`b` (negative inside).
fn capsule_distance(px: f64, py: f64, a: Node, b: Node) -> f64 {
    let (bx, by) = (b.x - a.x, b.y - a.y);
    let (ax, ay) = (px - a.x, py - a.y);
    let h = bx * bx + by * by;
    let slope = a.r - b.r;
    if h <= slope * slope || h < 1e-12 {
        // One end's disc holds the whole piece.
        return (ax.hypot(ay) - a.r).min((px - b.x).hypot(py - b.y) - b.r);
    }
    let qx = ((ax * by - ay * bx) / h).abs();
    let qy = (ax * bx + ay * by) / h;
    let cx = (h - slope * slope).sqrt();
    let k = cx * qy - slope * qx;
    let m = cx * qx + slope * qy;
    let n = qx * qx + qy * qy;
    if k < 0.0 {
        (h * n).sqrt() - a.r
    } else if k > cx {
        (h * (n + 1.0 - 2.0 * qy)).max(0.0).sqrt() - b.r
    } else {
        m - a.r
    }
}

fn flatten(c: [(f64, f64); 4], widths: (f64, f64), t: (f64, f64), depth: u32, out: &mut Vec<Node>) {
    let [p0, p1, p2, p3] = c;
    let (dx, dy) = (p3.0 - p0.0, p3.1 - p0.1);
    let chord = dx.hypot(dy);
    let off = |p: (f64, f64)| {
        if chord < 1e-9 {
            (p.0 - p0.0).hypot(p.1 - p0.1)
        } else {
            ((p.0 - p0.0) * dy - (p.1 - p0.1) * dx).abs() / chord
        }
    };
    let radius = |at: f64| (widths.0 + (widths.1 - widths.0) * at) * 0.5;
    let longest = PIECE_PX.max(2.0 * radius(t.0).max(radius(t.1)));
    if depth >= MAX_SPLIT_DEPTH || (off(p1) <= FLATNESS && off(p2) <= FLATNESS && chord <= longest) {
        out.push(Node { x: p3.0, y: p3.1, r: radius(t.1) });
        return;
    }
    let mid = |a: (f64, f64), b: (f64, f64)| ((a.0 + b.0) * 0.5, (a.1 + b.1) * 0.5);
    let (a, b, d) = (mid(p0, p1), mid(p1, p2), mid(p2, p3));
    let (e, f) = (mid(a, b), mid(b, d));
    let g = mid(e, f);
    let half = (t.0 + t.1) * 0.5;
    flatten([p0, a, e, g], widths, (t.0, half), depth + 1, out);
    flatten([g, f, d, p3], widths, (half, t.1), depth + 1, out);
}

/// How much of each pixel the line covers, 0..=65535, by tile. `first` is the line's first point,
/// `segments` the curve through all of them, `width` of each point the line's width there.
/// `hard` gives whole pixels only, for 1-bit layers.
pub fn ink_coverage(
    first: &StrokePoint,
    segments: &[CubicBezierSegment],
    hard: bool,
    doc_w: u32,
    doc_h: u32,
) -> HashMap<TileCoord, Vec<u16>> {
    let start = Node { x: first.x, y: first.y, r: f64::from(first.width) * 0.5 };
    let mut nodes = vec![start];
    for s in segments {
        flatten(
            [(s.p0.x, s.p0.y), (s.cp1x, s.cp1y), (s.cp2x, s.cp2y), (s.p3.x, s.p3.y)],
            (f64::from(s.p0.width), f64::from(s.p3.width)),
            (0.0, 1.0),
            0,
            &mut nodes,
        );
    }
    // A dot is a piece from a point to itself.
    if nodes.len() == 1 {
        nodes.push(start);
    }
    let mut tiles: HashMap<TileCoord, Vec<u16>> = HashMap::new();
    for pair in nodes.windows(2) {
        let (a, b) = (pair[0], pair[1]);
        let reach = a.r.max(b.r) + 1.0;
        let x0 = ((a.x.min(b.x) - reach).floor() as i32).max(0);
        let y0 = ((a.y.min(b.y) - reach).floor() as i32).max(0);
        let x1 = ((a.x.max(b.x) + reach).ceil() as i32).min(doc_w as i32);
        let y1 = ((a.y.max(b.y) + reach).ceil() as i32).min(doc_h as i32);
        if x1 <= x0 || y1 <= y0 {
            continue;
        }
        // A line thinner than a pixel covers only that much of one.
        let most = (2.0 * a.r.max(b.r)).min(1.0);
        for ty in y0 / TS..=(y1 - 1) / TS {
            for tx in x0 / TS..=(x1 - 1) / TS {
                let coord = TileCoord::new(tx, ty);
                for y in y0.max(ty * TS)..y1.min((ty + 1) * TS) {
                    for x in x0.max(tx * TS)..x1.min((tx + 1) * TS) {
                        let distance = capsule_distance(f64::from(x) + 0.5, f64::from(y) + 0.5, a, b);
                        let mut cover = (0.5 - distance).clamp(0.0, most);
                        if hard {
                            cover = if distance <= 0.0 { 1.0 } else { 0.0 };
                        }
                        if cover <= 0.0 {
                            continue;
                        }
                        let tile = tiles
                            .entry(coord)
                            .or_insert_with(|| vec![0; TILE_SIZE * TILE_SIZE]);
                        let at = &mut tile[((y - ty * TS) * TS + (x - tx * TS)) as usize];
                        *at = (*at).max((cover * 65535.0).round() as u16);
                    }
                }
            }
        }
    }
    tiles
}
