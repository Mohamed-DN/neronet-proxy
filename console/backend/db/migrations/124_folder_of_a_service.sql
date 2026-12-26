-- The shared folder of a file service, so that the address people get leads into it and not only to the server.
ALTER TABLE services ADD COLUMN IF NOT EXISTS folder VARCHAR(200);
ALTER TABLE services DROP CONSTRAINT IF EXISTS services_folder_check;
ALTER TABLE services ADD CONSTRAINT services_folder_check CHECK (folder IS NULL OR kind = 'files_smb');
