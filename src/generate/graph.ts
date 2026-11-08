/** ComfyUI's API format: node id → class and inputs; a link is [node id, output slot]. */
export type Graph = Record<string, { class_type: string; inputs: Record<string, unknown> }>;

export type GenerateMode = 'text' | 'image' | 'inpaint';

export interface SamplerSettings {
  checkpoint: string;
  prompt: string;
  negative: string;
  seed: number;
  steps: number;
  cfg: number;
  /** How far the sampler may move from the source; 1 for text to image. */
  denoise: number;
}

export type GraphSource =
  | { mode: 'text'; width: number; height: number }
  | { mode: 'image'; image: string }
  | { mode: 'inpaint'; image: string; mask: string };

/** The node whose image is the result. */
export const OUTPUT_NODE = '7';

/**
 * One graph for the three modes: only where the latent comes from changes.
 * PreviewImage saves to ComfyUI's temp folder, so edits made here do not pile
 * up in the person's output folder.
 */
export function buildGraph(s: SamplerSettings, source: GraphSource): Graph {
  const graph: Graph = {
    '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: s.checkpoint } },
    '2': { class_type: 'CLIPTextEncode', inputs: { text: s.prompt, clip: ['1', 1] } },
    '3': { class_type: 'CLIPTextEncode', inputs: { text: s.negative, clip: ['1', 1] } },
  };
  let latent: [string, number] = ['4', 0];
  if (source.mode === 'text') {
    graph['4'] = { class_type: 'EmptyLatentImage', inputs: { width: source.width, height: source.height, batch_size: 1 } };
  } else {
    graph['10'] = { class_type: 'LoadImage', inputs: { image: source.image } };
    graph['4'] = { class_type: 'VAEEncode', inputs: { pixels: ['10', 0], vae: ['1', 2] } };
  }
  if (source.mode === 'inpaint') {
    graph['11'] = { class_type: 'LoadImageMask', inputs: { image: source.mask, channel: 'red' } };
    graph['12'] = { class_type: 'SetLatentNoiseMask', inputs: { samples: ['4', 0], mask: ['11', 0] } };
    latent = ['12', 0];
  }
  graph['5'] = {
    class_type: 'KSampler',
    inputs: {
      model: ['1', 0], positive: ['2', 0], negative: ['3', 0], latent_image: latent,
      seed: s.seed, steps: s.steps, cfg: s.cfg, sampler_name: 'dpmpp_2m', scheduler: 'karras',
      denoise: source.mode === 'text' ? 1 : s.denoise,
    },
  };
  graph['6'] = { class_type: 'VAEDecode', inputs: { samples: ['5', 0], vae: ['1', 2] } };
  graph[OUTPUT_NODE] = { class_type: 'PreviewImage', inputs: { images: ['6', 0] } };
  return graph;
}
