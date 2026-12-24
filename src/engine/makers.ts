import { currentCatalog, type ModelsDevProvider } from '../services/models_dev';
import { ADDRESSES, providerId, isAddressOf } from './providers';

/**
 * Who makes a model, read from models.dev: `canonical_model_id` is "maker/model" whoever resells it. A CapyKey
 * limited to "openai/*" relies on this, so nothing is guessed from the name of a model.
 */
interface Makers {
  byModel: Map<string, string>;
  all: Set<string>;
}

/** The two makers that models.dev calls differently from the provider they run. */
const MAKER_IDS: Record<string, string> = { zai: 'zhipuai', 'meta-llama': 'meta' };
const makerId = (vendor: string) => MAKER_IDS[providerId(vendor)] ?? providerId(vendor);

/** "accounts/x/models/Name:free" -> "name" */
const bareName = (model: string) => model.toLowerCase().split('/').pop()!.replace(/:[a-z]+$/, '');

const indexes = new WeakMap<object, Makers>();

function makers(): Makers {
  const catalog = currentCatalog();
  let index = indexes.get(catalog);
  if (!index) {
    index = buildIndex(catalog);
    indexes.set(catalog, index);
  }
  return index;
}

function buildIndex(catalog: Record<string, ModelsDevProvider>): Makers {
  const byModel = new Map<string, string>();
  const all = new Set<string>();
  const add = (model: string, maker: string) => {
    if (!byModel.has(bareName(model))) byModel.set(bareName(model), maker);
  };
  const listed = Object.entries(catalog).flatMap(([id, p]) => Object.entries(p?.models ?? {}).map(([name, m]) => ({ id, name, canonical: m?.canonical_model_id })));
  for (const { name, canonical } of listed) {
    if (!canonical?.includes('/')) continue;
    const maker = canonical.split('/')[0]!.toLowerCase();
    all.add(maker);
    add(name, maker);
  }
  // Without that field: OpenRouter writes the maker in the name, and a maker's own catalog lists its own models
  for (const { name } of listed.filter((m) => m.id === 'openrouter' && m.name.includes('/'))) {
    const prefix = name.replace(/^~/, '').split('/')[0]!;
    const maker = all.has(prefix) ? prefix : makerId(prefix);
    all.add(maker);
    add(name, maker);
  }
  for (const { id, name } of listed) if (all.has(makerId(id))) add(name, makerId(id));
  return { byModel, all };
}

/** Whether the vendor makes models of its own. The others ("groq", "azure") only host: their catalog is what they offer. */
export const isMaker = (vendor: string) => makers().all.has(makerId(vendor));

/** The maker of a model, or undefined when models.dev does not know the model. */
export const makerOf = (model: string) => makers().byModel.get(bareName(model));

/** Whether a model belongs to "vendor/*". */
export function isVendorsModel(vendor: string, model: string): boolean {
  if (isMaker(vendor)) return makerOf(model) === makerId(vendor);
  return Boolean(currentCatalog()[providerId(vendor)]?.models?.[model]);
}

/** Whether a model is known to belong to somebody else. */
export function isSomebodyElses(vendor: string, model: string): boolean {
  const maker = makerOf(model);
  return maker !== undefined && maker !== makerId(vendor);
}

/** First path segments that say how a provider files its models, not who made them. */
const PATHS = new Set(['accounts', 'models']);

/**
 * True when calling `candidate` for `requested` could answer with somebody else's model: "openai/claude" must
 * reach neither "anthropic/claude" nor Anthropic's "claude".
 */
export function changesVendor(requested: string, candidate: string, provider: string, baseUrl?: string): boolean {
  if (!requested.includes('/')) return false;
  const [vendor, ...rest] = requested.toLowerCase().split('/') as [string, ...string[]];
  if (PATHS.has(vendor)) return false;
  const asksProvider = providerId(vendor) === providerId(provider);
  // "groq/meta-llama/x" on Groq: the name of a host adds nothing
  if (asksProvider && !isMaker(vendor)) return false;
  const other = candidate.includes('/') ? candidate.split('/')[0]!.toLowerCase() : '';
  if (other !== '' && !PATHS.has(other)) return makerId(other) !== makerId(vendor);
  // On the vendor's own API an unknown name may be a new model of theirs. Anywhere else, a compatible server
  // labelled with that name included, the model must be known to be the vendor's.
  const own = asksProvider && (baseUrl === undefined || isAddressOf(baseUrl, ADDRESSES[providerId(provider)] ?? currentCatalog()[providerId(provider)]?.api));
  return own ? isSomebodyElses(vendor, candidate) : !isVendorsModel(vendor, asksProvider ? candidate : rest.join('/'));
}

/** The name of a model on OpenRouter, "maker/model" as OpenRouter writes the maker. */
export function nameOnOpenRouter(model: string): string | undefined {
  const names = Object.keys(currentCatalog().openrouter?.models ?? {});
  const exact = names.find((n) => n.endsWith(`/${model}`) || n === model);
  if (exact) return exact;
  const maker = makerOf(model);
  const sibling = maker && names.find((n) => !n.startsWith('~') && n.includes('/') && makerId(n.split('/')[0]!) === maker);
  return sibling ? `${sibling.split('/')[0]}/${model}` : undefined;
}
