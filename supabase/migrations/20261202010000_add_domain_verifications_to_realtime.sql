-- Enable Supabase Realtime change broadcasts for public.domain_verifications
-- so connected org members/founders receive live verification status updates.

ALTER TABLE public.domain_verifications REPLICA IDENTITY FULL;

DO $$
BEGIN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.domain_verifications;
EXCEPTION
    WHEN duplicate_object THEN
        NULL;
END $$;
