/*
 * Where a selection went wrong, and which gate the error points at.
 *
 * The score says how close an answer is; this says how it is wrong, which is
 * the part that can be acted on. Three questions, in the order that narrows
 * them down:
 *
 *   - Too narrow or too wide? The reference minus the answer is what was
 *     missed, the answer minus the reference is what was invented, and the two
 *     compared say which direction the error runs. A mask can be both — one
 *     part dropped, another swallowed — and then it is neither.
 *   - Which part? The missed and invented pixels are split into connected
 *     pieces, largest first, each with where it sits: "18 % missing, bottom
 *     half, touching the box" is a sentence you can act on, while "IoU 0.81"
 *     is not.
 *   - Why? Two things point at a cause. A rim of invented pixels hugging the
 *     answer's own outline is an edge that was grown, not an object that was
 *     added; a boundary score that jumps when the tolerance widens is an edge
 *     displaced by a few pixels rather than the wrong shape. Neither is a
 *     proof — they are the shapes of the mistake, and each shape has a stage
 *     that produces it.
 *
 * Nothing here reads the tool's internals. Everything is measured from the two
 * masks and, when a box was drawn, from the box.
 */

import { boundary, boundaryF, distance } from './bench-metrics.mjs';

/**
 * Selected pixels grouped into connected pieces, largest first.
 *
 * Four-connectivity: a diagonal contact is two pieces, because an object's
 * thin parts touch diagonally all the time and calling those one piece hides
 * exactly the "two limbs, one of them missing" case this is for.
 */
export function components(mask, w, h, minArea = 1) {
  const seen = new Uint8Array(w * h);
  const stack = new Int32Array(w * h);
  const out = [];
  for (let start = 0; start < w * h; start++) {
    if (!mask[start] || seen[start]) continue;
    let top = 0;
    stack[top++] = start;
    seen[start] = 1;
    let area = 0;
    let x0 = w;
    let y0 = h;
    let x1 = -1;
    let y1 = -1;
    let sx = 0;
    let sy = 0;
    while (top) {
      const i = stack[--top];
      const x = i % w;
      const y = (i - x) / w;
      area++;
      sx += x;
      sy += y;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      if (x > 0 && mask[i - 1] && !seen[i - 1]) { seen[i - 1] = 1; stack[top++] = i - 1; }
      if (x < w - 1 && mask[i + 1] && !seen[i + 1]) { seen[i + 1] = 1; stack[top++] = i + 1; }
      if (y > 0 && mask[i - w] && !seen[i - w]) { seen[i - w] = 1; stack[top++] = i - w; }
      if (y < h - 1 && mask[i + w] && !seen[i + w]) { seen[i + w] = 1; stack[top++] = i + w; }
    }
    if (area >= minArea) out.push({ area, x0, y0, x1, y1, cx: sx / area, cy: sy / area });
  }
  return out.sort((a, b) => b.area - a.area);
}

/** Which way round the two masks differ, in one word. */
export function direction(missedShare, extraShare) {
  if (missedShare < 0.02 && extraShare < 0.02) return 'match';
  if (extraShare >= 0.05 && extraShare > missedShare * 2) return 'wide';
  if (missedShare >= 0.05 && missedShare > extraShare * 2) return 'narrow';
  return 'mixed';
}

/** Where a piece sits, as ninth-of-the-frame words. */
const side = (c, w, h) => {
  const col = c.cx / w < 1 / 3 ? 'left' : c.cx / w > 2 / 3 ? 'right' : 'centre';
  const row = c.cy / h < 1 / 3 ? 'top' : c.cy / h > 2 / 3 ? 'bottom' : 'middle';
  return `${row} ${col}`;
};

/**
 * How far a piece is from the drawn box, in pixels, as a bounding-box estimate.
 *
 * Zero means it overlaps the box; anything larger is distance outside it. The
 * estimate is the two boxes' separation, not the true nearest-pixel distance,
 * which is a pixel or two optimistic on a diagonal — close enough to tell
 * "the box cut this off" from "the object is nowhere near the box".
 */
const fromBox = (c, box) => {
  if (!box) return null;
  const dx = Math.max(box[0] - c.x1, c.x0 - box[2], 0);
  const dy = Math.max(box[1] - c.y1, c.y0 - box[3], 0);
  return Math.round(Math.hypot(dx, dy));
};

/**
 * Everything the report needs about one case.
 *
 * `box` is the dragged rectangle in document pixels, or null for a case that
 * was answered by Select Subject. `tolerances` are the boundary allowances the
 * edge curve is sampled at; the default starts at the 2 px the score uses.
 */
