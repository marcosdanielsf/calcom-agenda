-- An explicit binding retires the personal link without using editable type metadata as a pause.
BEGIN;

CREATE TABLE "NexusPublicCollectiveBinding" (
  "tenantId" UUID NOT NULL,
  "workspaceKey" TEXT NOT NULL CHECK (length("workspaceKey") BETWEEN 1 AND 100),
  "pageId" UUID NOT NULL,
  "serviceId" UUID NOT NULL,
  "personalEventTypeId" INTEGER NOT NULL UNIQUE REFERENCES "EventType"(id),
  "collectiveEventTypeId" INTEGER NOT NULL UNIQUE REFERENCES "EventType"(id),
  "authorizedBy" UUID NOT NULL,
  PRIMARY KEY ("tenantId", "workspaceKey", "pageId", "serviceId"),
  CHECK ("personalEventTypeId" <> "collectiveEventTypeId")
);

CREATE FUNCTION nexus_guard_public_collective_binding() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  personal "EventType"%ROWTYPE;
  collective "EventType"%ROWTYPE;
BEGIN
  -- A different authorized administrator can renew the same pair after a revocation.
  IF TG_OP = 'UPDATE' AND
     (NEW."tenantId", NEW."workspaceKey", NEW."pageId", NEW."serviceId", NEW."personalEventTypeId", NEW."collectiveEventTypeId")
     IS DISTINCT FROM
     (OLD."tenantId", OLD."workspaceKey", OLD."pageId", OLD."serviceId", OLD."personalEventTypeId", OLD."collectiveEventTypeId") THEN
    RAISE EXCEPTION 'nexus_public_collective_binding_immutable' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'DELETE' THEN
    PERFORM pg_advisory_xact_lock(19590531, OLD."personalEventTypeId");
    RETURN OLD;
  END IF;
  PERFORM pg_advisory_xact_lock(19590531, NEW."personalEventTypeId");
  SELECT * INTO STRICT personal FROM "EventType" WHERE id = NEW."personalEventTypeId";
  SELECT * INTO STRICT collective FROM "EventType" WHERE id = NEW."collectiveEventTypeId";
  IF personal."userId" IS NULL OR personal."teamId" IS NOT NULL
     OR personal.metadata->>'nexusServiceId' IS DISTINCT FROM NEW."serviceId"::TEXT
     OR collective."teamId" IS NULL OR NOT collective.hidden
     OR collective."schedulingType" IS DISTINCT FROM 'collective'
     OR collective.metadata->>'nexusCollectivePageId' IS DISTINCT FROM NEW."pageId"::TEXT
     OR collective.metadata->>'nexusCollectiveServiceId' IS DISTINCT FROM NEW."serviceId"::TEXT
     OR NOT EXISTS (
       SELECT FROM "Account" AS owner_account
       WHERE owner_account."userId" = personal."userId" AND owner_account.provider = 'nexus'
         AND right(owner_account."providerAccountId", 1 + length(NEW."workspaceKey")) = ':' || NEW."workspaceKey"
     )
     OR NOT EXISTS (
       SELECT FROM "Membership" AS member JOIN "Account" AS actor ON actor."userId" = member."userId"
       WHERE member."teamId" = collective."teamId" AND member.accepted AND member.role IN ('OWNER', 'ADMIN')
         AND actor.provider = 'nexus'
         AND actor."providerAccountId" = NEW."authorizedBy"::TEXT || ':' || NEW."workspaceKey"
     )
     OR NOT EXISTS (
       SELECT FROM "Team" AS team
       WHERE team.id = collective."teamId" AND team."parentId" IS NULL
         AND team.slug = 'equipe-' || left(encode(sha256(convert_to(
           NEW."tenantId"::TEXT || ':' || NEW."workspaceKey", 'UTF8'
         )), 'hex'), 16)
     ) THEN
    RAISE EXCEPTION 'nexus_public_collective_binding_mismatch' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER nexus_guard_public_collective_binding
  BEFORE INSERT OR UPDATE OR DELETE ON "NexusPublicCollectiveBinding"
  FOR EACH ROW EXECUTE FUNCTION nexus_guard_public_collective_binding();

CREATE FUNCTION nexus_guard_retired_personal_booking() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."eventTypeId" IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD."eventTypeId" IS NOT DISTINCT FROM NEW."eventTypeId" THEN
    RETURN NEW;
  END IF;
  PERFORM pg_advisory_xact_lock(19590531, NEW."eventTypeId");
  IF EXISTS (
    SELECT FROM "NexusPublicCollectiveBinding" WHERE "personalEventTypeId" = NEW."eventTypeId"
  ) AND NOT (
    TG_OP = 'INSERT' AND NEW."fromReschedule" IS NOT NULL AND EXISTS (
      SELECT FROM "Booking" AS original
      WHERE original.uid = NEW."fromReschedule"
        AND original."eventTypeId" = NEW."eventTypeId"
        AND original.status = 'cancelled'
        AND original.rescheduled IS TRUE
    )
  ) THEN
    RAISE EXCEPTION 'nexus_retired_personal_booking' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER nexus_guard_retired_personal_booking
  BEFORE INSERT OR UPDATE OF "eventTypeId" ON "Booking"
  FOR EACH ROW EXECUTE FUNCTION nexus_guard_retired_personal_booking();

CREATE UNIQUE INDEX nexus_public_collective_request_unique
  ON "Booking" ((metadata->>'nexusPublicCollectiveRequest'))
  WHERE metadata->>'nexusPublicCollectiveRequest' IS NOT NULL;

COMMIT;
