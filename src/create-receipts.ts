// SPDX-License-Identifier: AGPL-3.0-only
import { DAY } from "./availability-history";
import type { ConfirmationJob } from "./notification-jobs";

export const monitorCollection = "/api/v1/monitors";
export const versionedDestinationsPath = "/api/v1/destinations";
export type CreateEndpoint = typeof monitorCollection | typeof versionedDestinationsPath;
export type IdempotencyRequest = { key: string; digest: ArrayBuffer };
export type CreateResult = { status: number; body: string; headers: Record<string, string> };
export type SavedCreateResult = CreateResult & { confirmation?: ConfirmationJob };

export class CreateReceipts {
  private readonly confirmationHandoffs = new Set<string>();

  constructor(private readonly sql: SqlStorage, private readonly deliverIfCurrent: (job: ConfirmationJob) => Promise<"complete" | "retry">) {
    sql.exec(`CREATE TABLE IF NOT EXISTS create_results (
      endpoint TEXT NOT NULL, key TEXT NOT NULL, digest BLOB NOT NULL, expiresAt INTEGER NOT NULL,
      result TEXT NOT NULL, PRIMARY KEY (endpoint, key)
    )`);
    sql.exec("CREATE INDEX IF NOT EXISTS create_results_expiry ON create_results (expiresAt)");
  }

  lookup(endpoint: CreateEndpoint, request?: IdempotencyRequest) {
    if (!request) return;
    const [saved] = this.sql.exec<{ result: string | null }>(
      "SELECT CASE WHEN digest = ? THEN result END AS result FROM create_results WHERE endpoint = ? AND key = ? AND expiresAt > ?",
      request.digest, endpoint, request.key, Date.now(),
    ).toArray();
    if (saved) return saved.result === null ? "idempotency-conflict" as const : JSON.parse(saved.result) as SavedCreateResult;
  }

  replay(endpoint: CreateEndpoint, request: IdempotencyRequest) {
    const saved = this.lookup(endpoint, request);
    return saved && saved !== "idempotency-conflict" && saved.confirmation
      ? this.handoff(endpoint, request.key, saved.confirmation).then(() => saved)
      : saved;
  }

  record(endpoint: CreateEndpoint, request: IdempotencyRequest, result: SavedCreateResult) {
    const now = Date.now();
    this.sql.exec(
      "INSERT OR REPLACE INTO create_results (endpoint, key, digest, expiresAt, result) VALUES (?, ?, ?, ?, ?)",
      endpoint, request.key, request.digest, now + DAY, JSON.stringify(result),
    );
  }

  async handoff(endpoint: CreateEndpoint, key: string, job: ConfirmationJob) {
    if (this.confirmationHandoffs.has(job.deliveryId)) return;
    this.confirmationHandoffs.add(job.deliveryId);
    try {
      if (await this.deliverIfCurrent(job) === "retry") return;
      this.sql.exec(
        `UPDATE create_results SET result = json_remove(result, '$.confirmation')
         WHERE endpoint = ? AND key = ? AND json_extract(result, '$.confirmation.deliveryId') = ?`,
        endpoint, key, job.deliveryId,
      );
    } finally {
      this.confirmationHandoffs.delete(job.deliveryId);
    }
  }

  pruneExpired() {
    this.sql.exec(
      `DELETE FROM create_results WHERE rowid IN (
        SELECT rowid FROM create_results WHERE expiresAt <= ? ORDER BY expiresAt LIMIT 100
      )`,
      Date.now(),
    );
  }
}
