// Self-test for the bench diagnosis: shapes whose mistake is known by
// construction, so the report can be checked instead of admired.
// Run with `node scripts/bench-diagnosis.test.mjs`.

import { components, describe, diagnosisLines, direction, flipTo, gateReport } from './bench-diagnosis.mjs';

let failures = 0;
const check = (ok, what) => {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}`);
};

const W = 60;
const H = 60;
const blank = () => new Uint8Array(W * H);
const rect = (x0, y0, x1, y1, into = blank()) => {
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) into[y * W + x] = 1;
  return into;
};

// --- connected pieces -------------------------------------------------------
const two = blank();
rect(5, 5, 15, 15, two);
rect(30, 30, 40, 40, two);
const pieces = components(two, W, H);
check(pieces.length === 2 && pieces[0].area === 100 && pieces[1].area === 100, 'two blobs are two pieces of equal area');
check(pieces[0].x0 === 5 && pieces[1].x0 === 30, 'the first piece reported is the one nearest the top-left');

// A diagonal contact is two pieces: an object's thin parts touch like that.
const diagonal = blank();
rect(5, 5, 10, 10, diagonal);
diagonal[10 * W + 10] = 1;
check(components(diagonal, W, H).length === 2, 'a diagonal touch is two pieces, not one');

// --- direction --------------------------------------------------------------
check(direction(0.001, 0.001) === 'match', 'near-identical masks are a match');
check(direction(0.2, 0.01) === 'narrow', 'a fifth lost and nothing invented is narrow');
check(direction(0.01, 0.2) === 'wide', 'a fifth invented and nothing lost is wide');
check(direction(0.2, 0.2) === 'mixed', 'losing one part and swallowing another is neither');

// --- a mask that lost a corner ---------------------------------------------
const ref = rect(10, 10, 50, 50);
const lost = rect(10, 10, 50, 50);
for (let y = 40; y < 50; y++) for (let x = 40; x < 50; x++) lost[y * W + x] = 0;
const narrowed = describe(ref, lost, W, H, { box: [10, 10, 50, 50] });
check(narrowed.direction === 'narrow', `a lost corner reads as narrow (missed ${(narrowed.missedShare * 100).toFixed(1)} %)`);
check(narrowed.invented.length === 0, 'and invents nothing');
check(narrowed.missing.length === 1, 'reported as one piece');
check(narrowed.missing[0].side === 'bottom right', `the piece sits bottom right: ${narrowed.missing[0].side}`);
check(narrowed.missing[0].fromBox === 0, 'and is inside the box that was drawn');
check(!narrowed.rim, 'nothing is called a rim when nothing was invented');

// --- a mask with a grown edge ----------------------------------------------
const halo = rect(8, 8, 52, 52);
const grown = describe(ref, halo, W, H, { box: [10, 10, 50, 50] });
check(grown.direction === 'wide', 'a halo reads as wide');
check(grown.rim, `a halo two pixels deep all the way round is a rim: depth ${grown.rimDepth.toFixed(1)} px, spread ${(grown.rimSpread * 100).toFixed(0)} %`);
check(grown.drift < 0.05, 'a rim is not called drift: widening the tolerance does not fix it');

// A chunk of something else is invented pixels too, but it is not a rim.
const stray = rect(10, 10, 50, 50);
rect(52, 5, 58, 12, stray);
const chunk = describe(ref, stray, W, H, { box: [10, 10, 50, 50] });
check(!chunk.rim, `an invented chunk beside the object is not a rim: depth ${chunk.rimDepth.toFixed(1)} px, spread ${(chunk.rimSpread * 100).toFixed(0)} %`);
check(chunk.invented[0].fromBox === 2, `and is reported as 2 px outside the box: ${chunk.invented[0].fromBox}`);

// --- a displaced edge -------------------------------------------------------
const shifted = rect(16, 10, 56, 50);
const moved = describe(ref, shifted, W, H, { box: [10, 10, 50, 50] });
check(moved.direction === 'mixed', 'a mask of the right size in the wrong place is neither narrow nor wide');
check(moved.drift > 0.4, `but its edge recovers with tolerance, which is drift: F 2px ${moved.curve[0].f.toFixed(2)} -> 10px ${moved.curve[2].f.toFixed(2)}`);
check(Math.abs(moved.missedShare - moved.extraShare) < 1e-9, 'and it loses exactly what it invents');

// An edge grown ten pixels round the object is not a displaced shape, even
// though it drifts the same way: the areas tell them apart.
const fat = rect(5, 5, 55, 55);
const grownMask = rect(0, 0, 60, 60);
const fattened = describe(fat, grownMask, W, H, { box: [5, 5, 55, 55] });
check(fattened.direction === 'wide', 'a fatter edge reads as wide');
check(fattened.rim, `and is a rim however deep it is: depth ${fattened.rimDepth.toFixed(1)} px, spread ${(fattened.rimSpread * 100).toFixed(0)} %`);
check(fattened.sizeRatio > 1.15, `its extra area is the tell: ${fattened.sizeRatio.toFixed(2)} times the reference`);
check(
  diagnosisLines(fattened).some((l) => l.includes('fatter edge')),
  'so the report says fatter edge, not displaced',
);
check(
  diagnosisLines(moved).some((l) => l.includes('displaced')),
  'while a same-size answer in the wrong place is reported as displaced',
);

// --- the gates --------------------------------------------------------------
const gates = { wholeShare: 0.6, subjectFill: 0.25, fits: 1.1 };
const gateRows = gateReport({ share: 0.71, fill: 0.3, fits: 1.28 }, gates);
check(gateRows[0].passes && gateRows[1].passes && !gateRows[2].passes, 'share and fill pass, FITS is what blocked the subject');
check(flipTo(gateRows[2]) === 1.279, `FITS would have to be at most ${flipTo(gateRows[2])} to let this case through`);
check(flipTo(gateRows[0]) === 0.711, `a share just short would need ${flipTo(gateRows[0])}`);
check(!gateReport({ share: 0.59, fill: 0.3, fits: 1.0 }, gates)[0].passes, 'a share below the gate is not a pass');

// --- the printed report -----------------------------------------------------
// A lost corner, on a box the tool did route to the pointer pass: the report
// has to say which way, where, and which gate handed it there.
const routed = gateReport({ share: 0.71, fill: 0.3, fits: 1.28 }, gates);
const lines = diagnosisLines(narrowed, { gates: { rows: routed, looksLikeSubject: 0.93 }, tolPx: 4 });
check(lines[0].includes('narrow') && lines[0].includes('missed 6 %'), `the first line names the direction and the share: ${lines[0].trim()}`);
check(lines[1].includes('missing 6 % at bottom right, inside the box'), `the missing piece carries where it is: ${lines[1].trim()}`);
check(lines.some((l) => l.includes('FITS 1.28 <= 1.1 fail')), 'the gate line shows each measured value beside its limit');
check(lines.some((l) => l.includes('the pointer pass answered')), 'and which pass answered');
check(lines.some((l) => l.includes('FITS 1.1 -> 1.279')), 'and the one value that would route it differently');
check(lines.every((l) => !/NaN|undefined|null/.test(l)), `no line leaks a missing value: ${lines.filter((l) => /NaN|undefined|null/.test(l)).join(' | ') || 'none'}`);

// A case with no gates and nothing invented must not print a rim line or a
// routing line: Select Subject has neither.
const subjectOnly = diagnosisLines(narrowed);
// 'rim' on its own would also match "trim": the line label is what is checked.
check(!subjectOnly.some((l) => l.trimStart().startsWith('rim:')), 'no rim line when nothing was invented');
check(!subjectOnly.some((l) => l.includes('pointer pass')), 'no routing line without a box');

// A perfect answer gets one line and no advice.
const perfect = diagnosisLines(describe(ref, ref, W, H, { box: [10, 10, 50, 50] }));
check(perfect.length === 1 && perfect[0].includes('match'), `an exact answer is one line saying so: ${perfect[0].trim()}`);

console.log(failures ? `\n${failures} FAILED` : '\nALL PASS');
process.exit(failures ? 1 : 0);
