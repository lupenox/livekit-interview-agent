/**
 * Server-Only Spoken-Interview LLM Provider & Model Catalog
 *
 * Reads configuration presence from `process.env` and falls back to `<repo>/.env`
 * (matching `agent.py`'s runtime environment) without ever returning secret values
 * to the browser.
 */

import 'server-only';
import fs from 'node:fs';
import path from 'node:path';

import { resolveRepoRoot } from './db';
import type {
  LLMModelOption,
  LLMProviderCatalogItem,
  LLMProviderId,
  ProvidersCatalogResponse,
} from './types';

type ProviderDefinition = {
  id: LLMProviderId;
  label: string;
  apiKeyEnvs: readonly string[];
  modelEnvs: readonly string[];
  defaultModel: string;
  baseModels: readonly LLMModelOption[];
};

const PROVIDER_DEFS: readonly ProviderDefinition[] = [
  {
    id: 'groq',
    label: 'Groq',
    apiKeyEnvs: ['GROQ_API_KEY'],
    modelEnvs: ['GROQ_MODEL'],
    defaultModel: 'llama-3.3-70b-versatile',
    baseModels: [
      { id: 'llama-3.3-70b-versatile', label: 'Llama 3.3 70B Versatile', note: 'Fast default' },
      { id: 'llama-3.1-8b-instant', label: 'Llama 3.1 8B Instant', note: 'Ultra-low latency' },
    ],
  },
  {
    id: 'grok',
    label: 'xAI Grok',
    apiKeyEnvs: ['XAI_API_KEY', 'GROK_API_KEY'],
    modelEnvs: ['GROK_MODEL', 'XAI_MODEL'],
    defaultModel: 'grok-4.7',
    baseModels: [
      { id: 'grok-4.7', label: 'Grok 4.7', note: 'Flagship' },
      { id: 'grok-4.6', label: 'Grok 4.6', note: 'Previous gen' },
    ],
  },
  {
    id: 'gemini',
    label: 'Gemini 4',
    apiKeyEnvs: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
    modelEnvs: ['GEMINI_MODEL'],
    defaultModel: 'gemini-4-neon',
    baseModels: [
      { id: 'gemini-4-neon', label: 'Gemini 4 Neon', note: 'Balanced' },
      { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', note: 'Deep reasoning' },
      { id: 'gemini-helium', label: 'Gemini Helium', note: 'Fast voice' },
    ],
  },
];

const PROVIDER_ALIASES: Record<string, LLMProviderId> = {
  groq: 'groq',
  grok: 'grok',
  xai: 'grok',
  gemini: 'gemini',
  google: 'gemini',
};

const ALLOWED_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/;

function readRootDotEnv(): Record<string, string> {
  if (process.env.MOCKMATE_DISABLE_ROOT_DOTENV === '1') {
    return {};
  }
  const envPath = path.join(resolveRepoRoot(), '.env');
  try {
    const raw = fs.readFileSync(/* turbopackIgnore: true */ envPath, 'utf-8');
    const parsed: Record<string, string> = {};
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eqIndex = line.indexOf('=');
      if (eqIndex <= 0) continue;
      const key = line.slice(0, eqIndex).trim();
      let value = line.slice(eqIndex + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        parsed[key] = value.trim();
      }
    }
    return parsed;
  } catch {
    return {};
  }
}

function lookupEnvValue(name: string, rootDotEnv: Record<string, string>): string {
  if (Object.prototype.hasOwnProperty.call(process.env, name)) {
    return (process.env[name] ?? '').trim();
  }
  return (rootDotEnv[name] ?? '').trim();
}

export function normalizeProviderId(raw: string | null | undefined): LLMProviderId | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned) return null;
  return PROVIDER_ALIASES[cleaned] ?? null;
}

export function getProvidersCatalog(): ProvidersCatalogResponse {
  const rootDotEnv = readRootDotEnv();

  const providers: LLMProviderCatalogItem[] = PROVIDER_DEFS.map((def) => {
    const configured = def.apiKeyEnvs.some((name) => lookupEnvValue(name, rootDotEnv).length > 0);
    const missingEnvHint = configured ? null : def.apiKeyEnvs.join(' or ');

    let envModelOverride = '';
    for (const envName of def.modelEnvs) {
      const candidate = lookupEnvValue(envName, rootDotEnv);
      if (candidate && ALLOWED_MODEL_ID_RE.test(candidate)) {
        envModelOverride = candidate;
        break;
      }
    }

    const models: LLMModelOption[] = [...def.baseModels];
    if (envModelOverride && !models.some((m) => m.id === envModelOverride)) {
      models.unshift({
        id: envModelOverride,
        label: envModelOverride,
        note: 'Configured in .env',
      });
    }

    const defaultModel = envModelOverride || def.defaultModel;

    return {
      id: def.id,
      label: def.label,
      configured,
      missingEnvHint,
      defaultModel,
      models,
    };
  });

  const envDefaultProvider = normalizeProviderId(lookupEnvValue('LLM_PROVIDER', rootDotEnv)) ?? 'groq';
  const defaultEntry =
    providers.find((item) => item.id === envDefaultProvider) ?? providers[0];

  return {
    defaultProvider: defaultEntry.id,
    defaultModel: defaultEntry.defaultModel,
    providers,
  };
}

export type ResolvedModelSelection =
  | { ok: true; llmProvider: LLMProviderId; llmModel: string; explicit: boolean }
  | { ok: false; error: string };

/**
 * Validate optional client-selected provider/model against the server catalog.
 * When omitted, falls back cleanly to `.env` defaults without rejecting callers
 * that do not specify a model.
 */
export function resolveRequestedModelSelection(
  rawProvider: string | undefined,
  rawModel: string | undefined,
): ResolvedModelSelection {
  const catalog = getProvidersCatalog();
  const hasExplicitProvider = Boolean(rawProvider?.trim());
  const hasExplicitModel = Boolean(rawModel?.trim());

  if (!hasExplicitProvider && !hasExplicitModel) {
    return {
      ok: true,
      llmProvider: catalog.defaultProvider,
      llmModel: catalog.defaultModel,
      explicit: false,
    };
  }

  const providerId = hasExplicitProvider
    ? normalizeProviderId(rawProvider)
    : catalog.defaultProvider;

  if (!providerId) {
    return {
      ok: false,
      error: `Unsupported LLM provider '${rawProvider?.trim()}'. Choose Groq, xAI Grok, or Gemini 4.`,
    };
  }

  const entry = catalog.providers.find((item) => item.id === providerId);
  if (!entry) {
    return { ok: false, error: 'Selected LLM provider is not available.' };
  }

  if (!entry.configured) {
    return {
      ok: false,
      error: `${entry.label} is not configured on the server (missing ${entry.missingEnvHint}). Add the key to .env or choose another provider.`,
    };
  }

  const requestedModel = rawModel?.trim();
  if (!requestedModel) {
    return { ok: true, llmProvider: entry.id, llmModel: entry.defaultModel, explicit: true };
  }

  const matchingModel = entry.models.find((m) => m.id === requestedModel);
  if (!matchingModel) {
    return {
      ok: false,
      error: `Model '${requestedModel}' is not supported for ${entry.label}.`,
    };
  }

  return { ok: true, llmProvider: entry.id, llmModel: matchingModel.id, explicit: true };
}
