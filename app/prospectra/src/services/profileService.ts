import { getSupabaseClient } from "../config/supabaseClient";
import { TABLES } from "../constants/tables";
import { DB_KEYS } from "../constants/dbKeys";
import type {
  UpdateProfileParams,
  UserIdCardProfile,
  UserProfileData,
} from "../types/profile";

import { resolveUserOrgMembership } from "./onboarding/resolveUserOrgMembership";

/**
 * Reusable selector that determines whether the user's ID card profile is complete.
 * Profile complete requires name, organization name, organization domain, email, and role
 * to all be non-empty strings.
 */
export function isProfileComplete(
  profile: UserIdCardProfile | null | undefined,
): boolean {
  if (!profile) return false;
  return Boolean(
    profile.name?.trim() &&
      profile.organizationName?.trim() &&
      profile.organizationDomain?.trim() &&
      profile.email?.trim() &&
      profile.role?.trim(),
  );
}

/**
 * Format a user's full name into a concise display name:
 * - 2 chunks (e.g. "Khusham Ali"): returns the first name (chunks[0])
 * - 3+ chunks (e.g. "Muhammad Khusham Ali"): returns the middle name (chunks[1])
 * - 1 chunk: returns chunks[0]
 */
export function formatDisplayName(
  fullName: string | null | undefined,
): string {
  if (!fullName) return "";
  const chunks = fullName.trim().split(/\s+/).filter(Boolean);
  if (chunks.length === 0) return "";
  if (chunks.length === 2) return chunks[0];
  if (chunks.length >= 3) return chunks[1];
  return chunks[0];
}

/**
 * Validate and sanitize the professional headline.
 */
export function validateHeadline(headline: string): string {
  const trimmed = headline.trim();
  if (!trimmed) throw new Error("Professional headline is required.");
  return trimmed;
}

/**
 * Resolve user's active organization ID from member table or owned organization.
 */
export async function resolveProfileOrgId(
  supabase: ReturnType<typeof getSupabaseClient>,
  userId: string,
): Promise<string> {
  const { orgId } = await resolveUserOrgMembership(supabase, userId);
  if (orgId) {
    return orgId;
  }

  throw new Error("An active organization is required to save your profile.");
}

/**
 * Fetch the existing profile full name if present.
 */
export async function fetchExistingProfileFullName(
  supabase: ReturnType<typeof getSupabaseClient>,
  orgId: string,
  userId: string,
): Promise<string | null> {
  const { data: existingProfile } = await supabase
    .from(TABLES.USER_PROFILES)
    .select(DB_KEYS.FULL_NAME)
    .eq(DB_KEYS.ORG_ID, orgId)
    .eq(DB_KEYS.USER_ID, userId)
    .maybeSingle();

  return existingProfile?.full_name || null;
}

/**
 * Upsert user profile row into user_profiles table.
 */
export async function upsertProfileRecord(
  supabase: ReturnType<typeof getSupabaseClient>,
  record: {
    orgId: string;
    userId: string;
    fullName: string;
    headline: string;
    email: string;
    githubUrl?: string | null;
    linkedinUrl?: string | null;
  },
): Promise<void> {
  const { error: profileErr } = await supabase
    .from(TABLES.USER_PROFILES)
    .upsert({
      [DB_KEYS.ORG_ID]: record.orgId,
      [DB_KEYS.USER_ID]: record.userId,
      [DB_KEYS.FULL_NAME]: record.fullName,
      [DB_KEYS.HEADLINE]: record.headline,
      [DB_KEYS.EMAIL]: record.email,
      [DB_KEYS.GITHUB_URL]: record.githubUrl || null,
      [DB_KEYS.LINKEDIN_URL]: record.linkedinUrl || null,
    });

  if (profileErr) throw profileErr;
}

/**
 * Find an existing skill by name in the organization, or insert a new one.
 */
