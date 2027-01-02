use crate::doc_wire::{
    slice_rgba_rect_to_tiles, AssembledLayer, RawMask, MAX_CANVAS_DIM,
};
use flate2::read::ZlibDecoder;
use rayon::prelude::*;
use std::collections::HashMap;
use std::io::Read;

const MAX_LAYERS: usize = 4096;
const MAX_CHANNEL_BYTES: usize = 256 * 1024 * 1024; // 256 MB per channel safety cap
const MAX_DESC_DEPTH: usize = 16;
const MAX_DESC_ITEMS: usize = 512;
const MAX_DESC_STRING_CHARS: usize = 4096;

struct Cursor<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> Cursor<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }

    fn remaining(&self) -> usize {
        self.data.len().saturating_sub(self.pos)
    }

    fn read_bytes(&mut self, n: usize) -> Result<&'a [u8], String> {
        let end = self
            .pos
            .checked_add(n)
            .filter(|&e| e <= self.data.len())
            .ok_or_else(|| "Unexpected EOF while reading PSD/PSB".to_string())?;
        let slice = &self.data[self.pos..end];
        self.pos = end;
        Ok(slice)
    }

    fn skip(&mut self, n: usize) -> Result<(), String> {
        let _ = self.read_bytes(n)?;
        Ok(())
    }

    fn read_u8(&mut self) -> Result<u8, String> {
        Ok(self.read_bytes(1)?[0])
    }

    fn read_u16(&mut self) -> Result<u16, String> {
        let b = self.read_bytes(2)?;
        Ok(u16::from_be_bytes([b[0], b[1]]))
    }

    fn read_i16(&mut self) -> Result<i16, String> {
        let b = self.read_bytes(2)?;
        Ok(i16::from_be_bytes([b[0], b[1]]))
    }

    fn read_u32(&mut self) -> Result<u32, String> {
        let b = self.read_bytes(4)?;
        Ok(u32::from_be_bytes([b[0], b[1], b[2], b[3]]))
    }

    fn read_i32(&mut self) -> Result<i32, String> {
        let b = self.read_bytes(4)?;
        Ok(i32::from_be_bytes([b[0], b[1], b[2], b[3]]))
    }

    fn read_u64(&mut self) -> Result<u64, String> {
        let b = self.read_bytes(8)?;
        Ok(u64::from_be_bytes(b.try_into().unwrap()))
    }

    fn read_f32(&mut self) -> Result<f32, String> {
        let b = self.read_bytes(4)?;
        Ok(f32::from_be_bytes(b.try_into().unwrap()))
    }

    fn read_f64(&mut self) -> Result<f64, String> {
        let b = self.read_bytes(8)?;
        Ok(f64::from_be_bytes(b.try_into().unwrap()))
    }

    fn read_len(&mut self, is_psb: bool) -> Result<usize, String> {
        if is_psb {
            usize::try_from(self.read_u64()?)
                .map_err(|_| "PSB length exceeds platform usize".to_string())
        } else {
            Ok(self.read_u32()? as usize)
        }
    }

    fn read_unicode_string(&mut self) -> Result<String, String> {
        let count = self.read_u32()? as usize;
        if count > MAX_DESC_STRING_CHARS {
            return Err("PSD Unicode string exceeds safety limit".to_string());
        }
        let byte_len = count
            .checked_mul(2)
            .ok_or_else(|| "PSD Unicode string length overflow".to_string())?;
        let raw = self.read_bytes(byte_len)?;
        let mut u16s = Vec::with_capacity(count);
        for chunk in raw.chunks_exact(2) {
            u16s.push(u16::from_be_bytes([chunk[0], chunk[1]]));
        }
        Ok(String::from_utf16_lossy(&u16s)
            .trim_end_matches('\0')
            .to_string())
    }

    fn read_ascii_or_class_id(&mut self) -> Result<String, String> {
        let raw_len = self.read_i32()?;
        if raw_len < 0 || raw_len > 256 {
            return Err("PSD descriptor class ID length out of range".to_string());
        }
        let len = if raw_len == 0 { 4usize } else { raw_len as usize };
        let bytes = self.read_bytes(len)?;
        Ok(String::from_utf8_lossy(bytes).to_string())
    }
}

/// Computes non-negative rectangle dimensions safely without signed overflow or OOM.
fn safe_rect_dims(left: i32, top: i32, right: i32, bottom: i32) -> Result<(usize, usize), String> {
    let w64 = i64::from(right) - i64::from(left);
    let h64 = i64::from(bottom) - i64::from(top);
    if w64 <= 0 || h64 <= 0 {
        return Ok((0, 0));
    }
    let max_side = (MAX_CANVAS_DIM as i64) * 4;
    if w64 > max_side || h64 > max_side {
        return Err(format!(
            "PSD layer rect {}x{} exceeds safety ceiling",
            w64, h64
        ));
    }
    let w = w64 as usize;
    let h = h64 as usize;
    let pixels = w
        .checked_mul(h)
        .ok_or_else(|| "PSD layer rect overflow".to_string())?;
    if pixels > MAX_CHANNEL_BYTES {
        return Err("PSD layer rect exceeds 256 MP safety ceiling".to_string());
    }
    Ok((w, h))
}

pub fn map_psd_blend_key(key: &[u8; 4]) -> &'static str {
    match key {
        b"pass" => "pass-through",
        b"norm" => "normal",
        b"dark" => "darken",
        b"mul " => "multiply",
        b"idiv" => "color-burn",
        b"lbrn" => "linear-burn",
        b"dkCl" => "darker-color",
        b"lite" => "lighten",
        b"scrn" => "screen",
        b"div " => "color-dodge",
        b"lddg" => "add-glow",
        b"lgCl" => "lighter-color",
        b"over" => "overlay",
        b"sLit" => "soft-light",
        b"hLit" => "hard-light",
        b"vLit" => "vivid-light",
        b"lLit" => "linear-light",
        b"pLit" => "pin-light",
        b"hMix" => "hard-mix",
        b"diff" => "difference",
        b"smud" => "exclusion",
        b"fsub" => "subtract",
        b"fdiv" => "divide",
        b"hue " => "hue",
        b"sat " => "saturation",
        b"colr" => "color",
        b"lum " => "luminosity",
        _ => "normal",
    }
}

#[derive(Clone, Debug)]
struct ChannelInfo {
    id: i16,
    data_len: usize,
}

#[derive(Clone, Debug)]
struct PsdMaskRecord {
    top: i32,
    left: i32,
    bottom: i32,
    right: i32,
    default_color: u8,
    position_relative: bool,
    disabled: bool,
}

