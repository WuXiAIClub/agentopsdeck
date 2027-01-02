import { X509Certificate } from 'node:crypto';
import { isIP } from 'node:net';
import type { DatabaseSync } from 'node:sqlite';
import { normalizeFederationCreationPolicy, type FederationCreationPolicy } from '@agentopsdeck/shared';
import { isNodeId } from '../connector/node-identity.js';
import { bindingKey, identifier, type Binding, type Principal } from './foundation.js';
import type { Recipient } from './invitations.js';

export type DynamicRecipientRow = {
  bindingId: string;
  hubId: string;
  subject: string;
  certificatePem: string;
  label?: string;
  allowFullProxy: boolean;
  creationPolicy?: FederationCreationPolicy;
  createdAt: number;
};

export type PeerTransportMode = 'mtls' | 'https-signed';

export type DynamicImportRow = {
  bindingId: string;
  nodeId: string;
  subject: string;
  origin: string;
  certificatePem: string;
  transport: PeerTransportMode;
  label?: string;
  createdAt: number;
};

const LABEL_RE = /^[a-zA-Z0-9_-][a-zA-Z0-9_.:-]{0,127}$/;
const MAX_DYNAMIC_RECIPIENTS = 128;
const MAX_DYNAMIC_IMPORTS = 64;

function validateLabel(value: string, field: string): string {
  const clean = identifier(value);
  if (!LABEL_RE.test(clean)) throw new Error(`Invalid ${field}`);
  return clean;
}

function validateCertificatePem(pem: string): { pem: string; fingerprint256: string } {
  if (typeof pem !== 'string' || !pem.trim() || Buffer.byteLength(pem) > 32768) {
    throw new Error('Invalid certificate PEM');
  }
  const cert = new X509Certificate(Buffer.from(pem, 'utf8'));
  return { pem: cert.toString(), fingerprint256: cert.fingerprint256 };
}

function isBlockedImportHost(hostname: string, transport: PeerTransportMode, allowLoopback = false): boolean {
  const raw = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!raw) return true;
  if (raw === 'metadata.google.internal' || raw === 'metadata.goog' || raw === '0.0.0.0' || raw === '::') {
    return true;
  }
  const ipVer = isIP(raw);
  if (ipVer === 4) {
    const parts = raw.split('.').map(Number);
    const [a = 0, b = 0] = parts;
    // Always block 0.0.0.0/8 and link-local / cloud metadata 169.254.0.0/16.
    if (a === 0 || (a === 169 && b === 254)) return true;
    if (a === 127 && transport === 'https-signed' && !allowLoopback) return true;
    return false;
  }
  if (ipVer === 6) {
    if (raw === '::' || raw.startsWith('fe8') || raw.startsWith('fe9') || raw.startsWith('fea') || raw.startsWith('feb')
      || raw === 'fd00:ec2::254' || raw.startsWith('::ffff:169.254.') || raw.startsWith('::ffff:0.')) {
      return true;
    }
    if ((raw === '::1' || raw.startsWith('::ffff:127.')) && transport === 'https-signed' && !allowLoopback) {
      return true;
    }
    return false;
  }
  if (transport === 'https-signed' && !allowLoopback && (raw === 'localhost' || raw.endsWith('.localhost'))) {
    return true;
  }
  return false;
}

function validateOrigin(origin: string, transport: PeerTransportMode, allowLoopback = false): string {
  const parsed = new URL(origin);
  if (parsed.protocol !== 'https:' || parsed.origin !== origin || parsed.username || parsed.password) {
    throw new Error('Expected HTTPS origin without path');
  }
  if (isBlockedImportHost(parsed.hostname, transport, allowLoopback)) {
    throw new Error('Import origin host is not allowed');
  }
  return origin;
}

/**
 * SQLite-backed dynamic pairing store so operators can add/remove federation
 * recipients and import sources at runtime without editing JSON or restarting.
 */
