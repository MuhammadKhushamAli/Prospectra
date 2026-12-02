-- Migration: 20261202030000_add_reputation_and_user_email_quotas.sql
-- Adds organization domain reputation & dynamic daily per-user email send limits,
-- per-user daily/total recipient send tracking on organization_members,
-- and strict PostgreSQL trigger enforcement on emails ('draft' -> 'approved'/'sent').

-- 1. Organization reputation & dynamic daily send limit attributes
ALTER TABLE public.organizations
    ADD COLUMN IF NOT EXISTS domain_reputation TEXT NOT NULL DEFAULT 'WARMING_UP',
    ADD COLUMN IF NOT EXISTS spam_risk_score DOUBLE PRECISION NOT NULL DEFAULT 20.0,
    ADD COLUMN IF NOT EXISTS daily_email_limit_per_user INTEGER NOT NULL DEFAULT 25,
    ADD COLUMN IF NOT EXISTS last_reputation_check_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS reputation_details JSONB NOT NULL DEFAULT '{}'::jsonb;

-- 2. Per-user daily and lifetime email recipient counts on organization_members
ALTER TABLE public.organization_members
    ADD COLUMN IF NOT EXISTS daily_emails_sent_count INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS emails_count_date DATE NOT NULL DEFAULT (now() AT TIME ZONE 'UTC')::date,
    ADD COLUMN IF NOT EXISTS total_emails_sent_count BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS last_email_sent_at TIMESTAMPTZ;

-- 3. Track reserved recipient slots on each outreach email to prevent double-counting or leaks
ALTER TABLE public.emails
    ADD COLUMN IF NOT EXISTS quota_reserved_count INTEGER NOT NULL DEFAULT 0;

-- 4. Helper function: count recipients on an email row (1 per selected recipient email)
CREATE OR REPLACE FUNCTION public.count_email_recipients(
    p_recipient_emails JSONB,
    p_recipient_email TEXT
)
RETURNS INTEGER
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
    v_len INTEGER := 0;
BEGIN
    IF p_recipient_emails IS NOT NULL AND jsonb_typeof(p_recipient_emails) = 'array' THEN
        v_len := jsonb_array_length(p_recipient_emails);
        IF v_len > 0 THEN
            RETURN v_len;
        END IF;
    END IF;

    IF p_recipient_email IS NOT NULL AND length(btrim(p_recipient_email)) > 0 THEN
        RETURN 1;
    END IF;

    RETURN 1;
END;
$$;

