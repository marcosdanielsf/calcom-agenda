-- UTC, half-open ranges. Same user id as the subaccount-specific SSO session.
CREATE TABLE "NexusTimeBlock" (
  id UUID PRIMARY KEY,
  "userId" INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 160),
  "startTime" TIMESTAMP(3) NOT NULL,
  "endTime" TIMESTAMP(3) NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  CHECK ("endTime" > "startTime")
);
CREATE INDEX "NexusTimeBlock_userId_endTime_idx" ON "NexusTimeBlock" ("userId", "endTime");

-- Never reassign past or future commitments when a service changes its roster.
ALTER TABLE "Booking" ADD COLUMN "nexusCollectiveHosts" INTEGER[] NOT NULL DEFAULT '{}';

-- Only the organizer is free during the processing phase. The stored snapshot
-- is authoritative, not the current duration or configuration of the service.
CREATE FUNCTION nexus_processing_gap(meeting "Booking", person INTEGER)
RETURNS tsrange LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE spec TEXT := meeting.metadata->>'nexusProcessing';
DECLARE starts TIMESTAMP;
DECLARE ends TIMESTAMP;
BEGIN
  IF meeting."userId" IS DISTINCT FROM person OR spec IS NULL
    OR spec !~ '^[1-9][0-9]{0,3}:[1-9][0-9]{0,3}$' THEN RETURN 'empty'::tsrange; END IF;
  starts := meeting."startTime" + make_interval(mins => split_part(spec, ':', 1)::integer);
  ends := starts + make_interval(mins => split_part(spec, ':', 2)::integer);
  IF ends >= meeting."endTime" THEN RETURN 'empty'::tsrange; END IF;
  RETURN tsrange(starts, ends, '[)');
END $$;

-- Serialize the two writers on a dedicated key, independent of the clinical booking lock.
CREATE FUNCTION nexus_check_block_owner(person INTEGER, meeting "Booking")
RETURNS void LANGUAGE plpgsql AS $$
DECLARE starts TIMESTAMP;
DECLARE ends TIMESTAMP;
BEGIN
  IF person IS NULL THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock(19590530, person);
  SELECT meeting."startTime" - make_interval(mins => COALESCE(t."beforeEventBuffer",0)),
         meeting."endTime" + make_interval(mins => COALESCE(t."afterEventBuffer",0))
    INTO starts, ends FROM (VALUES (1)) AS seed(n) LEFT JOIN "EventType" t ON t.id=meeting."eventTypeId";
  IF EXISTS (SELECT FROM "NexusTimeBlock" b WHERE b."userId" = person
    AND b."startTime" < ends AND b."endTime" > starts
    AND NOT (nexus_processing_gap(meeting, person) @> tsrange(b."startTime", b."endTime", '[)'))) THEN
    RAISE EXCEPTION 'nexus_time_conflict' USING ERRCODE='23P01';
  END IF;
  -- Internal collective bookings occupy every fixed host even before attendee inserts.
  -- Ordinary shared seats keep their normal capacity rules.
  IF meeting.status='accepted' AND EXISTS (
    SELECT FROM "Booking" b LEFT JOIN "EventType" t ON t.id=b."eventTypeId"
    WHERE b.id<>meeting.id AND b.status='accepted'
      AND (meeting.metadata->>'nexusRequestedByOperator'='true' OR b.metadata->>'nexusRequestedByOperator'='true'
        OR cardinality(b."nexusCollectiveHosts")>0 OR cardinality(meeting."nexusCollectiveHosts")>0)
      AND (b."userId"=person OR person=ANY(b."nexusCollectiveHosts")
        OR cardinality(b."nexusCollectiveHosts")=0 AND EXISTS (
        SELECT FROM "Host" h JOIN users u ON u.id=h."userId" JOIN "Attendee" a ON a.email=u.email
        WHERE h."eventTypeId"=b."eventTypeId" AND h."userId"=person AND a."bookingId"=b.id))
      AND b."startTime" < ends + make_interval(mins => COALESCE(t."beforeEventBuffer",0))
      AND b."endTime" > starts - make_interval(mins => COALESCE(t."afterEventBuffer",0))
      AND (tsmultirange(tsrange(starts, ends, '[)')) - tsmultirange(nexus_processing_gap(meeting, person)))
        && (tsmultirange(tsrange(
          b."startTime" - make_interval(mins => COALESCE(t."beforeEventBuffer",0)),
          b."endTime" + make_interval(mins => COALESCE(t."afterEventBuffer",0)), '[)'))
          - tsmultirange(nexus_processing_gap(b, person)))
  ) THEN
    RAISE EXCEPTION 'nexus_time_conflict' USING ERRCODE='23P01';
  END IF;
END $$;

