/** Per-topic tutorial recipes for `aniframe_guide({ topic })`. */

export const GUIDE_TOPICS = [
  'draw',
  'colour',
  'animate',
  'storyboard',
  'reference',
  'layers',
  'cursors',
  'check',
  '3d',
  'files',
  'fix',
] as const;

export type GuideTopic = (typeof GUIDE_TOPICS)[number];

export interface GuideTopicEntry {
  summary: string;
  body: string;
}

export const TOPIC_PAGES: Record<GuideTopic, GuideTopicEntry> = {
  draw: {
    summary: 'light pencil, ink_over with the pen, one part per call with look both (head, eye, hand)',
    body: `DRAW: Light pencil -> pen over it -> detail. A line is 4 to 8 points; the app rounds the curve and tapers the ends. Send the 5 to 12 lines of one part (head, eye, hand) in ONE call with look "both": the reply shows them enlarged and on the whole canvas. One call per line is many times slower.

1. Create a sketch layer and block the construction in light pencil (gesture line, head, ribs, hips, limbs):
   layer_create {"expectedRevision":"r1","name":"Sketch","aboveLayerId":null}
   draw_strokes {"expectedRevision":"r2","layerId":"L_SKETCH","look":"both","strokes":[{"tool":"pencil","color":"#607080","size":5,"points":[[600,145],[608,265],[596,400],[604,560]]},{"tool":"pencil","color":"#607080","size":4,"points":[[555,155],[545,215],[595,255],[645,215],[635,155],[595,130]]},{"tool":"pencil","color":"#607080","size":4,"points":[[545,280],[650,280],[640,390],[555,390],[545,280]]},{"tool":"pencil","color":"#607080","size":4,"points":[[555,415],[640,415],[650,485],[545,485]]}]}
   Check: silhouette, head size, limb reach, and tilt in the whole-canvas picture.
   If wrong: agent_undo, or nudge proportions with layer_transform or liquify_stroke.

2. Pencil the details part by part, a whole eye or hand per call:
   draw_strokes {"expectedRevision":"r3","layerId":"L_SKETCH","look":"both","strokes":[{"tool":"pencil","color":"#607080","size":2,"points":[[562,196],[573,189],[586,191],[593,198]]},{"tool":"pencil","color":"#607080","size":2,"points":[[565,203],[574,206],[583,206],[591,202]]},{"tool":"pencil","color":"#607080","size":2,"points":[[574,193],[573,202],[582,203],[583,193]]}]}
   Check: shape in the close-up, place and size on the whole canvas. mirror helps with front views.
   If wrong: erase with tool "eraser" or agent_undo and redraw the part.

3. Ink over the sketch. Name each line that matters with a rough path; the app moves it to the middle of the pencil marks, makes one line of a line sketched twice, and fades the sketch:
   ink_over {"expectedRevision":"r4","layerId":"L_SKETCH","look":"both","newLayer":{"name":"Ink"},"lines":[{"width":4,"points":[[562,197],[574,189],[593,198]]},{"width":2,"points":[[565,203],[578,207],[591,202]]}]}
   Next parts go on the same ink layer with targetLayerId in place of newLayer.
   Check: clean black lines, thick lid, thin creases. The reply names lines with no pencil near them.
   If wrong: sketch the missing line first, or fix one stroke by its ID with vector_edit.

4. Other helpers: draw_strokes with tool ink for solid lines without a sketch, stroke_live to draw one difficult line in parts and look after each, draw_path for Bézier curves, draw_shape for exact geometry, ruler_set for vanishing points, brush_list for the artist's brushes (pass brushId), geometry + geometryId with dx/dy to repeat shapes. canvas_preview with crop enlarges any part. view_set moves the artist's screen:
   canvas_preview {"crop":{"x":540,"y":170,"width":120,"height":80},"maxSize":768}
   view_set {"area":{"x":540,"y":170,"width":120,"height":80}}
   Check: the text under each picture gives the multiplier back to document pixels.
   If the artist moves the screen: leave it to them. Follow agent, when on, moves it for you.`,
  },

  colour: {
    summary: 'palettes, regions_find, regions_fill under the sketch, clipped multiply shading',
    body: `COLOUR: Colour below the sketch using regions_find and regions_fill. Never repaint shapes with fill_polygon, and never redraw the lines.

1. Save a small palette first (base, shadow, highlight per material, one light direction). Read artist palettes with color_state or sample the canvas with color_pick:
   palette_create {"name":"Hero","colors":[{"color":"#E6B89C","name":"skin"},{"color":"#C98E72","name":"skin-shadow"},{"color":"#3A5A8C","name":"coat"},{"color":"#22375A","name":"coat-shadow"}]}
   Check: palette saved; reuse these exact hex codes on every pass and frame.
   If a swatch clashes: call palette_create with adjusted values before colouring.

2. Find closed areas on the sketch or line layer. This returns a numbered picture, areas (id, x, y, width, height, share, color), and a regionSet, and locks the sketch while you colour:
   regions_find {"expectedRevision":"r1","layerId":"L_LINE","closeGap":2}
   Check: read the numbers in the reply picture; every closed region should have its own number.
   If two areas merged: raise closeGap, or unlock the sketch with sketch_lock, close the gap, and call regions_find again.

   Lines with openings: gaps_find first (topic check), so that no colour leaks.

3. Create a Flats layer below the sketch (just above the layer marked isBackground) and fill areas by number in one undo step:
   layer_create {"expectedRevision":"r2","name":"Flats","aboveLayerId":"L_BACKGROUND"}
   regions_fill {"expectedRevision":"r3","regionSet":"rs1","layerId":"L_FLATS","fills":[{"area":1,"color":"#E6B89C"},{"area":2,"color":"#3A5A8C"}]}
   Check: flat colour sits cleanly under the lines with no white halo.
   If wrong: agent_undo, raise expand for halos, or call regions_fill again for missed areas.

4. Add shadow on a clipped multiply layer above Flats (and screen for rim light). Use alphaLocked on Flats to recolour without crossing edges:
   layer_create {"expectedRevision":"r4","name":"Shadow","aboveLayerId":"L_FLATS"}
   layer_update {"expectedRevision":"r5","layerId":"L_SHADOW","blendMode":"multiply","clipped":true,"opacity":0.45}
   draw_strokes {"expectedRevision":"r6","layerId":"L_SHADOW","strokes":[{"tool":"brush","color":"#5B6E99","size":36,"points":[[555,190,0.4],[560,225,0.8],[580,250,0.7],[605,255,0.3]]}]}
   For anime cels, ink where shadow and highlight begin with the trace brushIds shadow-blue and highlight-red (midtone-green), then colour by area:
   draw_strokes {"expectedRevision":"r7","layerId":"L_LINE","strokes":[{"brushId":"shadow-blue","size":2,"points":[[555,230],[580,245],[605,240]]}]}
   Check: shadows follow one light direction and stay clipped to Flats.
   If wrong: agent_undo or adjust opacity with layer_update.

5. Unlock the sketch only when you actually need to edit the lines again:
   sketch_lock {"layerId":"L_LINE","locked":false}
   Check: sketch layer is editable again; re-run regions_find after fixing lines.
   If a shape has no line art at all: use fill_polygon (or fill_area for one quick spot).
   fill_area, fill_enclosed and magic_wand regions stop at the lines of one source: boundaryLayerId (a layer or folder, faint or locked is fine), reference true (layers marked isReference with layer_update), or every visible layer.`,
  },

  animate: {
    summary: 'keys, in-betweens with cel_create, reusing drawings, holds, onion skin, tracks, colouring cels',
    body: `ANIMATE: Draw keys first, then in-betweens, one cel per pose. Frames are zero-based. Drawing tools target any cel by layerId without frame_select. Keep fixed scenery on a non-cel layer.

1. Turn on onion skin for the artist (cel replies already tint previous cel red and next blue):
   onion_skin_set {"expectedRevision":"r1","enabled":true,"previousFrames":1,"nextFrames":1}
   Check: reply confirms onion skin is enabled.
   If ghosts clutter the view: lower previousFrames/nextFrames or set enabled false.

2. Draw key pose 0 on cel 0 (its layerId from canvas_state), then split the hold at each later key frame with cel_create and draw on the returned layerId:
   cel_create {"expectedRevision":"r2","frame":4}
   draw_strokes {"expectedRevision":"r3","layerId":"CEL_4","strokes":[{"tool":"pencil","color":"#222228","size":5,"points":[[420,260,0.3],[450,215,0.8],[490,225,0.8],[510,275,0.3]]}]}
   Check: pose silhouette, proportions, and spacing against the red/blue ghosts in the reply.
   If wrong: agent_undo or redraw; do not call cel_create at an existing start unless you mean to shift later cels. Use cel_duplicate only when a pose stays close to the prior cel.

3. Add independent in-betweens inside holds (holds repeat one drawing; they are not tweening) and review motion:
   cel_create {"expectedRevision":"r4","frame":2}
   animation_preview {"mode":"onion","frame":2,"previousFrames":2,"nextFrames":2}
   animation_preview {"mode":"sheet"}
   Pin a neighbouring key over the canvas while drawing an in-between; canvas_preview shows it, and it is never artwork:
   light_table {"action":"set","frame":0,"opacity":0.35}
   Check: arcs, volume, and hold lengths (e.g. F4 X4).
   If timing feels wrong: use cel_hold or cel_move (gap "hold" lets the drawing before fill the space, "leave" empties it):
   cel_hold {"expectedRevision":"r5","frame":0,"duration":4}
   Show the same drawing again (blinks, cycles) without a copy: an edit then changes every place it is shown. cel_delete keeps the drawing for reuse unless keepDrawing is false:
   cel_assign {"expectedRevision":"r6","frame":12,"layerId":"CEL_0"}

4. Colour each cel with the regions tools. Use a separate animation track for colour cels or independently timed parts (mouth, effects), passing track to cel_* tools. A new track lies on top, so move each colour cel below its line cel:
   track_create {"expectedRevision":"r7","name":"Colour"}
   cel_create {"expectedRevision":"r8","frame":0,"track":"T_COLOUR"}
   layer_move {"expectedRevision":"r9","layerId":"CEL_COL_0","targetLayerId":"CEL_0","position":"below"}
   regions_find {"expectedRevision":"r10","layerId":"CEL_0","closeGap":2}
   regions_fill {"expectedRevision":"r10","regionSet":"rs1","layerId":"CEL_COL_0","fills":[{"area":1,"color":"#E6B89C"}]}
   Check: colours match your saved palette across frames. backing green shows holes (topic check). ink_over on a sketch cel makes an ink cel on the same frames.
   If wrong: agent_undo and re-fill.

5. Change clip length or playback rate when needed (total frames = seconds * fps; raising export FPS alone adds no poses):
   timeline_set_length {"expectedRevision":"r11","frames":24}
   Check: totalFrames in the reply matches your planned beats.
   If wrong: call timeline_set_length or timeline_set_fps again, or agent_undo.`,
  },

  storyboard: {
    summary: 'storyboard_create sheets and animatics, comic_panels, animation_preview',
    body: `STORYBOARD: Use a drawing canvas for a static storyboard page (layout "sheet"), or an animation canvas for a timed animatic (layout "animatic").

1. Call storyboard_create once with all panels (up to 24), including shot, camera, action, dialogue, sound, and frames (for animatics):
   storyboard_create {"expectedRevision":"r1","layout":"sheet","aspect":"16:9","panels":[{"shot":"C01","camera":"Wide establishing","action":"Cat sits beside cup on table"},{"shot":"C02","camera":"Close-up","action":"Paw taps cup toward edge","dialogue":"No!","sound":"Crash"}]}
   Check: panel borders, readable notes, and each panel's returned layerId and picture rectangle.
   If panels do not fit: agent_undo, grow the canvas with canvas_resize, or split across fewer panels.

2. Draw rough pencil thumbnails panel by panel inside each panel's rectangle on its returned layerId, checking each reply:
   draw_strokes {"expectedRevision":"r2","layerId":"L_P1","strokes":[{"tool":"pencil","color":"#2A2A32","size":4,"points":[[120,240,0.3],[210,235,0.7],[310,238,0.7],[400,242,0.3]]}]}
   Check: framing matches camera notes and silhouettes read clearly inside the box.
   If strokes cross the border: agent_undo, or trim with region_edit action "clear_outside".

3. For an animatic, inspect pacing and continuity across shots with animation_preview:
   animation_preview {"mode":"sheet"}
   Check: shot order, hold labels (F0 X12), and readability at small size.
   If a beat runs too fast or slow: retime with cel_hold.

4. For manga or comic pages with custom gutters and panel cuts, use comic_panels instead (draw on its returned newLayerId; paint stays clipped to the panels):
   comic_panels {"expectedRevision":"r3","panels":[{"x":60,"y":60,"width":840,"height":1160}],"borderWidth":4}
   Check: borders and gutters sit inside the page margins.
   If wrong: agent_undo and adjust coordinates or borderWidth.`,
  },

  reference: {
    summary: 'study a picture with reference_view whole/crop, fractions, reference_color, guide overlay',
    body: `REFERENCE: Study pictures and draw by hand. Never copy a reference into the drawing (as "layer" or "cel" is refused unless the artist allows picture import).

1. List the pictures in the shared References panel:
   reference_list {}
   Check: choose the reference id and note its pixel width and height.
   If refused: ask the artist to turn on "Share References with agents" in the robot panel.

2. Inspect the whole picture first, then zoom into key areas (face, hands, folds) with crop in the picture's own pixels:
   reference_view {"id":"ref-1","maxSize":1024}
   reference_view {"id":"ref-1","crop":{"x":200,"y":60,"width":280,"height":280}}
   Check: measure proportions as fractions of total height and width (head height, shoulder width, eye line, hip tilt) and map those fractions to canvas pixels.
   If a detail is still unclear: take a tighter crop.

3. Sample exact material colours (use radius 2..4 to average texture) and save them to a palette:
   reference_color {"id":"ref-1","x":340,"y":180,"radius":3}
   palette_create {"name":"Study","colors":[{"color":"#D9A88F","name":"base"},{"color":"#8C5C49","name":"shadow"}]}
   Check: base, shadow, and highlight swatches match the lighting in the reference.
   If a colour looks off from noise: increase radius up to 8.

4. Optional: lay the reference over the canvas as a non-artwork tracing guide (never saved or exported):
   reference_place {"expectedRevision":"r1","id":"ref-1","as":"guide","fit":"contain","opacity":0.35}
   Check: alignment and opacity over the canvas.
   If misaligned: adjust x, y, width, height, or opacity with guide_set.

   A picture of your own (path or data): reference_pin asks the artist to keep it beside the canvas.

5. Draw on your own Sketch layer, then compare your drawing against the guide or reference (reference_view with beside shows both):
   draw_strokes {"expectedRevision":"r2","layerId":"L_SKETCH","strokes":[{"tool":"pencil","color":"#556070","size":4,"points":[[540,180,0.3],[550,240,0.7],[595,275,0.7],[640,235,0.3]]}]}
   full_preview {"guide":true,"maxSize":1024}
   Check: landmark fractions match. If off: adjust with layer_transform or liquify_stroke, or redraw. Remove the overlay when finished:
   guide_clear {}`,
  },

  layers: {
    summary: 'stack order, clipping, alphaLocked, folders, masks, styles, screentone',
    body: `LAYERS: Keep top-to-bottom stack order: Line/Sketch -> Shading (clipped) -> Flats -> Background. Never paint Background.

1. Group related parts in folders so layer_transform moves or tilts them together, and place colour layers below lines:
   layer_create {"expectedRevision":"r1","name":"Head","aboveLayerId":null,"kind":"folder"}
   layer_move {"expectedRevision":"r2","layerId":"L_FLATS","targetLayerId":"L_LINE","position":"below"}
   Check: order and parentId in the reply.
   If wrong: call layer_move again with "above", "below", or "inside".

2. Set blendMode, clipped, opacity, or alphaLocked (alphaLocked recolours existing paint without crossing its edges):
   layer_update {"expectedRevision":"r3","layerId":"L_SHADE","blendMode":"multiply","clipped":true,"opacity":0.45}
   Check: shading stays inside the layer directly below it.
   If it spills: confirm clipped is true and the flat layer is immediately underneath.

3. Add non-destructive masks, layer styles, screentone, colour tint, or adjustment layers instead of erasing or baking early:
   layer_mask {"expectedRevision":"r4","layerId":"L_SHADE","action":"add","region":{"shape":"rectangle","x":100,"y":80,"width":500,"height":600}}
   layer_style {"expectedRevision":"r5","layerId":"L_LINE","outline":{"size":3,"color":"#FFFFFF","position":"outside"}}
   Check: effect looks clean and original pixels remain intact.
   If wrong: update the style, remove with layer_mask action "remove", or agent_undo. (Also available: layer_tone, layer_color, adjustment_layer for live colour correction, and layer_mask add with fromLayerId to shape a mask from another layer's paint, on folders too.)

4. Transform a layer or folder, add editable lettering, or flatten finished groups:
   layer_transform {"expectedRevision":"r6","layerId":"L_HEAD","translateX":20,"rotationDegrees":-5}
   text_add {"expectedRevision":"r7","text":"Chapter 1","x":80,"y":60,"size":48,"color":"#1A1A1A"}
   Check: placement and readability in the reply picture.
   If wrong: agent_undo, edit words with text_update, rasterize text/vector with layer_rasterize, or flatten with layer_merge/layer_merge_down.`,
  },

  cursors: {
    summary: '4 cursors at once in batch_edit, as/$name layer refs, shared geometry',
    body: `CURSORS: Up to 4 cursors (cursor 1..4) work at once in batch_edit. Put each cursor on its own layer (e.g. 1=line, 2=flats, 3=shadow, 4=background). Omit expectedRevision and look inside steps; put look on batch_edit itself.

1. Run 4 cursors at once across separate layers (background, flats, line, shadow):
   batch_edit {"expectedRevision":"r1","look":"wide","steps":[{"cursor":4,"tool":"gradient_fill","arguments":{"layerId":"L_BG_ART","start":{"x":0,"y":0},"end":{"x":0,"y":720},"stops":[{"position":0,"color":"#4A78B8"},{"position":1,"color":"#D2E4F7"}]}},{"cursor":2,"tool":"fill_polygon","arguments":{"layerId":"L_FLATS","color":"#6E8E5E","points":[[0,520],[640,470],[1280,530],[1280,720],[0,720]]}},{"cursor":1,"tool":"draw_strokes","arguments":{"layerId":"L_LINE","strokes":[{"tool":"pen","color":"#1C1C22","size":4,"points":[[540,260,0.3],[610,220,0.8],[685,255,0.8],[660,335,0.4]]}]}},{"cursor":3,"tool":"draw_strokes","arguments":{"layerId":"L_SHADOW","strokes":[{"tool":"airbrush","color":"#3B4D7A","size":44,"opacity":0.4,"points":[[580,315,0.3],[620,335,0.7],[665,335,0.7],[700,320,0.3]]}]}}]}
   Check: the single composite reply picture (or contact sheet of up to 6 changed frames) and the new revision.
   If wrong: undo the entire batch in one call with agent_undo.

2. Name new layers with "as" to pass "$name" to later steps, and share repeated strokes via top-level geometry + geometryId:
   batch_edit {"expectedRevision":"r2","geometry":[{"id":"star","points":[[0,10,0.3],[10,0,0.8],[20,10,0.8],[10,20,0.3]]}],"steps":[{"cursor":1,"tool":"layer_create","as":"fx","arguments":{"name":"FX","aboveLayerId":null}},{"cursor":1,"tool":"draw_strokes","arguments":{"layerId":"$fx","strokes":[{"size":3,"color":"#FFE066","geometryId":"star","dx":300,"dy":160},{"size":3,"color":"#FFE066","geometryId":"star","dx":420,"dy":120}]}}]}
   Check: reply includes layers map with the real ID for "fx".
   If a step fails: default atomic true leaves nothing changed in the drawing; fix the step and retry.

3. Only batch edits that need no visual judgement between steps (max 40 steps). Undo a bad batch:
   agent_undo {"expectedRevision":"r3"}
   Check: canvas returns to the state before the batch.
   If the artist drew after you: agent_undo refuses so their work stays safe; fix by erasing or redrawing.`,
  },

  check: {
    summary: 'gaps before filling, holes in paint, timing, motion plan, proportions, video reference',
    body: `CHECK: Look for mistakes before the artist does. Nothing here changes the drawing, and nothing here is ever saved or exported.

1. Before filling, find openings a colour would leak through. leak is probably a mistake, open looks intended:
   gaps_find {"layerId":"L_INK","maxGap":8}
   Check: the enlarged pictures; strict and bridged area counts differ when lines leak.
   If a leak is real: close it with one short stroke, tool ink, then look again.

2. After painting, look for holes and missed spots on bright green, with a count and their places:
   canvas_preview {"backing":"green","maxSize":1024}
   canvas_preview {"crop":{"x":540,"y":170,"width":64,"height":64},"pixels":"sharp","maxSize":512}
   Check: seeThrough and halfThrough should be 0 inside the shape.
   If not: fill the boxes it names on the colour layer, then look again.

3. Plan a move with marks, then judge its timing in numbers. You cannot watch playback; the artist can:
   motion_plan {"arcs":[{"points":[[300,500],[500,300],[700,500]],"label":"hand"}],"spacing":[{"points":[[300,500],[340,440],[500,300],[660,440],[700,500]]}],"poses":[{"x":300,"y":500,"number":1,"frame":0}]}
   animation_preview {"mode":"timing","from":0,"to":11}
   animation_play {"action":"play","from":0,"to":11,"speed":0.5,"loop":false}
   Check: distances grow and shrink evenly (slow in, slow out); no hold is longer than meant.
   If wrong: retime with cel_hold, or redraw the drawing whose distance jumps. Remove marks with motion_plan clear.

4. Keep a character the same: lay another drawing or a shared reference over this one, skull top to chin:
   compare_guide {"frame":0,"source":{"top":[600,150],"chin":[600,290],"eyes":[600,225]},"target":{"top":[640,160],"chin":[636,300],"eyes":[638,238]}}
   Check: eye height and jaw width differ by less than about 2 percent.
   If wrong: correct the drawing yourself, then compare_guide {"clear":true}.

5. Study footage the artist allows:
   video_pin {"path":"C:/refs/walk.mp4"}
   video_view {"times":[0.1,0.3,0.5,0.7]}
   Check: contact poses and their times, then plan your keys from them.
   If the reply says pending: go on with other work and ask again later.`,
  },

  '3d': {
    summary: 'mannequin/primitives, camera, lighting, baking guide layers, 3D studio',
    body: `3D: Use the 3D mannequin or primitives for pose, camera angle, and perspective reference, then draw on your own layers.

1. Open the 3D view with the mannequin or a primitive (cube, sphere, capsule, cylinder, pyramid), and read joint names with scene3d_state:
   scene3d_open {"action":"open","model":"mannequin"}
   scene3d_state {}
   Check: mannequin appears over the canvas (1.85 tall, faces +Z, feet at y 0, left side at +X).
   If wrong model: call scene3d_open with another model.

2. Pose, frame the camera, light, and align the perspective ruler in one call:
   scene3d_set {"expectedRevision":"r1","pose":{"preset":"standing","joints":{"leftUpperArm":[-70,0,20]}},"camera":{"yaw":25,"pitch":10,"distance":3.2,"fov":45},"light":{"key":{"azimuth":45,"elevation":40,"intensity":1.2},"shadow":true},"matchPerspectiveRuler":true}
   Check: silhouette, foreshortening, and shadow direction in the reply.
   If off: tweak camera yaw/pitch/distance/fov, pose.joints, or pose.reach (IK).

3. Compare over your artwork, optionally bake a reference/line guide layer, then close the 3D view:
   scene3d_preview {"overDrawing":true,"maxSize":768}
   scene3d_to_layer {"expectedRevision":"r2","mode":"line","lineWidth":1,"tones":2,"keepOpen":false}
   scene3d_open {"action":"close"}
   Check: baked guide aligns with your shot; lower its opacity with layer_update and draw your own art above it.
   If wrong: agent_undo removes the baked layers.

4. For lighting studies, use the 3D studio panel (check studio3d_state for models and presets):
   studio3d_set {"openPanel":true,"lightingPreset":"studio-three-point"}
   scene3d_preview {"source":"studio","maxSize":512}
   Check: light and core-shadow planes on the model.
   If angle or shadow is wrong: adjust camera or lightingPreset in studio3d_set.
   For flat anime shadow shapes in exactly your two colours (rim and outline off):
   studio3d_set {"material":{"cel":true,"celSteps":2,"celSoftness":0,"exactColors":true,"color":"#F2C9AE","celShadowColor":"#C98F7A","rimIntensity":0,"outline":false}}`,
  },

  files: {
    summary: 'document_list/open/save, checkpoints, image/animation export, guide_set',
    body: `FILES: Most file tools need "Keep agents connected". Agents write only new files in Documents/Aniframe (taken names get a number); the artist's file is never overwritten.

1. List open tabs, recent drawings, and projects in Documents/Aniframe, then open or switch to one (document_open returns canvas_state):
   document_list {}
   document_open {"file":"Hero.ink"}
   Check: docId, size, and revision in the returned state; other tabs keep their unsaved work.
   If no canvas is open: open one here or call canvas_new.

2. Save a named restore point before a big or risky change, or save a .ink/.psd copy:
   checkpoint_create {"name":"before-colour"}
   document_save {"format":"ink","name":"Hero-copy"}
   Check: returned name and path. A .psd answer lists what Photoshop files cannot keep (tone, text, vector lines, timing).
   If an experiment goes badly: open the restore point in a new tab (current tab stays intact):
   checkpoint_restore {"name":"before-colour"}

3. Export a still image or an animation:
   image_export {"format":"png","name":"scene1","transparent":false}
   animation_export {"format":"mp4","name":"clip1","fps":24}
   Check: file path and size.
   If animation_export answers "running": wait with export_status and do not edit until it finishes:
   export_status {}

4. To align against a local reference picture without putting it in the artwork, use guide_set (never saved or exported):
   guide_set {"path":"C:/refs/pose.png","opacity":0.4}
   Check: overlay aligns with your canvas and never covers lines too strongly.
   If wrong: call guide_set with new opacity/position, or remove it with guide_clear.`,
  },

  fix: {
    summary: 'real error messages and the exact next call',
    body: `FIX: Real error messages from Aniframe and the exact next call.

1. "The document changed since your last read, so nothing of yours was applied. Look at the picture, and use revision <rev>...":
   Check the conflict picture in the reply; if your edit still fits, retry with <rev>. Call canvas_state only if there was no picture or a reply asks:
   canvas_state {}

2. "The artist is drawing..." / "A dialog is open in Aniframe..." / "The animation is playing..." (retryable: true):
   Wait briefly (or ask the artist to close the dialog or stop playback), then retry the same call.

3. "Layer \\"...\\" does not exist. Call canvas_state for current IDs.":
   canvas_state {}

4. "The Background paper layer is reserved for the artist. Create a layer first.":
   layer_create {"expectedRevision":"r1","name":"Sketch","aboveLayerId":null}

5. "Layer \\"...\\" is locked by the artist." or sketch locked by regions_find:
   Paint on another layer, or unlock your own sketch with sketch_lock:
   sketch_lock {"layerId":"L_SKETCH","locked":false}

6. "Layer \\"...\\" is hidden.":
   layer_update {"expectedRevision":"r1","layerId":"L1","visible":true}

7. "Layer \\"...\\" is a cel that is not shown at frame N. Use frame_select first..." / "on a hidden animation track":
   Drawing tools take any cel ID directly; for effects/merges select the frame or show the track:
   frame_select {"frame":0}
   track_update {"expectedRevision":"r1","trackId":"track-2","visible":true}

8. "Layer \\"...\\" is a vector layer. Agents can only paint on raster layers.":
   Edit with vector_draw/vector_edit, or rasterize first:
   layer_rasterize {"expectedRevision":"r1","layerId":"L1"}

9. "The fill covered N% of the canvas. If that is more than you meant, it leaked...":
   Undo, then colour with regions_find + regions_fill (or raise closeGap):
   agent_undo {"expectedRevision":"r2"}

10. "The artist has not shared the References panel..." / "The artist has not allowed access to files...":
    Stop and ask the artist to turn on that toggle in the robot panel.

11. "A call can have at most 4096 points in total..." / "Invalid batch length.":
    Split into smaller calls (4-8 points per stroke, <= 64 strokes, <= 4096 points, <= 40 batch steps).

12. "The open tab changed while this call was waiting..." / "The shared document is no longer the active tab...":
    Call canvas_state, check the tab name, and ask the artist before editing another tab.

13. Picture copy refused (image_import / cel_import / layer_copy_region / reference_place as layer or cel):
    Draw it yourself: inspect with reference_view or overlay as a non-artwork guide:
    reference_place {"expectedRevision":"r1","id":"ref-1","as":"guide"}`,
  },
};
