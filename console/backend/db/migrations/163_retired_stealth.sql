-- No device has used these parameters for long, and the server neither takes nor sends them any more. The column stays, empty, for a
-- release before this one.
UPDATE nodes SET stealth_config = NULL WHERE stealth_config IS NOT NULL;
