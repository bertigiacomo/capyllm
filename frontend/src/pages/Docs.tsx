import React, { useState, useEffect } from 'react';
import { ArrowLeft, Sun, Moon } from 'lucide-react';
import { CapyLogo } from '../components/CapyLogo';
import { useI18n } from '../i18n';
import { toggleDarkMode, isDarkMode } from '../theme';

export interface CapyKeyItem {
  id: string;
  name: string;
  key_prefix: string;
  [key: string]: any;
}

type SnippetId = 'python' | 'node' | 'aisdk' | 'curl' | 'apps';

const META_EXAMPLE = `{
  "choices": [ ... ],
  "capy_meta": {
    "requested_model": "gpt-4o-mini",
    "resolved_model": "gpt-4o-mini-2024-07-18",
    "upstream_provider": "openai",
    "pool": "default",
    "cost_usd": 0.0000033,
    "latency_ms": 640,
    "failover": false
  }
}`;

/** Sections made only of questions and answers: the texts are docs.<topic>_<entry>_title and _desc. */
const TOPICS: Array<[string, string[]]> = [
  ['costs', ['source', 'unknown', 'caps']],
  ['reasoning', ['levels', 'off', 'pool']],
  ['fallback', ['when', 'pause', 'model']],
  ['trouble', ['429', '403', '404', '502', 'tools']],
];

interface DocsProps {
  onBack: () => void;
  capyKeys: CapyKeyItem[];
}

