-- A waiting request for a service can be taken back by who asked (ADR 0053). The row stays, so that it counts towards
-- what one person may ask in a day; PrivacyService removes it with the answered ones.
ALTER TABLE service_requests ALTER COLUMN status TYPE VARCHAR(9);
ALTER TABLE service_requests DROP CONSTRAINT IF EXISTS service_requests_status_check;
ALTER TABLE service_requests ADD CONSTRAINT service_requests_status_check
    CHECK (status IN ('pending', 'approved', 'denied', 'withdrawn'));
