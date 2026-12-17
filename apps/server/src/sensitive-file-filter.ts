/**
 * Sensitive file path filter for artifact downloads and shared workspace browsing (SEC-06).
 */

const SENSITIVE_BASENAMES = new Set([
  '.env',
  '.npmrc',
  '.netrc',
  '.pypirc',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'credentials.json',
  'secrets.json',
]);

const SENSITIVE_PATTERNS: readonly RegExp[] = [
  /(^|\/)\.env(\.[a-z0-9._-]+)?$/i,
  /(^|\/)\.git\/(config|credentials)$/i,
  /(^|\/)\.ssh\//i,
  /(^|\/)\.aws\/(credentials|config)$/i,
  /\.(pem|key|p12|pfx|jks|sqlite|sqlite3|db|db-wal|db-shm)$/i,
];

export function isSensitiveArtifactPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/').trim();
  if (!normalized) return false;
  const base = normalized.split('/').pop()?.toLowerCase() ?? '';
  if (SENSITIVE_BASENAMES.has(base)) return true;
  return SENSITIVE_PATTERNS.some((re) => re.test(normalized));
}
