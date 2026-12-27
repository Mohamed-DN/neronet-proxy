-- ADR 0092: a link opens one page to somebody who installs nothing. It comes in at an entrance, a device on the Internet
-- that an administrator chose, and is judged by the door at home.

ALTER TABLE organizations ADD COLUMN IF NOT EXISTS entrance_node_id VARCHAR(64) REFERENCES nodes(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS service_links (
    id VARCHAR(64) PRIMARY KEY,
    organization_id VARCHAR(64) NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    service_id VARCHAR(64) NOT NULL REFERENCES services(id) ON DELETE CASCADE,
    -- Of the secret in the link, which the browser of its maker made. The secret itself is never here.
    secret_sha256 CHAR(64) NOT NULL UNIQUE CHECK (secret_sha256 ~ '^[0-9a-f]{64}$'),
    ends_at TIMESTAMPTZ NOT NULL,
    created_by VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    -- By the minute, as the door says it.
    last_used_at TIMESTAMPTZ,
    -- For the alert of the first time.
    first_used_at TIMESTAMPTZ,
    CHECK (ends_at <= created_at + INTERVAL '31 days')
);
CREATE INDEX IF NOT EXISTS idx_service_links_organization ON service_links (organization_id);
CREATE INDEX IF NOT EXISTS idx_service_links_service ON service_links (service_id);
CREATE INDEX IF NOT EXISTS idx_service_links_maker ON service_links (created_by);

-- Whether two devices are seen at one public address, or in one network of IPv6. NULL when it cannot be told. As same_home,
-- and also by a public address that a device has itself, as a rented server does.
CREATE OR REPLACE FUNCTION same_public_address(a JSONB, b JSONB) RETURNS BOOLEAN AS $$
    SELECT same_home(
        (SELECT jsonb_agg(e || '{"is_stun_discovered": true}') FROM jsonb_array_elements(CASE jsonb_typeof(a) WHEN 'array' THEN a ELSE '[]' END) e),
        (SELECT jsonb_agg(e || '{"is_stun_discovered": true}') FROM jsonb_array_elements(CASE jsonb_typeof(b) WHEN 'array' THEN b ELSE '[]' END) e));
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION tell_nodes_of_links() RETURNS VOID LANGUAGE sql AS $$
    UPDATE mesh_epochs SET epoch = epoch + 1, updated_at = NOW() WHERE name = 'acl';
    UPDATE mesh_epochs SET epoch = epoch + 1, updated_at = NOW() WHERE name = 'netmap';
$$;

-- A link ends here with what it was made for, whoever writes that: Links.endExpired takes it away and writes it down.
--
-- Another entrance, or none.
CREATE OR REPLACE FUNCTION end_links_of_entrance() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    UPDATE service_links SET ends_at = NOW() WHERE organization_id = NEW.id AND ends_at > NOW();
    PERFORM tell_nodes_of_links();
    RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS links_entrance ON organizations;
CREATE TRIGGER links_entrance AFTER UPDATE OF entrance_node_id ON organizations
    FOR EACH ROW WHEN (OLD.entrance_node_id IS DISTINCT FROM NEW.entrance_node_id) EXECUTE FUNCTION end_links_of_entrance();

-- The service is no page any more, or leads to another program than the one that was shared.
CREATE OR REPLACE FUNCTION end_links_of_page() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    UPDATE service_links SET ends_at = NOW() WHERE service_id = NEW.id AND ends_at > NOW();
    IF FOUND THEN PERFORM tell_nodes_of_links(); END IF;
    RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS links_page ON services;
CREATE TRIGGER links_page AFTER UPDATE OF node_id, kind, protocol, port, lan_host, lan_port, page ON services
    FOR EACH ROW WHEN ((OLD.node_id, OLD.kind, OLD.protocol, OLD.port, OLD.lan_host, OLD.lan_port, OLD.page)
                       IS DISTINCT FROM (NEW.node_id, NEW.kind, NEW.protocol, NEW.port, NEW.lan_host, NEW.lan_port, NEW.page))
    EXECUTE FUNCTION end_links_of_page();

-- Whoever made it does not run the organisation any more (runs_organisation, migration 146), and may have kept a copy. As
-- for the keys of other programs.
CREATE OR REPLACE FUNCTION end_links_of_maker() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
    person VARCHAR := CASE TG_TABLE_NAME WHEN 'users' THEN to_jsonb(OLD) ->> 'id' ELSE to_jsonb(OLD) ->> 'user_id' END;
    gone BOOLEAN := TG_TABLE_NAME = 'users' AND TG_OP = 'DELETE';
BEGIN
    UPDATE service_links SET ends_at = NOW()
     WHERE created_by = person AND ends_at > NOW() AND (gone OR NOT runs_organisation(created_by, organization_id));
    IF FOUND THEN PERFORM tell_nodes_of_links(); END IF;
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;
DROP TRIGGER IF EXISTS links_member ON memberships;
CREATE TRIGGER links_member AFTER DELETE OR UPDATE OF role, user_id, organization_id ON memberships
    FOR EACH ROW EXECUTE FUNCTION end_links_of_maker();
DROP TRIGGER IF EXISTS links_account ON users;
CREATE TRIGGER links_account AFTER UPDATE OF status, role, organization_id, provider_refused_at ON users
    FOR EACH ROW EXECUTE FUNCTION end_links_of_maker();
DROP TRIGGER IF EXISTS links_account_gone ON users;
CREATE TRIGGER links_account_gone BEFORE DELETE ON users FOR EACH ROW EXECUTE FUNCTION end_links_of_maker();

-- Who may order certificates for the names decides whether links are given to the nodes.
CREATE OR REPLACE FUNCTION links_follow_the_certificate() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM service_links WHERE organization_id = NEW.organization_id) THEN PERFORM tell_nodes_of_links(); END IF;
    RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS links_certificate ON door_certificates;
CREATE TRIGGER links_certificate AFTER UPDATE OF problem, other_records, accepted_records ON door_certificates
    FOR EACH ROW WHEN ((OLD.problem, OLD.other_records, OLD.accepted_records)
                       IS DISTINCT FROM (NEW.problem, NEW.other_records, NEW.accepted_records))
    EXECUTE FUNCTION links_follow_the_certificate();
