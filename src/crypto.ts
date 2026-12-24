import crypto from 'node:crypto';

export const DEFAULT_MASTER_KEY = 'default-capyllm-insecure-master-key-must-change-in-prod';
export const DEFAULT_COOKIE_SECRET = 'capyllm-default-session-secret-change-in-prod';

/** True when running under the test runner (bun test sets NODE_ENV=test). */
export function isTestRuntime(): boolean {
  return process.env.NODE_ENV === 'test';
}

export const MIN_SECRET_LENGTH = 32;

/** Every placeholder string documented in README.md, docker-compose.yml and .env.example. */
export const KNOWN_PLACEHOLDER_SECRETS: readonly string[] = [
  'generate-a-strong-random-master-key-here',
  'generate-another-random-secret',
  'change-this-to-a-secure-32-character-secret',
  'change-this-too',
  'inserisci-una-chiave-segreta-di-almeno-32-caratteri',
  'your-secret-master-encryption-key-min-32-chars',
];

const PLACEHOLDER_HINT = /^(change-?this|change-?me|generate-a|generate-another|your-secret|inserisci-una)/i;

/**
 * True when a secret is unset, shorter than MIN_SECRET_LENGTH, a built-in default,
 * a documented placeholder, or visibly looks like a placeholder.
 */
export function isInsecureSecret(value: string | undefined | null): boolean {
  if (!value || !value.trim()) return true;
  const v = value.trim();
  if (v.length < MIN_SECRET_LENGTH) return true;
  if (v === DEFAULT_MASTER_KEY || v === DEFAULT_COOKIE_SECRET) return true;
  const lower = v.toLowerCase();
  if (KNOWN_PLACEHOLDER_SECRETS.some((p) => p.toLowerCase() === lower)) return true;
  return PLACEHOLDER_HINT.test(v);
}

/**
 * Fails closed outside the test runner when CAPY_MASTER_KEY or the cookie secret is missing or default.
 * Throws with an actionable message.
 */
export function assertSecureConfig(): void {
  if (isTestRuntime()) return;
  if (isInsecureSecret(process.env.CAPY_MASTER_KEY)) {
    throw new Error(
      'CAPY_MASTER_KEY is not set or uses a built-in/placeholder value or is shorter than 32 characters. Refusing to start. ' +
      'Set CAPY_MASTER_KEY to a long random secret (e.g. `openssl rand -hex 32`).'
    );
  }
  const cookie = process.env.CAPY_COOKIE_SECRET || process.env.CAPY_MASTER_KEY;
  if (isInsecureSecret(cookie)) {
    throw new Error(
      'CAPY_COOKIE_SECRET is not set or uses a built-in/placeholder value or is shorter than 32 characters. Refusing to start. ' +
      'Set CAPY_COOKIE_SECRET to a long random secret (e.g. `openssl rand -hex 32`).'
    );
  }
}

/**
 * Returns the derived 32-byte AES key from CAPY_MASTER_KEY.
 * Outside the test runner an unset or default key is a hard error (fail closed).
 */
export function getMasterKey(): Buffer {
  let envKey = process.env.CAPY_MASTER_KEY;
  if (isInsecureSecret(envKey)) {
    // Under the test runner any non-empty value is honoured; otherwise the dev default is used.
    if (!isTestRuntime()) {
      throw new Error('CAPY_MASTER_KEY is not set or uses a built-in/placeholder value or is shorter than 32 characters. Refusing to use an insecure master key.');
    }
    if (!envKey) envKey = DEFAULT_MASTER_KEY;
  }
  return crypto.createHash('sha256').update(envKey as string).digest();
}

export interface DecryptResult {
  success: boolean;
  data?: string;
  error?: string;
}

/**
 * Encrypts plain text using AES-256-GCM AEAD.
 * Format: iv:tag:ciphertext (all base64url encoded).
 */
export function encryptSecret(plainText: string, masterKey?: Buffer): string {
  const key = masterKey || getMasterKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  return `${iv.toString('base64url')}:${tag.toString('base64url')}:${ciphertext.toString('base64url')}`;
}

/**
 * Decrypts an AES-256-GCM AEAD encrypted string.
 * Gracefully handles decryption errors (corrupted tag, wrong key, bad format).
 */
export function decryptSecret(cipherString: string, masterKey?: Buffer): DecryptResult {
  try {
    if (!cipherString || typeof cipherString !== 'string') {
      return { success: false, error: 'Empty or invalid ciphertext provided' };
    }

    const parts = cipherString.split(':');
    if (parts.length !== 3) {
      return { success: false, error: 'Malformed ciphertext format (expected iv:tag:ciphertext)' };
    }

    const [ivB64, tagB64, cipherB64] = parts;
    const iv = Buffer.from(ivB64, 'base64url');
    const tag = Buffer.from(tagB64, 'base64url');
    const ciphertext = Buffer.from(cipherB64, 'base64url');

    if (iv.length !== 12) {
      return { success: false, error: `Invalid IV length: expected 12 bytes, got ${iv.length}` };
    }
    if (tag.length !== 16) {
      return { success: false, error: `Invalid auth tag length: expected 16 bytes, got ${tag.length}` };
    }

    const key = masterKey || getMasterKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);

    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return { success: true, data: decrypted.toString('utf8') };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Decryption failed' };
  }
}

/**
 * Hashes a virtual key with SHA-256.
 */
export function hashVirtualKey(key: string): string {
  return crypto.createHash('sha256').update(key).digest('hex');
}

export interface GeneratedVirtualKey {
  fullKey: string;
  keyPrefix: string;
  keyHash: string;
}

/**
 * Generates a client virtual key: capy_live_<random_prefix_6>_<secret>
 */
export function generateVirtualKey(): GeneratedVirtualKey {
  const prefix = crypto.randomBytes(3).toString('hex'); // 6 hex chars
  const secret = crypto.randomBytes(24).toString('hex'); // 48 clean hex chars
  const fullKey = `capy_live_${prefix}_${secret}`;
  const keyPrefix = `capy_live_${prefix}`;
  const keyHash = hashVirtualKey(fullKey);

  return {
    fullKey,
    keyPrefix,
    keyHash,
  };
}

/**
 * Redacts any sensitive API keys or credential patterns from error messages, logs, or payload snippets.
 */
export function sanitizeErrorMessage(message: string): string {
  if (!message || typeof message !== 'string') return '';
  return message
    // Match common API key formats (OpenAI, Gemini, Groq, Mistral, Anthropic, Bearer tokens, hex strings)
    .replace(/(?:sk-[a-zA-Z0-9_-]{8,}|AIza[a-zA-Z0-9_-]{8,}|gsk_[a-zA-Z0-9_-]{8,}|capy_live_[a-zA-Z0-9_-]{8,}|Bearer\s+[a-zA-Z0-9_\-\.]{8,})/gi, '[RISERVATO]')
    // Match any remaining generic high-entropy key tokens
    .replace(/(?:key|token|secret)[:=\s]+["']?([a-zA-Z0-9_\-]{12,})["']?/gi, 'key: "[RISERVATO]"');
}

/**
 * Masks an API key for safe display. Completely conceals digits/characters to avoid leaking prefix/suffix.
 */
export function maskKey(key: string): string {
  if (!key) return '';
  return '••••••••••••';
}