#[derive(Clone, Debug)]
struct PsdLayerRecord<'a> {
    top: i32,
    left: i32,
    bottom: i32,
    right: i32,
    channels: Vec<ChannelInfo>,
    channel_slices: Vec<(i16, &'a [u8])>,
    blend_mode: &'static str,
    opacity: u8,
    clipping: bool,
    hidden: bool,
    transparency_protected: bool,
    position_or_composite_locked: bool,
    name: String,
    section_divider: Option<(u32, Option<&'static str>)>, // (type: 1=open folder, 2=closed folder, 3=bounding end, blend)
    mask: Option<PsdMaskRecord>,
    adjustment_data: Option<serde_json::Value>,
    styles: Option<serde_json::Value>,
}

// ============================================================================
// Bounds-Checked PSD Descriptor & Adjustment / Layer Effects Parsers
// ============================================================================

#[derive(Debug, Clone)]
enum DescValue {
    Obj(HashMap<String, DescValue>),
    List(Vec<DescValue>),
    Double(f64),
    UnitDouble(f64),
    Int(i32),
    Bool(bool),
    Enum(String),
    Skip,
}

impl DescValue {
    fn as_obj(&self) -> Option<&HashMap<String, DescValue>> {
        match self {
            DescValue::Obj(m) => Some(m),
            _ => None,
        }
    }

    fn as_list(&self) -> Option<&[DescValue]> {
        match self {
            DescValue::List(v) => Some(v),
            _ => None,
        }
    }

    fn as_f64(&self) -> Option<f64> {
        match *self {
            DescValue::Double(v) | DescValue::UnitDouble(v) if v.is_finite() => Some(v),
            DescValue::Int(v) => Some(v as f64),
            _ => None,
        }
    }

    fn as_bool(&self) -> Option<bool> {
        match *self {
            DescValue::Bool(b) => Some(b),
            _ => None,
        }
    }

    fn as_enum(&self) -> Option<&str> {
        match self {
            DescValue::Enum(s) => Some(s.as_str()),
            _ => None,
        }
    }
}

fn read_descriptor_structure(cur: &mut Cursor<'_>, depth: usize) -> Result<HashMap<String, DescValue>, String> {
    if depth > MAX_DESC_DEPTH {
        return Err("PSD descriptor nesting exceeds safety limit".to_string());
    }
    let _name = cur.read_unicode_string()?;
    let _class_id = cur.read_ascii_or_class_id()?;
    let count = cur.read_u32()? as usize;
    if count > MAX_DESC_ITEMS {
        return Err("PSD descriptor item count exceeds safety limit".to_string());
    }
    let mut map = HashMap::with_capacity(count.min(32));
    for _ in 0..count {
        let key = cur.read_ascii_or_class_id()?;
        let ostype: [u8; 4] = cur.read_bytes(4)?.try_into().unwrap();
        let val = read_os_type(cur, &ostype, depth + 1)?;
        map.insert(key, val);
    }
    Ok(map)
}

fn read_os_type(cur: &mut Cursor<'_>, ostype: &[u8; 4], depth: usize) -> Result<DescValue, String> {
    if depth > MAX_DESC_DEPTH {
        return Err("PSD descriptor nesting exceeds safety limit".to_string());
    }
    match ostype {
        b"Objc" | b"GlbO" => Ok(DescValue::Obj(read_descriptor_structure(cur, depth)?)),
        b"VlLs" => {
            let len = cur.read_i32()?;
            if len < 0 || (len as usize) > MAX_DESC_ITEMS {
                return Err("PSD descriptor list length out of range".to_string());
            }
            let mut items = Vec::with_capacity((len as usize).min(32));
            for _ in 0..(len as usize) {
                let item_type: [u8; 4] = cur.read_bytes(4)?.try_into().unwrap();
                items.push(read_os_type(cur, &item_type, depth + 1)?);
            }
            Ok(DescValue::List(items))
        }
        b"doub" => Ok(DescValue::Double(cur.read_f64()?)),
        b"UntF" => {
            let _units = cur.read_bytes(4)?;
            Ok(DescValue::UnitDouble(cur.read_f64()?))
        }
        b"UnFl" => {
            let _units = cur.read_bytes(4)?;
            Ok(DescValue::UnitDouble(cur.read_f32()? as f64))
        }
        b"TEXT" => {
            let _ = cur.read_unicode_string()?;
            Ok(DescValue::Skip)
        }
        b"enum" => {
            let _enum_type = cur.read_ascii_or_class_id()?;
            let val = cur.read_ascii_or_class_id()?;
            Ok(DescValue::Enum(val))
        }
        b"long" => Ok(DescValue::Int(cur.read_i32()?)),
        b"comp" => {
            cur.skip(8)?;
            Ok(DescValue::Skip)
        }
        b"bool" => Ok(DescValue::Bool(cur.read_u8()? != 0)),
        b"type" | b"GlbC" => {
            let _ = cur.read_unicode_string()?;
            let _ = cur.read_ascii_or_class_id()?;
            Ok(DescValue::Skip)
        }
        b"alis" | b"tdta" => {
            let len = cur.read_i32()?;
            if len < 0 || (len as usize) > cur.remaining() {
                return Err("PSD descriptor binary blob out of range".to_string());
            }
            cur.skip(len as usize)?;
            Ok(DescValue::Skip)
        }
        b"obj " => {
            let count = cur.read_i32()?;
            if count < 0 || (count as usize) > MAX_DESC_ITEMS {
                return Err("PSD reference count out of range".to_string());
            }
            for _ in 0..(count as usize) {
                let rtype: [u8; 4] = cur.read_bytes(4)?.try_into().unwrap();
                match &rtype {
                    b"prop" => {
                        let _ = cur.read_unicode_string()?;
                        let _ = cur.read_ascii_or_class_id()?;
                        let _ = cur.read_ascii_or_class_id()?;
                    }
                    b"Clss" => {
                        let _ = cur.read_unicode_string()?;
                        let _ = cur.read_ascii_or_class_id()?;
                    }
                    b"Enmr" => {
                        let _ = cur.read_unicode_string()?;
                        let _ = cur.read_ascii_or_class_id()?;
                        let _ = cur.read_ascii_or_class_id()?;
                        let _ = cur.read_ascii_or_class_id()?;
                    }
                    b"rele" => {
                        let _ = cur.read_unicode_string()?;
                        let _ = cur.read_ascii_or_class_id()?;
                        cur.skip(4)?;
                    }
                    b"Idnt" | b"indx" => {
                        cur.skip(4)?;
                    }
                    b"name" => {
                        let _ = cur.read_unicode_string()?;
                        let _ = cur.read_ascii_or_class_id()?;
                        let _ = cur.read_unicode_string()?;
                    }
                    _ => return Err("Unsupported PSD descriptor reference type".to_string()),
                }
            }
            Ok(DescValue::Skip)
        }
        _ => Err("Unsupported PSD descriptor OSType".to_string()),
    }
}

fn read_version_and_descriptor(cur: &mut Cursor<'_>) -> Result<HashMap<String, DescValue>, String> {
    let ver = cur.read_u32()?;
    if ver != 16 {
        return Err(format!("Unsupported PSD descriptor version: {}", ver));
    }
    read_descriptor_structure(cur, 0)
}

fn rgb_to_hex(r: u8, g: u8, b: u8) -> String {
    format!("#{:02x}{:02x}{:02x}", r, g, b)
}

fn desc_color_to_hex(val: &DescValue) -> Option<String> {
    let obj = val.as_obj()?;
    let r = obj.get("Rd  ")?.as_f64()?.round().clamp(0.0, 255.0) as u8;
    let g = obj.get("Grn ")?.as_f64()?.round().clamp(0.0, 255.0) as u8;
    let b = obj.get("Bl  ")?.as_f64()?.round().clamp(0.0, 255.0) as u8;
    Some(rgb_to_hex(r, g, b))
}

fn parse_psd_effects_block(block: &[u8]) -> Option<serde_json::Value> {
    let mut cur = Cursor::new(block);
    let _obj_fx_ver = cur.read_u32().ok()?;
    let desc = read_version_and_descriptor(&mut cur).ok()?;

    if let Some(false) = desc.get("masterFXSwitch").and_then(DescValue::as_bool) {
        return None;
    }

    let mut styles = serde_json::Map::new();

    // Stroke (FrFX or first entry of frameFXMulti)
    let stroke_obj = desc
        .get("FrFX")
        .and_then(DescValue::as_obj)
        .or_else(|| {
            desc.get("frameFXMulti")
                .and_then(DescValue::as_list)
                .and_then(|l| l.first())
                .and_then(DescValue::as_obj)
        });
    if let Some(fx) = stroke_obj {
        if fx.get("enab").and_then(DescValue::as_bool).unwrap_or(false) {
            let size = fx
                .get("Sz  ")
                .and_then(DescValue::as_f64)
                .unwrap_or(1.0)
                .clamp(1.0, 250.0);
            let position = match fx.get("Styl").and_then(DescValue::as_enum) {
                Some("InsF") => "inside",
                Some("CtrF") => "center",
                _ => "outside",
            };
            let color = fx
                .get("Clr ")
                .and_then(desc_color_to_hex)
                .unwrap_or_else(|| "#000000".to_string());
            let opacity = (fx.get("Opct").and_then(DescValue::as_f64).unwrap_or(100.0) / 100.0)
                .clamp(0.0, 1.0);
            styles.insert(
                "stroke".to_string(),
                serde_json::json!({
                    "enabled": true,
                    "size": size,
                    "color": color,
                    "position": position,
                    "opacity": opacity,
                }),
            );
        }
    }

    // Drop Shadow (DrSh or first entry of dropShadowMulti)
    let shadow_obj = desc
        .get("DrSh")
        .and_then(DescValue::as_obj)
        .or_else(|| {
            desc.get("dropShadowMulti")
                .and_then(DescValue::as_list)
                .and_then(|l| l.first())
                .and_then(DescValue::as_obj)
        });
    if let Some(ds) = shadow_obj {
        if ds.get("enab").and_then(DescValue::as_bool).unwrap_or(false) {
            let color = ds
                .get("Clr ")
                .and_then(desc_color_to_hex)
                .unwrap_or_else(|| "#000000".to_string());
            let opacity = (ds.get("Opct").and_then(DescValue::as_f64).unwrap_or(75.0) / 100.0)
                .clamp(0.0, 1.0);
            // Photoshop gives the direction of the light, anticlockwise. Ours is where the shadow
            // falls, clockwise.
            let light = ds.get("lagl").and_then(DescValue::as_f64).unwrap_or(120.0);
            let angle = (180.0 - light).rem_euclid(360.0);
            let distance = ds
                .get("Dstn")
                .and_then(DescValue::as_f64)
                .unwrap_or(5.0)
                .max(0.0);
            let blur = ds
                .get("blur")
                .and_then(DescValue::as_f64)
                .unwrap_or(5.0)
                .max(0.0);
            let spread = ds
                .get("Ckmt")
                .and_then(DescValue::as_f64)
                .unwrap_or(0.0)
                .max(0.0);
            styles.insert(
                "dropShadow".to_string(),
                serde_json::json!({
                    "enabled": true,
                    "color": color,
                    "opacity": opacity,
                    "angle": angle,
                    "distance": distance,
                    "blur": blur,
                    "spread": spread,
                }),
            );
        }
    }

    // Outer Glow (OrGl)
    if let Some(og) = desc.get("OrGl").and_then(DescValue::as_obj) {
        if og.get("enab").and_then(DescValue::as_bool).unwrap_or(false) {
            let color = og
                .get("Clr ")
                .and_then(desc_color_to_hex)
                .unwrap_or_else(|| "#ffff00".to_string());
            let opacity = (og.get("Opct").and_then(DescValue::as_f64).unwrap_or(75.0) / 100.0)
                .clamp(0.0, 1.0);
            let blur = og
                .get("blur")
                .and_then(DescValue::as_f64)
                .unwrap_or(5.0)
                .max(0.0);
            let spread = og
                .get("Ckmt")
                .and_then(DescValue::as_f64)
                .unwrap_or(0.0)
                .max(0.0);
            styles.insert(
                "outerGlow".to_string(),
                serde_json::json!({
                    "enabled": true,
                    "color": color,
                    "opacity": opacity,
                    "blur": blur,
                    "spread": spread,
                }),
            );
        }
    }

    if styles.is_empty() {
        None
    } else {
        Some(serde_json::Value::Object(styles))
    }
}

fn parse_psd_brit(block: &[u8]) -> Option<serde_json::Value> {
    if block.len() < 4 {
        return None;
    }
    let brightness = (i16::from_be_bytes([block[0], block[1]]) as i32).clamp(-100, 100);
    let contrast = (i16::from_be_bytes([block[2], block[3]]) as i32).clamp(-100, 100);
    Some(serde_json::json!({
        "type": "brightness-contrast",
        "brightness": brightness,
        "contrast": contrast,
    }))
}

fn parse_psd_cged(block: &[u8]) -> Option<serde_json::Value> {
    let mut cur = Cursor::new(block);
    let desc = read_version_and_descriptor(&mut cur).ok()?;
    let brightness = desc
        .get("Brgh")
        .and_then(DescValue::as_f64)
        .unwrap_or(0.0)
        .clamp(-100.0, 100.0)
        .round();
    let contrast = desc
        .get("Cntr")
        .and_then(DescValue::as_f64)
        .unwrap_or(0.0)
        .clamp(-100.0, 100.0)
        .round();
    Some(serde_json::json!({
        "type": "brightness-contrast",
        "brightness": brightness,
        "contrast": contrast,
    }))
}

/// Points of a curve that does what one channel of Levels does.
fn levels_as_curve((black, white, out_min, out_max, gamma): (i32, i32, i32, i32, f64)) -> Vec<[i32; 2]> {
    const STEPS: i32 = 16;
    let mut inputs = vec![0, 255];
    inputs.extend((0..=STEPS).map(|i| black + (white - black) * i / STEPS));
    inputs.sort_unstable();
    inputs.dedup();
    inputs
        .into_iter()
        .map(|input| {
            let t = (f64::from(input - black) / f64::from((white - black).max(1))).clamp(0.0, 1.0);
            let out = f64::from(out_min) + f64::from(out_max - out_min) * t.powf(1.0 / gamma);
            [input, out.round().clamp(0.0, 255.0) as i32]
        })
        .collect()
}

fn parse_psd_levl(block: &[u8]) -> Option<serde_json::Value> {
    let mut cur = Cursor::new(block);
    let ver = cur.read_u16().ok()?;
    if ver != 2 {
        return None;
    }
    let mut read_ch = || -> Option<(i32, i32, i32, i32, f64)> {
        let shadow_in = (cur.read_i16().ok()? as i32).clamp(0, 254);
        let highlight_in = (cur.read_i16().ok()? as i32).clamp(shadow_in + 1, 255);
        let shadow_out = (cur.read_i16().ok()? as i32).clamp(0, 255);
        let highlight_out = (cur.read_i16().ok()? as i32).clamp(0, 255);
        let gamma = ((cur.read_i16().ok()? as f64) / 100.0).clamp(0.1, 10.0);
        Some((shadow_in, highlight_in, shadow_out, highlight_out, gamma))
    };
    let is_identity = |ch: &(i32, i32, i32, i32, f64)| {
        ch.0 == 0 && ch.1 == 255 && ch.2 == 0 && ch.3 == 255 && (ch.4 - 1.0).abs() < 0.005
    };
    let rgb = read_ch()?;
    let r = read_ch().unwrap_or((0, 255, 0, 255, 1.0));
    let g = read_ch().unwrap_or((0, 255, 0, 255, 1.0));
    let b = read_ch().unwrap_or((0, 255, 0, 255, 1.0));

    // Our Levels change one channel. Several at once have the same look as curves.
    if [&rgb, &r, &g, &b].iter().filter(|ch| !is_identity(ch)).count() > 1 {
        return Some(serde_json::json!({
            "type": "curves",
            "curves": {
                "rgb": levels_as_curve(rgb),
                "r": levels_as_curve(r),
                "g": levels_as_curve(g),
                "b": levels_as_curve(b),
            },
        }));
    }

    let (channel, chosen) = if !is_identity(&rgb) {
        ("rgb", rgb)
    } else if !is_identity(&r) {
        ("r", r)
    } else if !is_identity(&g) {
        ("g", g)
    } else if !is_identity(&b) {
        ("b", b)
    } else {
        ("rgb", rgb)
    };

    Some(serde_json::json!({
        "type": "levels",
        "blackPoint": chosen.0,
        "whitePoint": chosen.1,
        "outputMin": chosen.2,
        "outputMax": chosen.3,
        "gamma": chosen.4,
        "channel": channel,
    }))
}

fn parse_psd_curv(block: &[u8]) -> Option<serde_json::Value> {
    let mut cur = Cursor::new(block);
    let _flag = cur.read_u8().ok()?;
    let ver = cur.read_u16().ok()?;
    let identity = || vec![[0i32, 0i32], [255, 255]];
    let mut rgb = identity();
    let mut r = identity();
    let mut g = identity();
    let mut b = identity();

    let read_pts = |c: &mut Cursor<'_>| -> Option<Vec<[i32; 2]>> {
        let count = c.read_u16().ok()? as usize;
        if count < 2 || count > 256 {
            return None;
        }
        let mut pts = Vec::with_capacity(count);
        for _ in 0..count {
            let output = (c.read_i16().ok()? as i32).clamp(0, 255);
            let input = (c.read_i16().ok()? as i32).clamp(0, 255);
            pts.push([input, output]);
        }
        Some(pts)
    };

    if ver == 1 {
        let mask = cur.read_u32().ok()?;
        for bit in 0..4u32 {
            if (mask & (1u32 << bit)) != 0 {
                let pts = read_pts(&mut cur)?;
                match bit {
                    0 => rgb = pts,
                    1 => r = pts,
                    2 => g = pts,
                    3 => b = pts,
                    _ => {}
                }
            }
        }
    } else if ver == 4 {
        let count = cur.read_u32().ok()? as usize;
        if count > 32 {
            return None;
        }
        for _ in 0..count {
            let ch_idx = cur.read_u16().ok()?;
            let pts = read_pts(&mut cur)?;
            match ch_idx {
                0 => rgb = pts,
                1 => r = pts,
                2 => g = pts,
                3 => b = pts,
                _ => {}
            }
        }
    } else {
        return None;
    }

    Some(serde_json::json!({
        "type": "curves",
        "curves": { "rgb": rgb, "r": r, "g": g, "b": b },
    }))
}

