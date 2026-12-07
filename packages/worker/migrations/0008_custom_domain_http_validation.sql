-- Reserve one HTTP DCV switch attempt per Cloudflare custom hostname ID.
ALTER TABLE custom_domains ADD COLUMN http_validation_attempted_for TEXT;
