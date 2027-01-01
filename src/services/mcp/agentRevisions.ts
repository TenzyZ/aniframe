/**
 * Per-document chain of revisions created by agents' own paint edits, so compatible edits sent
 * together from one revision are all accepted without painting over anything the artist changed.
 */

type Args = Record<string, unknown>;

const MAX_CHAIN_LENGTH = 64;

export interface AgentRevisionLink {
  from: string;
  to: string;
  clientId: string | undefined;
  layers: readonly string[];
}

export interface PaintLayerScope {
  targetLayers: string[];
  boundaryLayers: string[];
  readsAllLayers: boolean;
}

interface DocChain {
  links: AgentRevisionLink[];
  /** Artist input count when the latest link was recorded; any later artist input breaks the chain. */
  artistInputs: number;
}

const chains = new Map<string, DocChain>();

const normalizeClient = (clientId?: string): string | undefined => (clientId && clientId.length > 0 ? clientId : undefined);

function namedLayer(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 && !value.startsWith('$') ? value : null;
}

function regionScope(region: unknown): { boundaryLayers: string[]; readsAllLayers: boolean } | null {
  if (typeof region !== 'object' || region === null) return { boundaryLayers: [], readsAllLayers: false };
  const r = region as { shape?: unknown; allLayers?: unknown; boundaryLayerId?: unknown; reference?: unknown };
  if (r.shape !== 'magic_wand') return { boundaryLayers: [], readsAllLayers: false };
  if (r.boundaryLayerId !== undefined) {
    const boundary = namedLayer(r.boundaryLayerId);
    if (!boundary) return null;
    return { boundaryLayers: [boundary], readsAllLayers: false };
  }
  return { boundaryLayers: [], readsAllLayers: r.allLayers === true || r.reference === true };
}

/**
 * Tools that only paint on named layers may ride an unbroken agent revision chain.
 * Tools that change timing, order, structure or files return null and stay strict.
 */
export function paintLayerScope(tool: string, args: Args, allowBatch = true): PaintLayerScope | null {
  switch (tool) {
    case 'draw_strokes':
    case 'draw_path':
    case 'draw_shape':
    case 'fill_polygon':
    case 'retouch_stroke': {
      const target = namedLayer(args.layerId);
      return target ? { targetLayers: [target], boundaryLayers: [], readsAllLayers: false } : null;
    }

    case 'fill_area':
    case 'fill_enclosed': {
      const target = namedLayer(args.layerId);
      if (!target) return null;
      const boundary = args.boundaryLayerId === undefined ? null : namedLayer(args.boundaryLayerId);
      if (args.boundaryLayerId !== undefined && !boundary) return null;
      return {
        targetLayers: [target],
        boundaryLayers: boundary ? [boundary] : [],
        readsAllLayers: args.reference === true || (boundary === null && args.referAllLayers !== false),
      };
    }

    case 'gradient_fill':
    case 'layer_adjust': {
      const target = namedLayer(args.layerId);
      if (!target) return null;
      const scope = regionScope(args.region);
      return scope ? { targetLayers: [target], ...scope } : null;
    }

    case 'region_edit': {
      if (args.action === 'move_to_new_layer') return null;
      const target = namedLayer(args.layerId);
      if (!target) return null;
      const scope = regionScope(args.region);
      return scope ? { targetLayers: [target], ...scope } : null;
    }

    case 'vector_draw': {
      if (args.newLayer !== undefined) return null;
      const target = namedLayer(args.layerId);
      return target ? { targetLayers: [target], boundaryLayers: [], readsAllLayers: false } : null;
    }

    case 'regions_fill': {
      if (args.newLayer !== undefined) return null;
      const target = namedLayer(args.layerId) ?? namedLayer(args.targetLayerId);
      if (!target) return null;
      const boundaryLayers: string[] = [];
      for (const [key, value] of Object.entries(args)) {
        if (key === 'layerId' || key === 'targetLayerId' || !key.endsWith('LayerId') || value === undefined) continue;
        const id = namedLayer(value);
        if (!id) return null;
        if (!boundaryLayers.includes(id)) boundaryLayers.push(id);
      }
      return { targetLayers: [target], boundaryLayers, readsAllLayers: false };
    }

    case 'batch_edit': {
      if (!allowBatch || !Array.isArray(args.steps) || args.steps.length === 0) return null;
      const targets = new Set<string>();
      const boundaries = new Set<string>();
      let readsAllLayers = false;
      for (const step of args.steps as Array<{ tool?: unknown; arguments?: unknown }>) {
        if (typeof step?.tool !== 'string' || typeof step.arguments !== 'object' || step.arguments === null) return null;
        const inner = paintLayerScope(step.tool, step.arguments as Args, false);
        if (!inner) return null;
        for (const id of inner.targetLayers) targets.add(id);
        for (const id of inner.boundaryLayers) boundaries.add(id);
        if (inner.readsAllLayers) readsAllLayers = true;
      }
      return { targetLayers: [...targets], boundaryLayers: [...boundaries], readsAllLayers };
    }

    default:
      return null;
  }
}