export async function findOrCreateOrgSkill(
  supabase: ReturnType<typeof getSupabaseClient>,
  orgId: string,
  skillName: string,
): Promise<string | null> {
  const cleanName = skillName.trim();
  if (!cleanName) return null;

  const { data: foundSkill } = await supabase
    .from(TABLES.SKILLS)
    .select(DB_KEYS.ID)
    .eq(DB_KEYS.ORG_ID, orgId)
    .ilike(DB_KEYS.NAME, cleanName)
    .limit(1)
    .maybeSingle();

  if (foundSkill?.id) {
    return foundSkill.id;
  }

  const { data: insertedSkill, error: insertErr } = await supabase
    .from(TABLES.SKILLS)
    .insert({
      [DB_KEYS.ORG_ID]: orgId,
      [DB_KEYS.NAME]: cleanName,
    })
    .select(DB_KEYS.ID)
    .single();

  if (!insertErr && insertedSkill?.id) {
    return insertedSkill.id;
  }
  if (insertErr) {
    console.warn("Skill insert notice:", insertErr.message);
  }
  return null;
}

/**
 * Sync user's skills into skills and user_skills junction table.
 */
export async function syncUserSkillsList(
  supabase: ReturnType<typeof getSupabaseClient>,
  orgId: string,
  userId: string,
  skills: string[],
): Promise<void> {
  const { data: currentLinks } = await supabase
    .from(TABLES.USER_SKILLS)
    .select(DB_KEYS.SKILL_ID)
    .eq(DB_KEYS.USER_ID, userId);

  const existingLinkedIds = currentLinks?.map((c) => c.skill_id) || [];
  const targetSkillIds: string[] = [];

  for (const skillName of skills) {
    const skillId = await findOrCreateOrgSkill(supabase, orgId, skillName);
    if (skillId) {
      targetSkillIds.push(skillId);
      await supabase.from(TABLES.USER_SKILLS).upsert({
        [DB_KEYS.USER_ID]: userId,
        [DB_KEYS.SKILL_ID]: skillId,
      });
    }
  }

  // Remove any unselected skills
  const toDelete = existingLinkedIds.filter(
    (id) => !targetSkillIds.includes(id),
  );
  if (toDelete.length > 0) {
    await supabase
      .from(TABLES.USER_SKILLS)
      .delete()
      .eq(DB_KEYS.USER_ID, userId)
      .in(DB_KEYS.SKILL_ID, toDelete);
  }
}

/**
 * Fetch skill names associated with a user via user_skills.
 */
export async function fetchUserSkillNames(
  supabase: ReturnType<typeof getSupabaseClient>,
  userId: string,
): Promise<string[]> {
  const { data: userSkillsRecords } = await supabase
    .from(TABLES.USER_SKILLS)
    .select(DB_KEYS.SKILL_ID)
    .eq(DB_KEYS.USER_ID, userId);

  if (!userSkillsRecords || userSkillsRecords.length === 0) return [];

  const skillIds = userSkillsRecords.map((r) => r.skill_id);
  const { data: skillsData } = await supabase
    .from(TABLES.SKILLS)
    .select(DB_KEYS.NAME)
    .in(DB_KEYS.ID, skillIds);

  return skillsData ? skillsData.map((s) => s.name) : [];
}

/**
 * Fetch user full name from user_profiles table in DB.
 */
export async function fetchProfileFullNameFromDb(
  supabase: ReturnType<typeof getSupabaseClient>,
  userId: string,
): Promise<string | null> {
  const { data: profileRow } = await supabase
    .from(TABLES.USER_PROFILES)
    .select(DB_KEYS.FULL_NAME)
    .eq(DB_KEYS.USER_ID, userId)
    .limit(1)
    .maybeSingle();

  return profileRow?.full_name || null;
}

/**
 * In profile setup: store full name from metadata to DB table user_profiles,
 * then return the profile fetched directly from the DB.
 */
