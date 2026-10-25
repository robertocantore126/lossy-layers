/*
 * Reference selections from Photoshop, for the object-selection bench.
 *
 * WHAT IT DOES
 *   Saves the active document's current selection as a greyscale PNG mask
 *   (white = selected) into OUTPUT, and records the case in manifest.txt so
 *   the bench can find it.
 *
 * WHY IT TAKES THE ACTIVE SELECTION RATHER THAN RUNNING THE TOOL
 *   Photoshop exposes Select Subject to scripting, but it exposes no way at
 *   all to drive the Object Selection *tool* with a box: that gesture is
 *   interactive. Rather than guess at a command id that changes between
 *   versions, this script saves whatever selection exists — so it captures
 *   Select Subject and an Object Selection box identically, and it works on
 *   every version that can draw a selection.
 *
 * HOW TO USE
 *   1. Set OUTPUT below. INPUT is unused in this mode; it is there for the
 *      optional batch pass.
 *   2. Open an image in Photoshop.
 *   3. Run the tool you want recorded:
 *        Select > Subject                      -> kind "subject"
 *        Object Selection tool, drag a box     -> kind "box"
 *      Set KIND to match before running the script (or leave it "box" and use
 *      SUBJECT_FOR_SELECT_SUBJECT to switch automatically — see below).
 *   4. File > Scripts > Browse... and pick this file.
 *   Repeat per image. Re-running a case overwrites its manifest line.
 *
 * TIP  Record an Action that runs this script and bind it to a key: the loop
 *      becomes "draw box, press key, next image".
 */

#target photoshop

/** Where masks and manifest.txt are written. Must exist. */
var OUTPUT = new Folder('~/Desktop/selection-bench');

/** "box" or "subject": which selection this run is recording. */
var KIND = 'box';

/**
 * Optional: run Select Subject on every image in INPUT instead of taking the
 * active selection. Leave MODE as "current" for the normal, per-gesture flow.
 */
var MODE = 'current'; // "current" | "batch-subject"
var INPUT = new Folder('~/Desktop/selection-bench/images');

/** Set false to stop the confirmation dialog on every save. */
var CONFIRM = true;

// ---------------------------------------------------------------- selection

/**
 * The active selection, as a PNG mask, plus its bounds.
 *
 * A selection cannot be saved on its own, so it goes through a channel: stored
 * in the source, carried into a copy of the picture, loaded back as a
 * selection there, and painted white over black. Everything after the
 * duplicate happens inside that copy, which is what makes it work — see the
 * note in the function. Verified against Photoshop 26.5 by
 * `scripts/test-ps-export.ps1`, which reads the written file back.
 */
function saveMask(doc, pngFile) {
  // No ruler-unit juggling: `selection.bounds` is read with `.as('px')` where
  // it matters, and changing preferences needs a frontmost document, which is
  // exactly what the work below takes away.
  var channel = null;
  var copy = null;
  var channelName = null;
  try {
    app.activeDocument = doc;
    channel = doc.channels.add();
    channelName = channel.name;
    doc.selection.store(channel, SelectionType.REPLACE);

    // The mask is built in a copy of the picture, and everything below happens
    // inside that one document. Loading a channel into a *different* document
    // is the trap here: the copied channel arrives empty, `selection.load`
    // reports nothing selected, `fill` then paints nothing and the mask comes
    // out solid black. Within a single document the store/load round trip
    // works, and the picture itself is never touched.
    copy = doc.duplicate('lossy mask');
    app.activeDocument = copy;

    var black = new SolidColor();
    black.rgb.hexValue = '000000';
    copy.selection.deselect();
    copy.selection.selectAll();
    copy.selection.fill(black);
    copy.selection.deselect();

    // The stored channel, not a fresh rectangle: the mask keeps the
    // antialiased edge the selection actually had.
    copy.selection.load(copy.channels.getByName(channelName), SelectionType.REPLACE);
    var white = new SolidColor();
    white.rgb.hexValue = 'FFFFFF';
    copy.selection.fill(white);
    copy.selection.deselect();

    // Dropped before saving so the file is a plain black-and-white mask with
    // no transparency for a reader to interpret instead of the picture.
    try { copy.channels.getByName(channelName).remove(); } catch (ignored) {}
    copy.flatten();
    copy.saveAs(pngFile, new PNGSaveOptions(), true, Extension.LOWERCASE);
  } finally {
    if (copy) {
      try { copy.close(SaveOptions.DONOTSAVECHANGES); } catch (ignored) {}
    }
    // Back on the source before touching it: closing the mask document can
    // leave no document frontmost, and Photoshop refuses channel edits then.
    try { app.activeDocument = doc; } catch (ignored) {}
    if (channel) {
      try { channel.remove(); } catch (ignored) {}
    }
  }
}