export const Docs: React.FC<DocsProps> = ({ onBack, capyKeys }) => {
  const { t, lang, setLang } = useI18n();
  const [dark, setDark] = useState(isDarkMode());
  const [selectedKeyId, setSelectedKeyId] = useState<string>(capyKeys[0]?.id || 'demo');
  const [activeSnippetTab, setActiveSnippetTab] = useState<SnippetId>('python');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    if ((!selectedKeyId || selectedKeyId === 'demo') && capyKeys.length > 0) {
      setSelectedKeyId(capyKeys[0].id);
    }
  }, [capyKeys]);

  const handleToggleTheme = () => {
    const isNowDark = toggleDarkMode();
    setDark(isNowDark);
  };

  const handleCopy = (code: string, id: string) => {
    navigator.clipboard.writeText(code);
    setCopiedKey(id);
    setTimeout(() => setCopiedKey(null), 2000);
  };

  const currentOrigin = typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000';
  const selectedKeyObj = capyKeys.find((k) => k.id === selectedKeyId) || capyKeys[0];
  const activeKeyPlaceholder = selectedKeyObj
    ? `${selectedKeyObj.key_prefix}_••••••••••••••••••••••••`
    : 'capy_live_xxxxxx_your_secret_key_here';

  const snippets: Record<Exclude<SnippetId, 'apps'>, string> = {
    python: `# pip install openai
from openai import OpenAI

client = OpenAI(
    base_url="${currentOrigin}/v1",
    api_key="${activeKeyPlaceholder}",
)

response = client.chat.completions.create(
    model="gpt-4o",
    messages=[{"role": "user", "content": "Hello"}],
)
print(response.choices[0].message.content)`,
    node: `// npm install openai
import OpenAI from 'openai';

const client = new OpenAI({
  baseURL: '${currentOrigin}/v1',
  apiKey: '${activeKeyPlaceholder}',
});

const response = await client.chat.completions.create({
  model: 'gpt-4o',
  messages: [{ role: 'user', content: 'Hello' }],
});
console.log(response.choices[0].message.content);`,
    aisdk: `// npm install ai @ai-sdk/openai-compatible
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { generateText } from 'ai';

const capy = createOpenAICompatible({
  name: 'capyllm',
  baseURL: '${currentOrigin}/v1',
  apiKey: '${activeKeyPlaceholder}',
  includeUsage: true,
  supportsStructuredOutputs: true,
});

const { text } = await generateText({
  model: capy('gpt-4o'),
  prompt: 'Hello',
});
console.log(text);`,
    curl: `curl ${currentOrigin}/v1/chat/completions \\
  -H "Authorization: Bearer ${activeKeyPlaceholder}" \\
  -H "Content-Type: application/json" \\
  -d '{"model": "gpt-4o", "messages": [{"role": "user", "content": "Hello"}]}'`,
  };
  const tabs: Array<{ id: SnippetId; label: string }> = [
    { id: 'python', label: 'Python' },
    { id: 'node', label: 'Node.js' },
    { id: 'aisdk', label: 'Vercel AI SDK' },
    { id: 'curl', label: 'curl' },
    { id: 'apps', label: t('docs.tab_apps') },
  ];
  const headers: Array<[string, string]> = [
    ['x-capyllm-model', t('docs.header_model_desc')],
    ['x-capyllm-upstream-provider', t('docs.header_provider_desc')],
    ['x-capyllm-cost-usd', t('docs.header_cost_desc')],
    ['x-capyllm-pool', t('docs.header_pool_desc')],
    ['x-capyllm-latency-ms', t('docs.header_latency_desc')],
    ['Retry-After', t('docs.header_retry_desc')],
  ];

  return (
    <div className="min-h-screen bg-canvas text-ink flex flex-col font-sans">
      {/* Top Header */}
      <header className="border-b border-hairline bg-surface sticky top-0 z-20">
        <div className="max-w-5xl mx-auto px-4 sm:px-6 py-3.5 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={onBack}
              className="ds-btn ds-btn--secondary ds-btn--sm flex items-center gap-1.5 cursor-pointer"
              title={t('docs.back_to_dashboard')}
            >
              <ArrowLeft size={14} />
              <span>{t('docs.back_to_dashboard')}</span>
            </button>
            <div className="h-4 w-[1px] bg-hairline hidden sm:block" />
            <div className="flex items-center gap-2">
              <CapyLogo size={24} />
              <span className="font-bold text-sm tracking-tight hidden sm:inline">CapyLLM Docs</span>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {/* Language Switch */}
            <button
              type="button"
              className="ds-btn ds-btn--ghost ds-btn--sm px-2 text-xs font-semibold cursor-pointer"
              onClick={() => setLang(lang === 'it' ? 'en' : 'it')}
              title={t('header.lang_toggle')}
            >
              {lang === 'it' ? 'EN' : 'IT'}
            </button>

            {/* Dark Mode Switch */}
            <button
              type="button"
              className="ds-btn ds-btn--ghost ds-btn--icon cursor-pointer"
              onClick={handleToggleTheme}
              title={t('header.theme_toggle')}
            >
              {dark ? <Sun size={15} /> : <Moon size={15} />}
            </button>
          </div>
        </div>
      </header>

      <main className="flex-1 max-w-3xl w-full mx-auto px-4 sm:px-6 py-10 sm:py-14 flex flex-col gap-12">
        <div className="flex flex-col gap-3">
          <h1 className="text-2xl font-bold tracking-tight text-ink">{t('docs.hero_title')}</h1>
          <p className="text-base text-body leading-relaxed">{t('docs.hero_desc')}</p>
        </div>

        <section className="flex flex-col gap-4">
          <h2 className="text-lg font-semibold text-ink">{t('docs.concepts_title')}</h2>
          <dl className="flex flex-col gap-4 text-base leading-relaxed">
            {(['provider', 'pool', 'capykey'] as const).map((id) => (
              <div key={id}>
                <dt className="font-semibold text-ink">{t(`docs.concept_${id}_title`)}</dt>
                <dd className="text-body">{t(`docs.concept_${id}_desc`)}</dd>
              </div>
            ))}
          </dl>
          <p className="text-base text-body leading-relaxed">{t('docs.limits_desc')}</p>
        </section>

        <section className="flex flex-col gap-4">
          <h2 className="text-lg font-semibold text-ink">{t('docs.connect_title')}</h2>
          <p className="text-base text-body leading-relaxed">{t('docs.connect_desc')}</p>

          {capyKeys.length > 0 && (
            <label className="flex flex-wrap items-center gap-2 text-sm text-muted">
              <span>{t('docs.select_key_label')}</span>
              <select value={selectedKeyId} onChange={(e) => setSelectedKeyId(e.target.value)} className="ds-input" style={{ width: 'auto' }}>
                {capyKeys.map((k) => (
                  <option key={k.id} value={k.id}>{k.name}</option>
                ))}
              </select>
            </label>
          )}

          <div className="flex items-center gap-2 flex-wrap" role="group" aria-label={t('docs.connect_title')}>
            {tabs.map((tab) => (
              <button key={tab.id} type="button" className="ds-chip" aria-pressed={activeSnippetTab === tab.id} onClick={() => setActiveSnippetTab(tab.id)}>
                {tab.label}
              </button>
            ))}
          </div>

          {activeSnippetTab === 'apps' ? (
            <div className="flex flex-col gap-3 text-base text-body leading-relaxed">
              <p>{t('docs.apps_desc')}</p>
              <dl className="text-sm">
                <dt className="text-muted">Base URL</dt>
                <dd className="mb-2"><code className="font-mono text-ink break-all">{currentOrigin}/v1</code></dd>
                <dt className="text-muted">API key</dt>
                <dd><code className="font-mono text-ink break-all">{activeKeyPlaceholder}</code></dd>
              </dl>
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              <pre className="p-4 bg-sunken rounded-sm border border-hairline font-mono text-xs overflow-x-auto text-ink leading-relaxed">
                {snippets[activeSnippetTab]}
              </pre>
              <button type="button" className="ds-btn ds-btn--secondary ds-btn--sm self-start" onClick={() => handleCopy(snippets[activeSnippetTab], activeSnippetTab)}>
                {copiedKey === activeSnippetTab ? t('docs.copied') : t('docs.copy_btn')}
              </button>
            </div>
          )}
        </section>

        <section className="flex flex-col gap-4">
          <h2 className="text-lg font-semibold text-ink">{t('docs.headers_title')}</h2>
          <p className="text-base text-body leading-relaxed">{t('docs.headers_desc')}</p>
          <pre className="p-4 bg-sunken rounded-sm border border-hairline font-mono text-xs overflow-x-auto text-ink leading-relaxed">{META_EXAMPLE}</pre>
          <p className="text-base text-body leading-relaxed">{t('docs.headers_stream')}</p>
          <p className="text-base text-body leading-relaxed">{t('docs.headers_http')}</p>
          <dl className="flex flex-col gap-3 text-sm">
            {headers.map(([name, desc]) => (
              <div key={name}>
                <dt><code className="font-mono text-ink">{name}</code></dt>
                <dd className="text-body">{desc}</dd>
              </div>
            ))}
          </dl>
        </section>

        <section className="flex flex-col gap-4">
          <h2 className="text-lg font-semibold text-ink">{t('docs.conditions_title')}</h2>
          <p className="text-base text-body leading-relaxed">{t('docs.conditions_desc')}</p>
          <dl className="flex flex-col gap-3 text-sm">
            {([['exact-model', 'model'], ['exact-reasoning', 'reasoning'], ['no-training', 'training']] as const).map(([name, id]) => (
              <div key={name}>
                <dt><code className="font-mono text-ink">{name}</code></dt>
                <dd className="text-body">{t(`docs.condition_${id}`)}</dd>
              </div>
            ))}
          </dl>
          <p className="text-base text-body leading-relaxed">{t('docs.conditions_info')}</p>
        </section>

        {TOPICS.map(([topic, entries]) => (
          <section key={topic} id={topic} className="flex flex-col gap-4">
            <h2 className="text-lg font-semibold text-ink">{t(`docs.${topic}_title`)}</h2>
            <dl className="flex flex-col gap-4 text-base leading-relaxed">
              {entries.map((entry) => (
                <div key={entry}>
                  <dt className="font-semibold text-ink">{t(`docs.${topic}_${entry}_title`)}</dt>
                  <dd className="text-body">{t(`docs.${topic}_${entry}_desc`)}</dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </main>
    </div>
  );
};