export function recordAgentRevision(
  docId: string,
  entry: { from: string; to: string; clientId: string | undefined; layers: readonly string[]; artistInputs: number }
): void {
  if (entry.from === entry.to) return;
  const link: AgentRevisionLink = {
    from: entry.from,
    to: entry.to,
    clientId: normalizeClient(entry.clientId),
    layers: [...new Set(entry.layers)],
  };
  const current = chains.get(docId);
  const continuous =
    current !== undefined
    && current.links.length > 0
    && current.links[current.links.length - 1].to === link.from
    && current.artistInputs === entry.artistInputs;
  const links = continuous ? [...current.links, link].slice(-MAX_CHAIN_LENGTH) : [link];
  chains.set(docId, { links, artistInputs: entry.artistInputs });
}

export function breakAgentRevisions(docId: string): void {
  chains.delete(docId);
}

export function snapshotRevisionChain(docId: string): DocChain | null {
  const current = chains.get(docId);
  return current ? { links: [...current.links], artistInputs: current.artistInputs } : null;
}

export function restoreRevisionChain(docId: string, snapshot: DocChain | null): void {
  if (snapshot) chains.set(docId, { links: [...snapshot.links], artistInputs: snapshot.artistInputs });
  else chains.delete(docId);
}

/**
 * Shared stale check for both the dispatcher and live view: exact match always passes, and a prior
 * revision passes only across an unbroken chain of compatible agent paint edits.
 */
export function isRevisionAccepted(params: {
  docId: string;
  expectedRevision: unknown;
  currentRevision: string;
  tool: string;
  args: Args;
  clientId: string | undefined;
  artistInputs: number;
}): boolean {
  const { docId, expectedRevision, currentRevision, tool, args, artistInputs } = params;
  if (typeof expectedRevision !== 'string') return false;
  if (expectedRevision === currentRevision) return true;

  const scope = paintLayerScope(tool, args);
  if (!scope) return false;

  const chain = chains.get(docId);
  if (!chain || chain.links.length === 0) return false;
  if (chain.links[chain.links.length - 1].to !== currentRevision) return false;
  if (chain.artistInputs !== artistInputs) return false;

  const caller = normalizeClient(params.clientId);
  const touched = new Set([...scope.targetLayers, ...scope.boundaryLayers]);
  let wanted = currentRevision;
  for (let i = chain.links.length - 1; i >= 0; i--) {
    const link = chain.links[i];
    if (link.to !== wanted) return false;
    if (link.clientId !== caller) {
      if (scope.readsAllLayers) return false;
      if (link.layers.some((id) => touched.has(id))) return false;
    }
    wanted = link.from;
    if (wanted === expectedRevision) return true;
  }
  return false;
}
