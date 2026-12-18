# Per-Tenant Backup Archive Format

This page describes what a per-tenant backup produced by
`src/tenants/backup.ts` actually contains, so operators can inspect, verify,
or migrate archives by hand. For the gateway methods and CLI surface, see
[Backup and Restore](README.md#backup-and-restore).

## Archive contents

A backup is a single gzipped tar archive (`.tar.gz`) of the tenant's whole
state directory, `<stateDir>/tenants/<tenantId>/`. The archive is created
with `portable: true` from `.` inside that directory, so entries are stored
relative to the tenant state directory root (for example
`./openclaw.json`, `./workspace/...`, `./agents/...`).

Everything under the tenant state directory at backup time is included:
config overlay, workspace, agent sessions, memory databases, plugins,
sandboxes, and credentials. Nothing outside the tenant state directory is
included — in particular not the shared gateway config, other tenants'
state, or the tenant registry.

There is **no manifest and no checksum inside the archive**. The only
integrity signal is that the gzip/tar stream parses; a truncated or
corrupted object is only detected when extraction fails.

You can inspect an archive with standard tools:

```bash
tar -tzf demo-2026-02-08T10-30-00-000Z.tar.gz | head
```

## Object key layout

Unless a caller supplies an explicit key, backups are stored under:

```text
<prefix>/<tenantId>/<tenantId>-<timestamp>.tar.gz
```

- `prefix` defaults to `backups` and can be set in the backup config.
- `timestamp` is the backup time in ISO 8601 UTC with `:` and `.` replaced
  by `-`, for example `2026-02-08T10-30-00-000Z`.

Example: `backups/demo/demo-2026-02-08T10-30-00-000Z.tar.gz`.

The object is uploaded with content type `application/gzip` and S3 user
metadata:

| Metadata key | Value                               |
| ------------ | ----------------------------------- |
| `tenantId`   | The tenant the archive belongs to   |
| `timestamp`  | Same timestamp string as in the key |
| `version`    | `"1"`                               |

## Listing

`tenants.backups.list` lists objects under `<prefix>/<tenantId>/` and
parses the timestamp back out of each file name. Objects whose names do
not match `<tenantId>-<timestamp>.tar.gz` are still listed, with the
object's last-modified time used as the timestamp. Results are sorted
newest first by last-modified time. Listing does not read object metadata,
so a manually uploaded archive with a conforming name shows up like a
native backup.

## Restore behaviour

Restore (`tenants.restore`) takes an explicit object key and:

1. Creates the tenant first if it does not exist (unless
   `createIfMissing` is disabled).
2. Downloads the archive to a temporary file.
3. **Empties the tenant state directory** — every existing entry is
   deleted. There is no merge and no pre-restore snapshot, so restoring
   over a live tenant discards its current state.
4. Extracts the archive into the tenant state directory with these
   protections:
   - Absolute paths are not preserved (`preservePaths: false`).
   - Entries that would resolve outside the tenant state directory are
     rejected.
   - Symlinks and hard links whose targets resolve outside the tenant
     state directory are rejected; links that stay inside are kept.
   - File permissions and modification times from the archive are not
     applied (`noChmod`, `noMtime`).

Because the directory is emptied before extraction, a corrupt archive can
leave the tenant with partial or no state. Verify an archive with
`tar -tzf` before restoring it over a tenant you care about.

## What is not tracked

`resolveTenantBackupsPath` in `src/tenants/paths.ts` defines a
`backups.json` path inside the tenant state directory, but nothing writes
that file today. There is no local backup history: the bucket listing
under `<prefix>/<tenantId>/` is the only record of which backups exist.

## Comparison with upstream `openclaw backup`

Upstream OpenClaw has its own backup tooling (`openclaw backup create`,
with `--verify` and archive manifests; see
[upstream backups](https://docs.openclaw.ai/install/backups)). The formats
differ:

| Aspect         | Per-tenant backup (this page) | Upstream `openclaw backup` |
| -------------- | ----------------------------- | -------------------------- |
| Scope          | One tenant state directory    | Whole gateway state        |
| Destination    | S3-compatible bucket          | Local archive file         |
| Manifest       | None                          | Archive manifest           |
| Verification   | None built in                 | `--verify`                 |
| Restore target | Tenant state directory        | Gateway state directory    |

The two are not interchangeable: a per-tenant archive cannot be restored
with upstream tooling and vice versa. Planned changes to this format are
tracked in issue #18.