fn parse_psd_hue2(block: &[u8]) -> Option<serde_json::Value> {
    let mut cur = Cursor::new(block);
    let ver = cur.read_u16().ok()?;
    if ver != 2 {
        return None;
    }
    // Skip 2-byte colorize+pad + 6-byte colorize HSL (matches both Photoshop spec and ag-psd's a,b,c,d)
    cur.skip(8).ok()?;
    let hue = (cur.read_i16().ok()? as i32).clamp(-180, 180);
    let saturation = (cur.read_i16().ok()? as i32).clamp(-100, 100);
    let lightness = (cur.read_i16().ok()? as i32).clamp(-100, 100);
    Some(serde_json::json!({
        "type": "hue-saturation",
        "hue": hue,
        "saturation": saturation,
        "lightness": lightness,
    }))
}

fn parse_psd_blnc(block: &[u8]) -> Option<serde_json::Value> {
    let mut cur = Cursor::new(block);
    let mut read_triple = || -> Option<[i32; 3]> {
        let a = (cur.read_i16().ok()? as i32).clamp(-100, 100);
        let b = (cur.read_i16().ok()? as i32).clamp(-100, 100);
        let c = (cur.read_i16().ok()? as i32).clamp(-100, 100);
        Some([a, b, c])
    };
    let shadows = read_triple()?;
    let midtones = read_triple()?;
    let highlights = read_triple()?;
    let preserve_luminosity = cur.read_u8().ok().map(|v| v != 0).unwrap_or(true);
    Some(serde_json::json!({
        "type": "color-balance",
        "shadows": shadows,
        "midtones": midtones,
        "highlights": highlights,
        "preserveLuminosity": preserve_luminosity,
    }))
}

fn parse_psd_post(block: &[u8]) -> Option<serde_json::Value> {
    if block.len() < 2 {
        return None;
    }
    let levels = (u16::from_be_bytes([block[0], block[1]]) as u32).clamp(2, 255);
    Some(serde_json::json!({
        "type": "posterize",
        "levels": levels,
    }))
}

fn parse_psd_thrs(block: &[u8]) -> Option<serde_json::Value> {
    if block.len() < 2 {
        return None;
    }
    let threshold = (u16::from_be_bytes([block[0], block[1]]) as u32).clamp(1, 255);
    Some(serde_json::json!({
        "type": "threshold",
        "threshold": threshold,
    }))
}

fn parse_psd_grdm(block: &[u8]) -> Option<serde_json::Value> {
    let mut cur = Cursor::new(block);
    let ver = cur.read_u16().ok()?;
    if ver != 1 && ver != 3 {
        return None;
    }
    let reverse = cur.read_u8().ok()? != 0;
    let _dither = cur.read_u8().ok()?;
    let mut interpolation = "linear";
    if ver == 3 && cur.remaining() >= 4 && cur.data[cur.pos] != 0 {
        let method = cur.read_bytes(4).ok()?;
        if method == b"Smoo" {
            interpolation = "smooth";
        }
    }
    let _name = cur.read_unicode_string().ok()?;
    let stops_count = cur.read_u16().ok()? as usize;
    if stops_count == 0 || stops_count > 256 {
        return None;
    }
    let mut raw_stops: Vec<(u32, String)> = Vec::with_capacity(stops_count);
    for _ in 0..stops_count {
        let location = cur.read_u32().ok()?;
        let _midpoint = cur.read_u32().ok()?;
        let color_space = cur.read_u16().ok()?;
        let c0 = cur.read_u16().ok()?;
        let c1 = cur.read_u16().ok()?;
        let c2 = cur.read_u16().ok()?;
        let _c3 = cur.read_u16().ok()?;
        cur.skip(2).ok()?;
        let hex = match color_space {
            0 => {
                // RGB (0..65535 -> 0..255 via /257)
                let r = ((c0 as f64) / 257.0).round().clamp(0.0, 255.0) as u8;
                let g = ((c1 as f64) / 257.0).round().clamp(0.0, 255.0) as u8;
                let b = ((c2 as f64) / 257.0).round().clamp(0.0, 255.0) as u8;
                rgb_to_hex(r, g, b)
            }
            8 => {
                // Grayscale (0..10000 ink where 0=white, 10000=black)
                let v = (255.0 * (1.0 - (c0 as f64 / 10000.0).clamp(0.0, 1.0))).round() as u8;
                rgb_to_hex(v, v, v)
            }
            _ => "#000000".to_string(),
        };
        raw_stops.push((location, hex));
    }

    let opacity_stops_count = cur.read_u16().ok()? as usize;
    if opacity_stops_count > 256 {
        return None;
    }
    cur.skip(opacity_stops_count.checked_mul(10)?).ok()?;

    let denom = if cur.remaining() >= 4 {
        let _expansion = cur.read_u16().ok()?;
        let interp_scale = cur.read_u16().ok()?;
        if interp_scale > 0 {
            interp_scale as f64
        } else {
            4096.0
        }
    } else {
        4096.0
    };

    let mut stops: Vec<(f64, String)> = raw_stops
        .into_iter()
        .map(|(loc, hex)| {
            let mut pos = (loc as f64 / denom).clamp(0.0, 1.0);
            if reverse {
                pos = 1.0 - pos;
            }
            (pos, hex)
        })
        .collect();
    stops.sort_by(|a, b| a.0.total_cmp(&b.0));

    let json_stops: Vec<serde_json::Value> = stops
        .into_iter()
        .map(|(pos, color)| serde_json::json!({ "position": pos, "color": color }))
        .collect();

    Some(serde_json::json!({
        "type": "gradient-map",
        "stops": json_stops,
        "interpolation": interpolation,
    }))
}

/// Decodes PackBits RLE for a single scanline into `dst` (length = row_bytes).
fn decode_packbits_row(src: &[u8], dst: &mut [u8]) -> Result<(), String> {
    let mut si = 0usize;
    let mut di = 0usize;
    let dlen = dst.len();
    while si < src.len() && di < dlen {
        let header = src[si] as i8;
        si += 1;
        if header >= 0 {
            let count = (header as usize) + 1;
            let take = count.min(dlen - di);
            if si + count > src.len() {
                let avail = src.len().saturating_sub(si).min(take);
                dst[di..di + avail].copy_from_slice(&src[si..si + avail]);
                return Ok(());
            }
            dst[di..di + take].copy_from_slice(&src[si..si + take]);
            si += count;
            di += take;
        } else if header != -128 {
            let count = (1 - (header as i32)) as usize;
            if si >= src.len() {
                return Ok(());
            }
            let val = src[si];
            si += 1;
            let fill = count.min(dlen - di);
            dst[di..di + fill].fill(val);
            di += fill;
        }
    }
    Ok(())
}

/// Un-predicts horizontal delta encoding in-place (PSD compression mode 3).
fn unpredict_channel(buf: &mut [u8], width: usize, height: usize, depth: u16) {
    match depth {
        8 => {
            for y in 0..height {
                let row = &mut buf[y * width..(y + 1) * width];
                for x in 1..width {
                    row[x] = row[x].wrapping_add(row[x - 1]);
                }
            }
        }
        16 => {
            let row_bytes = width * 2;
            for y in 0..height {
                let row = &mut buf[y * row_bytes..(y + 1) * row_bytes];
                let mut prev = u16::from_be_bytes([row[0], row[1]]);
                for x in 1..width {
                    let i = x * 2;
                    let delta = u16::from_be_bytes([row[i], row[i + 1]]);
                    prev = prev.wrapping_add(delta);
                    let b = prev.to_be_bytes();
                    row[i] = b[0];
                    row[i + 1] = b[1];
                }
            }
        }
        32 => {
            // 32-bit float prediction in PSD stores delta-encoded bytes planar across 4 byte lanes per row
            let row_bytes = width * 4;
            let mut tmp = vec![0u8; row_bytes];
            for y in 0..height {
                let row = &mut buf[y * row_bytes..(y + 1) * row_bytes];
                for i in 1..row_bytes {
                    row[i] = row[i].wrapping_add(row[i - 1]);
                }
                for x in 0..width {
                    tmp[x * 4] = row[x];
                    tmp[x * 4 + 1] = row[width + x];
                    tmp[x * 4 + 2] = row[2 * width + x];
                    tmp[x * 4 + 3] = row[3 * width + x];
                }
                row.copy_from_slice(&tmp);
            }
        }
        _ => {}
    }
}

/// Decodes a single PSD/PSB channel slice (starting with 2-byte compression ID) into 8-bit samples (`width * height`).
fn decode_channel_to_u8(
    slice: &[u8],
    width: usize,
    height: usize,
    depth: u16,
    is_psb: bool,
) -> Result<Vec<u8>, String> {
    let pixels = width
        .checked_mul(height)
        .ok_or_else(|| "PSD channel dimensions overflow".to_string())?;
    if pixels == 0 {
        return Ok(Vec::new());
    }
    if slice.len() < 2 {
        return Ok(vec![0u8; pixels]);
    }

    let bytes_per_sample = match depth {
        8 => 1usize,
        16 => 2usize,
        32 => 4usize,
        1 => 1usize,
        _ => return Err(format!("Unsupported PSD bit depth: {}", depth)),
    };
    let row_bytes = if depth == 1 {
        width.div_ceil(8)
    } else {
        width
            .checked_mul(bytes_per_sample)
            .ok_or_else(|| "PSD row stride overflow".to_string())?
    };
    let raw_total = row_bytes
        .checked_mul(height)
        .ok_or_else(|| "PSD channel byte size overflow".to_string())?;
    if raw_total > MAX_CHANNEL_BYTES {
        return Err("PSD channel exceeds 256 MB safety ceiling".to_string());
    }

    let compression = u16::from_be_bytes([slice[0], slice[1]]);
    let payload = &slice[2..];

    let mut raw = vec![0u8; raw_total];
    match compression {
        0 => {
            // Raw uncompressed
            let copy_len = raw_total.min(payload.len());
            raw[..copy_len].copy_from_slice(&payload[..copy_len]);
        }
        1 => {
            // PackBits RLE: row byte counts followed by compressed scanlines
            let count_size = if is_psb { 4usize } else { 2usize };
            let counts_bytes = height
                .checked_mul(count_size)
                .ok_or_else(|| "PSD RLE header overflow".to_string())?;
            if payload.len() < counts_bytes {
                return Err("Truncated PSD RLE scanline table".to_string());
            }
            let mut data_pos = counts_bytes;
            for y in 0..height {
                let c_off = y * count_size;
                let rle_len = if is_psb {
                    u32::from_be_bytes(payload[c_off..c_off + 4].try_into().unwrap()) as usize
                } else {
                    u16::from_be_bytes([payload[c_off], payload[c_off + 1]]) as usize
                };
                if data_pos + rle_len > payload.len() {
                    break;
                }
                let row_src = &payload[data_pos..data_pos + rle_len];
                decode_packbits_row(row_src, &mut raw[y * row_bytes..(y + 1) * row_bytes])?;
                data_pos += rle_len;
            }
        }
        2 | 3 => {
            // ZIP (2 = no prediction, 3 = horizontal prediction)
            let mut dec = ZlibDecoder::new(payload);
            let mut out = Vec::with_capacity(raw_total);
            let mut limited = (&mut dec).take((raw_total as u64) + 1);
            limited
                .read_to_end(&mut out)
                .map_err(|e| format!("Failed to inflate PSD ZIP channel: {}", e))?;
            if out.len() > raw_total {
                return Err("PSD ZIP channel exceeded expected dimensions".to_string());
            }
            let copy_len = out.len().min(raw_total);
            raw[..copy_len].copy_from_slice(&out[..copy_len]);
            if compression == 3 {
                unpredict_channel(&mut raw, width, height, depth);
            }
        }
        other => {
            return Err(format!("Unsupported PSD channel compression: {}", other));
        }
    }

    // Downconvert bit depth to u8
    match depth {
        8 => Ok(raw),
        16 => {
            let mut out = Vec::with_capacity(pixels);
            for chunk in raw.chunks_exact(2) {
                out.push(chunk[0]); // big-endian high byte == val >> 8
            }
            Ok(out)
        }
        32 => {
            let mut out = Vec::with_capacity(pixels);
            for chunk in raw.chunks_exact(4) {
                let f = f32::from_be_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
                let v = (f.clamp(0.0, 1.0) * 255.0).round() as u8;
                out.push(v);
            }
            Ok(out)
        }
        1 => {
            let mut out = vec![0u8; pixels];
            for y in 0..height {
                let row = &raw[y * row_bytes..(y + 1) * row_bytes];
                for x in 0..width {
                    let bit = (row[x >> 3] >> (7 - (x & 7))) & 1;
                    out[y * width + x] = if bit != 0 { 0 } else { 255 };
                }
            }
            Ok(out)
        }
        _ => unreachable!(),
    }
}

