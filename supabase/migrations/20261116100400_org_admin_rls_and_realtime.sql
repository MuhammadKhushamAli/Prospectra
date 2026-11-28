-- Migration: 20261116100400_org_admin_rls_and_realtime.sql
-- RLS policies and Realtime publications for Organization Admin & Approvals

-- Helper function to check if user is a founder or owner of an org
CREATE OR REPLACE FUNCTION public.is_org_founder(
    p_org_id UUID,
    p_user_id UUID DEFAULT auth.uid()
)
RETURNS BOOLEAN
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
STABLE
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.organizations
        WHERE id = p_org_id
          AND owner_id = p_user_id
    ) OR EXISTS (
        SELECT 1
        FROM public.organization_members
        WHERE org_id = p_org_id
          AND user_id = p_user_id
          AND role = 'founder'::org_role
    );
$$;

GRANT EXECUTE ON FUNCTION public.is_org_founder(UUID, UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_org_founder(UUID, UUID) TO service_role;

-- 1. Disable RLS on org_approvals
DROP POLICY IF EXISTS "Owners can view org approvals, requesters can view their own" ON public.org_approvals;
ALTER TABLE public.org_approvals DISABLE ROW LEVEL SECURITY;

-- 2. Disable RLS on org_activity_events
DROP POLICY IF EXISTS "Founders can view org activity events" ON public.org_activity_events;
ALTER TABLE public.org_activity_events DISABLE ROW LEVEL SECURITY;

-- 3. Disable RLS on organization_invites
DROP POLICY IF EXISTS "Founders can view organization invites" ON public.organization_invites;
ALTER TABLE public.organization_invites DISABLE ROW LEVEL SECURITY;

-- 4. Enable Realtime Publications & REPLICA IDENTITY FULL for live client updates
ALTER TABLE public.org_approvals REPLICA IDENTITY FULL;
ALTER TABLE public.org_activity_events REPLICA IDENTITY FULL;
ALTER TABLE public.organization_invites REPLICA IDENTITY FULL;
ALTER TABLE public.organization_members REPLICA IDENTITY FULL;
ALTER TABLE public.companies REPLICA IDENTITY FULL;
ALTER TABLE public.contacts REPLICA IDENTITY FULL;
ALTER TABLE public.emails REPLICA IDENTITY FULL;
ALTER TABLE public.user_profiles REPLICA IDENTITY FULL;

DO $$
BEGIN
    BEGIN
        ALTER PUBLICATION supabase_realtime ADD TABLE public.org_approvals;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;

    BEGIN
        ALTER PUBLICATION supabase_realtime ADD TABLE public.org_activity_events;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;

    BEGIN
        ALTER PUBLICATION supabase_realtime ADD TABLE public.organization_invites;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;

    BEGIN
        ALTER PUBLICATION supabase_realtime ADD TABLE public.organization_members;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;

    BEGIN
        ALTER PUBLICATION supabase_realtime ADD TABLE public.companies;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;

    BEGIN
        ALTER PUBLICATION supabase_realtime ADD TABLE public.contacts;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;

    BEGIN
        ALTER PUBLICATION supabase_realtime ADD TABLE public.emails;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;

    BEGIN
        ALTER PUBLICATION supabase_realtime ADD TABLE public.user_profiles;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;
END $$;
