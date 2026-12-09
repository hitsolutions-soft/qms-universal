import {
  authenticateInstallation,
  createAdminClient,
  jsonResponse,
  RELEASE_BUCKET_NAME,
  SIGNED_URL_TTL_SECONDS,
} from "../_shared/updaterAuth.ts";

interface SignedUrlPayload {
  installationId?: string;
  authorizationGrantId?: string;
  packagePath?: string;
  targetVersion?: string;
  expectedSha512?: string;
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method !== "POST") {
    return jsonResponse({ error: "METHOD_NOT_ALLOWED" }, 405);
  }

  try {
    const admin = createAdminClient();
    const auth = await authenticateInstallation(req, admin);
    if (!auth.ok) {
      return jsonResponse({ error: auth.code, message: auth.message }, auth.status);
    }

    const body = (await req.json()) as SignedUrlPayload;
    const grantId = String(body.authorizationGrantId ?? "").trim();
    const packagePath = String(body.packagePath ?? "").trim();
    const expectedSha512 = String(body.expectedSha512 ?? "").trim().toLowerCase();

    if (!grantId || !packagePath || !expectedSha512) {
      return jsonResponse({
        success: false,
        errorCode: "INVALID_SIGNED_URL_REQUEST",
        errorMessage: "authorizationGrantId, packagePath, and expectedSha512 are required.",
      }, 400);
    }

    const { data: grant, error: grantErr } = await admin
      .from("updater_authorization_grants")
      .select("grant_id, installation_id, package_path, expected_sha512, expires_at_utc, consumed_at_utc")
      .eq("grant_id", grantId)
      .eq("installation_id", auth.installation.installation_id)
      .maybeSingle();

    if (grantErr || !grant) {
      return jsonResponse({
        success: false,
        errorCode: "GRANT_NOT_FOUND",
        errorMessage: "Authorization grant not found for this installation.",
      }, 403);
    }

    if (grant.consumed_at_utc) {
      return jsonResponse({
        success: false,
        errorCode: "GRANT_ALREADY_CONSUMED",
        errorMessage: "Authorization grant has already been redeemed.",
      }, 403);
    }

    if (new Date(String(grant.expires_at_utc)).getTime() <= Date.now()) {
      return jsonResponse({
        success: false,
        errorCode: "GRANT_EXPIRED",
        errorMessage: "Authorization grant has expired.",
      }, 403);
    }

    if (
      String(grant.package_path) !== packagePath ||
      String(grant.expected_sha512).toLowerCase() !== expectedSha512
    ) {
      return jsonResponse({
        success: false,
        errorCode: "GRANT_ARTIFACT_MISMATCH",
        errorMessage: "Requested packagePath or expectedSha512 does not match authorized grant.",
      }, 403);
    }

    // Consume grant atomically before issuing signed download URL.
    const { error: consumeErr } = await admin
      .from("updater_authorization_grants")
      .update({ consumed_at_utc: new Date().toISOString() })
      .eq("grant_id", grantId)
      .is("consumed_at_utc", null);

    if (consumeErr) {
      return jsonResponse({
        success: false,
        errorCode: "GRANT_CONSUME_FAILED",
        errorMessage: "Failed to redeem authorization grant.",
      }, 409);
    }

    const { data: signed, error: signErr } = await admin.storage
      .from(RELEASE_BUCKET_NAME)
      .createSignedUrl(packagePath, SIGNED_URL_TTL_SECONDS);

    if (signErr || !signed?.signedUrl) {
      return jsonResponse({
        success: false,
        errorCode: "STORAGE_SIGN_FAILED",
        errorMessage: "Unable to create short-lived signed download URL.",
      }, 503);
    }

    return jsonResponse({
      success: true,
      downloadUri: signed.signedUrl,
      expiresAtUtc: new Date(Date.now() + SIGNED_URL_TTL_SECONDS * 1000).toISOString(),
      errorCode: null,
      errorMessage: null,
    });
  } catch (err) {
    console.error("updater-signed-url error:", err instanceof Error ? err.message : String(err));
    return jsonResponse({ error: "INTERNAL_ERROR" }, 500);
  }
});
