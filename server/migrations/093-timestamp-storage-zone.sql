-- WP-17b: record the zone this database's `timestamp without time zone` values are stored in.
-- Those columns hold the wall clock of the session that wrote them, i.e. the server's default TimeZone (Cloud:
-- UTC; a desktop PostgreSQL: usually the PC's own zone). The first run of this migration records that default;
-- from then on every app session is pinned to it (services/databaseService.ts) and every reader interprets the
-- columns through it (utils/storageTime.ts). No existing value is changed. Whether older rows really follow the
-- recorded zone is checked read-only by server/scripts/wp17b-timestamp-audit.sql.
CREATE TABLE IF NOT EXISTS db_conventions (
    name TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO db_conventions (name, value)
VALUES ('timestamp_storage_timezone', current_setting('TimeZone'))
ON CONFLICT (name) DO NOTHING;
