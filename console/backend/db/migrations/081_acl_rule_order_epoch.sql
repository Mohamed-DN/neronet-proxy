-- ============================================================================
-- Migration 081: tell the nodes that rules of one priority are judged by age
-- ============================================================================
--
-- Rules of one priority were judged in the order of their random ids; now the older one
-- comes first. Two such rules with opposite actions can swap places at the upgrade, and a
-- node asks for its policy only when the version moves: without this the console would say
-- one thing and the nodes do another until the next change of a rule.

UPDATE mesh_epochs SET epoch = epoch + 1, updated_at = NOW() WHERE name IN ('acl', 'netmap');
