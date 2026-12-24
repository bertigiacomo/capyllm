import { getDatabase, type ModelPricing } from '../db';
import { matchModelPattern } from './pool';
import { providerId } from './providers';
import { lookupCatalogPrice } from '../services/models_dev';
import crypto from 'node:crypto';

export interface ModelPrice {
  promptPer1M: number;
  completionPer1M: number;
  /** Price of cached input tokens (models.dev cache_read); full prompt price when absent. */
  cachedPromptPer1M?: number;
}

export interface UsageDetails {
  /** Prompt tokens served from the provider cache (subset of promptTokens). */
  cachedTokens?: number;
}

export interface PricingContext {
  provider?: string;
  upstreamKeyId?: string | null;
  capyKeyId?: string | null;
  /** Model asked to the provider, when the answer names another one (usually the same with a date). */
  calledModel?: string;
}

// In-memory cache for ultra-fast lookup (invalidated on updates)
let cachedRules: ModelPricing[] | null = null;

export function clearPricingCache(): void {
  cachedRules = null;
}

function loadPricingRules(): ModelPricing[] {
  if (cachedRules) return cachedRules;
  try {
    const db = getDatabase();
    cachedRules = db.query('SELECT * FROM model_pricing ORDER BY created_at DESC').all() as ModelPricing[];
    return cachedRules;
  } catch {
    return [];
  }
}

/**
 * Resolves the token price per 1M tokens based on the hierarchy:
 * 1. Key + CapyKey + Model
 * 2. Key + Model
 * 3. CapyKey + Model
 * 4. Provider + Model
 * 5. Generic Model
 * 6. Provider Wildcard (*)
 * 7. Global Wildcard (*)
 * 8. models.dev catalog list price (in-memory)
 * 9. Fallback (0.00)
 */
export function resolveModelPrice(
  model: string,
  context?: PricingContext
): ModelPrice {
  // If upstream key is marked as free tier, return 0 cost immediately
  if (context?.upstreamKeyId) {
    try {
      const db = getDatabase();
      const keyRow = db.query('SELECT is_free_tier, provider FROM upstream_keys WHERE id = ?').get(context.upstreamKeyId) as { is_free_tier?: number; provider?: string } | null;
      if (keyRow?.is_free_tier) {
        return { promptPer1M: 0, completionPer1M: 0 };
      }
      if (!context.provider && keyRow?.provider) {
        context.provider = keyRow.provider;
      }
    } catch {}
  }

  // Free local inference providers (only Ollama running locally)
  if (context?.provider === 'ollama') {
    return { promptPer1M: 0, completionPer1M: 0 };
  }

  const rules = loadPricingRules();
  // OpenAI answers "gpt-x-2026-03-17" to a request for "gpt-x": both names, and the one without date, are
  // the same model for a price. Without this an unlisted date costs $0 and no USD cap ever triggers.
  const undated = (name: string) => name.replace(/-(\d{4}-\d{2}-\d{2}|\d{8})$/, '');
  // ":nitro" or ":online" on OpenRouter change the route, not the model, and are paid. ":free" is not.
  const plain = (name: string) => (context?.provider?.toLowerCase() === 'openrouter' ? name.replace(/:(?!free$)[a-z]+$/, '') : name);
  const asked = [model, context?.calledModel].filter(Boolean) as string[];
  const names = [...new Set([...asked, undated(model || ''), ...asked.map(plain), undated(plain(model || ''))].filter(Boolean))];
  const lowered = names.map((n) => n.toLowerCase().trim());
  const normalizedProvider = providerId(context?.provider || '');
  const keyId = context?.upstreamKeyId || null;
  const capyKeyId = context?.capyKeyId || null;

  const catalog = names.map((n) => lookupCatalogPrice(context?.provider, n)).find(Boolean);
  // A model missing from the catalog is probably newer: "openai/*" is what the owner expects OpenAI to charge.
  // At $0 no cap would ever trigger.
  const covers = (ruleModel: string) =>
    ruleModel === '*' || lowered.some((n) => ruleModel === n || matchModelPattern(ruleModel, n))
    || (!catalog && ruleModel.endsWith('/*') && providerId(ruleModel.slice(0, -2)) === normalizedProvider);

  // The most specific manual rule: exact model, then who it is for, then a pattern before the bare "*"
  let bestRule: ModelPricing | null = null;
  let highestScore = -1;
  for (const r of rules) {
    const ruleModel = r.model.toLowerCase().trim();
    const ruleProvider = providerId(r.provider || '');
    const forOneProvider = ruleProvider !== '' && ruleProvider !== '*';
    if (!covers(ruleModel)) continue;
    if (forOneProvider && normalizedProvider && ruleProvider !== normalizedProvider) continue;
    // A rule written for one provider key or one CapyKey says nothing about the others
    if (r.upstream_key_id && r.upstream_key_id !== keyId) continue;
    if (r.capy_key_id && r.capy_key_id !== capyKeyId) continue;
    const scope = r.upstream_key_id && r.capy_key_id ? 4 : r.upstream_key_id ? 3 : r.capy_key_id ? 2 : forOneProvider ? 1 : 0;
    const score = (lowered.includes(ruleModel) ? 100 : 0) + scope * 10 + (ruleModel === '*' ? 0 : 1);
    if (score > highestScore) {
      highestScore = score;
      bestRule = r;
    }
  }
  if (bestRule) return { promptPer1M: bestRule.prompt_price_per_1m, completionPer1M: bestRule.completion_price_per_1m };

  if (catalog) {
    return {
      promptPer1M: catalog.inputPer1M,
      completionPer1M: catalog.outputPer1M,
      cachedPromptPer1M: catalog.cacheReadPer1M,
    };
  }

  // Unknown model: $0.00
  return { promptPer1M: 0, completionPer1M: 0 };
}

