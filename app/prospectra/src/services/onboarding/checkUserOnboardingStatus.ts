import { getSupabaseClient } from "../../config/supabaseClient";
import { TABLES } from "../../constants/tables";
import { DB_KEYS } from "../../constants/dbKeys";
import type { UserOnboardingStatus } from "../../types/onboarding";
import { createDefaultUnauthenticatedStatus } from "./createDefaultUnauthenticatedStatus";
import { resolveUserOrgMembership } from "./resolveUserOrgMembership";
import { fetchUserHeadline } from "./fetchUserHeadline";
import { getVerificationCompletionStatus } from "./isDomainVerified";
import { adminService } from "../adminService";
import {
  fetchProfileFullNameFromDb,
  fetchUserSkillNames,
} from "../profileService";
import { fetchUserProjects } from "../projectService";
import { fetchUserTargetIndustryNames } from "../targetIndustryService";

/**
 * Evaluates the full onboarding checklist for an authenticated user,
 * maintaining targetRoute, headline, company name (orgName), and completeness flags.
 *
 * Sequence:
 * 1. /auth (no session)
 * 2. /organization-registration (no org)
 * 3. /domain-verification (founder & unverified domain)
 * 4. /email-verification (founder & unverified email)
 * 5. /profile-setup (missing headline, skills, or full name)
 * 6. /projects (missing user portfolio projects)
 * 7. /target-industries (missing user target industries)
 * 8. /home (all prerequisites complete)
 */
export async function checkUserOnboardingStatus(): Promise<UserOnboardingStatus> {
  try {
    const supabase = getSupabaseClient();
    const { data: userData, error: userErr } = await supabase.auth.getUser();

    if (userErr || !userData?.user) {
      await supabase.auth.signOut().catch(() => {});
      return createDefaultUnauthenticatedStatus();
    }

    const userId = userData.user.id;

    // 1. Resolve Organization Membership and Company Name
    let { orgId, orgName, isMember } = await resolveUserOrgMembership(
      supabase,
      userId,
    );

    // If no organization registered yet -> check if user has a pending invitation to claim!
    if (!orgId) {
      try {
        const claimResult = await adminService.claimInviteOnSignup();
        if (claimResult && claimResult.claimed && claimResult.org_id) {
          orgId = claimResult.org_id;
          isMember = true;
          const { data: org } = await supabase
            .from(TABLES.ORGANIZATIONS)
            .select(DB_KEYS.NAME)
            .eq(DB_KEYS.ID, orgId)
            .limit(1)
            .maybeSingle();
          orgName = org?.name ?? null;
        }
      } catch {
        // No invite or already claimed
      }
    }

    // If still no organization -> route to organization registration
    if (!orgId) {
      return {
        targetRoute: "/organization-registration",
        headline: null,
        orgName: null,
        isDomainVerified: false,
        isEmailVerified: false,
        hasProfile: false,
        hasProjects: false,
        hasTargetIndustries: false,
      };
    }

    // 2. Domain & Email verification checks across the organization (founders & invited members)
    const verification = await getVerificationCompletionStatus(supabase, orgId);
    const domainVerified = verification.domainVerified;
    const emailVerified = verification.emailVerified;

    // Brand-new founders still in initial setup ('missing' or 'pending') go directly to the setup step.
    // Once a check is marked 'failed' (or for invited members), proceed so OrgVerificationGateProvider
    // displays the dedicated full-screen Verification Error Screen.
    if (!isMember) {
      if (!domainVerified && verification.domainStatus !== "failed") {
        return {
          targetRoute: "/domain-verification",
          headline: null,
          orgName,
          isDomainVerified: false,
          isEmailVerified: emailVerified,
          hasProfile: false,
          hasProjects: false,
          hasTargetIndustries: false,
        };
      }

      if (
        domainVerified &&
        !emailVerified &&
        verification.emailStatus !== "failed"
      ) {
        return {
          targetRoute: "/email-verification",
          headline: null,
          orgName,
          isDomainVerified: true,
          isEmailVerified: false,
          hasProfile: false,
          hasProjects: false,
          hasTargetIndustries: false,
        };
      }
    }

    // 3. Profile Setup check (Headline, Skills, Full Name)
    const headline = await fetchUserHeadline(supabase, userId).catch(() => null);
    const skills = await fetchUserSkillNames(supabase, userId).catch(() => []);
    const dbFullName = await fetchProfileFullNameFromDb(supabase, userId).catch(
      () => null,
    );
    const fullName =
      dbFullName ||
      (userData.user.user_metadata?.full_name as string) ||
      (userData.user.user_metadata?.display_name as string) ||
      null;

    const hasProfile = Boolean(
      headline &&
        headline.trim().length > 0 &&
        skills &&
        skills.length > 0 &&
        fullName &&
        fullName.trim().length > 0,
    );

    if (!hasProfile) {
      return {
        targetRoute: "/profile-setup",
        headline,
        orgName,
        isDomainVerified: domainVerified,
        isEmailVerified: emailVerified,
        hasProfile: false,
        hasProjects: false,
        hasTargetIndustries: false,
      };
    }

    // 4. Projects Showcase check
    const projects = await fetchUserProjects(userId, orgId).catch(() => []);
    const hasProjects = Boolean(projects && projects.length > 0);

    if (!hasProjects) {
      return {
        targetRoute: "/projects",
        headline,
        orgName,
        isDomainVerified: domainVerified,
        isEmailVerified: emailVerified,
        hasProfile: true,
        hasProjects: false,
        hasTargetIndustries: false,
      };
    }

    // 5. Target Industries check
    const targetIndustries = await fetchUserTargetIndustryNames(
      supabase,
      userId,
    ).catch(() => []);
    const hasTargetIndustries = Boolean(
      targetIndustries && targetIndustries.length > 0,
    );

    if (!hasTargetIndustries) {
      return {
        targetRoute: "/target-industries",
        headline,
        orgName,
        isDomainVerified: domainVerified,
        isEmailVerified: emailVerified,
        hasProfile: true,
        hasProjects: true,
        hasTargetIndustries: false,
      };
    }

    // 6. Fully completed onboarding -> route to /home
    return {
      targetRoute: "/home",
      headline,
      orgName,
      isDomainVerified: domainVerified,
      isEmailVerified: emailVerified,
      hasProfile: true,
      hasProjects: true,
      hasTargetIndustries: true,
    };
  } catch (error) {
    console.error("Error checking onboarding status:", error);
    return createDefaultUnauthenticatedStatus();
  }
}
