-- ADR 0032, addendum: an app device is a direct client of a mesh exit node.
--
-- The choice itself is nodes.exit_node_id, which profile devices already use. This column is the app
-- device's own preference about ITS local network: whether, while all its traffic goes through an exit and
-- the kill switch is armed, traffic to the private ranges of the network the device is on may still leave.
-- It is not nodes.exit_allow_lan, which lets a device reach the EXIT's private networks and stays an
-- administrator's decision. Off by default.
ALTER TABLE nodes
    ADD COLUMN IF NOT EXISTS client_allow_lan BOOLEAN NOT NULL DEFAULT FALSE;
