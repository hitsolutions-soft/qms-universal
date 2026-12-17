import {
  authenticateInstallation,
  createAdminClient,
  isEligibleForRollout,
  jsonResponse,
} from "../_shared/updaterAuth.ts";

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method !== "GET") {
    return jsonResponse({ error: "METHOD_NOT_ALLOWED" }, 405);
  }

  try {
    const admin = createAdminClient();
    const auth = await authenticateInstallation(req, admin);
    if (!auth.ok) {
      return jsonResponse({ error: auth.code, message: auth.message }, auth.status);
    }

    const url = new URL(req.url);
    const productId = (url.searchParams.get("productId") ?? auth.installation.product_id).trim();
    const channel = (url.searchParams.get("channel") ?? auth.installation.channel).trim().toLowerCase();

    if (productId !== auth.installation.product_id || channel !== auth.installation.channel.toLowerCase()) {
      return jsonResponse(
        { error: "CHANNEL_OR_PRODUCT_MISMATCH", message: "Requested productId/channel does not match installation assignment." },
        403,
      );
    }

    const { data: releases, error } = await admin
      .from("updater_releases")
      .select("release_id, manifest_raw_json, manifest_signature_b64, signing_key_id, rollout_stage, rollout_percentage, published_at_utc")
      .eq("product_id", productId)
      .eq("release_channel", channel)
      .in("rollout_stage", ["pilot", "limited", "stable"])
      .order("published_at_utc", { ascending: false })
      .limit(10);

    if (error) {
      return jsonResponse({ error: "MANIFEST_LOOKUP_FAILED" }, 503);
    }

    const eligible = (releases ?? []).find((r) =>
      isEligibleForRollout(auth.installation, String(r.rollout_stage), Number(r.rollout_percentage)),
    );

    if (!eligible) {
      return jsonResponse({ error: "NO_ELIGIBLE_RELEASE", message: "No rollout-eligible release found for this installation." }, 404);
    }

    // Return the EXACT raw signed UTF-8 manifest bytes alongside detached Ed25519 signature headers.
    return new Response(eligible.manifest_raw_json, {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-HitzQMS-Manifest-Signature": String(eligible.manifest_signature_b64),
        "X-HitzQMS-Manifest-Key-Id": String(eligible.signing_key_id),
      },
    });
  } catch (err) {
    console.error("updater-manifest error:", err instanceof Error ? err.message : String(err));
    return jsonResponse({ error: "INTERNAL_ERROR" }, 500);
  }
});
