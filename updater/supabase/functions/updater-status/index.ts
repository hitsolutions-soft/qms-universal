import {
  authenticateInstallation,
  createAdminClient,
  jsonResponse,
} from "../_shared/updaterAuth.ts";

interface StatusReportPayload {
  attemptId?: string;
  installationId?: string;
  productId?: string;
  channel?: string;
  fromVersion?: string;
  targetVersion?: string | null;
  outcome?: string;
  errorCode?: string | null;
  summary?: string | null;
  requiresManualRecovery?: boolean;
  retainedPreviousInstallerPath?: string | null;
  verifiedBackupDirectory?: string | null;
  reportedAtUtc?: string;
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

    const body = (await req.json()) as StatusReportPayload;
    if (body.installationId && body.installationId !== auth.installation.installation_id) {
      return jsonResponse({ error: "INSTALLATION_IDENTITY_MISMATCH" }, 403);
    }

    if (!body.attemptId || !body.outcome || !body.fromVersion) {
      return jsonResponse({ error: "INVALID_STATUS_REPORT" }, 400);
    }

    const { error } = await admin.from("updater_status_reports").insert({
      attempt_id: body.attemptId,
      installation_id: auth.installation.installation_id,
      product_id: body.productId ?? auth.installation.product_id,
      channel: body.channel ?? auth.installation.channel,
      from_version: body.fromVersion,
      target_version: body.targetVersion ?? null,
      outcome: body.outcome,
      error_code: body.errorCode ?? null,
      summary: body.summary ?? null,
      requires_manual_recovery: Boolean(body.requiresManualRecovery),
      retained_previous_installer_path: body.retainedPreviousInstallerPath ?? null,
      verified_backup_directory: body.verifiedBackupDirectory ?? null,
      reported_at_utc: body.reportedAtUtc ?? new Date().toISOString(),
    });

    if (error) {
      return jsonResponse({ error: "STATUS_RECORD_FAILED" }, 503);
    }

    if (body.outcome === "InstalledAndVerified" && body.targetVersion) {
      await admin
        .from("updater_installations")
        .update({
          last_seen_version: body.targetVersion,
          last_seen_at_utc: new Date().toISOString(),
        })
        .eq("installation_id", auth.installation.installation_id);
    }

    return jsonResponse({ accepted: true, attemptId: body.attemptId }, 202);
  } catch (err) {
    console.error("updater-status error:", err instanceof Error ? err.message : String(err));
    return jsonResponse({ error: "INTERNAL_ERROR" }, 500);
  }
});
