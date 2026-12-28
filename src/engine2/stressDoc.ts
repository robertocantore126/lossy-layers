import { BLEND_MODES, type BlendMode, type DocState, type Layer } from '../core/types';
import { TiledSurface, TILE, type Tile } from '../core/tiles/surface';
import { attachSurface } from '../core/tiles/layer';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let nextTileId = 1_000_000;

/** Create a procedural 256x256 ImageBitmap tile (either opaque or with alpha shape). */
async function makeProceduralTile(kind: number, r0: number, g0: number, b0: number, opaque: boolean): Promise<Tile> {
  const c = new OffscreenCanvas(TILE, TILE);
  const g = c.getContext('2d')!;
  if (opaque) {
    const grad = g.createLinearGradient(0, 0, TILE, TILE);
    grad.addColorStop(0, `rgb(${r0},${g0},${b0})`);
    grad.addColorStop(1, `rgb(${(r0 + 80) & 255},${(g0 + 50) & 255},${(b0 + 110) & 255})`);
    g.fillStyle = grad;
    g.fillRect(0, 0, TILE, TILE);
    g.fillStyle = `rgba(${255 - r0},${255 - g0},${255 - b0},0.35)`;
    g.fillRect(32, 32, 192, 192);
  } else {
    g.clearRect(0, 0, TILE, TILE);
    const grad = g.createRadialGradient(128, 128, 12, 128, 128, 118);
    grad.addColorStop(0, `rgba(${r0},${g0},${b0},1)`);
    grad.addColorStop(0.75, `rgba(${(r0 + 60) & 255},${(g0 + 90) & 255},${(b0 + 40) & 255},0.85)`);
    grad.addColorStop(1, `rgba(${r0},${g0},${b0},0)`);
    g.fillStyle = grad;
    if (kind % 3 === 0) {
      g.beginPath();
      g.arc(128, 128, 116, 0, Math.PI * 2);
      g.fill();
    } else if (kind % 3 === 1) {
      g.beginPath();
      g.roundRect(18, 28, 220, 200, 36);
      g.fill();
    } else {
      g.beginPath();
      g.moveTo(128, 14);
      g.lineTo(242, 232);
      g.lineTo(14, 232);
      g.closePath();
      g.fill();
    }
  }
  const hot = await createImageBitmap(c);
  return {
    id: nextTileId++,
    width: TILE,
    height: TILE,
    hot,
    opaque,
    pins: 0,
    secondChance: true,
  };
}

/** Create a procedural 256x256 mask tile (alpha-only gradient/shape). */
async function makeMaskTile(kind: number): Promise<Tile> {
  const c = new OffscreenCanvas(TILE, TILE);
  const g = c.getContext('2d')!;
  g.clearRect(0, 0, TILE, TILE);
  if (kind % 2 === 0) {
    const grad = g.createLinearGradient(0, 0, TILE, 0);
    grad.addColorStop(0, 'rgba(255,255,255,0)');
    grad.addColorStop(0.25, 'rgba(255,255,255,1)');
    grad.addColorStop(0.85, 'rgba(255,255,255,0.6)');
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grad;
    g.fillRect(0, 0, TILE, TILE);
  } else {
    const grad = g.createRadialGradient(128, 128, 20, 128, 128, 124);
    grad.addColorStop(0, 'rgba(255,255,255,1)');
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grad;
    g.fillRect(0, 0, TILE, TILE);
  }
  const hot = await createImageBitmap(c);
  return {
    id: nextTileId++,
    width: TILE,
    height: TILE,
    hot,
    opaque: false,
    pins: 0,
    secondChance: true,
  };
}

function makeSurfaceFromTile(w: number, h: number, tile: Tile, fill = 0): TiledSurface {
  const s = new TiledSurface(w, h, fill);
  const rows = Math.ceil(s.height / TILE);
  for (let ty = 0; ty < rows; ty++) {
    for (let tx = 0; tx < s.cols; tx++) {
      s.tiles.set(ty * s.cols + tx, tile);
    }
  }
  s.tilesVersion++;
  return s;
}

export interface GeneratedStressDoc {
  doc: DocState;
  summary: {
    layers: number;
    docWidth: number;
    docHeight: number;
    masked: number;
    clipped: number;
    rotated: number;
    nonNormalBlend: number;
    opaqueBackgrounds: number;
  };
}

/**
 * Generate a deterministic N-layer document exercising all 17 BLEND_MODES,
 * opacity, masks, clipping chains, uniform & non-uniform scale, rotation,
 * varied layer sizes, and opaque occluders (no effects or adjustments).
 */
