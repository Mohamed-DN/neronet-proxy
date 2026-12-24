-- ADR 0064: the web pages a device opens over https under names of their own.

-- The device whose door opens the pages of the organisation. None is chosen by itself: whoever runs that machine can read
-- what passes.
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS door_node_id VARCHAR(64) REFERENCES nodes(id) ON DELETE SET NULL;

ALTER TABLE services ADD COLUMN IF NOT EXISTS page BOOLEAN NOT NULL DEFAULT FALSE;
-- Whether pages of other names may send changes to this one.
ALTER TABLE services ADD COLUMN IF NOT EXISTS other_origins BOOLEAN NOT NULL DEFAULT FALSE;
-- The public keys an administrator accepted for a program that speaks https itself, as SHA-256.
ALTER TABLE services ADD COLUMN IF NOT EXISTS page_keys TEXT[] NOT NULL DEFAULT '{}';
-- What the door last said of the page, and the key it saw that nobody accepted yet.
ALTER TABLE services ADD COLUMN IF NOT EXISTS page_state VARCHAR(16)
    CHECK (page_state IN ('answers', 'no_answer', 'other_key', 'refused', 'no_certificate', 'door_closed', 'unsigned'));
ALTER TABLE services ADD COLUMN IF NOT EXISTS page_seen_key VARCHAR(64);
ALTER TABLE services DROP CONSTRAINT IF EXISTS services_page_check;
ALTER TABLE services ADD CONSTRAINT services_page_check
    CHECK (NOT page OR (protocol = 'TCP' AND kind IN ('web', 'web_secure') AND dns_label IS NOT NULL));