export async function initializeProfileFromMetadata(): Promise<UserProfileData | null> {
  const supabase = getSupabaseClient();
  const { data: sessionData, error } = await supabase.auth.getSession();
  if (error || !sessionData.session?.user) return null;

  const user = sessionData.session.user;

  // 1. Check if profile already exists in DB
  const existingProfile = await getProfileFromSupabase();
  if (existingProfile) {
    return existingProfile;
  }

  // 2. Resolve active organization ID
  const orgId = await resolveProfileOrgId(supabase, user.id).catch(() => null);
  if (!orgId) return null;

  // 3. Store full name from metadata to DB table user_profiles
  const fullName = (user.user_metadata?.full_name ||
    user.user_metadata?.display_name) as string;
  const email = user.email || "";

  await upsertProfileRecord(supabase, {
    orgId,
    userId: user.id,
    fullName,
    headline: "",
    email,
    githubUrl: null,
    linkedinUrl: null,
  });

  // 4. Fetch and return fresh profile from DB
  return await getProfileFromSupabase();
}

/**
 * Update user profile and skills in Supabase.
 */
export async function updateProfileWithSupabase(
  params: UpdateProfileParams,
): Promise<UserProfileData> {
  const supabase = getSupabaseClient();
  const { data: sessionData, error: sessionErr } =
    await supabase.auth.getSession();
  if (sessionErr) throw sessionErr;
  const user = sessionData.session?.user;
  if (!user) throw new Error("No authenticated session found.");

  const trimmedHeadline = validateHeadline(params.headline);
  const skills = params.skills || [];
  const orgId = await resolveProfileOrgId(supabase, user.id);
  const githubUrl = params.githubUrl?.trim() || null;
  const linkedinUrl = params.linkedinUrl?.trim() || null;

  // In profile setup: fetch existing full name from DB, fallback to metadata if initial
  const existingFullName = await fetchExistingProfileFullName(
    supabase,
    orgId,
    user.id,
  );
  const fullName =
    existingFullName ||
    ((user.user_metadata?.full_name ||
      user.user_metadata?.display_name) as string);

  const email = user.email || "";
  if (!email) {
    throw new Error("User email is required.");
  }

  await upsertProfileRecord(supabase, {
    orgId,
    userId: user.id,
    fullName,
    headline: trimmedHeadline,
    email,
    githubUrl,
    linkedinUrl,
  });

  await syncUserSkillsList(supabase, orgId, user.id, skills);

  // Refetch fresh profile data from DB after update
  const updatedProfile = await getProfileFromSupabase();
  if (!updatedProfile) {
    throw new Error("Failed to refetch updated profile from database.");
  }

  return updatedProfile;
}

/**
 * Fetch the user's selected target country directly from user_profiles.
 */
