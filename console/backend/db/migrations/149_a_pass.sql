-- ADR 0090: a pass, a device with a WireGuard profile for a visitor. It ends by itself and reaches its services only.
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS pass_ends_at TIMESTAMPTZ;
-- In a column of its own. A program from before this one reads nodes.preshared_key, finds none and gives the device to no
-- gateway: it does not know that a pass reaches its services only, so there it has to reach nothing.
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS pass_preshared_key VARCHAR(128);
CREATE INDEX IF NOT EXISTS idx_nodes_pass_ends_at ON nodes (pass_ends_at) WHERE pass_ends_at IS NOT NULL;

ALTER TABLE nodes DROP CONSTRAINT IF EXISTS nodes_pass_check;
ALTER TABLE nodes ADD CONSTRAINT nodes_pass_check CHECK (
    CASE WHEN pass_ends_at IS NULL THEN pass_preshared_key IS NULL
    ELSE device_kind = 'profile' AND access_method = 'wireguard' AND role = 'CLIENT_ORIGIN'
         AND preshared_key IS NULL AND pass_preshared_key IS NOT NULL
         AND person_user_id IS NULL AND person_source IS NULL
         AND exit_node_id IS NULL AND NOT exit_allow_lan
         AND compartment_id IS NULL AND profile_gateway_endpoint IS NULL AND key_expires_at IS NULL
    END);
