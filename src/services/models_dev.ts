import { isTestRuntime } from '../crypto';
import { providerId } from '../engine/providers';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { providers as fallbackSnapshot } from '@opencode-ai/models/snapshot';

export interface ModelsDevModelCost {
  input?: number;
  output?: number;
  cache_read?: number;
}

export interface ModelsDevModelLimit {
  context?: number;
  output?: number;
}

export interface ModelsDevModalities {
  input: string[];
  output: string[];
}

export interface ModelsDevModel {
  id: string;
  name?: string;
  description?: string;
  family?: string;
  attachment?: boolean;
  reasoning?: boolean;
  reasoning_options?: any[];
  tool_call?: boolean;
  structured_output?: boolean;
  temperature?: boolean;
  modalities?: ModelsDevModalities;
  open_weights?: boolean;
  limit?: ModelsDevModelLimit;
  cost?: ModelsDevModelCost;
  canonical_model_id?: string;
}

export interface ModelsDevProvider {
  id: string;
  name?: string;
  api?: string;
  doc?: string;
  models?: Record<string, ModelsDevModel>;
}

export interface EnrichedModelMetadata {
  name: string;
  description?: string;
  family?: string;
  modalities: ModelsDevModalities;
  limit: ModelsDevModelLimit;
  cost: ModelsDevModelCost;
  reasoning: boolean;
  reasoning_options?: any[];
  toolCall: boolean;
  structuredOutput?: boolean;
  attachment: boolean;
  temperature: boolean;
  openWeights?: boolean;
  releaseDate?: string;
  lastUpdated?: string;
  knowledge?: string;
  canonicalModelId?: string;
  sourceProvider?: string;
  providerLogoUrl: string;
  rawMetadata?: any;
}

// Next to the database; an in-memory database (tests) keeps the cache in the OS temp dir.
const dbPathEnv = process.env.CAPY_DB_PATH;
const dataDir = !dbPathEnv
  ? path.resolve(process.cwd(), 'data')
  : dbPathEnv === ':memory:'
    ? os.tmpdir()
    : path.dirname(dbPathEnv);
const CACHE_FILE = path.resolve(dataDir, 'models_dev_cache.json');
const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

let inMemoryCatalog: Record<string, ModelsDevProvider> | null = null;
let lastFetchTime = 0;

/**
 * Returns the SVG logo URL from models.dev for a given provider
 */
export function getProviderLogoUrl(provider: string): string {
  const norm = providerId(provider);
  return `https://models.dev/logos/${norm}.svg`;
}

/**
 * Loads cached catalog from disk if valid
 */
function loadDiskCache(): Record<string, ModelsDevProvider> | null {
  try {
    if (!fs.existsSync(CACHE_FILE)) return null;
    const stat = fs.statSync(CACHE_FILE);
    if (Date.now() - stat.mtimeMs > CACHE_TTL_MS) return null;
    const content = fs.readFileSync(CACHE_FILE, 'utf-8');
    const parsed = readCatalog(JSON.parse(content));
    if (parsed && typeof parsed === 'object') {
      return parsed;
    }
  } catch {}
  return null;
}

/**
 * Saves catalog to disk cache safely
 */
function saveDiskCache(data: Record<string, ModelsDevProvider>): void {
  try {
    const dir = path.dirname(CACHE_FILE);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(CACHE_FILE, JSON.stringify(data), 'utf-8');
  } catch {}
}

/**
 * Converts snapshot into models.dev provider catalog format as offline fallback
 */
function getSnapshotFallback(): Record<string, ModelsDevProvider> {
  const catalog: Record<string, ModelsDevProvider> = {};
  try {
    for (const [pId, pData] of Object.entries(fallbackSnapshot as any)) {
      const prov = pData as any;
      catalog[pId] = {
        id: prov.id || pId,
        name: prov.name || pId,
        api: prov.api,
        doc: prov.doc,
        models: prov.models || {},
      };
    }
  } catch {}
  return catalog;
}

/**
 * A catalog that can be trusted to replace the one in use, or null. Prices, permissions and reasoning levels
 * depend on it: an error page or an empty answer must not take its place, and broken entries are left out.
 */