export async function generateEngine2StressDoc(
  layerCount = 4096,
  docWidth = 4096,
  docHeight = 4096,
  seed = 20261228,
): Promise<GeneratedStressDoc> {
  const rand = mulberry32(seed);

  // Build a shared pool of procedural tiles so 4,096 layers build quickly and stay within GPU/RAM budgets.
  const shapeTiles: Tile[] = [];
  const opaqueTiles: Tile[] = [];
  const maskTiles: Tile[] = [];
  for (let i = 0; i < 32; i++) {
    shapeTiles.push(
      await makeProceduralTile(i, Math.floor(rand() * 255), Math.floor(rand() * 255), Math.floor(rand() * 255), false),
    );
  }
  for (let i = 0; i < 8; i++) {
    opaqueTiles.push(
      await makeProceduralTile(i, Math.floor(rand() * 220), Math.floor(rand() * 220), Math.floor(rand() * 220), true),
    );
  }
  for (let i = 0; i < 4; i++) {
    maskTiles.push(await makeMaskTile(i));
  }

  const layers: Layer[] = [];
  let masked = 0;
  let clipped = 0;
  let rotated = 0;
  let nonNormalBlend = 0;
  let opaqueBackgrounds = 0;

  // Track whether the previous layer can serve as a clipping base.
  let canClip = false;

  for (let i = 0; i < layerCount; i++) {
    const id = i + 1;
    // Periodically insert a full-canvas or large opaque backdrop to exercise opaque occlusion.
    const isLargeOpaque = i === 0 || (i > 0 && i % 1024 === 0);
    let surfW: number;
    let surfH: number;
    let scaleX = 1;
    let scaleY = 1;
    let rotation = 0;
    let x = 0;
    let y = 0;
    let opacity = 1;
    let blend: BlendMode = 'source-over';
    let clip = false;
    let surface: TiledSurface;
    let maskSurface: TiledSurface | undefined;

    if (isLargeOpaque) {
      surfW = 512;
      surfH = 512;
      scaleX = docWidth / surfW;
      scaleY = docHeight / surfH;
      if (i === 0) {
        x = 0;
        y = 0;
      } else {
        // Large partial opaque cover (half-canvas) so some tiles are occluded and others aren't.
        scaleX *= 0.55;
        scaleY *= 0.55;
        x = Math.floor(rand() * (docWidth * 0.45));
        y = Math.floor(rand() * (docHeight * 0.45));
      }
      const tile = opaqueTiles[opaqueBackgrounds % opaqueTiles.length]!;
      surface = makeSurfaceFromTile(surfW, surfH, tile, 0xff808080);
      opaqueBackgrounds++;
      canClip = true;
    } else {
      // Varied sizes: small stickers, medium blocks, and occasional large panels.
      const sizeRoll = rand();
      if (sizeRoll < 0.65) {
        surfW = 256;
        surfH = 256;
        scaleX = 0.25 + rand() * 0.9;
        scaleY = rand() < 0.3 ? 0.25 + rand() * 0.9 : scaleX;
      } else if (sizeRoll < 0.92) {
        surfW = 512;
        surfH = 512;
        scaleX = 0.5 + rand() * 1.1;
        scaleY = rand() < 0.3 ? 0.5 + rand() * 1.1 : scaleX;
      } else {
        surfW = 512;
        surfH = 512;
        scaleX = 1.5 + rand() * 2.0;
        scaleY = 1.5 + rand() * 2.0;
      }

      if (rand() < 0.28) {
        rotation = (rand() - 0.5) * Math.PI * 1.5;
        rotated++;
      }

      x = Math.floor(rand() * (docWidth - 64)) - 32;
      y = Math.floor(rand() * (docHeight - 64)) - 32;
      opacity = rand() < 0.45 ? 1 : 0.25 + rand() * 0.7;

      // Exercise all 17 BLEND_MODES deterministically and randomly.
      if (i < BLEND_MODES.length * 4) {
        blend = BLEND_MODES[i % BLEND_MODES.length]!;
      } else if (rand() < 0.35) {
        blend = BLEND_MODES[1 + Math.floor(rand() * (BLEND_MODES.length - 1))]!;
      }
      if (blend !== 'source-over') nonNormalBlend++;

      // Clipping chains (~10% of layers).
      if (canClip && rand() < 0.1) {
        clip = true;
        clipped++;
        // Place clipped layer near the base layer so clipping is visually obvious.
        const base = layers[layers.length - 1]!;
        x = base.x + Math.floor((rand() - 0.5) * 160);
        y = base.y + Math.floor((rand() - 0.5) * 160);
      } else {
        canClip = true;
      }

      const tile = shapeTiles[Math.floor(rand() * shapeTiles.length)]!;
      surface = makeSurfaceFromTile(surfW, surfH, tile, 0);

      // Masks (~15% of layers).
      if (rand() < 0.15) {
        const mTile = maskTiles[Math.floor(rand() * maskTiles.length)]!;
        maskSurface = makeSurfaceFromTile(surfW, surfH, mTile, 0);
        masked++;
      }
    }

    const layer = attachSurface(
      {
        id,
        name: `Layer ${id}`,
        kind: 'image',
        canvas: surface.identity,
        x,
        y,
        scaleX,
        scaleY,
        rotation,
        opacity,
        blend,
        visible: true,
        locked: false,
        lockAlpha: false,
        mask: maskSurface ? maskSurface.identity : null,
        maskEnabled: !!maskSurface,
        clip,
        styles: null,
      } as Layer,
      surface,
      maskSurface,
    );
    layers.push(layer);
  }

  return {
    doc: {
      width: docWidth,
      height: docHeight,
      matte: '#1e242c',
      layers,
      activeId: layers[0]?.id ?? null,
    },
    summary: {
      layers: layers.length,
      docWidth,
      docHeight,
      masked,
      clipped,
      rotated,
      nonNormalBlend,
      opaqueBackgrounds,
    },
  };
}
