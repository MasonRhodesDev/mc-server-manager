CREATE TABLE retired_auth_providers (
  id            TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(8)))),
  provider      TEXT NOT NULL UNIQUE,
  client_id     TEXT NOT NULL DEFAULT '',
  client_secret TEXT NOT NULL DEFAULT '',
  enabled       INTEGER NOT NULL DEFAULT 0,
  redirect_uri  TEXT NOT NULL DEFAULT ''
);

INSERT INTO retired_auth_providers (id, provider, client_id, client_secret, enabled, redirect_uri)
SELECT id, provider, client_id, client_secret, enabled, redirect_uri
FROM auth_providers
WHERE provider <> 'microsoft';

CREATE TABLE rebuilt_auth_providers (
  id            TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(8)))),
  provider      TEXT NOT NULL UNIQUE CHECK (provider IN ('microsoft')),
  client_id     TEXT NOT NULL DEFAULT '',
  client_secret TEXT NOT NULL DEFAULT '',
  enabled       INTEGER NOT NULL DEFAULT 0,
  redirect_uri  TEXT NOT NULL DEFAULT ''
);

INSERT INTO rebuilt_auth_providers (id, provider, client_id, client_secret, enabled, redirect_uri)
SELECT id, provider, client_id, client_secret, enabled, redirect_uri
FROM auth_providers
WHERE provider = 'microsoft';

DROP TABLE auth_providers;

ALTER TABLE rebuilt_auth_providers RENAME TO auth_providers;

INSERT OR IGNORE INTO auth_providers (provider) VALUES ('microsoft');
