-- The user purge pseudonymises the actor of a protocol event (1.10.0,
-- byte5ai/idaria ADR 0426).
--
-- The event log is append-only: the trigger behind
-- plg_idaria_agent_facilitator_events_no_update refuses every UPDATE. A user
-- purge keeps the protocol of a facilitation, which belongs to the whole
-- group, and replaces the purged person in it: the manifest declares the
-- table with `action: anonymize` and `set: { actor: pseudonym }`, and the
-- kernel runs that UPDATE itself, after the plugin may have been uninstalled.
-- A refused UPDATE would roll back the whole purge, for every plugin.
--
-- So the function lets exactly that one change through: the actor becomes a
-- purge pseudonym (`purged:<random>`, ADR 0426 D1) and nothing else of the
-- row changes. Any other UPDATE is refused as before.

CREATE OR REPLACE FUNCTION plg_idaria_agent_facilitator_events_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.actor LIKE 'purged:%'
     AND NEW.id = OLD.id
     AND NEW.facilitation_id = OLD.facilitation_id
     AND NEW.kind = OLD.kind
     AND NEW.payload = OLD.payload
     AND NEW.occurred_at = OLD.occurred_at THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'plg_idaria_agent_facilitator_events is append-only';
END;
$$;
