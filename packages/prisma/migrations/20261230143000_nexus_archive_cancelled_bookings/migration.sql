-- A private organizer preference. Public booking metadata must never grant this behavior.
ALTER TABLE "Booking" ADD COLUMN IF NOT EXISTS "nexusArchivedBy" INTEGER;
