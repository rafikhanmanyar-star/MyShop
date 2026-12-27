# Cloud 1.2.15 migration job (test fixture only)

Byte-for-byte copy of `server/cloud/` from the verified baseline commit 9322d8e (1.2.16-uat.25, whose Cloud schema job
seals the 1.2.15 history). `server/cloud/test-migrations.cjs` uses it to build a genuine sealed 1.2.15 Cloud database
on the disposable cluster and then upgrades it with the candidate's job (UAT25: 1.2.16 upgrade step).
Never run against a real database. `../migrations` resolves to `server/migrations`, whose files 001-113 are unchanged.
