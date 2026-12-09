import {
  authenticatePublisher,
  createAdminClient,
  jsonResponse,
  RELEASE_BUCKET_NAME,
} from "../_shared/updaterAuth.ts";

interface PublishReleasePayload {
  manifestRawJson?: string;
  manifestSignatureBase64?: string;
  signingKeyId?: string;
  rolloutStage?: "draft" | "pilot" | "limited" | "stable" | "halted";
  rolloutPercentage?: number;
  approvedBy?: string;
  artifactUploadOnly?: boolean;
}

const ALLOWED_STAGES = new Set(["draft", "pilot", "limited", "stable", "halted"]);

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method !== "POST") {
    return jsonResponse({ error: "METHOD_NOT_ALLOWED" }, 405);
  }

  try {
    const admin = createAdminClient();
    const auth = await authenticatePublisher(req, admin);
    if (!auth.ok) {
      return jsonResponse({ error: auth.code, message: auth.message }, auth.status);
    }

    const body = (await req.json()) as PublishReleasePayload;
    const stage = body.rolloutStage ?? "draft";
    const percentage = Math.max(0, Math.min(100, Number(body.rolloutPercentage ?? (stage === "stable" ? 100 : stage === "limited" ? 25 : 0))));

    if (!ALLOWED_STAGES.has(stage)) {
      return jsonResponse({ error: "INVALID_ROLLOUT_STAGE" }, 400);
    }

    if (stage !== "draft" && !auth.publisher.allowed_stages.includes(stage)) {
      return jsonResponse({
        error: "STAGE_NOT_PERMITTED_FOR_PUBLISHER",
        message: `Publisher '${auth.publisher.publisher_id}' is not permitted to publish to stage '${stage}'.`,
      }, 403);
    }

    if (!body.manifestRawJson || !body.manifestSignatureBase64 || !body.signingKeyId) {
      return jsonResponse({ error: "MISSING_SIGNED_MANIFEST" }, 400);
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(body.manifestRawJson);
    } catch {
      return jsonResponse({ error: "MANIFEST_JSON_INVALID" }, 400);
    }

    const productId = String(parsed.productId ?? "");
    const releaseVersion = String(parsed.releaseVersion ?? "");
    const releaseChannel = String(parsed.releaseChannel ?? "").toLowerCase();
    const minimumUpdaterVersion = String(parsed.minimumUpdaterVersion ?? "");
    const packagePath = String(parsed.packagePath ?? "");
    const sha512 = String(parsed.sha512 ?? "").toLowerCase();
    const packageSizeBytes = Number(parsed.packageSizeBytes ?? 0);
    const classification = String(parsed.classification ?? "optional").toLowerCase();
    const publisherObj = (parsed.authenticodePublisher ?? {}) as Record<string, unknown>;
    const authenticodeSubject = String(publisherObj.subjectName ?? "");
    const authenticodeThumbprint = publisherObj.thumbprintSha256 ? String(publisherObj.thumbprintSha256).toLowerCase() : null;

    if (
      productId !== "com.hitzqms.universal" ||
      !releaseVersion ||
      !["stable", "pilot", "canary"].includes(releaseChannel) ||
      !/^[0-9a-f]{128}$/.test(sha512) ||
      packageSizeBytes <= 0 ||
      !authenticodeSubject ||
      !packagePath ||
      packagePath.includes("..")
    ) {
      return jsonResponse({ error: "MANIFEST_VALIDATION_FAILED" }, 400);
    }

    // Issue a short-lived signed upload URL for the private release bucket when requested,
    // and upsert the signed release catalog record.
    const { data: uploadSlot, error: uploadErr } = await admin.storage
      .from(RELEASE_BUCKET_NAME)
      .createSignedUploadUrl(packagePath, { upsert: false });

    const { data: record, error: upsertErr } = await admin
      .from("updater_releases")
      .upsert(
        {
          product_id: productId,
          release_version: releaseVersion,
          release_channel: releaseChannel,
          minimum_updater_version: minimumUpdaterVersion,
          package_path: packagePath,
          sha512,
          package_size_bytes: packageSizeBytes,
          authenticode_subject: authenticodeSubject,
          authenticode_thumbprint_sha256: authenticodeThumbprint,
          classification,
          manifest_raw_json: body.manifestRawJson,
          manifest_signature_b64: body.manifestSignatureBase64,
          signing_key_id: body.signingKeyId,
          rollout_stage: stage,
          rollout_percentage: percentage,
          approved_by: body.approvedBy ?? auth.publisher.publisher_id,
          approved_at_utc: new Date().toISOString(),
          published_at_utc: new Date().toISOString(),
        },
        { onConflict: "product_id,release_channel,release_version" },
      )
      .select("release_id, release_version, release_channel, rollout_stage, rollout_percentage")
      .single();

    if (upsertErr || !record) {
      return jsonResponse({ error: "RELEASE_CATALOG_UPSERT_FAILED" }, 503);
    }

    return jsonResponse(
      {
        published: true,
        releaseId: record.release_id,
        releaseVersion: record.release_version,
        releaseChannel: record.release_channel,
        rolloutStage: record.rollout_stage,
        rolloutPercentage: record.rollout_percentage,
        signedUploadUrl: uploadErr ? null : uploadSlot?.signedUrl ?? null,
      },
      201,
    );
  } catch (err) {
    console.error("updater-publish-release error:", err instanceof Error ? err.message : String(err));
    return jsonResponse({ error: "INTERNAL_ERROR" }, 500);
  }
});