-- 5. Fast read-only RPC returning live user email quota & org domain reputation status
CREATE OR REPLACE FUNCTION public.get_user_email_quota_status(
    p_org_id UUID,
    p_user_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_today DATE := (now() AT TIME ZONE 'UTC')::date;
    v_tomorrow_utc TIMESTAMPTZ := ((date_trunc('day', now() AT TIME ZONE 'UTC') + interval '1 day') AT TIME ZONE 'UTC');
    v_daily_limit INTEGER := 25;
    v_reputation TEXT := 'WARMING_UP';
    v_spam_risk DOUBLE PRECISION := 20.0;
    v_last_rep_check TIMESTAMPTZ := NULL;
    v_raw_count INTEGER := 0;
    v_count_date DATE := NULL;
    v_total_sent BIGINT := 0;
    v_last_sent_at TIMESTAMPTZ := NULL;
    v_sent_today INTEGER := 0;
    v_remaining INTEGER := 0;
BEGIN
    SELECT
        COALESCE(o.daily_email_limit_per_user, 25),
        COALESCE(o.domain_reputation, 'WARMING_UP'),
        COALESCE(o.spam_risk_score, 20.0),
        o.last_reputation_check_at
    INTO
        v_daily_limit,
        v_reputation,
        v_spam_risk,
        v_last_rep_check
    FROM public.organizations o
    WHERE o.id = p_org_id;

    SELECT
        COALESCE(m.daily_emails_sent_count, 0),
        m.emails_count_date,
        COALESCE(m.total_emails_sent_count, 0),
        m.last_email_sent_at
    INTO
        v_raw_count,
        v_count_date,
        v_total_sent,
        v_last_sent_at
    FROM public.organization_members m
    WHERE m.org_id = p_org_id
      AND m.user_id = p_user_id;

    IF v_count_date IS NULL OR v_count_date < v_today THEN
        v_sent_today := 0;
    ELSE
        v_sent_today := GREATEST(0, v_raw_count);
    END IF;

    v_remaining := GREATEST(0, v_daily_limit - v_sent_today);

    RETURN jsonb_build_object(
        'org_id', p_org_id,
        'user_id', p_user_id,
        'daily_limit', v_daily_limit,
        'sent_today', v_sent_today,
        'remaining_today', v_remaining,
        'threshold_met', (v_remaining <= 0),
        'domain_reputation', v_reputation,
        'spam_risk_score', v_spam_risk,
        'last_reputation_check_at', v_last_rep_check,
        'total_emails_sent_count', v_total_sent,
        'last_email_sent_at', v_last_sent_at,
        'resets_at_utc', v_tomorrow_utc
    );
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_user_email_quota_status(UUID, UUID) TO anon, authenticated, service_role;

-- 6. Strict DB-level BEFORE INSERT OR UPDATE trigger on public.emails
--    (Never blocks company approval or 'draft' email generation; strictly enforces per-user daily limit on Send)
CREATE OR REPLACE FUNCTION public.enforce_and_track_user_email_quota()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_today DATE := (now() AT TIME ZONE 'UTC')::date;
    v_org_id UUID;
    v_user_id UUID;
    v_daily_limit INTEGER := 25;
    v_reputation TEXT := 'WARMING_UP';
    v_member_count INTEGER := 0;
    v_member_date DATE := NULL;
    v_sent_today INTEGER := 0;
    v_req_count INTEGER := 0;
    v_prev_reserved INTEGER := 0;
    v_delta INTEGER := 0;
BEGIN
    -- Case A: Draft insert or draft edit / rollback -> NEVER blocked by send quota
    IF NEW.status = 'draft'::email_status THEN
        IF TG_OP = 'UPDATE' AND OLD.status = 'approved'::email_status AND COALESCE(OLD.quota_reserved_count, 0) > 0 THEN
            v_org_id := COALESCE(NEW.sent_by_org_id, OLD.sent_by_org_id);
            v_user_id := COALESCE(NEW.sent_by_user_id, OLD.sent_by_user_id);
            IF v_org_id IS NOT NULL AND v_user_id IS NOT NULL THEN
                PERFORM 1
                FROM public.organization_members
                WHERE org_id = v_org_id AND user_id = v_user_id
                FOR UPDATE;

                UPDATE public.organization_members
                SET daily_emails_sent_count = CASE
                        WHEN emails_count_date IS NULL OR emails_count_date < v_today THEN 0
                        ELSE GREATEST(0, daily_emails_sent_count - OLD.quota_reserved_count)
                    END,
                    emails_count_date = v_today
                WHERE org_id = v_org_id AND user_id = v_user_id;
            END IF;
        END IF;

        NEW.quota_reserved_count := 0;
        RETURN NEW;
    END IF;

    -- Resolve organization & sending user
    v_org_id := NEW.sent_by_org_id;
    v_user_id := NEW.sent_by_user_id;

    IF TG_OP = 'UPDATE' THEN
        v_org_id := COALESCE(v_org_id, OLD.sent_by_org_id);
        v_user_id := COALESCE(v_user_id, OLD.sent_by_user_id);
    END IF;

    IF v_org_id IS NULL AND NEW.company_id IS NOT NULL THEN
        SELECT c.org_id, COALESCE(v_user_id, c.discovered_by_user_id)
        INTO v_org_id, v_user_id
        FROM public.companies c
        WHERE c.id = NEW.company_id;
    END IF;

    IF v_user_id IS NULL AND v_org_id IS NOT NULL THEN
        SELECT o.owner_id INTO v_user_id
        FROM public.organizations o
        WHERE o.id = v_org_id;
    END IF;

    NEW.sent_by_org_id := v_org_id;
    NEW.sent_by_user_id := v_user_id;

    -- Case B: Entering 'approved' (queued to send) or direct 'sent' from 'draft' / INSERT
    IF (TG_OP = 'INSERT' AND NEW.status IN ('approved'::email_status, 'sent'::email_status))
       OR (TG_OP = 'UPDATE' AND OLD.status = 'draft'::email_status AND NEW.status IN ('approved'::email_status, 'sent'::email_status)) THEN

        IF v_org_id IS NULL OR v_user_id IS NULL THEN
            RAISE EXCEPTION 'DAILY_EMAIL_LIMIT_EXCEEDED: Cannot verify email quota without organization and user attribution.'
                USING ERRCODE = 'P0001';
        END IF;

        v_req_count := public.count_email_recipients(NEW.recipient_emails, NEW.recipient_email);

        SELECT
            COALESCE(o.daily_email_limit_per_user, 25),
            COALESCE(o.domain_reputation, 'WARMING_UP')
        INTO v_daily_limit, v_reputation
        FROM public.organizations o
        WHERE o.id = v_org_id;

        SELECT
            COALESCE(m.daily_emails_sent_count, 0),
            m.emails_count_date
        INTO v_member_count, v_member_date
        FROM public.organization_members m
        WHERE m.org_id = v_org_id
          AND m.user_id = v_user_id
        FOR UPDATE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'DAILY_EMAIL_LIMIT_EXCEEDED: User is not an active member of this organization.'
                USING ERRCODE = 'P0001';
        END IF;

        IF v_member_date IS NULL OR v_member_date < v_today THEN
            v_sent_today := 0;
        ELSE
            v_sent_today := GREATEST(0, v_member_count);
        END IF;

        IF v_daily_limit <= 0 THEN
            RAISE EXCEPTION 'DAILY_EMAIL_LIMIT_EXCEEDED: Email sending is paused due to high spam risk (Domain reputation: %, daily limit: 0).',
                v_reputation
                USING ERRCODE = 'P0001';
        END IF;

        IF (v_sent_today + v_req_count) > v_daily_limit THEN
            RAISE EXCEPTION 'DAILY_EMAIL_LIMIT_EXCEEDED: Daily email send limit reached (%/% sent today, attempted % recipient(s), % remaining today).',
                v_sent_today,
                v_daily_limit,
                v_req_count,
                GREATEST(0, v_daily_limit - v_sent_today)
                USING ERRCODE = 'P0001';
        END IF;

        UPDATE public.organization_members
        SET daily_emails_sent_count = v_sent_today + v_req_count,
            emails_count_date = v_today,
            last_email_sent_at = now(),
            total_emails_sent_count = total_emails_sent_count + (CASE WHEN NEW.status = 'sent'::email_status THEN v_req_count ELSE 0 END)
        WHERE org_id = v_org_id
          AND user_id = v_user_id;

        NEW.quota_reserved_count := v_req_count;
        RETURN NEW;
    END IF;

    -- Case C: Queued 'approved' -> delivered 'sent' (reconcile exact delivered count & update lifetime total)
    IF TG_OP = 'UPDATE' AND OLD.status = 'approved'::email_status AND NEW.status = 'sent'::email_status THEN
        v_req_count := public.count_email_recipients(NEW.recipient_emails, NEW.recipient_email);
        v_prev_reserved := COALESCE(OLD.quota_reserved_count, 0);
        v_delta := v_req_count - v_prev_reserved;

        IF v_org_id IS NOT NULL AND v_user_id IS NOT NULL THEN
            SELECT
                COALESCE(o.daily_email_limit_per_user, 25),
                COALESCE(o.domain_reputation, 'WARMING_UP')
            INTO v_daily_limit, v_reputation
            FROM public.organizations o
            WHERE o.id = v_org_id;

            SELECT
                COALESCE(m.daily_emails_sent_count, 0),
                m.emails_count_date
            INTO v_member_count, v_member_date
            FROM public.organization_members m
            WHERE m.org_id = v_org_id
              AND m.user_id = v_user_id
            FOR UPDATE;

            IF FOUND THEN
                IF v_member_date IS NULL OR v_member_date < v_today THEN
                    v_sent_today := 0;
                ELSE
                    v_sent_today := GREATEST(0, v_member_count);
                END IF;

                IF v_delta > 0 THEN
                    IF v_daily_limit <= 0 OR (v_sent_today + v_delta) > v_daily_limit THEN
                        RAISE EXCEPTION 'DAILY_EMAIL_LIMIT_EXCEEDED: Daily email send limit reached (%/% sent today, attempted +% recipient(s)).',
                            v_sent_today,
                            v_daily_limit,
                            v_delta
                            USING ERRCODE = 'P0001';
                    END IF;
                END IF;

                UPDATE public.organization_members
                SET daily_emails_sent_count = CASE
                        WHEN v_member_date IS NULL OR v_member_date < v_today THEN GREATEST(0, v_delta)
                        ELSE GREATEST(0, v_sent_today + v_delta)
                    END,
                    emails_count_date = v_today,
                    last_email_sent_at = now(),
                    total_emails_sent_count = total_emails_sent_count + v_req_count
                WHERE org_id = v_org_id
                  AND user_id = v_user_id;
            END IF;
        END IF;

        NEW.quota_reserved_count := v_req_count;
        RETURN NEW;
    END IF;

    -- Case D: Other updates (e.g. 'sent' -> 'replied')
    IF TG_OP = 'UPDATE' THEN
        NEW.quota_reserved_count := COALESCE(OLD.quota_reserved_count, NEW.quota_reserved_count, 0);
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_enforce_user_email_send_quota ON public.emails;
CREATE TRIGGER trg_enforce_user_email_send_quota
BEFORE INSERT OR UPDATE ON public.emails
FOR EACH ROW
EXECUTE FUNCTION public.enforce_and_track_user_email_quota();

-- 7. Enable Supabase Realtime on public.organizations (organization_members is already enabled)
ALTER TABLE public.organizations REPLICA IDENTITY FULL;

DO $$
BEGIN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.organizations;
EXCEPTION
    WHEN duplicate_object THEN
        NULL;
END $$;
