# Production deployment and rollback

Use Node 22 and a MongoDB replica set or sharded cluster with a writable primary and majority writes. Confirm unique indexes with `node server/scripts/checkIntegrityIndexes.js` before enabling application traffic. This script only reads topology and index metadata and counts duplicate groups. Review any missing index or duplicate result before creating indexes. Automatic model/index setup is disabled in the running application. For an approved missing index with zero duplicate groups, use the reported collection and index key with `db.getCollection(collection).createIndex(key, { unique: true })` in the approved database administration session. Confirm the backup and rerun the preflight after creating the index.

## Runtime environment

| Variable | Configuration |
| --- | --- |
| `MONGO_URI` | Set the rotated connection string with the intended database name through Render secret configuration. |
| `AUTH_TOKEN_SECRET` | Preserve a secured, stable application signing secret across instances. Rotation invalidates existing sessions. |
| `ADMIN_INITIAL_PASSWORD` | Bootstrap a new empty authentication collection only. Existing authentication records retain their passwords. |
| `PARTNER_ACCESS_PIN` | Set the authorized partner PIN in secret storage. Changing the PIN requires coordinating with users. |
| `CORS_ORIGINS` | Comma-separated exact origins for approved additional frontends, including staging. |
| `ENABLE_ALERT_CRON` | Set `false` for staging and on secondary backend instances. Set `true` on the designated scheduler if automatic alerts are in use. |
| `GMAIL_USER`, `GMAIL_PASS` | Configure rotated email credentials on the instance responsible for alerts. |
| `VITE_API_URL` | Build-time frontend API base URL. Use your staging backend in staging. An empty effective value uses the same-origin proxy. |
| `PORT`, `NODE_ENV` | Set the backend listener port and deployment environment. |

## Backup and deployment

1. Restrict access to the existing credential, rotate the exposed MongoDB and SMTP secrets and review historical Git and access logs. Coordinate repository history cleanup with the owner.
2. Take a managed Atlas snapshot or a consistent database archive during a write pause. Save the backup encrypted with restricted access. Record a checksum and restore the backup to an isolated cluster to verify indexes, collection counts and representative records. Handle the archive as customer and authentication data.
3. Run the read-only inventory and index preflights on the verified restore. Resolve duplicates and unsafe receipt mappings through the approved reconciliation procedure.
4. Run the regression commands in [REGRESSION_TEST_RESULTS.md](REGRESSION_TEST_RESULTS.md) before rollout. Build the SPA from `client/`. Use the paired API and SPA releases because new sale and receipt requests require an idempotency key and whole-array rentals require their record version.
5. Deploy in staging with isolated test fixtures and alerts disabled. Verify login for both roles, sale cancellation and restore, goods receipt, rental return and rollback, reports, readiness and recovery from an outage.
6. With owner approval, deploy the API and client together during a maintenance window. Use `/api/system/health` for process liveness and `/api/system/readiness` for MongoDB readiness. `/api/system/status` exposes the public availability flag and database type.
7. Review HTTP 503s, concurrency conflicts, rejected invalid requests and the Admin audit export after rollout. Keep the JSON files out of service configuration and scheduled jobs.

## Rollback

Temporarily stop business writes and preserve all records accepted after cutover. Take a fresh backup. Roll the frontend and backend forward to a corrected paired release or back to an owner-approved MongoDB-only release with documented compatibility for receipt lines, record versions and operation claims. The previous baseline contains automatic seeding and fallback behavior. Keep traffic paused if a safe paired rollback is unavailable. Preserve post-cutover transactions, receipt evidence and audit events before any targeted recovery. A restore over the current live database requires separate approval and a reviewed transaction replay plan.
