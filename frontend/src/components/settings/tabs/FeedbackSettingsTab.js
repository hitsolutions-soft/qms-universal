import React, { useState, useEffect, useCallback } from 'react';
import {
  FileEdit,
  Settings2,
  CheckCircle2,
  AlertCircle,
  MessageSquareHeart,
  QrCode,
  RefreshCw,
  CloudDownload
} from 'lucide-react';
import { feedbackService } from '../../../services/feedbackService';
import { adminService } from '../../../services/adminService';
import { settingsService } from '../../../services/settingsService';
import QuestionnaireBuilder from '../../feedback/QuestionnaireBuilder';
import FeedbackDeploymentsTab from '../../feedback/FeedbackDeploymentsTab';
import '../../feedback/FeedbackManagement.css';

/**
 * FeedbackSettingsTab — Integrated Feedback, Questionnaires, Deployments, QR & Sync
 * inside Administration Settings. Reuses QuestionnaireBuilder & FeedbackDeploymentsTab
 * without duplicating question management or creating a second feedback module.
 * Works 100% offline against local PostgreSQL with optional Head Office Portal sync.
 */
const FeedbackSettingsTab = ({ addToast }) => {
  const [activeSection, setActiveSection] = useState('questionnaires'); // 'questionnaires' | 'deployments' | 'dispenser-defaults'
  const [departments, setDepartments] = useState([]);
  const [services, setServices] = useState([]);
  const [questionnaires, setQuestionnaires] = useState([]);
  const [syncStatus, setSyncStatus] = useState(null);
  const [pullingSync, setPullingSync] = useState(false);

  const [fbSettings, setFbSettings] = useState({
    enabled: true,
    organizationProfile: 'universal',
    defaultLanguage: 'en',
    supportedLanguages: ['en', 'ur'],
    qrMode: 'tracking_plus_feedback',
    publicBaseUrl: '',
    qrFallbackToAnonymous: true,
    defaultDispenserAutoResetSeconds: 6,
    defaultDispenserInactivityTimeoutSeconds: 45
  });
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [settingsMsg, setSettingsMsg] = useState(null);

  const loadCatalogs = useCallback(async () => {
    try {
      const [deptsRes, svcRes, qRes, sysRes, syncRes] = await Promise.all([
        adminService.getDepartments().catch(() => []),
        feedbackService.listServices('all', 'all').catch(() => ({ services: [] })),
        feedbackService.listQuestionnaires().catch(() => ({ questionnaires: [] })),
        settingsService.getSettings().catch(() => null),
        feedbackService.getSyncStatus().catch(() => null)
      ]);
      setDepartments(Array.isArray(deptsRes) ? deptsRes : (deptsRes?.departments || []));
      setServices(svcRes?.services || []);
      setQuestionnaires(qRes?.questionnaires || []);
      if (syncRes?.sync) setSyncStatus(syncRes.sync);
      const loadedFb = sysRes?.feedbackSettings || sysRes?.feedback_settings;
      if (loadedFb && typeof loadedFb === 'object') {
        setFbSettings((prev) => ({ ...prev, ...loadedFb }));
      }
      setSettingsLoaded(true);
    } catch (_) {
      setSettingsLoaded(true);
    }
  }, []);

  useEffect(() => {
    loadCatalogs();
  }, [loadCatalogs]);

  const handleSaveSettings = async (e) => {
    e.preventDefault();
    if (!settingsLoaded) return;
    setSavingSettings(true);
    setSettingsMsg(null);
    try {
      await settingsService.updateSettings({ feedbackSettings: fbSettings });
      const msg = 'Feedback, QR & dispenser settings saved successfully.';
      setSettingsMsg({ type: 'success', text: msg });
      if (addToast) addToast(msg, 'success');
    } catch (err) {
      const msg = err.message || 'Failed to save feedback settings.';
      setSettingsMsg({ type: 'error', text: msg });
      if (addToast) addToast(msg, 'error');
    } finally {
      setSavingSettings(false);
    }
  };

  const handleTriggerFeedbackPull = async () => {
    setPullingSync(true);
    setSettingsMsg(null);
    try {
      const res = await feedbackService.triggerSyncPull();
      if (res?.sync) setSyncStatus(res.sync);
      const r = res?.result || {};
      const msg = r.status === 'success'
        ? `Synced ${r.templatesUpserted || 0} template(s) and ${r.qrSubmissionsUpserted || 0} QR response(s).`
        : (r.error || `Feedback sync status: ${r.status || 'completed'}`);
      setSettingsMsg({ type: r.status === 'success' ? 'success' : 'error', text: msg });
      if (addToast) addToast(msg, r.status === 'success' ? 'success' : 'info');
      await loadCatalogs();
    } catch (err) {
      const msg = err.message || 'Unable to sync feedback with Head Office.';
      setSettingsMsg({ type: 'error', text: msg });
      if (addToast) addToast(msg, 'error');
    } finally {
      setPullingSync(false);
    }
  };

  return (
    <div
      className="settings-tab-content-root fb-mgmt-shell"
      id="tab-panel-feedback"
      role="tabpanel"
      aria-labelledby="tab-btn-feedback"
      style={{ padding: 0 }}
    >
      <div className="fb-mgmt-header">
        <div>
          <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <MessageSquareHeart size={20} color="#0f766e" aria-hidden="true" />
            <span>Feedback, Questionnaires &amp; QR Deployments</span>
          </h2>
          <p>
            Configure bilingual (English &amp; Urdu) questionnaires, printable QR posters, standalone feedback stations, and dispenser defaults. Works 100% offline in local PostgreSQL.
          </p>
        </div>
        <div className="fb-subtabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={activeSection === 'questionnaires'}
            className={activeSection === 'questionnaires' ? 'active' : ''}
            onClick={() => setActiveSection('questionnaires')}
          >
            <FileEdit size={15} /> Questionnaires
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeSection === 'deployments'}
            className={activeSection === 'deployments' ? 'active' : ''}
            onClick={() => setActiveSection('deployments')}
          >
            <QrCode size={15} /> Deployments &amp; QR Posters
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeSection === 'dispenser-defaults'}
            className={activeSection === 'dispenser-defaults' ? 'active' : ''}
            onClick={() => setActiveSection('dispenser-defaults')}
          >
            <Settings2 size={15} /> Dispenser &amp; QR Settings
          </button>
        </div>
      </div>

      {activeSection === 'questionnaires' && (
        <QuestionnaireBuilder
          departments={departments}
          services={services}
          onChanged={loadCatalogs}
        />
      )}

      {activeSection === 'deployments' && (
        <FeedbackDeploymentsTab
          questionnaires={questionnaires}
          departments={departments}
          services={services}
          onOpenSettings={() => setActiveSection('dispenser-defaults')}
        />
      )}

      {activeSection === 'dispenser-defaults' && (
        <div style={{ display: 'grid', gap: 16, maxWidth: 820 }}>
          <form className="fb-card" onSubmit={handleSaveSettings}>
            <h4>Dispenser, Public QR &amp; Tracking Defaults</h4>
            <p className="fb-muted" style={{ marginBottom: 14 }}>
              Feedback is collected through Dedicated Feedback Kiosks, Hybrid Dispensers, Standalone Stations, and optional Public HTTPS QR Posters/Receipts. Local operations never depend on Head Office availability.
            </p>

            {settingsMsg && (
              <div className={`fb-banner fb-banner-${settingsMsg.type}`}>
                {settingsMsg.type === 'error' ? <AlertCircle size={15} /> : <CheckCircle2 size={15} />}
                <span>{settingsMsg.text}</span>
              </div>
            )}

            <div className="fb-grid-2" style={{ marginTop: 12 }}>
              <label className="fb-field">
                <span>Organization Profile</span>
                <select
                  value={fbSettings.organizationProfile || 'universal'}
                  onChange={(e) => setFbSettings({ ...fbSettings, organizationProfile: e.target.value })}
                >
                  <option value="universal">Universal Organization</option>
                  <option value="government">Government / Public Service</option>
                  <option value="banking">Banking / Financial</option>
                  <option value="hospital">Healthcare / Clinic</option>
                </select>
              </label>

              <label className="fb-field">
                <span>Default Feedback Language</span>
                <select
                  value={fbSettings.defaultLanguage || 'en'}
                  onChange={(e) => setFbSettings({ ...fbSettings, defaultLanguage: e.target.value })}
                >
                  <option value="en">English (LTR)</option>
                  <option value="ur">Urdu / اردو (RTL)</option>
                </select>
              </label>

              <label className="fb-field">
                <span>Thank-You Auto-Reset (seconds)</span>
                <input
                  type="number"
                  min={3}
                  max={30}
                  value={fbSettings.defaultDispenserAutoResetSeconds ?? 6}
                  onChange={(e) => setFbSettings({ ...fbSettings, defaultDispenserAutoResetSeconds: Number(e.target.value) })}
                />
              </label>

              <label className="fb-field">
                <span>Inactivity Timeout (seconds)</span>
                <input
                  type="number"
                  min={15}
                  max={180}
                  value={fbSettings.defaultDispenserInactivityTimeoutSeconds ?? 45}
                  onChange={(e) => setFbSettings({ ...fbSettings, defaultDispenserInactivityTimeoutSeconds: Number(e.target.value) })}
                />
              </label>

              <label className="fb-field" style={{ gridColumn: '1 / -1' }}>
                <span>Public HTTPS QR Base URL (Head Office Portal)</span>
                <input
                  type="url"
                  placeholder="https://portal.your-organization.org (leave blank to auto-use connected Head Office Portal URL)"
                  value={fbSettings.publicBaseUrl || ''}
                  onChange={(e) => setFbSettings({ ...fbSettings, publicBaseUrl: e.target.value })}
                />
              </label>

              <label className="fb-field">
                <span>Ticket Receipt QR Destination Mode</span>
                <select
                  value={fbSettings.qrMode || 'tracking_plus_feedback'}
                  onChange={(e) => setFbSettings({ ...fbSettings, qrMode: e.target.value })}
                >
                  <option value="tracking_plus_feedback">Live Queue Tracking + Feedback (/#/track)</option>
                  <option value="dedicated_feedback">Direct Feedback Form Only (/#/feedback)</option>
                </select>
              </label>

              <label className="fb-field" style={{ justifyContent: 'center' }}>
                <span>QR Fallback Policy</span>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6 }}>
                  <input
                    type="checkbox"
                    checked={fbSettings.qrFallbackToAnonymous !== false}
                    onChange={(e) => setFbSettings({ ...fbSettings, qrFallbackToAnonymous: e.target.checked })}
                  />
                  <span style={{ fontWeight: 400, fontSize: 13 }}>Allow anonymous feedback if ticket token expired</span>
                </div>
              </label>
            </div>

            <div style={{ marginTop: 16 }}>
              <button type="submit" className="fb-btn fb-btn-primary" disabled={savingSettings || !settingsLoaded}>
                {savingSettings ? 'Saving...' : 'Save Feedback & QR Settings'}
              </button>
            </div>
          </form>

          <div className="fb-card">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
              <div>
                <h4 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 6 }}>
                  <CloudDownload size={16} color="#0f766e" /> Head Office Feedback Pull Sync
                </h4>
                <p className="fb-muted" style={{ margin: '4px 0 0', fontSize: 12.5 }}>
                  {syncStatus?.configured
                    ? `Templates synced: ${syncStatus.totalTemplatesSynced ?? 0} · Cloud QR responses pulled: ${syncStatus.totalQrSubmissionsPulled ?? 0}${syncStatus.lastPullAt ? ` · Last pull: ${new Date(syncStatus.lastPullAt).toLocaleString()}` : ''}`
                    : 'Not connected to Head Office Portal. Local feedback kiosks operate fully offline.'}
                </p>
                {syncStatus?.lastError && (
                  <p style={{ margin: '4px 0 0', fontSize: 12, color: '#b91c1c' }}>{syncStatus.lastError}</p>
                )}
              </div>
              <button
                type="button"
                className="fb-btn fb-btn-outline"
                disabled={pullingSync || !syncStatus?.configured}
                onClick={handleTriggerFeedbackPull}
              >
                <RefreshCw size={14} className={pullingSync ? 'fb-spin' : ''} />
                <span>{pullingSync ? 'Syncing...' : 'Pull Now'}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default FeedbackSettingsTab;
