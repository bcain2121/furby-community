import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { readPrivate, same } from './app-snapshot-files.js';
import {
  transferOriginSchema,
  transferOriginUnsignedSchema,
  type TransferOrigin,
} from './planned-transfer-contracts.js';
import { transferDeploymentMac } from './planned-transfer-deployment.js';
import { backendGenerationSchema } from './backend-release-contracts.js';

export const transferOriginPath = (root: string) => path.join(root, '.data/transfer-origin.json');
export function signTransferOrigin(value: unknown) {
  const fields = transferOriginUnsignedSchema.parse(value),
    authentication = transferDeploymentMac(
      {
        root: fields.destination.physicalRoot,
        identityFile: fields.identityFile,
        ...fields.destination,
      },
      JSON.stringify(fields),
    );
  return transferOriginSchema.parse({ ...fields, authentication });
}
export function validateTransferOrigin(root: string, value: unknown) {
  const origin = transferOriginSchema.parse(value),
    { authentication, ...fields } = origin;
  if (fs.realpathSync(root) !== origin.destination.physicalRoot)
    throw Error('Transfer root differs from its deployment');
  const expected = signTransferOrigin(fields).authentication;
  if (!crypto.timingSafeEqual(Buffer.from(authentication, 'hex'), Buffer.from(expected, 'hex')))
    throw Error('Transfer binding authentication changed');
  return origin;
}
export function installTransferRuntimeSchema(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS app_transfer_activations(id TEXT PRIMARY KEY,transfer_id TEXT NOT NULL UNIQUE,ticket_sha256 TEXT NOT NULL,origin_json TEXT NOT NULL,state_sha256 TEXT NOT NULL,status TEXT NOT NULL CHECK(status IN ('active','retired')));
 CREATE TABLE IF NOT EXISTS app_transfer_current(id INTEGER PRIMARY KEY CHECK(id=1),activation_id TEXT NOT NULL REFERENCES app_transfer_activations(id));`);
}
const has = (db: Database.Database, name: string) =>
  !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
function retained(db: Database.Database) {
  return (
    (has(db, 'app_transfer_activations') &&
      !!db.prepare('SELECT 1 FROM app_transfer_activations LIMIT 1').get()) ||
    (has(db, 'app_transfer_current') &&
      !!db.prepare('SELECT 1 FROM app_transfer_current LIMIT 1').get())
  );
}
export function assertTransferReceipt(db: Database.Database, origin: TransferOrigin) {
  if (!has(db, 'app_transfer_activations') || !has(db, 'app_transfer_current'))
    throw Error('Transfer activation receipt is missing');
  const row = db
    .prepare(
      'SELECT a.* FROM app_transfer_current c JOIN app_transfer_activations a ON a.id=c.activation_id WHERE c.id=1',
    )
    .get() as
    | {
        id: string;
        transfer_id: string;
        ticket_sha256: string;
        origin_json: string;
        status: string;
      }
    | undefined;
  const installation = db.prepare('SELECT id FROM app_installation').all() as { id: string }[];
  if (
    !row ||
    row.id !== origin.activationId ||
    row.transfer_id !== origin.transferId ||
    row.ticket_sha256 !== origin.ticketSha256 ||
    row.status !== 'active' ||
    !same(transferOriginSchema.parse(JSON.parse(row.origin_json)), origin) ||
    installation.length !== 1 ||
    installation[0].id !== origin.installationId
  )
    throw Error('Transfer activation binding differs from its saved receipt');
}
/** Checked before runtime/database initialization. A data copy alone carries no host authority. */
export function transferRuntimeOrigin(root: string) {
  let db: Database.Database | undefined;
  try {
    let origin: TransferOrigin | null = null;
    try {
      fs.lstatSync(transferOriginPath(root));
      origin = validateTransferOrigin(
        root,
        JSON.parse(readPrivate(transferOriginPath(root), 65536).toString('utf8')),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (!origin) {
      let floor = 0;
      try {
        floor = backendGenerationSchema.parse(
          JSON.parse(
            readPrivate(path.join(root, '.data/backend-generation.json'), 65536).toString('utf8'),
          ),
        ).minimumReaderGeneration;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (floor < 7) return null;
    }
    const file = path.join(root, '.data/furby-assistant.db');
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !origin) return null;
      throw error;
    }
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      fs.lstatSync(path.join(root, '.data')).isSymbolicLink()
    )
      throw Error('Transfer database custody is unavailable');
    db = new Database(file, { readonly: true, fileMustExist: true, timeout: 500 });
    if (!origin) {
      if (retained(db)) throw Error('Transfer runtime binding is missing');
      return null;
    }
    assertTransferReceipt(db, origin);
    return origin;
  } catch {
    throw Error(
      'This migrated installation has no valid local deployment binding. Startup was blocked',
    );
  } finally {
    db?.close();
  }
}

/** Recheck against the actual opened writer before constructing app services. */
export function assertOpenedTransferReceipt(
  root: string,
  db: Database.Database,
  installationId: string,
) {
  try {
    let raw: Buffer;
    try {
      raw = readPrivate(transferOriginPath(root), 65536);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !retained(db)) return;
      throw error;
    }
    const origin = validateTransferOrigin(root, JSON.parse(raw.toString('utf8')));
    if (origin.installationId !== installationId) throw Error('Transfer installation differs');
    assertTransferReceipt(db, origin);
  } catch {
    throw Error(
      'This migrated installation has no valid local deployment binding. Startup was blocked',
    );
  }
}
