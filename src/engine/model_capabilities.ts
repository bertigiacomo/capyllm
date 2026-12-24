import { currentCatalog } from '../services/models_dev';
import { providerId } from './providers';
import { adaptEarlierThoughts, adaptReasoning, imposeOnUnknownModel, REASONING_FIELDS, type ReasoningTrace } from './reasoning';

export interface ModelCapabilities {
  id: string;
  provider: string;
  /** True when the model was found in the models.dev catalog; false for uncataloged/custom models. */
  known: boolean;
  reasoning: boolean;
  reasoningOptions?: any[];
  reasoningEffortValues?: string[];
  /** Where the model takes back its earlier thoughts, as models.dev writes it. */
  interleaved?: unknown;
  temperature: boolean;
}

/**
 * What a model accepts, from the models.dev catalog: as this provider offers it, otherwise as another one does.
 * A model that is not in the catalog comes back with `known: false` and nothing assumed about it.
 */
export function getModelCapabilities(provider: string, modelId: string): ModelCapabilities {
  const providers = currentCatalog();
  const normProvider = providerId(provider);
  const providerModels = (providers as any)[normProvider]?.models || (providers as any)[provider]?.models || {};

  // 1. Direct key match
  let spec = providerModels[modelId];

  // 2. Sub-id match (e.g. 'openai/gpt-4o' -> 'gpt-4o' or vice-versa)
  if (!spec && modelId.includes('/')) {
    const cleanId = modelId.split('/')[1];
    spec = providerModels[cleanId];
  }

  // 3. Search case-insensitively across provider models
  if (!spec) {
    const lowerId = modelId.toLowerCase();
    spec = Object.values(providerModels).find((m: any) => m.id?.toLowerCase() === lowerId);
  }

  // OpenRouter variants ("model:free", "model:batch") are the same model
  if (!spec && normProvider === 'openrouter') spec = providerModels[modelId.replace(/:[a-z]+$/, '')];

  // 4. Fallback search across openrouter models if not found in native provider
  if (!spec && normProvider !== 'openrouter') {
    const orModels = (providers as any)['openrouter']?.models || {};
    spec = orModels[modelId] || Object.values(orModels).find((m: any) => m.id?.toLowerCase() === modelId.toLowerCase());
  }

  // 5. Global search across all snapshot providers
  if (!spec) {
    const lowerId = modelId.toLowerCase();
    for (const [pId, p] of Object.entries(providers)) {
      if ((p as any).models?.[modelId]) {
        spec = (p as any).models[modelId];
        break;
      }
      if (modelId.includes('/')) {
        const clean = modelId.split('/')[1];
        if ((p as any).models?.[clean]) {
          spec = (p as any).models[clean];
          break;
        }
      }
      const found = Object.values((p as any).models || {}).find(
        (m: any) => m.id?.toLowerCase() === lowerId || m.id?.toLowerCase().endsWith(`/${lowerId}`)
      );
      if (found) {
        spec = found;
        break;
      }
    }
  }

  if (spec) {
    const reasoningOptions = Array.isArray(spec.reasoning_options) ? spec.reasoning_options.filter(Boolean) : [];
    const effortOpt = reasoningOptions.find((o: any) => o.type === 'effort');
    const budgetOpt = reasoningOptions.find((o: any) => o.type === 'budget_tokens');
    const toggleOpt = reasoningOptions.find((o: any) => o.type === 'toggle');
    const hasReasoning = Boolean(spec.reasoning) || Boolean(effortOpt) || Boolean(budgetOpt) || Boolean(toggleOpt);

    return {
      id: spec.id || modelId,
      provider: normProvider,
      known: true,
      reasoning: hasReasoning,
      reasoningOptions,
      reasoningEffortValues: effortOpt?.values,
      interleaved: spec.interleaved,
      temperature: spec.temperature !== false,
    };
  }

  // 6. Model absent from the catalog (custom, self-hosted or brand-new): fail open.
  // Nothing is known about its limits, so no parameter may be stripped or rewritten on its behalf.
  return {
    id: modelId,
    provider: normProvider,
    known: false,
    reasoning: true,
    reasoningOptions: [],
    reasoningEffortValues: undefined,
    temperature: true,
  };
}

