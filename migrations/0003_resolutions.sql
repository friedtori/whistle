-- One row per resolved input: which recording it selected, under which
-- matching rules and provider set, whether any provider failed, and when to
-- look again. A NULL expires_at means the result is complete and is kept
-- until the rules or the provider set change.
CREATE TABLE IF NOT EXISTS resolutions (
  kind TEXT NOT NULL,
  value TEXT NOT NULL,
  recording_id TEXT NOT NULL,
  version TEXT NOT NULL,
  providers TEXT NOT NULL,
  status TEXT NOT NULL,
  expires_at INTEGER,
  resolved_at INTEGER NOT NULL,
  PRIMARY KEY (kind, value),
  FOREIGN KEY (recording_id) REFERENCES recordings(id)
);

CREATE INDEX IF NOT EXISTS resolutions_recording ON resolutions (recording_id);