export async function fetchUserSelectedCountry(
  supabase: ReturnType<typeof getSupabaseClient>,
  orgId: string | null,
  userId: string,
): Promise<string | null> {
  try {
    let query = supabase
      .from(TABLES.USER_PROFILES)
      .select(DB_KEYS.SELECTED_COUNTRY)
      .eq(DB_KEYS.USER_ID, userId);

    if (orgId) {
      query = query.eq(DB_KEYS.ORG_ID, orgId);
    }

    const { data, error } = await query.limit(1).maybeSingle();
    if (error) {
      return null;
    }

    const raw = (data as Record<string, unknown> | null)?.[
      DB_KEYS.SELECTED_COUNTRY
    ];
    return typeof raw === "string" && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Persist the user's selected target country on their user_profiles row in Supabase
 * and reset SearXNG pagination so the new country starts freshly from page 1.
 */
export async function updateUserSelectedCountry(
  country: string | null,
  explicitOrgId?: string | null,
): Promise<string | null> {
  const supabase = getSupabaseClient();
  const { data: sessionData, error: sessionErr } =
    await supabase.auth.getSession();
  if (sessionErr) throw sessionErr;
  const user = sessionData.session?.user;
  if (!user) throw new Error("No authenticated session found.");

  const orgId = explicitOrgId || (await resolveProfileOrgId(supabase, user.id));
  const normalizedCountry = country?.trim() || null;

  const { data: updatedRow, error: updateErr } = await supabase
    .from(TABLES.USER_PROFILES)
    .update({ [DB_KEYS.SELECTED_COUNTRY]: normalizedCountry })
    .eq(DB_KEYS.ORG_ID, orgId)
    .eq(DB_KEYS.USER_ID, user.id)
    .select(DB_KEYS.SELECTED_COUNTRY)
    .maybeSingle();

  if (updateErr) {
    const errMsg = String(updateErr.message || "");
    if (errMsg.toLowerCase().includes("selected_country")) {
      throw new Error(
        "Database migration required: selected_country column is missing on user_profiles.",
      );
    }
    throw updateErr;
  }

  if (!updatedRow) {
    const { data: fallbackRow, error: fallbackErr } = await supabase
      .from(TABLES.USER_PROFILES)
      .update({ [DB_KEYS.SELECTED_COUNTRY]: normalizedCountry })
      .eq(DB_KEYS.USER_ID, user.id)
      .select(DB_KEYS.SELECTED_COUNTRY)
      .maybeSingle();

    if (fallbackErr) throw fallbackErr;
    if (!fallbackRow) {
      throw new Error(
        "User profile record not found. Please complete profile setup first.",
      );
    }
  }

  // Best-effort reset of SearXNG search page progress so the newly chosen country starts at page 1
  try {
    await supabase
      .from(TABLES.SEARCH_PROGRESS)
      .update({ [DB_KEYS.LAST_PAGE_FETCHED]: 0 })
      .eq(DB_KEYS.ORG_ID, orgId)
      .eq(DB_KEYS.USER_ID, user.id)
      .eq(DB_KEYS.SOURCE, "searxng");
  } catch {
    // Non-fatal if no search_progress row exists yet
  }

  return normalizedCountry;
}

/**
 * Fetch current user profile and skills from Supabase.
 */
export async function getProfileFromSupabase(): Promise<UserProfileData | null> {
  const supabase = getSupabaseClient();
  const { data: sessionData, error } = await supabase.auth.getSession();
  if (error || !sessionData.session?.user) return null;

  const user = sessionData.session.user;

  let profileRow: Record<string, any> | null = null;
  const primaryRes = await supabase
    .from(TABLES.USER_PROFILES)
    .select(
      `${DB_KEYS.ORG_ID}, ${DB_KEYS.HEADLINE}, ${DB_KEYS.FULL_NAME}, ${DB_KEYS.EMAIL}, ${DB_KEYS.GITHUB_URL}, ${DB_KEYS.LINKEDIN_URL}, ${DB_KEYS.SELECTED_COUNTRY}`,
    )
    .eq(DB_KEYS.USER_ID, user.id)
    .limit(1)
    .maybeSingle();

  if (
    primaryRes.error &&
    String(primaryRes.error.message || "")
      .toLowerCase()
      .includes("selected_country")
  ) {
    const fallbackRes = await supabase
      .from(TABLES.USER_PROFILES)
      .select(
        `${DB_KEYS.ORG_ID}, ${DB_KEYS.HEADLINE}, ${DB_KEYS.FULL_NAME}, ${DB_KEYS.EMAIL}, ${DB_KEYS.GITHUB_URL}, ${DB_KEYS.LINKEDIN_URL}`,
      )
      .eq(DB_KEYS.USER_ID, user.id)
      .limit(1)
      .maybeSingle();
    profileRow = fallbackRes.data;
  } else {
    profileRow = primaryRes.data;
  }

  if (!profileRow) return null;

  const skills = await fetchUserSkillNames(supabase, user.id);

  return {
    userId: user.id,
    fullName: profileRow.full_name,
    email: profileRow.email,
    headline: profileRow.headline,
    skills,
    orgId: profileRow.org_id,
    githubUrl: profileRow.github_url || null,
    linkedinUrl: profileRow.linkedin_url || null,
    selectedCountry:
      typeof profileRow.selected_country === "string" &&
      profileRow.selected_country.trim()
        ? profileRow.selected_country.trim()
        : null,
  };
}
