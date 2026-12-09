import {
  authenticateInstallation,
  createAdminClient,
  GRANT_TTL_SECONDS,
  isEligibleForRollout,
  jsonResponse,
} from "../_shared/updaterAuth.ts";

interface AuthorizePayload {
  installationId?: string;
  productId?: string;
  currentVersion?: string;
  targetVersion?: string;
  channel?: string;
  updaterVersion?: string;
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

    const body = (await req.json()) as AuthorizePayload;
    if (body.installationId && body.installationId !== auth.installation.installation_id) {
      return jsonResponse(
        {
          isAuthorized: false,
          denialCode: "INSTALLATION_IDENTITY_MISMATCH",
          denialReason: "Request installationId does not match authenticated updater credential.",
        },
        403,
      );
    }

    if (auth.installation.hold_updates) {
      return jsonResponse({
        isAuthorized: false,
        denialCode: "BRANCH_ROLLOUT_HOLD",
        denialReason: auth.installation.hold_reason ?? "Updates are currently held for this installation.",
      });
    }

    const targetVersion = String(body.targetVersion ?? "").trim();
    const channel = String(body.channel ?? auth.installation.channel).trim().toLowerCase();
    const productId = String(body.productId ?? auth.installation.product_id).trim();

    const { data: release, error: relErr } = await admin
      .from("updater_releases")
      .select("release_id, package_path, sha512, rollout_stage, rollout_percentage, release_version")
      .eq("product_id", productId)
      .eq("release_channel", channel)
      .eq("release_version", targetVersion)
      .maybeSingle();

    if (relErr || !release) {
      return jsonResponse({
        isAuthorized: false,
        denialCode: "RELEASE_NOT_FOUND",
        denialReason: "Target release does not exist for this product/channel.",
      });
    }

    if (!isEligibleForRollout(auth.installation, String(release.rollout_stage), Number(release.rollout_percentage))) {
      return jsonResponse({
        isAuthorized: false,
        denialCode: "ROLLOUT_STAGE_NOT_ELIGIBLE",
        denialReason: `Installation cohort '${auth.installation.rollout_cohort}' is not yet eligible for rollout stage '${release.rollout_stage}'.`,
      });
    }

    const expiresAt = new Date(Date.now() + GRANT_TTL_SECONDS * 1000).toISOString();
    const { data: grant, error: grantErr } = await admin
      .from("updater_authorization_grants")
      .insert({
        installation_id: auth.installation.installation_id,
        release_id: release.release_id,
        package_path: release.package_path,
        expected_sha512: release.sha512,
        expires_at_utc: expiresAt,
      })
      .select("grant_id, expires_at_utc")
      .single();

    if (grantErr || !grant) {
      return jsonResponse({ error: "GRANT_CREATION_FAILED" }, 503);
    }

    await admin
      .from("updater_installations")
      .update({
        last_seen_version: body.currentVersion ?? null,
        last_seen_updater_version: body.updaterVersion ?? null,
        last_seen_at_utc: new Date().toISOString(),
      })
      .eq("installation_id", auth.installation.installation_id);

    return jsonResponse({
      isAuthorized: true,
      authorizationGrantId: grant.grant_id,
      expiresAtUtc: grant.expires_at_utc,
      denialCode: null,
      denialReason: null,
    });
  } catch (err) {
    console.error("updater-authorize error:", err instanceof Error ? err.message : String(err));
    return jsonResponse({ error: "INTERNAL_ERROR" }, 500);
  }
});