fn assemble_rgba_from_channels(
    color_mode: u16,
    width: usize,
    height: usize,
    channels: &[(i16, Vec<u8>)],
) -> Vec<u8> {
    let pixels = width * height;
    let mut rgba = vec![0u8; pixels * 4];
    let find_ch = |id: i16| -> Option<&[u8]> {
        channels
            .iter()
            .find(|(cid, _)| *cid == id)
            .map(|(_, v)| v.as_slice())
    };
    let ch_a = find_ch(-1);

    match color_mode {
        0 | 1 => {
            // Bitmap (1-bit) & Grayscale
            let ch_g = find_ch(0);
            for i in 0..pixels {
                let g = ch_g.and_then(|c| c.get(i).copied()).unwrap_or(0);
                let a = ch_a.and_then(|c| c.get(i).copied()).unwrap_or(255);
                let di = i * 4;
                rgba[di] = g;
                rgba[di + 1] = g;
                rgba[di + 2] = g;
                rgba[di + 3] = a;
            }
        }
        4 => {
            // CMYK (Photoshop stores inverted 0=100% ink, 255=0% ink)
            let ch_c = find_ch(0);
            let ch_m = find_ch(1);
            let ch_y = find_ch(2);
            let ch_k = find_ch(3);
            for i in 0..pixels {
                let c = ch_c.and_then(|v| v.get(i).copied()).unwrap_or(255) as u32;
                let m = ch_m.and_then(|v| v.get(i).copied()).unwrap_or(255) as u32;
                let y = ch_y.and_then(|v| v.get(i).copied()).unwrap_or(255) as u32;
                let k = ch_k.and_then(|v| v.get(i).copied()).unwrap_or(255) as u32;
                let a = ch_a.and_then(|v| v.get(i).copied()).unwrap_or(255);
                let di = i * 4;
                rgba[di] = ((c * k) / 255) as u8;
                rgba[di + 1] = ((m * k) / 255) as u8;
                rgba[di + 2] = ((y * k) / 255) as u8;
                rgba[di + 3] = a;
            }
        }
        _ => {
            // RGB (3) and fallback
            let ch_r = find_ch(0);
            let ch_g = find_ch(1);
            let ch_b = find_ch(2);
            for i in 0..pixels {
                let r = ch_r.and_then(|v| v.get(i).copied()).unwrap_or(0);
                let g = ch_g.and_then(|v| v.get(i).copied()).unwrap_or(0);
                let b = ch_b.and_then(|v| v.get(i).copied()).unwrap_or(0);
                let a = ch_a.and_then(|v| v.get(i).copied()).unwrap_or(255);
                let di = i * 4;
                rgba[di] = r;
                rgba[di + 1] = g;
                rgba[di + 2] = b;
                rgba[di + 3] = a;
            }
        }
    }
    rgba
}

fn parse_dpi_from_resources(res_bytes: &[u8]) -> u32 {
    let mut cur = Cursor::new(res_bytes);
    while cur.remaining() >= 12 {
        let Ok(sig) = cur.read_bytes(4) else { break };
        if sig != b"8BIM" {
            break;
        }
        let Ok(res_id) = cur.read_u16() else { break };
        let Ok(name_len) = cur.read_u8() else { break };
        let padded_name = (name_len as usize) + if (name_len as usize) % 2 == 0 { 1 } else { 0 };
        if cur.skip(padded_name).is_err() {
            break;
        }
        let Ok(data_len) = cur.read_u32() else { break };
        let data_len = data_len as usize;
        let Ok(data) = cur.read_bytes(data_len) else {
            break;
        };
        if data_len % 2 == 1 {
            let _ = cur.skip(1);
        }
        // 0x03ED = ResolutionInfo (hRes fixed 16.16 big-endian)
        if res_id == 0x03ED && data.len() >= 4 {
            let hres_fixed = u32::from_be_bytes([data[0], data[1], data[2], data[3]]);
            let dpi = ((hres_fixed as f64) / 65536.0).round() as u32;
            if (1..=2400).contains(&dpi) {
                return dpi;
            }
        }
    }
    300
}

fn is_psb_64bit_tagged_block(key: &[u8; 4]) -> bool {
    matches!(
        key,
        b"LMsk"
            | b"Lr16"
            | b"Lr32"
            | b"Layr"
            | b"Mt16"
            | b"Mt32"
            | b"Mtrn"
            | b"Alph"
            | b"FMsk"
            | b"lnk2"
            | b"FEid"
            | b"FXid"
            | b"PxSD"
    )
}

fn parse_layer_records<'a>(
    section: &'a [u8],
    is_psb: bool,
) -> Result<Vec<PsdLayerRecord<'a>>, String> {
    if section.is_empty() {
        return Ok(Vec::new());
    }
    let mut cur = Cursor::new(section);
    let layer_info_len = cur.read_len(is_psb)?;
    if layer_info_len == 0 || cur.remaining() < 2 {
        return Ok(Vec::new());
    }

    let raw_count = cur.read_i16()?;
    let layer_count = raw_count.unsigned_abs() as usize;
    if layer_count > MAX_LAYERS {
        return Err(format!(
            "PSD layer count {} exceeds safety ceiling ({})",
            layer_count, MAX_LAYERS
        ));
    }

    let mut records = Vec::with_capacity(layer_count);

    for _ in 0..layer_count {
        let top = cur.read_i32()?;
        let left = cur.read_i32()?;
        let bottom = cur.read_i32()?;
        let right = cur.read_i32()?;

        let num_channels = cur.read_u16()? as usize;
        if num_channels > 64 {
            return Err("PSD layer has excessive channel count".to_string());
        }
        let mut channels = Vec::with_capacity(num_channels);
        for _ in 0..num_channels {
            let id = cur.read_i16()?;
            let data_len = cur.read_len(is_psb)?;
            channels.push(ChannelInfo { id, data_len });
        }

        let sig = cur.read_bytes(4)?;
        if sig != b"8BIM" {
            return Err("Invalid PSD layer blend signature".to_string());
        }
        let blend_key: [u8; 4] = cur.read_bytes(4)?.try_into().unwrap();
        let blend_mode = map_psd_blend_key(&blend_key);
        let opacity = cur.read_u8()?;
        let clipping = cur.read_u8()? != 0;
        let flags = cur.read_u8()?;
        let _filler = cur.read_u8()?;

        let transparency_protected = (flags & 0x01) != 0;
        let hidden = (flags & 0x02) != 0;

        let extra_len = cur.read_u32()? as usize;
        let extra_bytes = cur.read_bytes(extra_len)?;
        let mut ecur = Cursor::new(extra_bytes);

        // 1. Layer Mask Data
        let mask_len = ecur.read_u32()? as usize;
        let mask_data = ecur.read_bytes(mask_len)?;
        let mask = if mask_len >= 20 {
            let m_top = i32::from_be_bytes(mask_data[0..4].try_into().unwrap());
            let m_left = i32::from_be_bytes(mask_data[4..8].try_into().unwrap());
            let m_bottom = i32::from_be_bytes(mask_data[8..12].try_into().unwrap());
            let m_right = i32::from_be_bytes(mask_data[12..16].try_into().unwrap());
            let default_color = mask_data[16];
            let mflags = mask_data[17];
            Some(PsdMaskRecord {
                top: m_top,
                left: m_left,
                bottom: m_bottom,
                right: m_right,
                default_color,
                position_relative: (mflags & 0x01) != 0,
                disabled: (mflags & 0x02) != 0,
            })
        } else {
            None
        };

        // 2. Blending Ranges (skip)
        let blend_ranges_len = ecur.read_u32()? as usize;
        ecur.skip(blend_ranges_len)?;

        // 3. Layer Name (Pascal string padded to 4-byte boundary)
        let name_len = ecur.read_u8()? as usize;
        let name_bytes = ecur.read_bytes(name_len)?;
        let mut name = String::from_utf8_lossy(name_bytes).to_string();
        let total_name_field = 1 + name_len;
        let pad = (4 - (total_name_field % 4)) % 4;
        if pad > 0 {
            let _ = ecur.skip(pad);
        }

        // 4. Additional Layer Info (Tagged Blocks: luni, lsct, lsdk, lspf, adjustments, lfx2/lmfx)
        let mut section_divider: Option<(u32, Option<&'static str>)> = None;
        let mut position_or_composite_locked = false;
        let mut extra_transparency_locked = false;
        let mut adjustment_data: Option<serde_json::Value> = None;
        let mut styles: Option<serde_json::Value> = None;

        while ecur.remaining() >= 12 {
            let Ok(tsig) = ecur.read_bytes(4) else { break };
            if tsig != b"8BIM" && tsig != b"8B64" {
                break;
            }
            let Ok(tkey_b) = ecur.read_bytes(4) else {
                break;
            };
            let tkey: [u8; 4] = tkey_b.try_into().unwrap();
            let block_len = if is_psb && is_psb_64bit_tagged_block(&tkey) {
                match ecur.read_u64().ok().and_then(|v| usize::try_from(v).ok()) {
                    Some(v) => v,
                    None => break,
                }
            } else {
                match ecur.read_u32() {
                    Ok(v) => v as usize,
                    Err(_) => break,
                }
            };
            if block_len > ecur.remaining() {
                break;
            }
            let Ok(block) = ecur.read_bytes(block_len) else {
                break;
            };
            // Tagged blocks inside extra layer info are padded to 2 or 4 bytes depending on writer;
            // Photoshop aligns tagged blocks to even length (2 bytes) in most specs, or 4 bytes in some.
            if block_len % 2 == 1 {
                let _ = ecur.skip(1);
            }
            // If next 4 bytes aren't 8BIM/8B64 and skipping 2 bytes reveals 8BIM/8B64, realign
            if ecur.remaining() >= 6 {
                let peek = &ecur.data[ecur.pos..ecur.pos + 4];
                if peek != b"8BIM" && peek != b"8B64" {
                    let peek2 = &ecur.data[ecur.pos + 2..ecur.pos + 6];
                    if peek2 == b"8BIM" || peek2 == b"8B64" {
                        let _ = ecur.skip(2);
                    }
                }
            }

            match &tkey {
                b"luni" => {
                    if block.len() >= 4 {
                        let char_count =
                            u32::from_be_bytes([block[0], block[1], block[2], block[3]]) as usize;
                        let max_chars = ((block.len() - 4) / 2).min(char_count);
                        let mut u16s = Vec::with_capacity(max_chars);
                        for i in 0..max_chars {
                            let off = 4 + i * 2;
                            u16s.push(u16::from_be_bytes([block[off], block[off + 1]]));
                        }
                        let decoded = String::from_utf16_lossy(&u16s)
                            .trim_end_matches('\0')
                            .to_string();
                        if !decoded.is_empty() {
                            name = decoded;
                        }
                    }
                }
                b"lsct" | b"lsdk" => {
                    if block.len() >= 4 {
                        let divider_type =
                            u32::from_be_bytes([block[0], block[1], block[2], block[3]]);
                        let folder_blend = if block.len() >= 12 && &block[4..8] == b"8BIM" {
                            let bk: [u8; 4] = block[8..12].try_into().unwrap();
                            Some(map_psd_blend_key(&bk))
                        } else {
                            None
                        };
                        section_divider = Some((divider_type, folder_blend));
                    }
                }
                b"lspf" => {
                    if block.len() >= 4 {
                        let prot = u32::from_be_bytes([block[0], block[1], block[2], block[3]]);
                        if (prot & 0x01) != 0 {
                            extra_transparency_locked = true;
                        }
                        if (prot & 0x02) != 0 || (prot & 0x04) != 0 {
                            position_or_composite_locked = true;
                        }
                    }
                }
                b"brit" => {
                    if adjustment_data.is_none() {
                        adjustment_data = parse_psd_brit(block);
                    }
                }
                b"CgEd" => {
                    if let Some(parsed) = parse_psd_cged(block) {
                        adjustment_data = Some(parsed);
                    }
                }
                b"levl" => {
                    if let Some(parsed) = parse_psd_levl(block) {
                        adjustment_data = Some(parsed);
                    }
                }
                b"curv" => {
                    if let Some(parsed) = parse_psd_curv(block) {
                        adjustment_data = Some(parsed);
                    }
                }
                b"hue2" => {
                    if let Some(parsed) = parse_psd_hue2(block) {
                        adjustment_data = Some(parsed);
                    }
                }
                b"blnc" => {
                    if let Some(parsed) = parse_psd_blnc(block) {
                        adjustment_data = Some(parsed);
                    }
                }
                b"nvrt" => {
                    adjustment_data = Some(serde_json::json!({ "type": "invert" }));
                }
                b"post" => {
                    if let Some(parsed) = parse_psd_post(block) {
                        adjustment_data = Some(parsed);
                    }
                }
                b"thrs" => {
                    if let Some(parsed) = parse_psd_thrs(block) {
                        adjustment_data = Some(parsed);
                    }
                }
                b"grdm" => {
                    if let Some(parsed) = parse_psd_grdm(block) {
                        adjustment_data = Some(parsed);
                    }
                }
                b"lfx2" | b"lmfx" => {
                    if let Some(parsed) = parse_psd_effects_block(block) {
                        styles = Some(parsed);
                    }
                }
                _ => {}
            }
        }

        records.push(PsdLayerRecord {
            top,
            left,
            bottom,
            right,
            channels,
            channel_slices: Vec::with_capacity(num_channels),
            blend_mode,
            opacity,
            clipping,
            hidden,
            transparency_protected: transparency_protected || extra_transparency_locked,
            position_or_composite_locked,
            name,
            section_divider,
            mask,
            adjustment_data,
            styles,
        });
    }

    // Read channel image data slices for each layer sequentially (zero-copy)
    for rec in &mut records {
        for ch in &rec.channels {
            let slice = cur.read_bytes(ch.data_len)?;
            rec.channel_slices.push((ch.id, slice));
        }
    }

    Ok(records)
}

