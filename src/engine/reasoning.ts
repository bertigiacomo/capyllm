import type { ModelCapabilities } from './model_capabilities';
import { isGoogle, thinkingOffSwitch } from './providers';

/**
 * Reasoning in two steps: which level is wanted (the pool policy, or what the caller asked in any of the known
 * formats), then how this model takes it. What a model accepts comes from models.dev `reasoning_options`.
 */
export interface ReasoningTrace {
  type: 'effort' | 'budget_tokens' | 'none';
  clientEffort?: string;
  clientBudget?: number;
  effort?: string;
  budget?: number;
  notes: string[];
}

export const REASONING_FIELDS = ['reasoning_effort', 'thinking', 'budget_tokens', 'reasoning'] as const;

const isOff = (policy: string) => policy === 'none' || policy === 'fast';
const isObject = (value: unknown): value is Record<string, any> => Boolean(value) && typeof value === 'object';

/** Thinking tokens for a level, where a model counts tokens instead of levels. */
const budgetFor = (effort: string) => (effort === 'low' || effort === 'minimal' ? 2048 : effort === 'medium' ? 8192 : 32000);
const effortFor = (budget: number) => (budget <= 2048 ? 'low' : budget <= 12000 ? 'medium' : 'high');

/** A client `reasoning` object without the fields that would escape the level imposed by a pool policy. */
function withoutBudget(reasoning: any): Record<string, unknown> {
  const { max_tokens: _max, budget_tokens: _budget, effort: _effort, enabled: _enabled, ...rest } = reasoning || {};
  return rest;
}

/** What the caller asked, in whichever format it was written. An explicit "off" wins. */
function clientRequest(body: any): { effort?: string; budget?: number; off: boolean } {
  const effort = [body.reasoning_effort, body.reasoning?.effort].find((e) => typeof e === 'string');
  const budgets = [isObject(body.thinking) ? body.thinking.budget_tokens : undefined, body.budget_tokens]
    .filter((b) => b !== undefined).map(Number);
  const off = body.thinking?.type === 'disabled' || budgets.includes(0) || effort?.toLowerCase() === 'none';
  return { effort, budget: budgets.filter((b) => b > 0).pop(), off };
}

const LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
/** Where to look first when a level is missing. Otherwise the closest one, and the lower of two equally close. */
const PREFERRED: Record<string, string[]> = { minimal: ['low', 'none'], low: ['minimal', 'none'], medium: ['high'], high: ['max', 'xhigh'], max: ['xhigh', 'high'] };

/** The level to send. A word nobody knows is left to the provider, which can explain the error better than a guess. */
function closestLevel(wanted: string, supported: string[]): string {
  const preferred = [wanted, ...(PREFERRED[wanted] ?? [])].find((l) => supported.includes(l));
  if (preferred) return preferred;
  const at = LEVELS.indexOf(wanted);
  if (at === -1) return wanted;
  const distance = (l: string) => Math.abs(LEVELS.indexOf(l) - at);
  const [closest] = supported.filter((l) => l !== 'none' && LEVELS.includes(l)).sort((a, b) => distance(a) - distance(b) || LEVELS.indexOf(a) - LEVELS.indexOf(b));
  // Some models only know a word of their own, like "default"
  return closest ?? supported.find((l) => l !== 'none') ?? 'none';
}