export function readCatalog(data: unknown): Record<string, ModelsDevProvider> | null {
  const isObject = (v: unknown): v is Record<string, any> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  if (!isObject(data)) return null;
  const catalog: Record<string, ModelsDevProvider> = {};
  for (const [id, provider] of Object.entries(data)) {
    if (!isObject(provider) || !isObject(provider.models)) continue;
    const models = Object.entries(provider.models).filter(([, m]) => isObject(m) && (m.canonical_model_id === undefined || typeof m.canonical_model_id === 'string'));
    catalog[id] = { ...provider, id: provider.id || id, models: Object.fromEntries(models) } as ModelsDevProvider;
  }
  const complete = ['openai', 'anthropic', 'google', 'openrouter'].every((id) => Object.keys(catalog[id]?.models ?? {}).length > 0);
  return complete ? catalog : null;
}

/**
 * Fetches the live catalog from https://models.dev/api.json?type=all with offline fallback
 */
export async function getModelsDevCatalog(forceRefresh = false): Promise<Record<string, ModelsDevProvider>> {
  // Tests must not depend on what models.dev lists today
  if (isTestRuntime()) return (inMemoryCatalog ??= getSnapshotFallback());
  const now = Date.now();

  if (!forceRefresh && inMemoryCatalog && (now - lastFetchTime < CACHE_TTL_MS)) {
    return inMemoryCatalog;
  }

  // Check disk cache if not forced
  if (!forceRefresh) {
    const disk = loadDiskCache();
    if (disk) {
      inMemoryCatalog = disk;
      lastFetchTime = now;
      return disk;
    }
  }

  try {
    // Attempt live network fetch with 5-second timeout
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 6000);
    const res = await fetch('https://models.dev/api.json?type=all', {
      signal: controller.signal,
      headers: {
        'Accept': 'application/json',
        'User-Agent': 'CapyLLM/1.0 (models.dev sync)',
      },
    });
    clearTimeout(timeout);

    if (res.ok) {
      const data = readCatalog(await res.json());
      if (data) {
        inMemoryCatalog = data;
        lastFetchTime = now;
        saveDiskCache(data);
        return data;
      }
    }
  } catch (err) {
    // Network or timeout error - gracefully fall back
  }

  // Try expired disk cache or offline snapshot
  if (fs.existsSync(CACHE_FILE)) {
    try {
      const raw = fs.readFileSync(CACHE_FILE, 'utf-8');
      const parsed = readCatalog(JSON.parse(raw));
      if (parsed) {
        inMemoryCatalog = parsed;
        lastFetchTime = now;
        return parsed;
      }
    } catch {}
  }

  inMemoryCatalog = getSnapshotFallback();
  lastFetchTime = now;
  return inMemoryCatalog;
}

/**
 * Look up enriched metadata for a model from models.dev
 */
export async function getEnrichedModelMetadata(
  provider: string,
  modelId: string
): Promise<EnrichedModelMetadata | null> {
  const catalog = await getModelsDevCatalog();
  const normProvider = providerId(provider);
  const cleanModel = (modelId || '').trim();
  const lowerModel = cleanModel.toLowerCase();

  const prov = catalog[normProvider];
  let foundModel: ModelsDevModel | undefined = prov?.models?.[cleanModel] || prov?.models?.[lowerModel];

  // If not found in provider specific section, search for model across OpenRouter or canonical lab
  if (!foundModel) {
    // Check openrouter
    if (catalog.openrouter?.models?.[cleanModel]) {
      foundModel = catalog.openrouter.models[cleanModel];
    } else if (catalog.openrouter?.models?.[lowerModel]) {
      foundModel = catalog.openrouter.models[lowerModel];
    }
  }

  // Search case-insensitive or stripped prefixes across all providers
  if (!foundModel) {
    for (const p of Object.values(catalog)) {
      if (!p.models) continue;
      for (const [mKey, mVal] of Object.entries(p.models)) {
        if (mKey.toLowerCase() === lowerModel || mVal.id?.toLowerCase() === lowerModel) {
          foundModel = mVal;
          break;
        }
      }
      if (foundModel) break;
    }
  }

  if (!foundModel) {
    return null;
  }

  const modalities: ModelsDevModalities = {
    input: foundModel.modalities?.input || ['text'],
    output: foundModel.modalities?.output || ['text'],
  };

  const limit: ModelsDevModelLimit = {
    context: foundModel.limit?.context,
    output: foundModel.limit?.output,
  };

  const cost: ModelsDevModelCost = {
    input: foundModel.cost?.input !== undefined ? foundModel.cost.input : undefined,
    output: foundModel.cost?.output !== undefined ? foundModel.cost.output : undefined,
    cache_read: foundModel.cost?.cache_read !== undefined ? foundModel.cost.cache_read : undefined,
  };

  return {
    name: foundModel.name || cleanModel,
    description: foundModel.description,
    family: foundModel.family,
    modalities,
    limit,
    cost,
    reasoning: Boolean(foundModel.reasoning),
    reasoning_options: foundModel.reasoning_options,
    toolCall: Boolean(foundModel.tool_call),
    structuredOutput: Boolean(foundModel.structured_output),
    attachment: Boolean(foundModel.attachment),
    temperature: foundModel.temperature !== false,
    openWeights: foundModel.open_weights,
    releaseDate: (foundModel as any).release_date,
    lastUpdated: (foundModel as any).last_updated,
    knowledge: (foundModel as any).knowledge,
    canonicalModelId: foundModel.canonical_model_id,
    sourceProvider: normProvider,
    providerLogoUrl: getProviderLogoUrl(normProvider),
    rawMetadata: foundModel,
  };
}