/**
 * Calculates total request cost in USD differentiating between prompt (input) and completion (output) tokens.
 */
export function calculateCost(
  model: string,
  promptTokens: number,
  completionTokens: number,
  context?: PricingContext,
  details?: UsageDetails
): number {
  const price = resolveModelPrice(model, context);
  const cached = Math.min(Math.max(details?.cachedTokens || 0, 0), Math.max(promptTokens, 0));
  const uncached = Math.max(promptTokens - cached, 0);
  const cachedRate = price.cachedPromptPer1M ?? price.promptPer1M;
  const promptCost = (uncached / 1_000_000) * price.promptPer1M + (cached / 1_000_000) * cachedRate;
  const completionCost = (completionTokens / 1_000_000) * price.completionPer1M;
  // Enough digits for the smallest calls: a 20 token embedding costs less than a millionth of a dollar
  return Number((promptCost + completionCost).toFixed(10));
}

/**
 * Helper to add or replace a custom pricing rule in SQLite
 */
export function upsertPricingRule(data: {
  model: string;
  provider?: string | null;
  upstreamKeyId?: string | null;
  capyKeyId?: string | null;
  promptPricePer1M: number;
  completionPricePer1M: number;
}): ModelPricing {
  const db = getDatabase();
  const id = crypto.randomUUID();
  const now = Date.now();

  db.query(`
    INSERT INTO model_pricing (
      id, model, provider, upstream_key_id, capy_key_id,
      prompt_price_per_1m, completion_price_per_1m, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    data.model.trim(),
    data.provider?.trim() || null,
    data.upstreamKeyId || null,
    data.capyKeyId || null,
    data.promptPricePer1M,
    data.completionPricePer1M,
    now,
    now
  );

  clearPricingCache();

  return {
    id,
    model: data.model.trim(),
    provider: data.provider?.trim() || null,
    upstream_key_id: data.upstreamKeyId || null,
    capy_key_id: data.capyKeyId || null,
    prompt_price_per_1m: data.promptPricePer1M,
    completion_price_per_1m: data.completionPricePer1M,
    created_at: now,
    updated_at: now,
  };
}