/** Rewrites the reasoning parameters of `body` for a model that models.dev knows and that can reason. */
export function adaptReasoning(body: any, model: string, provider: string, caps: ModelCapabilities, policy: string): ReasoningTrace {
  const imposed = policy !== 'inherit';
  const client = clientRequest(body);
  const option = (type: string) => caps.reasoningOptions?.find((o: any) => o.type === type);
  const range = option('budget_tokens');
  const levels = caps.reasoningEffortValues?.length ? caps.reasoningEffortValues : undefined;
  const countsTokens = Boolean(range) && !isGoogle(provider) && (!option('effort') || (client.budget !== undefined && !client.effort && !(client.off && !imposed)));
  const off = imposed ? isOff(policy) : client.off;
  const trace: ReasoningTrace = {
    type: countsTokens ? 'budget_tokens' : 'effort',
    clientEffort: client.off && !imposed ? 'none' : client.effort,
    clientBudget: client.budget,
    notes: [],
  };

  // The Responses API (and OpenRouter) carry the level in `reasoning.effort`: the answer goes back to the same place
  const reasoning = isObject(body.reasoning) ? body.reasoning : null;
  const inObject = Boolean(reasoning) || (body.input !== undefined && body.messages === undefined);
  const writeEffort = (effort: string) => {
    trace.effort = effort;
    if (inObject) body.reasoning = { ...(imposed ? withoutBudget(reasoning) : reasoning), effort };
    else body.reasoning_effort = effort;
  };

  const offSwitch = off && option('toggle') && !levels?.includes('none') ? thinkingOffSwitch(provider, Boolean(levels)) : undefined;
  if (offSwitch) {
    for (const field of REASONING_FIELDS) delete body[field];
    const { reasoning_effort: effort, ...rest } = offSwitch;
    Object.assign(body, rest);
    if (effort) writeEffort(String(effort));
    trace.notes.push(`Ragionamento disattivato per ${model}`);
    return trace;
  }

  if (!countsTokens) {
    for (const field of ['thinking', 'budget_tokens', 'reasoning_effort']) delete body[field];
    // Without a published scale the lowest guess would switch thinking on: "none" stays "none"
    const lowest = !levels || levels.includes('none') ? 'none' : levels.includes('minimal') ? 'minimal' : levels[0]!;
    const wanted = off ? lowest : imposed ? policy : client.effort ? client.effort.toLowerCase() : client.budget ? effortFor(client.budget) : undefined;
    if (wanted === undefined) return trace;
    writeEffort(off ? lowest : closestLevel(wanted, levels ?? (isGoogle(provider) ? ['minimal', 'low', 'medium', 'high'] : ['low', 'medium', 'high'])));
    trace.notes.push(off && lowest !== 'none'
      ? `${model} non può smettere di ragionare: livello minimo '${lowest}'`
      : `Ragionamento richiesto '${imposed ? policy : client.effort ?? `${client.budget} token`}', inviato '${trace.effort}'`);
    return trace;
  }

  // Thinking counted in tokens
  delete body.reasoning_effort;
  if (imposed) delete body.reasoning;
  const min = range.min >= 0 ? range.min : 1024;
  const max = range.max > min ? range.max : 64000;
  const wanted = off ? 0 : imposed ? budgetFor(policy) : client.budget ?? (client.effort ? budgetFor(client.effort.toLowerCase()) : undefined);
  if (wanted === undefined) return trace;

  let budget: number | undefined = off ? (range.min === 0 ? 0 : undefined) : Math.max(min, Math.min(wanted, max));
  // The provider refuses a thinking budget that does not fit in the answer limit
  const answerLimit = Number(body.max_completion_tokens ?? body.max_tokens) || 0;
  if (budget && answerLimit > 0 && budget >= answerLimit) budget = answerLimit - 1 >= min ? answerLimit - 1 : undefined;
  if (budget === undefined) {
    // Off means off: a model without a budget of zero gets no thinking at all
    if (!(off && body.thinking?.type === 'disabled')) delete body.thinking;
    delete body.budget_tokens;
    trace.notes.push(`Ragionamento disattivato per ${model}`);
  } else {
    body.thinking = { type: 'enabled', budget_tokens: budget };
    body.budget_tokens = budget;
    trace.budget = budget;
    trace.notes.push(`Budget di ragionamento per ${model}: ${budget} token`);
  }
  return trace;
}

/**
 * The thoughts of earlier answers, which many clients send back with the conversation. models.dev says in which
 * field a model takes them (`interleaved`). A model that names none gets the conversation without them: some
 * providers refuse the field, and none needs it. Returns whether something changed.
 */
export function adaptEarlierThoughts(messages: unknown, interleaved: unknown): boolean {
  const field = isObject(interleaved) ? interleaved.field : interleaved;
  if (!Array.isArray(messages) || (field !== undefined && field !== 'reasoning_content')) return false;
  let changed = false;
  for (const message of messages) {
    if (message?.role !== 'assistant') continue;
    if (field === undefined && message.reasoning_content !== undefined) {
      delete message.reasoning_content;
      changed = true;
    } else if (field === 'reasoning_content' && message.reasoning_content === undefined && typeof message.reasoning === 'string') {
      message.reasoning_content = message.reasoning;
      delete message.reasoning;
      changed = true;
    }
  }
  return changed;
}

/**
 * For a model that models.dev does not know: only the parameters the caller sent are overwritten, and only by a
 * pool policy. Nothing is added, because a model that cannot reason would answer 400.
 */
export function imposeOnUnknownModel(body: any, policy: string): string[] {
  const sent = REASONING_FIELDS.filter((field) => body[field] !== undefined);
  if (sent.length === 0 || policy === 'inherit') return [];
  if (isOff(policy)) {
    for (const field of sent) delete body[field];
    return [`Policy '${policy}': rimossi ${sent.join(', ')}`];
  }
  const effort = policy === 'max' ? 'high' : policy;
  const budget = budgetFor(policy);
  if (body.reasoning_effort !== undefined) body.reasoning_effort = effort;
  if (isObject(body.reasoning)) body.reasoning = { ...withoutBudget(body.reasoning), effort };
  if (body.thinking !== undefined) body.thinking = { type: 'enabled', budget_tokens: budget };
  if (body.budget_tokens !== undefined) body.budget_tokens = budget;
  return [`Policy '${policy}': sovrascritti ${sent.join(', ')}`];
}
