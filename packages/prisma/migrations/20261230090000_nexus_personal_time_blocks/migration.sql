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

-- Serialize the two writers on a dedicated key, independent of the clinical booking lock.
CREATE FUNCTION nexus_check_block_owner(person INTEGER, starts TIMESTAMP, ends TIMESTAMP)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF person IS NULL THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock(19590530, person);
  IF EXISTS (SELECT FROM "NexusTimeBlock" b WHERE b."userId" = person
    AND b."startTime" < ends AND b."endTime" > starts) THEN
    RAISE EXCEPTION 'nexus_time_conflict' USING ERRCODE='23P01';
  END IF;
END $$;

CREATE FUNCTION nexus_guard_time_block() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE host_id INTEGER;
BEGIN
  IF TG_TABLE_NAME = 'Booking' THEN
    IF NEW.status NOT IN ('accepted','pending','awaiting_host') THEN RETURN NEW; END IF;
    -- Attendees arrive in separate INSERTs. Lock all potential hosts together
    -- before the organizer check, so opposite organizer choices cannot invert the locks.
    FOR host_id IN
      SELECT NEW."userId" UNION SELECT h."userId" FROM "Host" h WHERE h."eventTypeId"=NEW."eventTypeId"
      ORDER BY 1
    LOOP
      PERFORM pg_advisory_xact_lock(19590530, host_id);
    END LOOP;
    PERFORM nexus_check_block_owner(NEW."userId", NEW."startTime", NEW."endTime");
    FOR host_id IN SELECT h."userId" FROM "Host" h JOIN users u ON u.id=h."userId"
      JOIN "Attendee" a ON a.email=u.email AND a."bookingId"=NEW.id
      WHERE h."eventTypeId"=NEW."eventTypeId" ORDER BY h."userId"
    LOOP
      PERFORM nexus_check_block_owner(host_id, NEW."startTime", NEW."endTime");
    END LOOP;
  ELSE
    PERFORM pg_advisory_xact_lock(19590530, NEW."userId");
    IF EXISTS (SELECT FROM "Booking" b WHERE (b."userId" = NEW."userId" OR EXISTS (
        SELECT FROM "Host" h JOIN users u ON u.id=h."userId" JOIN "Attendee" a ON a.email=u.email
        WHERE h."eventTypeId"=b."eventTypeId" AND h."userId"=NEW."userId" AND a."bookingId"=b.id))
      AND b.status IN ('accepted','pending','awaiting_host')
      AND b."startTime" < NEW."endTime" AND b."endTime" > NEW."startTime")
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
  IF NOT FOUND OR meeting.status NOT IN ('accepted','pending','awaiting_host') THEN RETURN NEW; END IF;
  FOR host_id IN SELECT h."userId" FROM "Host" h JOIN users u ON u.id=h."userId"
    WHERE h."eventTypeId"=meeting."eventTypeId" AND u.email=NEW.email ORDER BY h."userId"
  LOOP
    PERFORM nexus_check_block_owner(host_id, meeting."startTime", meeting."endTime");
  END LOOP;
  RETURN NEW;
END $$;
CREATE TRIGGER nexus_guard_block_attendee BEFORE INSERT OR UPDATE OF "bookingId",email ON "Attendee"
  FOR EACH ROW EXECUTE FUNCTION nexus_guard_block_attendee();
