# Provider notes

"OpenAI-compatible" means different things to different providers. These are the differences met while building CapyLLM, which handles them unless a note says otherwise.

Everything here was seen with real keys and small requests on **24 December 2026**, except where marked *not tried*. Providers change: if something no longer matches, trust the provider.

## Errors

| Provider | What happens | Why it matters |
| :--- | :--- | :--- |
| Google | A wrong API key gets `400`, not `401`, with the message "Please pass a valid API key". The body is a list with one error inside. | A gateway that moves on only after `401` stops at a wrong key. |
| OpenRouter | A full `:free` model gets `429`, "temporarily rate-limited upstream", even when your own quota is untouched. | Free models are shared. A pool needs a second provider. |
| OpenRouter | A model can be listed and still answer `404` from the provider behind it. | "Not found" on one provider is a reason to try the next. |
| Any | Error messages can quote the request. | Do not store them: CapyLLM keeps only the status and the error code. |

## Limiting the answer

OpenAI's recent models refuse `max_tokens` and want `max_completion_tokens`. The nine OpenAI chat models tried, from `gpt-4o` to `gpt-6-astra`, all accept the new name, while other compatible servers may only know the old one. CapyLLM renames it for `api.openai.com` and nowhere else, so there is no list of models to keep up to date.

## Turning reasoning off

The part where providers agree the least. [models.dev](https://models.dev/) says which levels a model has and whether it has an on/off switch, but not how each provider writes "off".

| Provider | How to say "off" |
| :--- | :--- |
| OpenAI, Groq | `reasoning_effort: "none"`, on the models that list it |
| OpenRouter | `reasoning_effort: "none"` or `reasoning: {"enabled": false}`. With a DeepSeek model, `thinking: {"type": "disabled"}` was accepted and ignored: it kept reasoning, and billing. |
| Google | `reasoning_effort: "none"` is accepted, but `gemini-4-helium` still used about 12 thinking tokens |
| DeepSeek, Z.ai, Moonshot, Anthropic | `thinking: {"type": "disabled"}` (*not tried*) |
| Together | `reasoning: {"enabled": false}` (*not tried*) |
| Alibaba | `enable_thinking: false` (*not tried*) |

- Some models cannot stop. `gpt-oss-20b` and `gpt-6-astra` have no "none" level, and `z-ai/glm-5.3:free` on OpenRouter answers `400`, "Reasoning is mandatory".
- Never replace "none" with the lowest level when a switch exists: the caller pays for reasoning it refused.

## Who has `/v1/responses`

It is not only OpenAI. The address answers on OpenAI, Groq, OpenRouter, Mistral, Together, xAI, Moonshot, Alibaba and FreeInference; it does not exist on Google and Cerebras. Whole answers, streams and JSON schemas were tried on the first three, the others only for the existence of the address. DeepSeek, Anthropic, Cohere, Z.ai and Fireworks refuse a made-up key before saying whether the address exists, so they are unknown here.

CapyLLM keeps no such list. When a provider is added it sends an empty request to each address: `400` means that it exists and wants a model, `404` that it does not. No tokens are used.

## Sending earlier thoughts back

Clients such as the Vercel AI SDK return the reasoning of earlier answers in `reasoning_content`. Groq refuses the whole request (`400`, "property 'reasoning_content' is unsupported") and wants `reasoning` or nothing; OpenAI and OpenRouter accept either. DeepSeek and others name `reasoning_content` as the field they take.

models.dev says it in `interleaved`. CapyLLM uses that field, and leaves the thoughts out when a model names none.

## Functions and reasoning on OpenAI

With `/v1/chat/completions`, `gpt-5.6-luna` and `gpt-6-astra` refuse functions together with their default reasoning (`400`). `gpt-5.6-luna` accepts them with `reasoning_effort: "none"`; `gpt-6-astra` needs `/v1/responses`. CapyLLM passes this error on and does not change the request.

## Counting tokens and money

- **Dated names.** OpenAI may answer `gpt-4o-mini-2024-07-18` to a request for `gpt-4o-mini`. If only one of the two names has a price, the request looks free and no spending cap ever triggers.
- **Hidden thinking.** Google leaves the thinking tokens out of `completion_tokens` and adds them only to `total_tokens`. Bill what the total holds beyond the prompt.
- **Suffixes.** On OpenRouter `:nitro` and `:floor` change the route, not the model, and are paid; the answer comes back without the suffix. `:free` costs nothing, and the suffix stays.
- **Unknown price.** A model too new for the price list costs $0 on paper. In CapyLLM, write a price for `openai/*` or use a cap in tokens.

## Who makes a model

A name does not say it, and neither does the provider: Alibaba also serves Kimi, GLM and DeepSeek. models.dev has the answer in `canonical_model_id`, which is `moonshotai/kimi-k3` whoever sells it. Across the 1,890 model names that carried it, none had two makers.

This matters for permissions: a key limited to `qwen/*` must not reach Kimi because Alibaba resells it.

## Limits

- **Groq** sends its limits in the response headers. `x-ratelimit-limit-requests` is per day, `x-ratelimit-limit-tokens` is per minute.
- **OpenRouter** tells how many free requests are left today in `GET /api/v1/key`.
