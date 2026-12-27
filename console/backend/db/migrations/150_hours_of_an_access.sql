-- ADR 0091: an access to a service that holds only on some days, from one time to another, by the clock of one time zone.

ALTER TABLE service_grants
    -- 1 is Monday, 7 is Sunday.
    ADD COLUMN IF NOT EXISTS hours_days SMALLINT[],
    ADD COLUMN IF NOT EXISTS hours_from TIME,
    ADD COLUMN IF NOT EXISTS hours_to TIME,
    ADD COLUMN IF NOT EXISTS time_zone TEXT,
    -- Stored, because whoever builds rules reads no clock (ADR 0053). ServiceAccess.keepHours keeps it right.
    ADD COLUMN IF NOT EXISTS outside_hours BOOLEAN NOT NULL DEFAULT FALSE,
    -- When the hours close next, for the nodes, which hold to it when this server does not answer. Null while it is closed,
    -- and for hours that never close.
    ADD COLUMN IF NOT EXISTS closes_at TIMESTAMPTZ;
ALTER TABLE service_grants DROP CONSTRAINT IF EXISTS service_grants_hours_check;
ALTER TABLE service_grants ADD CONSTRAINT service_grants_hours_check CHECK (
    num_nonnulls(hours_days, hours_from, hours_to, time_zone) IN (0, 4)
    AND (hours_days IS NULL OR (cardinality(hours_days) BETWEEN 1 AND 7 AND hours_days <@ '{1,2,3,4,5,6,7}'::smallint[]))
    AND (hours_days IS NOT NULL OR NOT outside_hours)
    AND (closes_at IS NULL OR (hours_days IS NOT NULL AND NOT outside_hours))
);
CREATE INDEX IF NOT EXISTS idx_service_grants_hours ON service_grants (id) WHERE hours_days IS NOT NULL;

-- Whether a moment is outside the hours. What counts is what a clock on the wall of that zone shows: a time that comes twice
-- in a night counts twice, and one that is skipped does not come. "To" not after "from" is on the next day, and those hours
-- belong to the day they began. Without hours nothing is outside.
CREATE OR REPLACE FUNCTION service_hours_outside(days SMALLINT[], starts TIME, ends TIME, zone TEXT, at TIMESTAMPTZ)
RETURNS BOOLEAN AS $$
DECLARE
    here TIMESTAMP;
    today INTEGER;
    clock TIME;
BEGIN
    IF days IS NULL THEN
        RETURN FALSE;
    END IF;
    here := at AT TIME ZONE zone;
    today := EXTRACT(ISODOW FROM here);
    clock := here::time;
    IF starts < ends THEN
        RETURN NOT (today = ANY(days) AND clock >= starts AND clock < ends);
    END IF;
    RETURN NOT ((today = ANY(days) AND clock >= starts) OR ((today + 5) % 7 + 1 = ANY(days) AND clock < ends));
EXCEPTION WHEN invalid_parameter_value THEN
    -- A zone that this PostgreSQL does not know any more: closed, and the other entries go on.
    RETURN TRUE;
END;
$$ LANGUAGE plpgsql STABLE;

-- The first moment after this one that is outside the hours, or null when it is outside already or none comes. Hours can close
-- only when the clock on the wall shows their end, or jumps: those moments are looked up day by day, and the function above
-- judges them. So hours that touch are one. Nine days hold every day of the week, also where the clock skips one.
CREATE OR REPLACE FUNCTION service_hours_closes(days SMALLINT[], starts TIME, ends TIME, zone TEXT, at TIMESTAMPTZ)
RETURNS TIMESTAMPTZ AS $$
DECLARE
    early TIMESTAMPTZ;
    late TIMESTAMPTZ := at;
    ahead INTERVAL;
    ahead_later INTERVAL;
    jump_after TIMESTAMPTZ;
    jump TIMESTAMPTZ;
    middle TIMESTAMPTZ;
    closes TIMESTAMPTZ;
BEGIN
    IF days IS NULL OR service_hours_outside(days, starts, ends, zone, at) THEN
        RETURN NULL;
    END IF;
    IF starts = ends AND days @> '{1,2,3,4,5,6,7}'::smallint[] THEN
        RETURN NULL; -- it never closes, and the search below is long
    END IF;
    ahead_later := (at AT TIME ZONE zone) - (at AT TIME ZONE 'UTC');
    FOR i IN 1..9 LOOP
        early := late;
        late := early + INTERVAL '24 hours';
        ahead := ahead_later;
        ahead_later := (late AT TIME ZONE zone) - (late AT TIME ZONE 'UTC');
        jump := NULL;
        IF ahead_later <> ahead THEN
            jump_after := early;
            jump := late;
            WHILE jump - jump_after > INTERVAL '1 microsecond' LOOP
                middle := jump_after + (jump - jump_after) / 2;
                IF (middle AT TIME ZONE zone) - (middle AT TIME ZONE 'UTC') = ahead THEN
                    jump_after := middle;
                ELSE
                    jump := middle;
                END IF;
            END LOOP;
        END IF;
        SELECT MIN(c) INTO closes
          FROM (SELECT jump AS c
                UNION ALL
                SELECT ((early AT TIME ZONE zone)::date + n + ends - o) AT TIME ZONE 'UTC'
                  FROM generate_series(0, 2) n, unnest(ARRAY[ahead, ahead_later]) o) moments
         WHERE c > early AND c <= late AND service_hours_outside(days, starts, ends, zone, c);
        IF closes IS NOT NULL THEN
            RETURN closes;
        END IF;
    END LOOP;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql STABLE;

-- Everybody on a list, also who may not come in at this hour, and when that ends for now: at its end or as the hours close,
-- whichever comes first. Only for what tells or counts; whoever decides who gets in
-- reads service_admissions.
CREATE OR REPLACE VIEW service_admissions_all AS
SELECT id, service_id, subject, user_id, node_id, expires_at, NULL::varchar(64) AS group_id,
       hours_days, hours_from, hours_to, time_zone, outside_hours, LEAST(expires_at, closes_at) AS ends_at
  FROM service_grants WHERE subject <> 'group'
UNION ALL
SELECT g.id, g.service_id, CASE WHEN m.user_id IS NULL THEN 'device' ELSE 'user' END, m.user_id, m.node_id, g.expires_at, g.group_id,
       g.hours_days, g.hours_from, g.hours_to, g.time_zone, g.outside_hours, LEAST(g.expires_at, g.closes_at)
  FROM service_grants g JOIN access_group_everybody m ON m.group_id = g.group_id
 WHERE g.subject = 'group';

CREATE OR REPLACE VIEW service_admissions AS
SELECT id, service_id, subject, user_id, node_id, expires_at, group_id, ends_at FROM service_admissions_all WHERE NOT outside_hours;

-- As in migration 144. An access with hours is an answer at every hour: otherwise it would depend on the time of day at which
-- somebody was let in whether their request goes on waiting.
CREATE OR REPLACE FUNCTION answer_requests_by_group() RETURNS TRIGGER AS $$
BEGIN
    UPDATE service_requests r SET status = 'approved', decided_at = NOW()
      FROM service_admissions_all a
     WHERE r.status = 'pending' AND a.service_id = r.service_id
       AND (a.subject = 'everyone' OR (a.group_id IS NOT NULL AND a.user_id = r.user_id))
       AND (a.expires_at IS NULL OR a.expires_at > NOW());
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;