export interface AdaptationTrace {
  requested_model: string;
  target_model: string;
  target_provider: string;
  effective_policy: string;
  reasoning_supported: boolean;
  reasoning_type?: 'effort' | 'budget_tokens' | 'none';
  client_reasoning_effort?: string;
  client_budget_tokens?: number;
  adapted_reasoning_effort?: string;
  adapted_budget_tokens?: number;
  reasoning_tokens?: number;
  temperature_supported: boolean;
  stripped_parameters: string[];
  transformations: string[];
  original_params: Record<string, any>;
  adapted_params: Record<string, any>;
  failover_history?: any[];
}

/** Parameters that models with a fixed sampling refuse. */
const SAMPLING_FIELDS = ['temperature', 'top_p', 'presence_penalty', 'frequency_penalty', 'logprobs', 'top_logprobs', 'logit_bias'];
const TRACED_FIELDS = [
  'model', ...REASONING_FIELDS, ...SAMPLING_FIELDS, 'max_tokens', 'max_completion_tokens',
  'service_tier', 'previous_response_id', 'store', 'stream',
];

const pick = (body: any, fields: readonly string[]) => Object.fromEntries(fields.filter((f) => body[f] !== undefined).map((f) => [f, body[f]]));

/**
 * A copy of the request as the target model accepts it: its name, the reasoning level in its format, no reasoning
 * where the model has none and no sampling parameters where it refuses them. What each model accepts comes from
 * models.dev; a model it does not know gets the request as it is.
 */
export function adaptPayloadForTargetModel(
  parsedBody: any,
  targetModel: string,
  targetProvider: string = 'openai',
  reasoningPolicy: string = 'inherit',
  traceCollector?: { trace?: AdaptationTrace }
): any {
  if (!parsedBody || typeof parsedBody !== 'object') return parsedBody;

  // A copy: the original is needed again if another provider is tried
  const adapted = structuredClone(parsedBody);
  adapted.model = targetModel;

  const caps = getModelCapabilities(targetProvider, targetModel);
  const policy = (reasoningPolicy || 'inherit').toLowerCase().trim();
  const stripped: string[] = [];
  const notes: string[] = [];
  const strip = (fields: readonly string[], why: string) => {
    const sent = fields.filter((f) => adapted[f] !== undefined);
    if (sent.length === 0) return;
    stripped.push(...sent.map((f) => `${f}: ${JSON.stringify(adapted[f])}`));
    notes.push(`Rimossi ${sent.join(', ')}: ${targetModel} ${why}`);
    for (const f of sent) delete adapted[f];
  };

  if (parsedBody.model && parsedBody.model !== targetModel) {
    notes.push(`Modello normalizzato da '${parsedBody.model}' a '${targetModel}' per il fornitore ${targetProvider}`);
  }

  let reasoning: ReasoningTrace = { type: 'none', notes: [] };
  if (!caps.known) {
    notes.push(...imposeOnUnknownModel(adapted, policy));
    notes.push(`Model '${targetModel}' not in models.dev catalog: sampling and other parameters passed through unchanged`);
  } else {
    if (caps.reasoning) reasoning = adaptReasoning(adapted, targetModel, targetProvider, caps, policy);
    else strip(REASONING_FIELDS, 'non supporta il ragionamento');
    notes.push(...reasoning.notes);
    if (adaptEarlierThoughts(adapted.messages, caps.interleaved)) notes.push(`Ragionamenti precedenti adattati a ${targetModel}`);
    if (!caps.temperature) strip(SAMPLING_FIELDS, 'non accetta parametri di campionamento');
  }

  if (traceCollector) {
    traceCollector.trace = {
      requested_model: parsedBody.model || targetModel,
      target_model: targetModel,
      target_provider: targetProvider,
      effective_policy: policy,
      reasoning_supported: caps.reasoning,
      reasoning_type: reasoning.type,
      client_reasoning_effort: reasoning.clientEffort,
      client_budget_tokens: reasoning.clientBudget,
      adapted_reasoning_effort: reasoning.effort,
      adapted_budget_tokens: reasoning.budget,
      temperature_supported: caps.temperature,
      stripped_parameters: stripped,
      transformations: notes,
      original_params: pick(parsedBody, TRACED_FIELDS),
      adapted_params: pick(adapted, TRACED_FIELDS),
    };
  }
  return adapted;
}