export function describe(ref, got, w, h, { box = null, tolerances = [2, 5, 10], top = 3 } = {}) {
  let refArea = 0;
  let gotArea = 0;
  let missedCount = 0;
  let extraCount = 0;
  const missed = new Uint8Array(w * h);
  const extra = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) {
    if (ref[i]) refArea++;
    if (got[i]) gotArea++;
    if (ref[i] && !got[i]) { missed[i] = 1; missedCount++; }
    if (got[i] && !ref[i]) { extra[i] = 1; extraCount++; }
  }
  const missedShare = refArea ? missedCount / refArea : 0;
  // Both shares are against the reference's area, so they compare: a mask that
  // lost a fifth and grew a tenth is "narrow", not "wide".
  const extraShare = refArea ? extraCount / refArea : 0;

  // A rim is invented pixels spread along the selected object's whole outline:
  // a grown edge. Invented pixels on one side of it are a chunk of something
  // else, which is a different mistake and a different fix.
  //
  // The outline is the one of the part both masks agree on, not of the answer:
  // the answer's own outline includes the invented chunk's, so a chunk would
  // measure as sitting right on it and every chunk would read as a rim.
  let rim = false;
  let rimDepth = null;
  let rimSpread = null;
  if (extraCount > 0 && gotArea > 0) {
    const shared = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) if (ref[i] && got[i]) shared[i] = 1;
    const edge = boundary(shared, w, h);
    const d = distance(edge, w, h);
    let sum = 0;
    for (let i = 0; i < w * h; i++) if (extra[i]) sum += d[i];
    rimDepth = sum / extraCount;
    // Spread: how much of the shared outline has invented pixels within reach.
    // A rim runs nearly all the way round; a stray chunk touches one side only.
    let outlined = 0;
    let near = 0;
    for (let i = 0; i < w * h; i++) {
      if (!edge[i]) continue;
      outlined++;
      const x = i % w;
      const y = (i - x) / w;
      let hit = false;
      for (let dy = -3; dy <= 3 && !hit; dy++) {
        for (let dx = -3; dx <= 3; dx++) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          if (extra[ny * w + nx]) { hit = true; break; }
        }
      }
      if (hit) near++;
    }
    rimSpread = outlined ? near / outlined : 0;
    // Which side of the object the invented pixels wrap, not how deep they run:
    // an edge grown by ten pixels is still a grown edge, and a chunk of another
    // object touches one side however big it is. The depth only rules out a
    // rim so thick it is a region of its own.
    rim = rimSpread >= 0.5 && rimDepth <= 12;
  }

  const parts = (mask, shareOf) => components(mask, w, h).slice(0, top).map((c) => ({
    share: shareOf ? c.area / shareOf : 0,
    area: c.area,
    bounds: [c.x0, c.y0, c.x1 + 1, c.y1 + 1],
    side: side(c, w, h),
    fromBox: fromBox(c, box),
  }));

  const curve = tolerances.map((tolerance) => {
    const r = boundaryF(ref, got, w, h, tolerance);
    return { tolerance, f: r.f, precision: r.precision, recall: r.recall };
  });

  return {
    direction: direction(missedShare, extraShare),
    missedShare,
    extraShare,
    refArea,
    gotArea,
    // Answers of the same size in the wrong place lose exactly what they
    // invent; a fatter or thinner one mostly does one or the other. Without
    // this an over-grown edge reads as a displaced one, which points at the
    // wrong stage.
    sizeRatio: refArea ? gotArea / refArea : 1,
    rim,
    rimDepth,
    rimSpread,
    missing: parts(missed, refArea),
    invented: parts(extra, refArea),
    curve,
    // An edge displaced by a few pixels scores badly at 2 px and well at 10;
    // a different shape does not recover. This is the number that separates
    // "refine the matte" from "the model answered another object".
    drift: curve.length ? curve[curve.length - 1].f - curve[0].f : 0,
  };
}

/**
 * The pointer pass's gates, compared with the numbers measured for this case.
 *
 * `measured` is what the picture's subject answer gives for the drawn box:
 * `share` is the part of the subject inside the box, `fill` the part of the box
 * the subject covers, `fits` the subject's area over the box's. All three are
 * the same quantities the tool compares, so this says which gate a case failed
 * or passed rather than guessing at it.
 */
export function gateReport(measured, gates) {
  return [
    { key: 'WHOLE_SHARE', measured: measured.share, limit: gates.wholeShare, atLeast: true },
    { key: 'SUBJECT_FILL', measured: measured.fill, limit: gates.subjectFill, atLeast: true },
    { key: 'FITS', measured: measured.fits, limit: gates.fits, atLeast: false },
  ].map((g) => ({ ...g, passes: g.atLeast ? g.measured >= g.limit : g.measured <= g.limit }));
}