/// Decodes the flattened merged Image Data section (used when a PSD has 0 layers).
fn decode_merged_composite(
    image_data: &[u8],
    width: usize,
    height: usize,
    channels_count: usize,
    depth: u16,
    color_mode: u16,
    is_psb: bool,
) -> Result<Vec<u8>, String> {
    if image_data.len() < 2 {
        return Err("Empty PSD Image Data section".to_string());
    }
    if channels_count == 0 || channels_count > 64 {
        return Err(format!("Unsupported PSD channel count: {}", channels_count));
    }
    let compression = u16::from_be_bytes([image_data[0], image_data[1]]);
    let payload = &image_data[2..];
    let bytes_per_sample = match depth {
        8 => 1usize,
        16 => 2usize,
        32 => 4usize,
        1 => 1usize,
        _ => return Err(format!("Unsupported PSD bit depth: {}", depth)),
    };
    let row_bytes = if depth == 1 {
        width.div_ceil(8)
    } else {
        width
            .checked_mul(bytes_per_sample)
            .ok_or_else(|| "PSD composite row stride overflow".to_string())?
    };
    let plane_bytes = row_bytes
        .checked_mul(height)
        .ok_or_else(|| "PSD composite size overflow".to_string())?;
    if plane_bytes > MAX_CHANNEL_BYTES {
        return Err("PSD composite plane exceeds 256 MB safety ceiling".to_string());
    }
    let max_channels = channels_count.min(5);
    let mut raw_planes: Vec<Vec<u8>> = vec![vec![0u8; plane_bytes]; max_channels];

    match compression {
        0 => {
            let mut off = 0usize;
            for plane in &mut raw_planes {
                let take = plane_bytes.min(payload.len().saturating_sub(off));
                plane[..take].copy_from_slice(&payload[off..off + take]);
                off = off.saturating_add(plane_bytes);
            }
        }
        1 => {
            let count_size = if is_psb { 4usize } else { 2usize };
            let total_rows = channels_count
                .checked_mul(height)
                .ok_or_else(|| "PSD composite RLE row count overflow".to_string())?;
            let counts_bytes = total_rows
                .checked_mul(count_size)
                .ok_or_else(|| "PSD composite RLE header overflow".to_string())?;
            if payload.len() < counts_bytes {
                return Err("Truncated PSD composite RLE header".to_string());
            }
            let mut data_pos = counts_bytes;
            for c in 0..channels_count {
                for y in 0..height {
                    let row_idx = c * height + y;
                    let c_off = row_idx * count_size;
                    let rle_len = if is_psb {
                        u32::from_be_bytes(payload[c_off..c_off + 4].try_into().unwrap()) as usize
                    } else {
                        u16::from_be_bytes([payload[c_off], payload[c_off + 1]]) as usize
                    };
                    if data_pos.checked_add(rle_len).map_or(true, |end| end > payload.len()) {
                        break;
                    }
                    if c < max_channels {
                        decode_packbits_row(
                            &payload[data_pos..data_pos + rle_len],
                            &mut raw_planes[c][y * row_bytes..(y + 1) * row_bytes],
                        )?;
                    }
                    data_pos += rle_len;
                }
            }
        }
        2 | 3 => {
            let total_raw = plane_bytes
                .checked_mul(max_channels)
                .ok_or_else(|| "PSD composite ZIP size overflow".to_string())?;
            let mut dec = ZlibDecoder::new(payload);
            let mut all = Vec::with_capacity(total_raw.min(MAX_CHANNEL_BYTES));
            let mut limited = (&mut dec).take((total_raw as u64) + 1);
            let _ = limited.read_to_end(&mut all);
            for (c, plane) in raw_planes.iter_mut().enumerate() {
                let start = c * plane_bytes;
                if start < all.len() {
                    let take = plane_bytes.min(all.len() - start);
                    plane[..take].copy_from_slice(&all[start..start + take]);
                    if compression == 3 {
                        unpredict_channel(plane, width, height, depth);
                    }
                }
            }
        }
        other => return Err(format!("Unsupported PSD composite compression: {}", other)),
    }

    let pixels = width * height;
    let convert_plane = |raw: &[u8]| -> Vec<u8> {
        match depth {
            8 => raw.to_vec(),
            16 => raw.chunks_exact(2).map(|c| c[0]).collect(),
            32 => raw
                .chunks_exact(4)
                .map(|c| {
                    let f = f32::from_be_bytes([c[0], c[1], c[2], c[3]]);
                    (f.clamp(0.0, 1.0) * 255.0).round() as u8
                })
                .collect(),
            1 => {
                let mut out = vec![0u8; pixels];
                for y in 0..height {
                    let row = &raw[y * row_bytes..(y + 1) * row_bytes];
                    for x in 0..width {
                        let bit = (row[x >> 3] >> (7 - (x & 7))) & 1;
                        out[y * width + x] = if bit != 0 { 0 } else { 255 };
                    }
                }
                out
            }
            _ => vec![0u8; pixels],
        }
    };

    let mut tagged: Vec<(i16, Vec<u8>)> = Vec::with_capacity(max_channels);
    for (idx, plane) in raw_planes.into_iter().enumerate() {
        let ch_id = match color_mode {
            0 | 1 => {
                if idx == 0 {
                    0
                } else {
                    -1
                }
            }
            4 => {
                if idx < 4 {
                    idx as i16
                } else {
                    -1
                }
            }
            _ => {
                if idx < 3 {
                    idx as i16
                } else {
                    -1
                }
            }
        };
        tagged.push((ch_id, convert_plane(&plane)));
    }

    Ok(assemble_rgba_from_channels(
        color_mode, width, height, &tagged,
    ))
}

