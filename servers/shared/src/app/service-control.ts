import crypto from 'node:crypto';
import type { z } from 'zod';
import type { AppStore } from './store.js';
import { AppError } from './errors.js';
import type { RuntimeBuild } from './runtime-status.js';
import {
  SERVICE_LIMITS,
  createRestartReviewSchema,
  createServiceRestartSchema,
  serviceCommandSchema,
  restartReviewSchema,
  serviceStatusSchema,
  serviceDoctorSchema,
  type RuntimeControlHost,
} from './service-contracts.js';

type ReviewRow = {
  id: string;
  request_key: string;
  payload_hash: string;
  device_id: string;
  data_json: string;
};
type CommandRow = {
  id: string;
  request_key: string;
  payload_hash: string;
  device_id: string;
  review_id: string;
  instance_id: string;
  manager_id: string;
  backend_json: string;
  status: string;
  reason: string | null;
  new_instance_id: string | null;
  created_at: string;
  updated_at: string;
};
const hash = (value: unknown) =>
  crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const uuid = () => crypto.randomUUID();

export class ServiceControl {
  readonly instanceId = uuid();
  private doctorResult: z.infer<typeof serviceDoctorSchema> | null = null;
  constructor(
    private store: AppStore,
    private backend: RuntimeBuild | null,
    private host: RuntimeControlHost | undefined,
    private fixture: boolean,
    private clock: () => number = Date.now,
  ) {
    store.db
      .exec(`CREATE TABLE IF NOT EXISTS app_service_reviews(id TEXT PRIMARY KEY,request_key TEXT NOT NULL UNIQUE,payload_hash TEXT NOT NULL,device_id TEXT NOT NULL REFERENCES app_devices(id),data_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS app_service_commands(id TEXT PRIMARY KEY,request_key TEXT NOT NULL UNIQUE,payload_hash TEXT NOT NULL,device_id TEXT NOT NULL REFERENCES app_devices(id),
      review_id TEXT NOT NULL UNIQUE REFERENCES app_service_reviews(id),instance_id TEXT NOT NULL,manager_id TEXT NOT NULL,backend_json TEXT NOT NULL,status TEXT NOT NULL,reason TEXT,new_instance_id TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);`);
  }
  private stamp() {
    return new Date(this.clock()).toISOString();
  }
  private reason() {
    return this.fixture
      ? 'fixture'
      : !this.host || !this.backend
        ? 'unmanaged'
        : !this.host.connected()
          ? 'manager-disconnected'
          : ('available' as const);
  }
  status(runtime: z.infer<typeof serviceStatusSchema>['runtime']) {
    return serviceStatusSchema.parse({
      installationId: this.store.installationId,
      instanceId: this.instanceId,
      runtime,
      restart: { supported: this.reason() === 'available', reason: this.reason() },
    });
  }
  doctor() {
    if (
      this.doctorResult &&
      this.clock() - Date.parse(this.doctorResult.observedAt) < SERVICE_LIMITS.doctorCacheMs
    )
      return { ...this.doctorResult, cached: true };
    const checked = (read: () => boolean) => {
      try {
        return read();
      } catch {
        return false;
      }
    };
    this.doctorResult = serviceDoctorSchema.parse({
      installationId: this.store.installationId,
      instanceId: this.instanceId,
      observedAt: this.stamp(),
      cached: false,
      checks: [
        {
          id: 'sqlite-quick-check',
          passed: checked(() => {
            const rows = this.store.db.prepare('PRAGMA quick_check(1)').all() as Record<
              string,
              unknown
            >[];
            return rows.length === 1 && Object.values(rows[0])[0] === 'ok';
          }),
        },
        {
          id: 'foreign-key-check',
          passed: checked(
            () => this.store.db.prepare('PRAGMA foreign_key_check').all().length === 0,
          ),
        },
      ],
    });
    return this.doctorResult;
  }
  started() {
    this.store.db.transaction(() => {
      const resumed = this.host?.resumeCommandId;
      if (resumed) {
        const row = this.row(resumed);
        if (
          row.status !== 'awaiting-restart' ||
          row.manager_id !== this.host!.managerId ||
          row.backend_json !== JSON.stringify(this.backend) ||
          row.instance_id === this.instanceId
        )
          throw new AppError(409, 'The controlled restart receipt does not match this service.');
        this.store.db
          .prepare(
            "UPDATE app_service_commands SET status='completed',new_instance_id=?,updated_at=? WHERE id=?",
          )
          .run(this.instanceId, this.stamp(), resumed);
        this.event(resumed);
      }
      const rows = this.store.db
        .prepare(
          "SELECT id FROM app_service_commands WHERE instance_id<>? AND status IN ('accepted','draining','awaiting-restart')",
        )
        .all(this.instanceId) as { id: string }[];
      for (const row of rows) {
        this.store.db
          .prepare(
            "UPDATE app_service_commands SET status='interrupted',reason='server-changed',updated_at=? WHERE id=?",
          )
          .run(this.stamp(), row.id);
        this.event(row.id);
      }
    })();
  }
  review(
    deviceId: string,
    raw: z.input<typeof createRestartReviewSchema>,
    work: z.infer<typeof restartReviewSchema>['work'],
  ) {
    const input = createRestartReviewSchema.parse(raw),
      digest = hash(input);
    return this.store.db.transaction(() => {
      const old = this.store.db
        .prepare('SELECT * FROM app_service_reviews WHERE request_key=?')
        .get(input.requestKey) as ReviewRow | undefined;
      if (old) {
        if (old.device_id !== deviceId || old.payload_hash !== digest)
          throw new AppError(409, 'This restart review request already has different content.');
        return restartReviewSchema.parse(JSON.parse(old.data_json));
      }
      this.assertAvailable();
      if (input.instanceId !== this.instanceId)
        throw new AppError(
          409,
          'The server changed. Refresh its status before reviewing restart.',
          'service_changed',
        );
      if (
        (
          this.store.db.prepare('SELECT count(*) AS n FROM app_service_reviews').get() as {
            n: number;
          }
        ).n >= SERVICE_LIMITS.reviews
      )
        throw new AppError(429, 'Restart review history is full. Ask the operator to inspect it.');
      const review = restartReviewSchema.parse({
        id: uuid(),
        requestKey: input.requestKey,
        installationId: this.store.installationId,
        instanceId: this.instanceId,
        managerId: this.host!.managerId,
        backend: this.backend,
        work,
        impact: 'interrupt-active-retain-queued-v1',
        createdAt: this.stamp(),
        expiresAt: new Date(this.clock() + SERVICE_LIMITS.reviewSeconds * 1000).toISOString(),
      });
      this.store.db
        .prepare('INSERT INTO app_service_reviews VALUES(?,?,?,?,?)')
        .run(review.id, input.requestKey, digest, deviceId, JSON.stringify(review));
      return review;
    })();
  }
  create(
    deviceId: string,
    raw: z.input<typeof createServiceRestartSchema>,
    exclusive: () => boolean,
  ) {
    const input = createServiceRestartSchema.parse(raw),
      digest = hash(input);
    return this.store.db.transaction(() => {
      const prior = this.store.db
        .prepare('SELECT * FROM app_service_commands WHERE request_key=?')
        .get(input.requestKey) as CommandRow | undefined;
      if (prior) {
        if (prior.device_id !== deviceId || prior.payload_hash !== digest)
          throw new AppError(409, 'This restart request already has different content.');
        return { command: this.decode(prior), created: false };
      }
      this.assertAvailable();
      if (!exclusive())
        throw new AppError(
          409,
          'Another change or upload is still finishing. Wait, then review restart again.',
          'service_busy',
        );
      const row = this.store.db
        .prepare('SELECT * FROM app_service_reviews WHERE id=?')
        .get(input.reviewId) as ReviewRow | undefined;
      if (!row || row.device_id !== deviceId)
        throw new AppError(404, 'Restart review was not found');
      const review = restartReviewSchema.parse(JSON.parse(row.data_json));
      if (
        review.instanceId !== this.instanceId ||
        review.managerId !== this.host!.managerId ||
        JSON.stringify(review.backend) !== JSON.stringify(this.backend) ||
        Date.parse(review.expiresAt) <= this.clock()
      )
        throw new AppError(
          409,
          'This restart review changed or expired. Review the current server.',
          'service_review_expired',
        );
      if (
        this.store.db
          .prepare('SELECT id FROM app_service_commands WHERE review_id=?')
          .get(review.id)
      )
        throw new AppError(409, 'This review already has a restart receipt.');
      if (
        (
          this.store.db.prepare('SELECT count(*) AS n FROM app_service_commands').get() as {
            n: number;
          }
        ).n >= SERVICE_LIMITS.commands
      )
        throw new AppError(429, 'Restart receipt history is full. Ask the operator to inspect it.');
      const id = uuid(),
        at = this.stamp();
      this.store.db
        .prepare('INSERT INTO app_service_commands VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(
          id,
          input.requestKey,
          digest,
          deviceId,
          review.id,
          this.instanceId,
          this.host!.managerId,
          JSON.stringify(this.backend),
          'accepted',
          null,
          null,
          at,
          at,
        );
      this.event(id);
      return { command: this.get(id, deviceId), created: true };
    })();
  }
  get(id: string, deviceId: string) {
    const row = this.row(id);
    if (row.device_id !== deviceId) throw new AppError(404, 'Restart receipt was not found');
    return this.decode(row);
  }
  byRequest(key: string, deviceId: string) {
    const row = this.store.db
      .prepare('SELECT id FROM app_service_commands WHERE request_key=? AND device_id=?')
      .get(key, deviceId) as { id: string } | undefined;
    if (!row) throw new AppError(404, 'Restart receipt was not found', 'service_receipt_missing');
    return this.get(row.id, deviceId);
  }
  awaiting(id: string) {
    const row = this.row(id);
    if (row.instance_id !== this.instanceId || row.status !== 'draining')
      throw new AppError(409, 'Restart drain ownership changed');
    this.store.db
      .prepare("UPDATE app_service_commands SET status='awaiting-restart',updated_at=? WHERE id=?")
      .run(this.stamp(), id);
    this.event(id);
  }
  async dispatch(id: string, drain: () => Promise<void>) {
    const row = this.row(id);
    if (row.status !== 'accepted' || row.instance_id !== this.instanceId) return;
    const device = this.store.device(row.device_id);
    if (device.status !== 'active' || device.expiresAt <= this.clock()) {
      this.fail(id, 'initiator-revoked');
      return;
    }
    if (this.reason() !== 'available') {
      this.fail(id, 'manager-unavailable');
      return;
    }
    if (
      !this.store.db
        .prepare(
          "UPDATE app_service_commands SET status='draining',updated_at=? WHERE id=? AND status='accepted'",
        )
        .run(this.stamp(), id).changes
    )
      return;
    this.event(id);
    try {
      await this.host!.restart(id, drain);
    } catch {
      try {
        this.fail(id, 'shutdown-failed');
      } catch {
        /* The old store may already be closed. Startup will require an explicit matching receipt. */
      }
    }
  }
  private assertAvailable() {
    if (this.reason() !== 'available')
      throw new AppError(
        422,
        'Controlled restart requires a connected reviewed-package launcher. No restart was started.',
        'service_restart_unavailable',
      );
  }
  private row(id: string) {
    const row = this.store.db.prepare('SELECT * FROM app_service_commands WHERE id=?').get(id) as
      CommandRow | undefined;
    if (!row) throw new AppError(404, 'Restart receipt was not found');
    return row;
  }
  private decode(row: CommandRow) {
    return serviceCommandSchema.parse({
      id: row.id,
      requestKey: row.request_key,
      reviewId: row.review_id,
      installationId: this.store.installationId,
      oldInstanceId: row.instance_id,
      newInstanceId: row.new_instance_id,
      backend: JSON.parse(row.backend_json),
      status: row.status,
      reason: row.reason,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });
  }
  private event(id: string) {
    this.store.event('service.command.updated', this.decode(this.row(id)));
  }
  private fail(id: string, reason: z.infer<typeof serviceCommandSchema>['reason']) {
    this.store.db
      .prepare(
        "UPDATE app_service_commands SET status='failed',reason=?,updated_at=? WHERE id=? AND status IN ('accepted','draining')",
      )
      .run(reason, this.stamp(), id);
    this.event(id);
  }
}
