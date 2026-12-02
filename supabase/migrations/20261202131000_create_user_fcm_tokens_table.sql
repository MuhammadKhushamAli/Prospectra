-- Migration: 20261202131000_create_user_fcm_tokens_table.sql
-- Stores native device FCM tokens per user & organization for push notifications.

CREATE TABLE IF NOT EXISTS public.user_fcm_tokens (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    org_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    fcm_token TEXT NOT NULL,
    platform TEXT NOT NULL DEFAULT 'android',
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (user_id, fcm_token)
);

CREATE INDEX IF NOT EXISTS idx_user_fcm_tokens_org_user
    ON public.user_fcm_tokens(org_id, user_id);

ALTER TABLE public.user_fcm_tokens DISABLE ROW LEVEL SECURITY;
