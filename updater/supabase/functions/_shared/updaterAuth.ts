// Shared installation & publisher authentication helpers for HitzQMS Updater Edge Functions.
// Enforces dedicated per-installation hashed credentials and rejects service_role / branch sync key reuse.

import { createClient, SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";

export const RELEASE_BUCKET_NAME = "qms-universal-releases";
export const INSTALLATION_CREDENTIAL_SCOPE = "hitzqms_updater_installation_v1";
export const PUBLISHER_CREDENTIAL_SCOPE = "hitzqms_release_publisher_v1";
export const SIGNED_URL_TTL_SECONDS = 300;
export const GRANT_TTL_SECONDS = 600;

const FORBIDDEN_TOKEN_PREFIXES = [
  "sb_secret_",
  "branch_ingest_",
  "qms_branch_ingest_",
  "service_role_",
];

export interface AuthenticatedInstallation {
  installation_id: string;
  branch_code: string;
  product_id: string;
  channel: string;
  rollout_cohort: "pilot" | "limited" | "stable";
  rollout_bucket: number;
  is_active: boolean;
  is_revoked: boolean;
  hold_updates: boolean;
  hold_reason: string | null;
}

export interface AuthenticatedPublisher {
  publisher_id: string;
  allowed_stages: string[];
  is_active: boolean;
  is_revoked: boolean;
}

export function createAdminClient(): SupabaseClient {
  const url = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !serviceKey) {
    throw new Error("Server configuration missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY.");
  }

  return createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

export function extractBearerToken(req: Request): string | null {
  const header = req.headers.get("authorization") ?? req.headers.get("Authorization");
  if (!header) return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

export function isForbiddenCredentialToken(token: string): boolean {
  const trimmed = token.trim();
  if (trimmed.length < 24) return true;

  for (const prefix of FORBIDDEN_TOKEN_PREFIXES) {
    if (trimmed.toLowerCase().startsWith(prefix)) {
      return true;
    }
  }

  // Reject Supabase service_role or supabase_admin JWTs if passed by mistake.
  const parts = trimmed.split(".");
  if (parts.length === 3) {
    try {
      const normalized = parts[1].replace(/-/g, "+").replace(/_/g, "/");
      const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
      const payload = JSON.parse(atob(padded));
      if (
        typeof payload?.role === "string" &&
        ["service_role", "supabase_admin"].includes(payload.role.toLowerCase())
      ) {
        return true;
      }
    } catch {
      // Not a JWT.
    }
  }

  return false;
}

export async function sha256Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function constantTimeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function authenticateInstallation(
  req: Request,
  admin: SupabaseClient,
): Promise<{ ok: true; installation: AuthenticatedInstallation } | { ok: false; status: number; code: string; message: string }> {
  const token = extractBearerToken(req);
  const installationId = (req.headers.get("x-hitzqms-installation-id") ?? "").trim();

  if (!token || !installationId) {
    return { ok: false, status: 401, code: "MISSING_UPDATER_CREDENTIALS", message: "Installation ID and updater bearer token are required." };
  }

  if (isForbiddenCredentialToken(token)) {
    return { ok: false, status: 403, code: "FORBIDDEN_CREDENTIAL_TYPE", message: "Service-role or branch ingestion keys are rejected by updater endpoints." };
  }

  const presentedHash = await sha256Hex(token);

  const { data, error } = await admin
    .from("updater_installations")
    .select(
      "installation_id, branch_code, product_id, channel, rollout_cohort, rollout_bucket, credential_sha256, credential_scope, is_active, is_revoked, hold_updates, hold_reason",
    )
    .eq("installation_id", installationId)
    .maybeSingle();

  if (error || !data) {
    return { ok: false, status: 401, code: "INVALID_INSTALLATION_CREDENTIAL", message: "Unknown installation or invalid credential." };
  }

  if (
    data.credential_scope !== INSTALLATION_CREDENTIAL_SCOPE ||
    !constantTimeEqualHex(presentedHash, String(data.credential_sha256))
  ) {
    return { ok: false, status: 401, code: "INVALID_INSTALLATION_CREDENTIAL", message: "Installation credential hash verification failed." };
  }

  if (!data.is_active || data.is_revoked) {
    return { ok: false, status: 403, code: "INSTALLATION_REVOKED", message: "Installation update credential is inactive or revoked." };
  }

  return { ok: true, installation: data as AuthenticatedInstallation };
}

export async function authenticatePublisher(
  req: Request,
  admin: SupabaseClient,
): Promise<{ ok: true; publisher: AuthenticatedPublisher } | { ok: false; status: number; code: string; message: string }> {
  const token = extractBearerToken(req);
  const publisherId = (req.headers.get("x-hitzqms-publisher-id") ?? "").trim();

  if (!token || !publisherId || isForbiddenCredentialToken(token)) {
    return { ok: false, status: 401, code: "INVALID_PUBLISHER_CREDENTIAL", message: "Valid restricted release publisher credentials are required." };
  }

  const presentedHash = await sha256Hex(token);
  const { data, error } = await admin
    .from("updater_publishers")
    .select("publisher_id, credential_sha256, credential_scope, allowed_stages, is_active, is_revoked")
    .eq("publisher_id", publisherId)
    .maybeSingle();

  if (
    error ||
    !data ||
    data.credential_scope !== PUBLISHER_CREDENTIAL_SCOPE ||
    !constantTimeEqualHex(presentedHash, String(data.credential_sha256)) ||
    !data.is_active ||
    data.is_revoked
  ) {
    return { ok: false, status: 403, code: "PUBLISHER_UNAUTHORIZED", message: "Release publisher authentication failed." };
  }

  return { ok: true, publisher: data as AuthenticatedPublisher };
}

export function isEligibleForRollout(
  installation: AuthenticatedInstallation,
  rolloutStage: string,
  rolloutPercentage: number,
): boolean {
  if (rolloutStage === "halted" || rolloutStage === "draft") {
    return false;
  }
  if (rolloutStage === "stable") {
    return rolloutPercentage >= 100 || installation.rollout_bucket < rolloutPercentage;
  }
  if (rolloutStage === "pilot") {
    return installation.rollout_cohort === "pilot";
  }
  if (rolloutStage === "limited") {
    return (
      installation.rollout_cohort === "pilot" ||
      (installation.rollout_cohort === "limited" && installation.rollout_bucket < rolloutPercentage) ||
      installation.rollout_bucket < rolloutPercentage
    );
  }
  return false;
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}
