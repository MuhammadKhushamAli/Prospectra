import axios from "axios";

import { getSupabaseClient } from "../config/supabaseClient";
import { backendApiPath } from "../constants/api";
import { resolveUserOrgId } from "./domainService";
import type {
  SearchCompanyRequest,
  SearchCompanyResponse,
} from "../types/prospecting";

/**
 * Initiates the company finder autonomous agent pipeline on the backend.
 */
export async function initiateCompanyFinder(
  userToken?: string,
  targetOrgId?: string,
): Promise<SearchCompanyResponse> {
  const baseURL = process.env.EXPO_PUBLIC_BACKEND_URL;
  const supabase = getSupabaseClient();

  let token = userToken;
  let orgId = targetOrgId;

  if (!token) {
    const { data: sessionData, error } = await supabase.auth.getSession();
    if (error) throw error;
    token = sessionData.session?.access_token;
  }

  if (!orgId) {
    orgId = await resolveUserOrgId();
  }

  if (!token || !orgId) {
    throw new Error("Missing authentication token or organization ID.");
  }

  if (baseURL) {
    try {
      const payload: SearchCompanyRequest = { token, org_id: orgId };
      const { data } = await axios.post<SearchCompanyResponse>(
        `${baseURL}${backendApiPath.searchCompany}`,
        payload,
      );
      return data;
    } catch (err: any) {
      const respData = err?.response?.data;
      if (respData && typeof respData === "object") {
        const status =
          typeof respData.status === "string" && respData.status
            ? respData.status
            : "error";
        return {
          status: status as SearchCompanyResponse["status"],
          pending: typeof respData.pending === "number" ? respData.pending : 0,
          threshold: typeof respData.threshold === "number" ? respData.threshold : 10,
          job_id: respData.job_id ?? null,
          message:
            respData.message ||
            respData.detail ||
            err?.message ||
            "Company search failed. Please try again.",
        };
      }
      console.warn("Backend /search-company request failed, falling back:", err?.message || err);
      return {
        status: "error",
        pending: 0,
        threshold: 10,
        message: err?.message || "Failed to reach company finder service. Please try again.",
      };
    }
  }

  return {
    status: "started",
    pending: 0,
    threshold: 10,
    message: "Company finder initiated successfully.",
  };
}

export interface BackendJobStatusResponse {
  job_id: string;
  task_name?: string;
  status: string;
  error?: string | null;
}

/**
 * Fetches a job's persisted status from Redis via GET /api/v1/jobs/{job_id}.
 * Used as a recovery check when the WebSocket reconnects mid-job.
 */
export async function fetchJobStatus(
  jobId: string,
): Promise<BackendJobStatusResponse | null> {
  const baseURL = process.env.EXPO_PUBLIC_BACKEND_URL;
  if (!baseURL || !jobId) return null;
  try {
    const { data } = await axios.get<BackendJobStatusResponse>(
      `${baseURL.replace(/\/+$/, "")}/api/v1/jobs/${encodeURIComponent(jobId)}`,
      { timeout: 8000 },
    );
    return data ?? null;
  } catch {
    return null;
  }
}