// ---------------------------------------------------------------------------
// Synchronous, in-memory price lookup (no network, no disk) used on the request path.
// Uses the live catalog when it has been loaded, otherwise the bundled snapshot.
// ---------------------------------------------------------------------------

export interface CatalogPrice {
  inputPer1M: number;
  outputPer1M: number;
  cacheReadPer1M?: number;
}

interface PriceIndex {
  byProvider: Map<string, Map<string, CatalogPrice>>;
  global: Map<string, CatalogPrice>;
  memo: Map<string, CatalogPrice | null>;
}

const priceIndexes = new WeakMap<object, PriceIndex>();

function buildPriceIndex(catalog: Record<string, ModelsDevProvider>): PriceIndex {
  const byProvider = new Map<string, Map<string, CatalogPrice>>();
  const global = new Map<string, CatalogPrice>();
  for (const [pKey, prov] of Object.entries(catalog)) {
    const models = prov?.models;
    if (!models) continue;
    const m = new Map<string, CatalogPrice>();
    for (const [mKey, model] of Object.entries(models)) {
      const cost = model?.cost;
      if (!cost || typeof cost.input !== 'number' || typeof cost.output !== 'number') continue;
      const price: CatalogPrice = {
        inputPer1M: cost.input,
        outputPer1M: cost.output,
        cacheReadPer1M: typeof cost.cache_read === 'number' ? cost.cache_read : undefined,
      };
      const lower = mKey.toLowerCase();
      m.set(lower, price);
      if (!global.has(lower)) global.set(lower, price);
      const slash = lower.indexOf('/');
      if (slash !== -1) {
        const stripped = lower.slice(slash + 1);
        if (!m.has(stripped)) m.set(stripped, price);
        if (!global.has(stripped)) global.set(stripped, price);
      }
    }
    byProvider.set(pKey.toLowerCase(), m);
  }
  return { byProvider, global, memo: new Map() };
}

/** The live catalog when it has been loaded, otherwise the bundled snapshot. No network, no disk. */
export function currentCatalog(): Record<string, ModelsDevProvider> {
  return inMemoryCatalog || (fallbackSnapshot as any as Record<string, ModelsDevProvider>);
}

function currentPriceIndex(): PriceIndex {
  const catalog = currentCatalog();
  let idx = priceIndexes.get(catalog);
  if (!idx) {
    idx = buildPriceIndex(catalog);
    priceIndexes.set(catalog, idx);
  }
  return idx;
}

/**
 * Returns the models.dev list price (USD per 1M tokens) for a provider/model, or null when the
 * model is not in the catalog or has no price. Provider-specific entries win over a global match.
 */
export function lookupCatalogPrice(provider: string | undefined, modelId: string): CatalogPrice | null {
  if (!modelId) return null;
  const idx = currentPriceIndex();
  const memoKey = `${(provider || '').toLowerCase()}|${modelId.toLowerCase()}`;
  const cached = idx.memo.get(memoKey);
  if (cached !== undefined) return cached;

  const lower = modelId.toLowerCase().trim();
  const slash = lower.indexOf('/');
  const stripped = slash !== -1 ? lower.slice(slash + 1) : lower;
  let found: CatalogPrice | null = null;

  if (provider) {
    const norm = providerId(provider);
    const pm = idx.byProvider.get(norm) || idx.byProvider.get(provider.toLowerCase());
    if (pm) found = pm.get(lower) || pm.get(stripped) || null;
  }
  if (!found) found = idx.global.get(lower) || idx.global.get(stripped) || null;

  idx.memo.set(memoKey, found);
  return found;
}