/// Parses a Photoshop `.psd` or `.psb` file buffer natively in Rust with Rayon parallelism,
/// returning raw assembled layers ready for direct zero-copy hydration into `ink-engine`.
pub fn parse_psd_assembled(bytes: &[u8]) -> Result<crate::doc_wire::ParsedDocumentAssembled, String> {
    let mut cur = Cursor::new(bytes);

    // 1. File Header (26 bytes)
    let sig = cur.read_bytes(4)?;
    if sig != b"8BPS" {
        return Err("Invalid PSD/PSB signature (expected 8BPS)".to_string());
    }
    let version = cur.read_u16()?;
    let is_psb = match version {
        1 => false,
        2 => true,
        _ => return Err(format!("Unsupported PSD version: {}", version)),
    };
    cur.skip(6)?; // reserved
    let channels_count = cur.read_u16()? as usize;
    let height = cur.read_u32()?;
    let width = cur.read_u32()?;
    let depth = cur.read_u16()?;
    let color_mode = cur.read_u16()?;

    if width == 0 || height == 0 || width > MAX_CANVAS_DIM || height > MAX_CANVAS_DIM {
        return Err(format!(
            "PSD dimensions {}x{} out of valid bounds (1..={})",
            width, height, MAX_CANVAS_DIM
        ));
    }

    // 2. Color Mode Data (skip)
    let color_mode_len = cur.read_u32()? as usize;
    cur.skip(color_mode_len)?;

    // 3. Image Resources (extract DPI)
    let resources_len = cur.read_u32()? as usize;
    let resources_bytes = cur.read_bytes(resources_len)?;
    let dpi = parse_dpi_from_resources(resources_bytes);

    // 4. Layer and Mask Information
    let layer_mask_len = cur.read_len(is_psb)?;
    let layer_mask_bytes = cur.read_bytes(layer_mask_len)?;
    let records = parse_layer_records(layer_mask_bytes, is_psb)?;

    // 5. Image Data (composite fallback)
    let image_data_bytes = &bytes[cur.pos..];

    let ink_color_mode = if color_mode == 0 || color_mode == 1 {
        "grayscale"
    } else {
        "color"
    };

    // Build top-to-bottom Aniframe layer hierarchy from PSD bottom-to-top records.
    // In PSD, records are bottom-to-top:
    //   - Section divider type 3 ("</Layer group>") marks the BOTTOM of a folder
    //   - Children appear after it
    //   - Section divider type 1 (open folder) or 2 (closed folder) marks the TOP of the folder
    // Iterating in REVERSE (top-to-bottom):
    //   - type 1 or 2 opens a folder (push folder ID onto stack)
    //   - type 3 closes the current folder (pop stack)
    //   - normal record emits a raster layer with parent = stack.last()
    struct LayerPlan<'a> {
        id: String,
        parent_id: Option<String>,
        is_folder: bool,
        collapsed: bool,
        blend_mode: &'static str,
        rec: &'a PsdLayerRecord<'a>,
    }

    let mut plans: Vec<LayerPlan<'_>> = Vec::with_capacity(records.len());
    let mut folder_stack: Vec<String> = Vec::new();
    let mut seq = 0usize;

    for rec in records.iter().rev() {
        match rec.section_divider {
            Some((1, folder_blend)) | Some((2, folder_blend)) => {
                seq += 1;
                let id = format!("psd-folder-{}", seq);
                let parent_id = folder_stack.last().cloned();
                let collapsed = matches!(rec.section_divider, Some((2, _)));
                let blend = folder_blend.unwrap_or(rec.blend_mode);
                plans.push(LayerPlan {
                    id: id.clone(),
                    parent_id,
                    is_folder: true,
                    collapsed,
                    blend_mode: blend,
                    rec,
                });
                folder_stack.push(id);
            }
            Some((3, _)) => {
                folder_stack.pop();
            }
            _ => {
                seq += 1;
                let id = format!("psd-layer-{}", seq);
                let parent_id = folder_stack.last().cloned();
                plans.push(LayerPlan {
                    id,
                    parent_id,
                    is_folder: false,
                    collapsed: false,
                    blend_mode: rec.blend_mode,
                    rec,
                });
            }
        }
    }

    // Parallel decode of all layers & masks via Rayon
    let doc_w_i32 = width as i32;
    let doc_h_i32 = height as i32;

    let mut assembled: Vec<AssembledLayer> = plans
        .into_par_iter()
        .map(|plan| -> Result<AssembledLayer, String> {
            let rec = plan.rec;

            // Decode optional layer mask (channel ID -2)
            let mask = if let Some(m) = &rec.mask {
                let (mw, mh) = safe_rect_dims(m.left, m.top, m.right, m.bottom)?;
                let doc_pixels = (width as usize)
                    .checked_mul(height as usize)
                    .filter(|&p| p <= MAX_CHANNEL_BYTES)
                    .ok_or_else(|| "PSD mask dimensions exceed safety ceiling".to_string())?;
                let mut gray = vec![m.default_color; doc_pixels];

                if mw > 0 && mh > 0 {
                    if let Some((_, slice)) = rec.channel_slices.iter().find(|(cid, _)| *cid == -2)
                    {
                        let decoded_mask = decode_channel_to_u8(slice, mw, mh, depth, is_psb)?;
                        let sx0 = (-i64::from(m.left)).max(0) as usize;
                        let sy0 = (-i64::from(m.top)).max(0) as usize;
                        let sx1 = (i64::from(doc_w_i32) - i64::from(m.left))
                            .min(mw as i64)
                            .max(0) as usize;
                        let sy1 = (i64::from(doc_h_i32) - i64::from(m.top))
                            .min(mh as i64)
                            .max(0) as usize;
                        if sx0 < sx1 && sy0 < sy1 {
                            let copy_w = sx1 - sx0;
                            for sy in sy0..sy1 {
                                let dy = (i64::from(m.top) + sy as i64) as usize;
                                let dx = (i64::from(m.left) + sx0 as i64) as usize;
                                let src_off = sy * mw + sx0;
                                let dst_off = dy * (width as usize) + dx;
                                gray[dst_off..dst_off + copy_w]
                                    .copy_from_slice(&decoded_mask[src_off..src_off + copy_w]);
                            }
                        }
                    }
                }

                Some(RawMask {
                    enabled: !m.disabled,
                    linked: !m.position_relative,
                    default_color: m.default_color,
                    left: 0,
                    top: 0,
                    width,
                    height,
                    gray,
                })
            } else {
                None
            };

            let name = if rec.name.is_empty() {
                if plan.is_folder {
                    "Folder".to_string()
                } else {
                    "Layer".to_string()
                }
            } else {
                rec.name.clone()
            };

            if plan.is_folder {
                return Ok(AssembledLayer {
                    id: plan.id,
                    name,
                    layer_type: "folder".to_string(),
                    visible: !rec.hidden,
                    opacity: (rec.opacity as f32) / 255.0,
                    blend_mode: plan.blend_mode.to_string(),
                    locked: rec.position_or_composite_locked,
                    alpha_locked: rec.transparency_protected,
                    clipped: rec.clipping,
                    collapsed: plan.collapsed,
                    parent_id: plan.parent_id,
                    solid_fill_hex: None,
                    expression_color: None,
                    mono_express_black: None,
                    mono_express_white: None,
                    layer_color_enabled: None,
                    layer_color: None,
                    layer_sub_color: None,
                    adjustment_data: None,
                    styles: rec.styles.clone(),
                    tiles: Vec::new(),
                    mask,
                });
            }

            if let Some(adj) = &rec.adjustment_data {
                return Ok(AssembledLayer {
                    id: plan.id,
                    name,
                    layer_type: "adjustment".to_string(),
                    visible: !rec.hidden,
                    opacity: (rec.opacity as f32) / 255.0,
                    blend_mode: plan.blend_mode.to_string(),
                    locked: rec.position_or_composite_locked,
                    alpha_locked: rec.transparency_protected,
                    clipped: rec.clipping,
                    collapsed: false,
                    parent_id: plan.parent_id,
                    solid_fill_hex: None,
                    expression_color: None,
                    mono_express_black: None,
                    mono_express_white: None,
                    layer_color_enabled: None,
                    layer_color: None,
                    layer_sub_color: None,
                    adjustment_data: Some(adj.clone()),
                    styles: rec.styles.clone(),
                    tiles: Vec::new(),
                    mask,
                });
            }

            let (lw, lh) = safe_rect_dims(rec.left, rec.top, rec.right, rec.bottom)?;

            let tiles = if lw > 0 && lh > 0 {
                let mut decoded_channels = Vec::with_capacity(rec.channel_slices.len());
                for &(cid, slice) in &rec.channel_slices {
                    if cid == -2 || cid == -3 {
                        continue; // mask channel handled above
                    }
                    let ch_u8 = decode_channel_to_u8(slice, lw, lh, depth, is_psb)?;
                    decoded_channels.push((cid, ch_u8));
                }
                let rgba = assemble_rgba_from_channels(color_mode, lw, lh, &decoded_channels);
                slice_rgba_rect_to_tiles(&rgba, lw, lh, rec.left, rec.top, doc_w_i32, doc_h_i32)
            } else {
                Vec::new()
            };

            Ok(AssembledLayer {
                id: plan.id,
                name,
                layer_type: "raster".to_string(),
                visible: !rec.hidden,
                opacity: (rec.opacity as f32) / 255.0,
                blend_mode: plan.blend_mode.to_string(),
                locked: rec.position_or_composite_locked,
                alpha_locked: rec.transparency_protected,
                clipped: rec.clipping,
                collapsed: false,
                parent_id: plan.parent_id,
                solid_fill_hex: None,
                expression_color: None,
                mono_express_black: None,
                mono_express_white: None,
                layer_color_enabled: None,
                layer_color: None,
                layer_sub_color: None,
                adjustment_data: None,
                styles: rec.styles.clone(),
                tiles,
                mask,
            })
        })
        .collect::<Result<Vec<_>, String>>()?;

    // Flattened single-layer fallback when PSD has no layer records
    if assembled.is_empty() && !image_data_bytes.is_empty() {
        if let Ok(rgba) = decode_merged_composite(
            image_data_bytes,
            width as usize,
            height as usize,
            channels_count,
            depth,
            color_mode,
            is_psb,
        ) {
            let tiles = slice_rgba_rect_to_tiles(
                &rgba,
                width as usize,
                height as usize,
                0,
                0,
                doc_w_i32,
                doc_h_i32,
            );
            assembled.push(AssembledLayer {
                id: "psd-layer-base-1".to_string(),
                name: "Background".to_string(),
                layer_type: "raster".to_string(),
                visible: true,
                opacity: 1.0,
                blend_mode: "normal".to_string(),
                locked: false,
                alpha_locked: false,
                clipped: false,
                collapsed: false,
                parent_id: None,
                solid_fill_hex: None,
                expression_color: None,
                mono_express_black: None,
                mono_express_white: None,
                layer_color_enabled: None,
                layer_color: None,
                layer_sub_color: None,
                adjustment_data: None,
                styles: None,
                tiles,
                mask: None,
            });
        }
    }

    Ok(crate::doc_wire::ParsedDocumentAssembled {
        width,
        height,
        dpi,
        color_mode: ink_color_mode.to_string(),
        preview: None,
        layers: assembled,
    })
}