CREATE FUNCTION nexus_guard_time_block() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE host_id INTEGER;
BEGIN
  IF TG_TABLE_NAME = 'Booking' THEN
    IF TG_OP='INSERT' THEN
      NEW."nexusCollectiveHosts" := '{}';
      IF EXISTS (SELECT FROM "EventType" t WHERE t.id=NEW."eventTypeId"
          AND t.metadata->>'nexusCollectiveServiceId' IS NOT NULL) THEN
        NEW."nexusCollectiveHosts" := ARRAY(SELECT h."userId" FROM "Host" h
          WHERE h."eventTypeId"=NEW."eventTypeId" ORDER BY h."userId");
        IF cardinality(NEW."nexusCollectiveHosts") < 2 OR NEW."userId" IS NULL
          OR NOT NEW."userId"=ANY(NEW."nexusCollectiveHosts")
          OR NEW.metadata->>'nexusCollectiveRoster' IS DISTINCT FROM array_to_string(NEW."nexusCollectiveHosts", ',') THEN
          RAISE EXCEPTION 'nexus_collective_changed' USING ERRCODE='23P01';
        END IF;
        NEW.metadata := NEW.metadata - 'nexusCollectiveRoster';
      END IF;
    ELSE
      NEW."nexusCollectiveHosts" := OLD."nexusCollectiveHosts";
    END IF;
    IF NEW.status NOT IN ('accepted','pending','awaiting_host') THEN RETURN NEW; END IF;
    -- Attendees arrive in separate INSERTs. Lock all potential hosts together
    -- before the organizer check, so opposite organizer choices cannot invert the locks.
    FOR host_id IN
      SELECT NEW."userId" UNION SELECT unnest(NEW."nexusCollectiveHosts")
      UNION SELECT h."userId" FROM "Host" h WHERE h."eventTypeId"=NEW."eventTypeId"
        AND cardinality(NEW."nexusCollectiveHosts")=0
      ORDER BY 1
    LOOP
      PERFORM pg_advisory_xact_lock(19590530, host_id);
    END LOOP;
    PERFORM nexus_check_block_owner(NEW."userId", NEW::"Booking");
    FOR host_id IN SELECT unnest(NEW."nexusCollectiveHosts")
      UNION SELECT h."userId" FROM "Host" h JOIN users u ON u.id=h."userId"
      WHERE h."eventTypeId"=NEW."eventTypeId" AND cardinality(NEW."nexusCollectiveHosts")=0
        AND EXISTS (SELECT FROM "Attendee" a WHERE a.email=u.email AND a."bookingId"=NEW.id)
      ORDER BY 1
    LOOP
      PERFORM nexus_check_block_owner(host_id, NEW::"Booking");
    END LOOP;
  ELSE
    PERFORM pg_advisory_xact_lock(19590530, NEW."userId");
    IF EXISTS (SELECT FROM "Booking" b LEFT JOIN "EventType" t ON t.id=b."eventTypeId"
      WHERE (b."userId" = NEW."userId" OR NEW."userId"=ANY(b."nexusCollectiveHosts")
        OR cardinality(b."nexusCollectiveHosts")=0 AND EXISTS (
        SELECT FROM "Host" h JOIN users u ON u.id=h."userId" JOIN "Attendee" a ON a.email=u.email
        WHERE h."eventTypeId"=b."eventTypeId" AND h."userId"=NEW."userId" AND a."bookingId"=b.id))
      AND b.status IN ('accepted','pending','awaiting_host')
      AND b."startTime" < NEW."endTime" + make_interval(mins => COALESCE(t."beforeEventBuffer",0))
      AND b."endTime" > NEW."startTime" - make_interval(mins => COALESCE(t."afterEventBuffer",0))
      AND NOT (nexus_processing_gap(b, NEW."userId") @> tsrange(NEW."startTime", NEW."endTime", '[)')))
      OR EXISTS (SELECT FROM "NexusTimeBlock" b WHERE b."userId" = NEW."userId" AND b.id <> NEW.id
      AND b."startTime" < NEW."endTime" AND b."endTime" > NEW."startTime") THEN
      RAISE EXCEPTION 'nexus_time_conflict' USING ERRCODE='23P01';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER nexus_guard_personal_block BEFORE INSERT OR UPDATE ON "NexusTimeBlock"
  FOR EACH ROW EXECUTE FUNCTION nexus_guard_time_block();
CREATE TRIGGER nexus_guard_booking_block BEFORE INSERT OR UPDATE OF "userId","eventTypeId","startTime","endTime",status ON "Booking"
  FOR EACH ROW EXECUTE FUNCTION nexus_guard_time_block();

-- Attendees are inserted after the parent. Match only assigned hosts, not unrelated
-- accounts whose email a visitor entered as a guest.
CREATE FUNCTION nexus_guard_block_attendee() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE meeting "Booking"%ROWTYPE;
DECLARE host_id INTEGER;
BEGIN
  SELECT * INTO meeting FROM "Booking" WHERE id=NEW."bookingId" FOR SHARE;
  IF NOT FOUND OR meeting.status NOT IN ('accepted','pending','awaiting_host')
    OR cardinality(meeting."nexusCollectiveHosts")>0 THEN RETURN NEW; END IF;
  FOR host_id IN SELECT h."userId" FROM "Host" h JOIN users u ON u.id=h."userId"
    WHERE h."eventTypeId"=meeting."eventTypeId" AND u.email=NEW.email ORDER BY h."userId"
  LOOP
    PERFORM nexus_check_block_owner(host_id, meeting);
  END LOOP;
  RETURN NEW;
END $$;
CREATE TRIGGER nexus_guard_block_attendee BEFORE INSERT OR UPDATE OF "bookingId",email ON "Attendee"
  FOR EACH ROW EXECUTE FUNCTION nexus_guard_block_attendee();
