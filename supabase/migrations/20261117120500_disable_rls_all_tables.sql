-- Migration: 20261117120500_disable_rls_all_tables.sql
-- Disable Row Level Security (RLS) across all public tables for backend and development access

-- 1. Explicitly drop known policies
DROP POLICY IF EXISTS "Owners can view org approvals, requesters can view their own" ON public.org_approvals;
DROP POLICY IF EXISTS "Founders can view org activity events" ON public.org_activity_events;
DROP POLICY IF EXISTS "Founders can view organization invites" ON public.organization_invites;

-- 2. Explicitly disable RLS on all known tables
ALTER TABLE IF EXISTS public.organizations DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.organization_members DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.organization_invites DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.org_approvals DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.org_activity_events DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.domain_verifications DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.esp_providers DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.user_profiles DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.skills DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.user_skills DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.projects DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.project_skills DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.target_industries DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.user_target_industries DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.companies DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.company_skills DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.contacts DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.emails DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.email_skills DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.events DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.enrichment DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.search_progress DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.search_progress_skills DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.search_progress_industries DISABLE ROW LEVEL SECURITY;

-- 3. Dynamic block to guarantee every table in the public schema has RLS disabled
DO $$
DECLARE
    r RECORD;
BEGIN
    FOR r IN (SELECT tablename FROM pg_tables WHERE schemaname = 'public') LOOP
        EXECUTE format('ALTER TABLE public.%I DISABLE ROW LEVEL SECURITY;', r.tablename);
    END LOOP;
END $$;