/**
 * The nearest value of a gate that would have decided this case the other way.
 *
 * Rounded outward by a thousandth so the suggestion is not a limit the case
 * sits exactly on: a gate moved to the measured value alone still fails.
 */
export function flipTo(gate) {
  const step = 0.001;
  return gate.atLeast
    ? Math.round((gate.measured + step) * 1000) / 1000
    : Math.round((gate.measured - step) * 1000) / 1000;
}

const pct = (share) => `${Math.round(share * 100)} %`;

/**
 * The lines printed under a case.
 *
 * `gates` is `{ rows, looksLikeSubject }` for a case answered from a drawn box,
 * or null for Select Subject, which has no routing to report. `tolPx` is the
 * distance past the box the tight cut allows, so a missing piece can be told
 * apart from a piece the cut removed.
 *
 * Every sentence restates a measurement, and every `=>` sentence names a knob
 * and the value it would have to take. None of them claims the other route is
 * better: the bench does not run the passes separately, so it cannot know.
 */
export function diagnosisLines(d, { gates = null, tolPx = 0 } = {}) {
  const lines = [];
  const edge = d.curve.map((c) => `F ${c.f.toFixed(2)} at ${c.tolerance} px`).join(', ');
  lines.push(`  ${d.direction}: missed ${pct(d.missedShare)} of the reference, invented ${pct(d.extraShare)}; edge ${edge} (drift ${d.drift.toFixed(2)})`);
  const part = (p) => `${pct(p.share)} at ${p.side}, ${p.fromBox ? `${p.fromBox} px outside the box` : 'inside the box'}`;
  for (const p of d.missing.slice(0, 2)) lines.push(`  missing ${part(p)}`);
  for (const p of d.invented.slice(0, 2)) lines.push(`  invented ${part(p)}`);
  if (d.extraShare > 0) {
    lines.push(`  rim: ${d.rim ? 'yes' : 'no'} (invented pixels sit ${d.rimDepth.toFixed(1)} px from the object, on ${pct(d.rimSpread)} of its outline)`);
  }

  if (gates) {
    lines.push('  gates ' + gates.rows.map((r) =>
      `${r.key} ${r.measured.toFixed(2)} ${r.atLeast ? '>=' : '<='} ${r.limit} ${r.passes ? 'pass' : 'fail'}`).join('; '));
    lines.push(`  answer against the subject cut to the box: ${gates.looksLikeSubject.toFixed(2)}${gates.looksLikeSubject > 0.5 ? ' — the pointer pass answered' : ' — the instance pass answered'}`);
  }

  // The shape of the mistake decides which stage is worth looking at.
  //
  // Size before place: an edge grown ten pixels round the object also scores
  // badly at 2 px and recovers at 10, exactly as a displaced one does, and the
  // two point at different work. The ratio of the areas is what separates them
  // — a same-size answer in the wrong place loses roughly what it invents,
  // while a fatter one invents and loses almost nothing.
  if (d.direction !== 'match') {
    const grown = d.sizeRatio > 1.15;
    const shrunk = d.sizeRatio < 0.85;
    let cause;
    if (d.direction === 'wide' && d.rim) cause = `the same shape with a fatter edge (${Math.round((d.sizeRatio - 1) * 100)} % more area) — the refine/matte stage, no gate`;
    else if (d.drift > 0.15 && !grown && !shrunk) cause = 'the shape is right and displaced a few pixels — a matte or offset problem, not a shape one';
    else if (d.direction === 'narrow' && shrunk && d.missing.length && d.missing.every((p) => p.fromBox > tolPx)) cause = `every missing piece lies beyond the ${Math.round(tolPx)} px the tight cut allows — TOLERANCE and SPILL`;
    else if (d.direction === 'narrow') cause = 'part of the object is gone while the rest is kept — the model answer or the depth trim, not the cut';
    else if (!d.rim && d.drift <= 0.15) cause = 'a different object, or two objects merged — the answer, not the edge';
    else cause = 'both directions at once — read the missing pieces before the score';
    lines.push(`  => ${cause}`);
  }

  // Routing: only the pointer pass has gates this can compute, and only those
  // gates say what would have sent the case to the instance pass instead.
  if (gates && gates.looksLikeSubject > 0.5) {
    const shut = gates.rows.find((r) => !r.passes);
    if (shut) lines.push(`  => the pointer pass should not have fired: ${shut.key} ${shut.limit} -> ${flipTo(shut)} would hand this case to the instance pass`);
    else lines.push(`  => the pointer pass fired as its gates allow: all three pass (${gates.rows.map((r) => `${r.key} ${r.measured.toFixed(2)}`).join(', ')}), so only an edge would change this case`);
  }
  return lines;
}
