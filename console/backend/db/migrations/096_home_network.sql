-- ADR 0058: a thing of the home network, such as a printer or a camera, opened through a device beside it.

-- The private networks whose things a device may open, as whoever runs it said on the machine.
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS lan_networks TEXT[] NOT NULL DEFAULT '{}';

-- With lan_host the service is not a program of the device: its port leads to lan_port of that address.
ALTER TABLE services ADD COLUMN IF NOT EXISTS lan_host VARCHAR(15);
ALTER TABLE services ADD COLUMN IF NOT EXISTS lan_port INTEGER CHECK (lan_port BETWEEN 1 AND 65535);
-- What the device last said of it; NULL until it has said something.
ALTER TABLE services ADD COLUMN IF NOT EXISTS lan_state VARCHAR(16)
    CHECK (lan_state IN ('answers', 'no_answer', 'port_in_use', 'not_offered'));
ALTER TABLE services DROP CONSTRAINT IF EXISTS services_lan_check;
ALTER TABLE services ADD CONSTRAINT services_lan_check
    CHECK ((lan_host IS NULL) = (lan_port IS NULL) AND (lan_host IS NULL OR protocol = 'TCP'));

ALTER TABLE services DROP CONSTRAINT IF EXISTS services_kind_check;
ALTER TABLE services ADD CONSTRAINT services_kind_check
    CHECK (kind IN ('web', 'web_secure', 'files_smb', 'files_nfs', 'desktop', 'ssh', 'printer', 'camera', 'other'));