/// Parses a Photoshop `.psd` or `.psb` file buffer natively in Rust with Rayon parallelism,
/// returning the compact `INKD` binary wire frame with LZ4-compressed sparse 256x256 tiles.
#[cfg(test)]
pub fn parse_psd_to_binary(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let parsed = parse_psd_assembled(bytes)?;
    crate::doc_wire::pack_parsed_document(
        parsed.width,
        parsed.height,
        parsed.dpi,
        &parsed.color_mode,
        parsed.preview,
        parsed.layers,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::doc_wire::BYTES_32BIT;

    #[test]
    fn test_parse_minimal_psd_with_layer_and_folder() {
        // Construct a minimal valid PSD v1 (4x4, RGB, 8-bit) with 1 folder containing 1 red 2x2 layer at (1, 1)
        let mut psd = Vec::new();
        // Header
        psd.extend_from_slice(b"8BPS");
        psd.extend_from_slice(&1u16.to_be_bytes()); // v1
        psd.extend_from_slice(&[0u8; 6]);
        psd.extend_from_slice(&4u16.to_be_bytes()); // 4 channels
        psd.extend_from_slice(&4u32.to_be_bytes()); // height
        psd.extend_from_slice(&4u32.to_be_bytes()); // width
        psd.extend_from_slice(&8u16.to_be_bytes()); // depth
        psd.extend_from_slice(&3u16.to_be_bytes()); // RGB

        // Color Mode Data (empty)
        psd.extend_from_slice(&0u32.to_be_bytes());

        // Image Resources (DPI = 600 -> 600 << 16)
        let mut res = Vec::new();
        res.extend_from_slice(b"8BIM");
        res.extend_from_slice(&0x03EDu16.to_be_bytes());
        res.extend_from_slice(&[0u8, 0u8]); // empty pascal name + pad
        res.extend_from_slice(&16u32.to_be_bytes());
        res.extend_from_slice(&(600u32 << 16).to_be_bytes());
        res.extend_from_slice(&[0u8; 12]);
        psd.extend_from_slice(&(res.len() as u32).to_be_bytes());
        psd.extend_from_slice(&res);

        // Layer Info: 3 records (bottom-to-top):
        // 0: folder end divider (type 3)
        // 1: raster layer "RedDot" at (1,1)-(3,3), raw RGBA (255, 0, 0, 255)
        // 2: folder open divider (type 1) "Group"
        let mut linfo = Vec::new();
        linfo.extend_from_slice(&3i16.to_be_bytes());

        let write_divider = |out: &mut Vec<u8>, name: &str, div_type: u32| {
            out.extend_from_slice(&[0u8; 16]); // empty rect
            out.extend_from_slice(&0u16.to_be_bytes()); // 0 channels
            out.extend_from_slice(b"8BIMpass");
            out.push(255); // opacity
            out.push(0); // clipping
            out.push(0); // flags
            out.push(0); // filler
            let mut extra = Vec::new();
            extra.extend_from_slice(&0u32.to_be_bytes()); // mask
            extra.extend_from_slice(&0u32.to_be_bytes()); // blend ranges
            extra.push(name.len() as u8);
            extra.extend_from_slice(name.as_bytes());
            let pad = (4 - ((1 + name.len()) % 4)) % 4;
            extra.resize(extra.len() + pad, 0);
            extra.extend_from_slice(b"8BIMlsct");
            extra.extend_from_slice(&4u32.to_be_bytes());
            extra.extend_from_slice(&div_type.to_be_bytes());
            out.extend_from_slice(&(extra.len() as u32).to_be_bytes());
            out.extend_from_slice(&extra);
        };

        // 0: folder end
        write_divider(&mut linfo, "</Layer group>", 3);

        // 1: raster layer 2x2 at (1,1)-(3,3)
        linfo.extend_from_slice(&1i32.to_be_bytes()); // top
        linfo.extend_from_slice(&1i32.to_be_bytes()); // left
        linfo.extend_from_slice(&3i32.to_be_bytes()); // bottom
        linfo.extend_from_slice(&3i32.to_be_bytes()); // right
        linfo.extend_from_slice(&4u16.to_be_bytes()); // 4 channels
        for cid in [-1i16, 0, 1, 2] {
            linfo.extend_from_slice(&cid.to_be_bytes());
            linfo.extend_from_slice(&6u32.to_be_bytes()); // 2-byte comp + 4 bytes raw
        }
        linfo.extend_from_slice(b"8BIMmul ");
        linfo.push(128); // opacity ~0.5
        linfo.push(1); // clipping
        linfo.push(0); // flags
        linfo.push(0);
        let mut extra = Vec::new();
        extra.extend_from_slice(&0u32.to_be_bytes());
        extra.extend_from_slice(&0u32.to_be_bytes());
        extra.push(6);
        extra.extend_from_slice(b"RedDot");
        extra.push(0); // pad to 8
        linfo.extend_from_slice(&(extra.len() as u32).to_be_bytes());
        linfo.extend_from_slice(&extra);

        // 2: folder open
        write_divider(&mut linfo, "Group", 1);

        // Channel data for layer 1 (A=255, R=250, G=10, B=20)
        for val in [255u8, 250, 10, 20] {
            linfo.extend_from_slice(&0u16.to_be_bytes()); // raw
            linfo.extend_from_slice(&[val; 4]);
        }

        let mut lm_sec = Vec::new();
        lm_sec.extend_from_slice(&(linfo.len() as u32).to_be_bytes());
        lm_sec.extend_from_slice(&linfo);
        psd.extend_from_slice(&(lm_sec.len() as u32).to_be_bytes());
        psd.extend_from_slice(&lm_sec);

        // Empty merged image data
        psd.extend_from_slice(&0u16.to_be_bytes());

        let wire = parse_psd_to_binary(&psd).expect("parse_psd_to_binary failed");
        assert_eq!(&wire[0..4], b"INKD");
        let meta_len = u32::from_le_bytes(wire[8..12].try_into().unwrap()) as usize;
        let meta: serde_json::Value = serde_json::from_slice(&wire[12..12 + meta_len]).unwrap();
        assert_eq!(meta["width"], 4);
        assert_eq!(meta["height"], 4);
        assert_eq!(meta["dpi"], 600);
        let layers = meta["layers"].as_array().unwrap();
        assert_eq!(layers.len(), 2);
        assert_eq!(layers[0]["type"], "folder");
        assert_eq!(layers[0]["name"], "Group");
        assert_eq!(layers[1]["type"], "raster");
        assert_eq!(layers[1]["name"], "RedDot");
        assert_eq!(layers[1]["parentId"], layers[0]["id"]);
        assert_eq!(layers[1]["blendMode"], "multiply");
        assert_eq!(layers[1]["clipped"], true);

        let t0 = &layers[1]["tiles"][0];
        let b_start = 12 + meta_len + t0["offset"].as_u64().unwrap() as usize;
        let b_len = t0["len"].as_u64().unwrap() as usize;
        let decoded = lz4_flex::block::decompress(&wire[b_start..b_start + b_len], BYTES_32BIT).unwrap();
        let px_off = (1 * 256 + 1) * 4;
        assert_eq!(&decoded[px_off..px_off + 4], &[250, 10, 20, 255]);
    }

    #[test]
    fn test_parse_1bit_bitmap_manga_psd_decodes_grayscale_not_red() {
        // Minimal 8x2 1-bit Bitmap PSD (color_mode = 0, depth = 1, 1 channel, raw merged image data)
        // PSD 1-bit bitmap convention: bit 1 = black ink, bit 0 = white paper
        let mut psd = Vec::new();
        psd.extend_from_slice(b"8BPS");
        psd.extend_from_slice(&1u16.to_be_bytes()); // v1
        psd.extend_from_slice(&[0u8; 6]);
        psd.extend_from_slice(&1u16.to_be_bytes()); // 1 channel
        psd.extend_from_slice(&2u32.to_be_bytes()); // height = 2
        psd.extend_from_slice(&8u32.to_be_bytes()); // width = 8
        psd.extend_from_slice(&1u16.to_be_bytes()); // depth = 1-bit
        psd.extend_from_slice(&0u16.to_be_bytes()); // color_mode = 0 (Bitmap)
        psd.extend_from_slice(&0u32.to_be_bytes()); // Color Mode Data
        psd.extend_from_slice(&0u32.to_be_bytes()); // Image Resources
        psd.extend_from_slice(&0u32.to_be_bytes()); // Layer and Mask Info (empty -> merged fallback)
        // Image Data: raw compression (0), 2 rows of 1 byte each:
        // Row 0: 0b1000_0000 -> pixel (0,0) black, pixel (1,0) white
        // Row 1: 0b0100_0000 -> pixel (0,1) white, pixel (1,1) black
        psd.extend_from_slice(&0u16.to_be_bytes());
        psd.push(0b1000_0000);
        psd.push(0b0100_0000);

        let wire = parse_psd_to_binary(&psd).expect("parse_psd_to_binary failed on 1-bit bitmap");
        let meta_len = u32::from_le_bytes(wire[8..12].try_into().unwrap()) as usize;
        let meta: serde_json::Value = serde_json::from_slice(&wire[12..12 + meta_len]).unwrap();
        assert_eq!(meta["width"], 8);
        assert_eq!(meta["height"], 2);
        assert_eq!(meta["colorMode"], "grayscale");

        let layers = meta["layers"].as_array().unwrap();
        assert_eq!(layers.len(), 1);
        let t0 = &layers[0]["tiles"][0];
        let b_start = 12 + meta_len + t0["offset"].as_u64().unwrap() as usize;
        let b_len = t0["len"].as_u64().unwrap() as usize;
        let decoded = lz4_flex::block::decompress(&wire[b_start..b_start + b_len], BYTES_32BIT).unwrap();

        // (0,0) = opaque black (0, 0, 0, 255)
        assert_eq!(&decoded[0..4], &[0, 0, 0, 255]);
        // (1,0) = opaque white (255, 255, 255, 255) — NOT red!
        assert_eq!(&decoded[4..8], &[255, 255, 255, 255]);
        // (0,1) = opaque white
        let p01 = (1 * 256) * 4;
        assert_eq!(&decoded[p01..p01 + 4], &[255, 255, 255, 255]);
        // (1,1) = opaque black
        let p11 = (1 * 256 + 1) * 4;
        assert_eq!(&decoded[p11..p11 + 4], &[0, 0, 0, 255]);
    }

    fn decode_test_b64(input: &str) -> Vec<u8> {
        let mut out = Vec::with_capacity(input.len() * 3 / 4);
        let mut buf: u32 = 0;
        let mut bits: u8 = 0;
        for b in input.bytes() {
            let val = match b {
                b'A'..=b'Z' => b - b'A',
                b'a'..=b'z' => b - b'a' + 26,
                b'0'..=b'9' => b - b'0' + 52,
                b'+' => 62,
                b'/' => 63,
                b'=' | b'\n' | b'\r' | b' ' => continue,
                _ => panic!("invalid base64 byte: {}", b),
            };
            buf = (buf << 6) | (val as u32);
            bits += 6;
            if bits >= 8 {
                bits -= 8;
                out.push((buf >> bits) as u8);
            }
        }
        out
    }

    #[test]
    fn test_psd_14_entry_audit_stack_roundtrip() {
        // Real ag-psd binary export of the audit's 14-entry stack (4 adjustments, Inks outline,
        // Flats folder with mask + 5 children, Line color clipped, Shadows & Light opacity 0.55).
        const AUDIT_B64: &str = concat!(
            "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",
            "T2JqYwAAAAEAAAAAAABSR0JDAAAAAwAAAABSZCAgZG91YkAyAAAAAAAAAAAAAEdybiBkb3ViQEoAAAAA",
            "AAAAAAAAQmwgIGRvdWJAVYAAAAAAAAAAAA5udW1Nb2RpZnlpbmdGWGxvbmcAAAABAAAAAAAAAAAAAAAE",
            "AAAABAAE//8AAAASAAAAAAASAAEAAAASAAIAAAASOEJJTW5vcm3/AQgAAAAAOAAAAAAAAAAACkxpbmUg",
            "Y29sb3IAOEJJTWx1bmkAAAAYAAAACgBMAGkAbgBlACAAYwBvAGwAbwByAAAAAAAAAAAAAAAAAAAAAAAE",
            "//8AAAACAAAAAAACAAEAAAACAAIAAAACOEJJTW5vcm3/ABgAAAAArAAAAAAAAAAABkN1cnZlcwA4QklN",
            "bHVuaQAAABAAAAAGAEMAdQByAHYAZQBzOEJJTWN1cnYAAAB0AAABAAAADwADAAAAAACgAIAA/wD/AAIA",
            "AAAAAP8A/wACAAAAAAD/AP8AAgAAAAAA/wD/Q3J2IAAEAAAABAAAAAMAAAAAAKAAgAD/AP8AAQACAAAA",
            "AAD/AP8AAgACAAAAAAD/AP8AAwACAAAAAAD/AP8AAAAAAAAAAAAAAAAAAAAAAAAAAAT//wAAAAIAAAAA",
            "AAIAAQAAAAIAAgAAAAI4QklNbm9ybf8AGAAAAAKwAAAAAAAAAAAGTGV2ZWxzADhCSU1sdW5pAAAAEAAA",
            "AAYATABlAHYAZQBsAHM4QklNbGV2bAAAAngAAgAMAPAABAD6AIcAAAD/AAAA/wBkAAAA/wAAAP8AZAAA",
            "AP8AAAD/AGQAAAD/AAAA/wBkAAAA/wAAAP8AZAAAAP8AAAD/AGQAAAD/AAAA/wBkAAAA/wAAAP8AZAAA",
            "AP8AAAD/AGQAAAD/AAAA/wBkAAAA/wAAAP8AZAAAAP8AAAD/AGQAAAD/AAAA/wBkAAAA/wAAAP8AZAAA",
            "AP8AAAD/AGQAAAD/AAAA/wBkAAAA/wAAAP8AZAAAAP8AAAD/AGQAAAD/AAAA/wBkAAAA/wAAAP8AZAAA",
            "AP8AAAD/AGQAAAD/AAAA/wBkAAAA/wAAAP8AZAAAAP8AAAD/AGQAAAD/AAAA/wBkAAAA/wAAAP8AZAAA",
            "AP8AAAD/AGQAAAD/AAAA/wBkAAAA/wAAAP8AZAAAAP8AAAD/AGQAAAD/AAAA/wBkAAAA/wAAAP8AZAAA",
            "AP8AAAD/AGQAAAD/AAAA/wBkAAAA/wAAAP8AZAAAAP8AAAD/AGQAAAD/AAAA/wBkAAAA/wAAAP8AZAAA",
            "AP8AAAD/AGQAAAD/AAAA/wBkAAAA/wAAAP8AZAAAAP8AAAD/AGQAAAD/AAAA/wBkAAAA/wAAAP8AZAAA",
            "AP8AAAD/AGQAAAD/AAAA/wBkAAAA/wAAAP8AZAAAAP8AAAD/AGQAAAD/AAAA/wBkAAAA/wAAAP8AZAAA",
            "AP8AAAD/AGQAAAD/AAAA/wBkAAAA/wAAAP8AZAAAAP8AAAD/AGQAAAD/AAAA/wBkAAAA/wAAAP8AZAAA",
            "AP8AAAD/AGQAAAD/AAAA/wBkAAAA/wAAAP8AZAAAAP8AAAD/AGQAAAD/AAAA/wBkAAAA/wAAAP8AZAAA",
            "AAAAAAAAAAAAAAAAAAAABP//AAAAAgAAAAAAAgABAAAAAgACAAAAAjhCSU1ub3Jt/wAYAAAAAGQAAAAA",
            "AAAAAA1Db2xvciBCYWxhbmNlAAA4QklNbHVuaQAAACAAAAANAEMAbwBsAG8AcgAgAEIAYQBsAGEAbgBj",
            "AGUAADhCSU1ibG5jAAAAFP/2AAUADwAU//EAAAAFAAr/7AEAAAAAAAAAAAAAAAAAAAAAAAAE//8AAAAC",
            "AAAAAAACAAEAAAACAAIAAAACOEJJTW5vcm3/ABgAAAAA2AAAAAAAAAAADEdyYWRpZW50IE1hcAAAADhC",
            "SU1sdW5pAAAAHAAAAAwARwByAGEAZABpAGUAbgB0ACAATQBhAHA4QklNZ3JkbQAAAIwAAQAAAAAADQBH",
            "AHIAYQBkAGkAZQBuAHQAIABNAGEAcAAAAAIAAAAAAAAAMgAAEREiIjMzAAAAAAAAEAAAAAAyAADu7t3d",
            "zMwAAAAAAAIAAAAAAAAAMgD/AAAQAAAAADIA/wACEAAAIAAAAAAAAAAAAAAAABAAAAMAAAAAAAAAAAAA",
            "AAAAAAAAAAAAAAABAAIAAgACAAL9//3//f/9/wABAAIAAgACAAL9//3//f/9/wABAAIAAgACAAL9//3/",
            "/f/9/wABAAIAAgACAAL9//3//f/9/wABAAIAAgACAAL9//3//f/9/wABAAIAAgACAAL9//3//f/9/wAB",
            "AAIAAgACAAL9//3//f/9/wABAAIAAgACAAL9//3//f/9/wAAAAAAAAAAAAEAAgACAAIAAv3//f/9//3/",
            "AAEAAgACAAIAAv3//f/9//3/AAEAAgACAAIAAv3//f/9//3/AAEAAgACAAIAAv3//f/9//3/AAEAAgAC",
            "AAIAAv3//f/9//3/AAEAAgACAAIAAv3//f/9//3/AAEAAgACAAIAAv3//f/9//3/AAEAAgACAAIAAv3/",
            "/f/9//3/AAEAAgACAAIAAv3//f/9//3/AAEAAgACAAIAAv3//f/9//3/AAEAAgACAAIAAv3//f/9//3/",
            "AAEAAgACAAIAAv3//f/9//3/AAEAAgACAAIAAv3//f/9//3/AAEAAgACAAIAAv3//f/9//3/AAEAAgAC",
            "AAIAAv3//f/9//3/AAEAAgACAAIAAv3//f/9//3/AAEAAgACAAIAAv3//f/9//3/AAEAAgACAAIAAv3/",
            "/f/9//3/AAEAAgACAAIAAv3//f/9//3/AAEAAgACAAIAAv3//f/9//3/AAAAAAAAAAAAAQACAAIAAgAC",
            "/f/9//3//f8AAQACAAIAAgAC/f/9//3//f8AAQACAAIAAgAC/f/9//3//f8AAQACAAIAAgAC/f/9//3/",
            "/f8AAQACAAIAAgAC/f/9//3//f8AAQACAAIAAgAC/f/9//3//f8AAQACAAIAAgAC/f/9//3//f8AAQAC",
            "AAIAAgAC/f/9//3//f8AAQACAAIAAgAC/f/9//3//f8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            "AAAAAAAAAAAAAQACAAIAAgACAAIAAgACAAIAAgACAAIAAv0A/QD9AP0A/QD9AP0A/QD9AP0A/QD9AA==",
        );
        let bytes = decode_test_b64(AUDIT_B64);
        let parsed = parse_psd_assembled(&bytes).expect("parse_psd_assembled failed");
        assert_eq!(parsed.layers.len(), 14);

        let names: Vec<&str> = parsed.layers.iter().map(|l| l.name.as_str()).collect();
        assert_eq!(
            names,
            vec![
                "Gradient Map",
                "Color Balance",
                "Levels",
                "Curves",
                "Line color",
                "Inks",
                "Flats",
                "Rim",
                "Light",
                "Highlight",
                "Shadows",
                "Base",
                "Rough",
                "Background",
            ]
        );

        let by_name = |n: &str| parsed.layers.iter().find(|l| l.name == n).unwrap();

        // 4 live adjustment layers with equal settings
        let gm = by_name("Gradient Map");
        assert_eq!(gm.layer_type, "adjustment");
        let gm_data = gm.adjustment_data.as_ref().unwrap();
        assert_eq!(gm_data["type"], "gradient-map");
        assert_eq!(gm_data["stops"][0]["color"], "#112233");
        assert_eq!(gm_data["stops"][1]["color"], "#eeddcc");
        assert!(ink_engine::compositor::lut::parse_adjustment_data(gm_data).is_some());

        let cb = by_name("Color Balance");
        assert_eq!(cb.layer_type, "adjustment");
        let cb_data = cb.adjustment_data.as_ref().unwrap();
        assert_eq!(cb_data["type"], "color-balance");
        assert_eq!(cb_data["shadows"], serde_json::json!([-10, 5, 15]));
        assert_eq!(cb_data["midtones"], serde_json::json!([20, -15, 0]));
        assert_eq!(cb_data["highlights"], serde_json::json!([5, 10, -20]));
        assert_eq!(cb_data["preserveLuminosity"], true);
        assert!(ink_engine::compositor::lut::parse_adjustment_data(cb_data).is_some());

        let lv = by_name("Levels");
        assert_eq!(lv.layer_type, "adjustment");
        let lv_data = lv.adjustment_data.as_ref().unwrap();
        assert_eq!(lv_data["type"], "levels");
        assert_eq!(lv_data["blackPoint"], 12);
        assert_eq!(lv_data["whitePoint"], 240);
        assert_eq!(lv_data["outputMin"], 4);
        assert_eq!(lv_data["outputMax"], 250);
        assert!((lv_data["gamma"].as_f64().unwrap() - 1.35).abs() < 0.01);
        assert!(ink_engine::compositor::lut::parse_adjustment_data(lv_data).is_some());

        let cv = by_name("Curves");
        assert_eq!(cv.layer_type, "adjustment");
        let cv_data = cv.adjustment_data.as_ref().unwrap();
        assert_eq!(cv_data["type"], "curves");
        assert_eq!(cv_data["curves"]["rgb"], serde_json::json!([[0, 0], [128, 160], [255, 255]]));
        assert!(ink_engine::compositor::lut::parse_adjustment_data(cv_data).is_some());

        // Outline on Inks, clipping on Line color, folder mask on Flats, opacity 0.55 within 1/255
        let inks = by_name("Inks");
        let stroke = &inks.styles.as_ref().unwrap()["stroke"];
        assert_eq!(stroke["enabled"], true);
        assert_eq!(stroke["size"], 3.0);
        assert_eq!(stroke["color"], "#123456");
        assert_eq!(stroke["position"], "outside");

        assert!(by_name("Line color").clipped);

        let flats = by_name("Flats");
        assert_eq!(flats.layer_type, "folder");
        assert_eq!(flats.blend_mode, "pass-through");
        assert!(flats.mask.is_some());
        for child_name in ["Rim", "Light", "Highlight", "Shadows", "Base"] {
            assert_eq!(by_name(child_name).parent_id.as_deref(), Some(flats.id.as_str()));
        }

        assert!((by_name("Shadows").opacity - 0.55).abs() <= 1.0 / 255.0);
        assert!(by_name("Shadows").alpha_locked);
        assert!((by_name("Light").opacity - 0.55).abs() <= 1.0 / 255.0);

        // Also hydrate into a live Document and verify layer types & adjustment_data survive
        let (doc, _) = crate::native_docs::hydrate_assembled_document(parsed, "audit-rt", "Audit.psd", 20);
        assert_eq!(doc.layers.len(), 14);
        assert_eq!(doc.layers[0].meta.layer_type, ink_engine::document::LayerType::Adjustment);
        assert!(doc.layers[5].meta.styles.is_some());
    }

    #[test]
    fn test_psd_5_new_adjustments_and_shadow_glow_roundtrip() {
        const EXTRAS_B64: &str = concat!(
            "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",
        );
        let bytes = decode_test_b64(EXTRAS_B64);
        let parsed = parse_psd_assembled(&bytes).expect("parse_psd_assembled extras failed");
        assert_eq!(parsed.layers.len(), 6);
        let by_name = |n: &str| parsed.layers.iter().find(|l| l.name == n).unwrap();

        let bc = by_name("BC").adjustment_data.as_ref().unwrap();
        assert_eq!(bc["type"], "brightness-contrast");
        assert_eq!(bc["brightness"], 25);
        assert_eq!(bc["contrast"], -15);

        let hs = by_name("HS").adjustment_data.as_ref().unwrap();
        assert_eq!(hs["type"], "hue-saturation");
        assert_eq!(hs["hue"], 30);
        assert_eq!(hs["saturation"], -20);
        assert_eq!(hs["lightness"], 10);

        let po = by_name("PO").adjustment_data.as_ref().unwrap();
        assert_eq!(po["type"], "posterize");
        assert_eq!(po["levels"], 6);

        let inv = by_name("INV").adjustment_data.as_ref().unwrap();
        assert_eq!(inv["type"], "invert");

        let thr = by_name("THR").adjustment_data.as_ref().unwrap();
        assert_eq!(thr["type"], "threshold");
        assert_eq!(thr["threshold"], 140);

        for name in ["BC", "HS", "PO", "INV", "THR"] {
            let l = by_name(name);
            assert_eq!(l.layer_type, "adjustment");
            assert!(
                ink_engine::compositor::lut::parse_adjustment_data(l.adjustment_data.as_ref().unwrap())
                    .is_some(),
                "engine must parse imported {}",
                name
            );
        }

        let styled = by_name("Styled").styles.as_ref().unwrap();
        assert_eq!(styled["dropShadow"]["enabled"], true);
        assert_eq!(styled["dropShadow"]["color"], "#001122");
        assert_eq!(styled["dropShadow"]["angle"], 60.0, "light at 120 degrees throws the shadow down right");
        assert_eq!(styled["dropShadow"]["distance"], 6.0);
        assert_eq!(styled["dropShadow"]["blur"], 8.0);
        assert_eq!(styled["dropShadow"]["spread"], 2.0);
        assert_eq!(styled["outerGlow"]["enabled"], true);
        assert_eq!(styled["outerGlow"]["color"], "#ffee00");
        assert_eq!(styled["outerGlow"]["blur"], 12.0);
        assert_eq!(styled["outerGlow"]["spread"], 3.0);
    }

    #[test]
    fn levels_of_several_channels_come_in_as_curves_with_the_same_look() {
        let mut block = 2u16.to_be_bytes().to_vec();
        for ch in [[10i16, 240, 0, 255, 120], [0, 200, 0, 255, 100], [0, 255, 0, 255, 100], [30, 255, 20, 255, 80]] {
            for v in ch {
                block.extend_from_slice(&v.to_be_bytes());
            }
        }
        let data = parse_psd_levl(&block).unwrap();
        assert_eq!(data["type"], "curves");
        let adj = ink_engine::compositor::lut::parse_adjustment_data(&data).unwrap();
        let (_, lut) = ink_engine::compositor::lut::build_adjustment_lut_rgba8(&adj);
        let level = |x: f64, (b, w, lo, hi, g): (f64, f64, f64, f64, f64)| {
            lo + (hi - lo) * ((x - b) / (w - b)).clamp(0.0, 1.0).powf(1.0 / g)
        };
        for i in 0..256usize {
            let red = level(level(i as f64, (0.0, 200.0, 0.0, 255.0, 1.0)).round(), (10.0, 240.0, 0.0, 255.0, 1.2));
            let blue = level(level(i as f64, (30.0, 255.0, 20.0, 255.0, 0.8)).round(), (10.0, 240.0, 0.0, 255.0, 1.2));
            assert!((f64::from(lut[i * 4]) - red).abs() <= 6.0, "red {i}: {} against {red}", lut[i * 4]);
            assert!((f64::from(lut[i * 4 + 2]) - blue).abs() <= 6.0, "blue {i}: {} against {blue}", lut[i * 4 + 2]);
        }
    }

    #[test]
    fn test_psd_untrusted_sizes_and_corrupt_blocks_never_panic_or_abort() {
        // 1. Unknown + corrupt tagged blocks must not stop the file from opening
        let mut psd = Vec::new();
        psd.extend_from_slice(b"8BPS");
        psd.extend_from_slice(&1u16.to_be_bytes());
        psd.extend_from_slice(&[0u8; 6]);
        psd.extend_from_slice(&4u16.to_be_bytes());
        psd.extend_from_slice(&4u32.to_be_bytes());
        psd.extend_from_slice(&4u32.to_be_bytes());
        psd.extend_from_slice(&8u16.to_be_bytes());
        psd.extend_from_slice(&3u16.to_be_bytes());
        psd.extend_from_slice(&0u32.to_be_bytes()); // color mode
        psd.extend_from_slice(&0u32.to_be_bytes()); // resources

        let mut linfo = Vec::new();
        linfo.extend_from_slice(&1i16.to_be_bytes());
        linfo.extend_from_slice(&[0u8; 16]); // empty rect
        linfo.extend_from_slice(&0u16.to_be_bytes()); // 0 channels
        linfo.extend_from_slice(b"8BIMnorm");
        linfo.extend_from_slice(&[255, 0, 0, 0]);
        let mut extra = Vec::new();
        extra.extend_from_slice(&0u32.to_be_bytes()); // mask
        extra.extend_from_slice(&0u32.to_be_bytes()); // blend ranges
        extra.push(4);
        extra.extend_from_slice(b"Safe");
        extra.extend_from_slice(&[0, 0, 0]); // pad 5 -> 8
        // Unknown tagged block
        extra.extend_from_slice(b"8BIMXXXX");
        extra.extend_from_slice(&4u32.to_be_bytes());
        extra.extend_from_slice(&[0xde, 0xad, 0xbe, 0xef]);
        // Corrupt curv block (truncated / bad version)
        extra.extend_from_slice(b"8BIMcurv");
        extra.extend_from_slice(&4u32.to_be_bytes());
        extra.extend_from_slice(&[0, 99, 99, 0]);
        // Corrupt lfx2 block (bad descriptor version)
        extra.extend_from_slice(b"8BIMlfx2");
        extra.extend_from_slice(&8u32.to_be_bytes());
        extra.extend_from_slice(&[0, 0, 0, 0, 0, 0, 0, 99]);
        linfo.extend_from_slice(&(extra.len() as u32).to_be_bytes());
        linfo.extend_from_slice(&extra);

        let mut lm = Vec::new();
        lm.extend_from_slice(&(linfo.len() as u32).to_be_bytes());
        lm.extend_from_slice(&linfo);
        psd.extend_from_slice(&(lm.len() as u32).to_be_bytes());
        psd.extend_from_slice(&lm);
        psd.extend_from_slice(&0u16.to_be_bytes());

        let parsed = parse_psd_assembled(&psd).expect("corrupt/unknown tagged blocks must not block open");
        assert_eq!(parsed.layers.len(), 1);
        assert_eq!(parsed.layers[0].name, "Safe");
        assert_eq!(parsed.layers[0].layer_type, "raster");

        // 2. Hostile signed-overflow layer rect must return Err cleanly (never panic or OOM)
        assert!(safe_rect_dims(i32::MIN, 0, i32::MAX, 10).is_err());
        assert!(safe_rect_dims(0, 0, 100_000, 100_000).is_err());
        assert_eq!(safe_rect_dims(10, 10, 5, 5).unwrap(), (0, 0));

        // 3. Hostile channel count in merged composite returns Err cleanly
        assert!(decode_merged_composite(&[0, 0, 0, 0], 4, 4, 500, 8, 3, false).is_err());
    }
}