/** `x0,y0,x1,y1` of the active selection, in pixels, or "-" when there is none. */
function selectionBounds(doc) {
  try {
    var b = doc.selection.bounds;
    return [Math.round(b[0].as('px')), Math.round(b[1].as('px')),
      Math.round(b[2].as('px')), Math.round(b[3].as('px'))].join(',');
  } catch (e) {
    return '-';
  }
}

// ----------------------------------------------------------------- manifest

/** One line per case: image|kind|mask|bounds. A re-run replaces the line. */
function record(fileName, kind, maskName, bounds) {
  if (!OUTPUT.exists) OUTPUT.create();
  var manifest = new File(OUTPUT.fsName + '/manifest.txt');
  var line = fileName + '|' + kind + '|' + maskName + '|' + bounds;
  var kept = [];
  if (manifest.exists) {
    manifest.open('r');
    var text = manifest.read();
    manifest.close();
    var lines = text.split('\n');
    for (var i = 0; i < lines.length; i++) {
      var row = lines[i].replace(/\r$/, '');
      if (!row) continue;
      var name = row.split('|')[0];
      var rowKind = row.split('|')[1];
      if (name === fileName && rowKind === kind) continue;
      kept.push(row);
    }
  }
  kept.push(line);
  manifest.open('w');
  manifest.write(kept.join('\n') + '\n');
  manifest.close();
}

// --------------------------------------------------------------------- main

function exportCurrent() {
  var doc = app.activeDocument;
  if (!doc.selection) {
    alert('No selection in "' + doc.name + '". Draw one first.');
    return;
  }
  if (!OUTPUT.exists) OUTPUT.create();

  var base = doc.name.replace(/\.[^.]+$/, '');
  var maskName = base + '__' + KIND + '.png';
  var bounds = selectionBounds(doc);
  saveMask(doc, new File(OUTPUT.fsName + '/' + maskName));
  record(doc.name, KIND, maskName, bounds);

  if (CONFIRM) {
    alert('Saved ' + maskName + '\nbounds: ' + bounds + '\n\nmanifest: ' + OUTPUT.fsName + '/manifest.txt');
  }
}

function batchSubject() {
  if (!INPUT.exists) {
    alert('INPUT does not exist: ' + INPUT.fsName);
    return;
  }
  var files = INPUT.getFiles(/\.(psd|tif|tiff|png|jpg|jpeg)$/i);
  var done = 0;
  for (var i = 0; i < files.length; i++) {
    var doc = app.open(files[i]);
    try {
      app.activeDocument = doc;
      executeAction(stringIDToTypeID('selectSubject'), new ActionDescriptor(), DialogModes.NO);
      var base = doc.name.replace(/\.[^.]+$/, '');
      var maskName = base + '__subject.png';
      var bounds = selectionBounds(doc);
      saveMask(doc, new File(OUTPUT.fsName + '/' + maskName));
      record(doc.name, 'subject', maskName, bounds);
      done++;
    } catch (e) {
      // Recorded rather than thrown: one image without a subject must not stop
      // the batch.
      $.writeln('skipped ' + doc.name + ': ' + e.message);
    }
    doc.close(SaveOptions.DONOTSAVECHANGES);
  }
  alert('Saved ' + done + ' of ' + files.length + ' masks to ' + OUTPUT.fsName);
}

// The test harness (scripts/test-ps-export.ps1) evals this file to reach
// `saveMask` without exporting anything, so the main pass only runs when
// nothing has asked it not to.
if (typeof __psExportNoAutoRun === 'undefined') {
  if (MODE === 'batch-subject') {
    batchSubject();
  } else {
    exportCurrent();
  }
}