export class DynamicPairingStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS federation_dynamic_recipients (
        binding_id TEXT PRIMARY KEY,
        hub_id TEXT NOT NULL,
        subject TEXT NOT NULL,
        certificate_pem TEXT NOT NULL,
        fingerprint TEXT NOT NULL UNIQUE,
        label TEXT,
        allow_full_proxy INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS federation_dynamic_imports (
        binding_id TEXT PRIMARY KEY,
        node_id TEXT NOT NULL,
        subject TEXT NOT NULL,
        origin TEXT NOT NULL,
        certificate_pem TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        transport TEXT,
        label TEXT,
        created_at INTEGER NOT NULL
      );
    `);
    try {
      db.exec('ALTER TABLE federation_dynamic_imports ADD COLUMN transport TEXT');
    } catch {
      // Column already exists on newer databases.
    }
    try {
      db.exec('ALTER TABLE federation_dynamic_recipients ADD COLUMN allow_full_proxy INTEGER NOT NULL DEFAULT 0');
    } catch {
      // Column already exists on newer databases.
    }
    try {
      db.exec('ALTER TABLE federation_dynamic_recipients ADD COLUMN creation_policy_json TEXT');
    } catch {
      // Column already exists on newer databases.
    }
  }

  addRecipient(input: {
    bindingId: string;
    hubId: string;
    subject: string;
    certificatePem: string;
    label?: string;
    allowFullProxy?: boolean;
  }, now = Date.now()): DynamicRecipientRow {
    const count = Number(this.db.prepare('SELECT COUNT(*) AS n FROM federation_dynamic_recipients').get()?.n ?? 0);
    if (count >= MAX_DYNAMIC_RECIPIENTS) throw new Error('Maximum dynamic recipient pairings reached');
    const bindingId = validateLabel(input.bindingId, 'bindingId');
    const hubId = identifier(input.hubId);
    const subject = identifier(input.subject);
    const { pem, fingerprint256 } = validateCertificatePem(input.certificatePem);
    const label = typeof input.label === 'string' && input.label.trim() ? input.label.trim().slice(0, 128) : undefined;
    const allowFullProxy = input.allowFullProxy === true;
    this.db.prepare(`
      INSERT INTO federation_dynamic_recipients
        (binding_id, hub_id, subject, certificate_pem, fingerprint, label, allow_full_proxy, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(bindingId, hubId, subject, pem, fingerprint256, label ?? null, allowFullProxy ? 1 : 0, now);
    return { bindingId, hubId, subject, certificatePem: pem, ...(label ? { label } : {}), allowFullProxy, createdAt: now };
  }

  setRecipientFullProxy(bindingId: string, allowFullProxy: boolean): boolean {
    return this.db.prepare('UPDATE federation_dynamic_recipients SET allow_full_proxy=? WHERE binding_id=?')
      .run(allowFullProxy ? 1 : 0, validateLabel(bindingId, 'bindingId')).changes === 1;
  }

  setRecipientCreationPolicy(bindingId: string, policy: FederationCreationPolicy | null): boolean {
    const clean = policy ? normalizeFederationCreationPolicy(policy) : null;
    if (policy && !clean) throw new Error('Invalid creation policy');
    return this.db.prepare('UPDATE federation_dynamic_recipients SET creation_policy_json=? WHERE binding_id=?')
      .run(clean ? JSON.stringify(clean) : null, validateLabel(bindingId, 'bindingId')).changes === 1;
  }

  removeRecipient(bindingId: string): boolean {
    return this.db.prepare('DELETE FROM federation_dynamic_recipients WHERE binding_id=?')
      .run(validateLabel(bindingId, 'bindingId')).changes === 1;
  }

  listRecipients(): DynamicRecipientRow[] {
    return this.db.prepare(`
      SELECT binding_id, hub_id, subject, certificate_pem, label, allow_full_proxy, creation_policy_json, created_at
      FROM federation_dynamic_recipients ORDER BY created_at, binding_id
    `).all().map(row => {
      let creationPolicy: FederationCreationPolicy | undefined;
      if (typeof row.creation_policy_json === 'string' && row.creation_policy_json) {
        try {
          creationPolicy = normalizeFederationCreationPolicy(JSON.parse(row.creation_policy_json));
        } catch { /* ignore malformed policy row (fails closed) */ }
      }
      return {
        bindingId: String(row.binding_id),
        hubId: String(row.hub_id),
        subject: String(row.subject),
        certificatePem: String(row.certificate_pem),
        ...(typeof row.label === 'string' && row.label ? { label: row.label } : {}),
        allowFullProxy: Number(row.allow_full_proxy) === 1,
        ...(creationPolicy ? { creationPolicy } : {}),
        createdAt: Number(row.created_at),
      };
    });
  }

  addImport(input: {
    bindingId: string;
    nodeId: string;
    subject: string;
    origin: string;
    certificatePem?: string;
    transport?: PeerTransportMode;
    label?: string;
    allowLoopback?: boolean;
  }, now = Date.now()): DynamicImportRow {
    const count = Number(this.db.prepare('SELECT COUNT(*) AS n FROM federation_dynamic_imports').get()?.n ?? 0);
    if (count >= MAX_DYNAMIC_IMPORTS) throw new Error('Maximum dynamic import pairings reached');
    const bindingId = validateLabel(input.bindingId, 'bindingId');
    const nodeId = identifier(input.nodeId);
    if (!isNodeId(nodeId)) throw new Error('Invalid federation node');
    const subject = identifier(input.subject);
    const transport: PeerTransportMode = input.transport === 'https-signed' ? 'https-signed' : 'mtls';
    const origin = validateOrigin(input.origin, transport, input.allowLoopback === true);
    let pem = '';
    let fingerprint256 = '';
    if (transport === 'https-signed' && (!input.certificatePem || !input.certificatePem.trim())) {
      pem = '';
      fingerprint256 = '';
    } else {
      const checked = validateCertificatePem(input.certificatePem ?? '');
      pem = checked.pem;
      fingerprint256 = checked.fingerprint256;
    }
    const label = typeof input.label === 'string' && input.label.trim() ? input.label.trim().slice(0, 128) : undefined;
    this.db.prepare(`
      INSERT INTO federation_dynamic_imports
        (binding_id, node_id, subject, origin, certificate_pem, fingerprint, transport, label, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(bindingId, nodeId, subject, origin, pem, fingerprint256, transport, label ?? null, now);
    return { bindingId, nodeId, subject, origin, certificatePem: pem, transport, ...(label ? { label } : {}), createdAt: now };
  }

  removeImport(bindingId: string): boolean {
    return this.db.prepare('DELETE FROM federation_dynamic_imports WHERE binding_id=?')
      .run(validateLabel(bindingId, 'bindingId')).changes === 1;
  }

  listImports(): DynamicImportRow[] {
    return this.db.prepare(`
      SELECT binding_id, node_id, subject, origin, certificate_pem, transport, label, created_at
      FROM federation_dynamic_imports ORDER BY created_at, binding_id
    `).all().map(row => ({
      bindingId: String(row.binding_id),
      nodeId: String(row.node_id),
      subject: String(row.subject),
      origin: String(row.origin),
      certificatePem: String(row.certificate_pem),
      transport: row.transport === 'https-signed' ? 'https-signed' as const : 'mtls' as const,
      ...(typeof row.label === 'string' && row.label ? { label: row.label } : {}),
      createdAt: Number(row.created_at),
    }));
  }
}

export function recipientFromDynamic(row: DynamicRecipientRow, nodeId: string): { recipient: Recipient; certificate: Buffer } {
  const binding: Binding = { nodeId, hubId: row.hubId, bindingId: row.bindingId };
  bindingKey(binding);
  const actor: Principal = { issuer: row.hubId, subject: row.subject };
  return { recipient: { binding, actor }, certificate: Buffer.from(row.certificatePem, 'utf8') };
}
