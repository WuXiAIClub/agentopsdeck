import { X509Certificate } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { bindingKey, identifier, type Binding, type Principal } from './foundation.js';
import type { Recipient } from './invitations.js';

export type DynamicRecipientRow = {
  bindingId: string;
  hubId: string;
  subject: string;
  certificatePem: string;
  label?: string;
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

function validateOrigin(origin: string): string {
  const parsed = new URL(origin);
  if (parsed.protocol !== 'https:' || parsed.origin !== origin) {
    throw new Error('Expected HTTPS origin without path');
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
  }

  addRecipient(input: {
    bindingId: string;
    hubId: string;
    subject: string;
    certificatePem: string;
    label?: string;
  }, now = Date.now()): DynamicRecipientRow {
    const bindingId = validateLabel(input.bindingId, 'bindingId');
    const hubId = identifier(input.hubId);
    const subject = identifier(input.subject);
    const { pem, fingerprint256 } = validateCertificatePem(input.certificatePem);
    const label = typeof input.label === 'string' && input.label.trim() ? input.label.trim().slice(0, 128) : undefined;
    this.db.prepare(`
      INSERT INTO federation_dynamic_recipients
        (binding_id, hub_id, subject, certificate_pem, fingerprint, label, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(bindingId, hubId, subject, pem, fingerprint256, label ?? null, now);
    return { bindingId, hubId, subject, certificatePem: pem, ...(label ? { label } : {}), createdAt: now };
  }

  removeRecipient(bindingId: string): boolean {
    return this.db.prepare('DELETE FROM federation_dynamic_recipients WHERE binding_id=?')
      .run(validateLabel(bindingId, 'bindingId')).changes === 1;
  }

  listRecipients(): DynamicRecipientRow[] {
    return this.db.prepare(`
      SELECT binding_id, hub_id, subject, certificate_pem, label, created_at
      FROM federation_dynamic_recipients ORDER BY created_at, binding_id
    `).all().map(row => ({
      bindingId: String(row.binding_id),
      hubId: String(row.hub_id),
      subject: String(row.subject),
      certificatePem: String(row.certificate_pem),
      ...(typeof row.label === 'string' && row.label ? { label: row.label } : {}),
      createdAt: Number(row.created_at),
    }));
  }

  addImport(input: {
    bindingId: string;
    nodeId: string;
    subject: string;
    origin: string;
    certificatePem?: string;
    transport?: PeerTransportMode;
    label?: string;
  }, now = Date.now()): DynamicImportRow {
    const bindingId = validateLabel(input.bindingId, 'bindingId');
    const nodeId = identifier(input.nodeId);
    const subject = identifier(input.subject);
    const origin = validateOrigin(input.origin);
    const transport: PeerTransportMode = input.transport === 'https-signed' ? 'https-signed' : 'mtls';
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
