import React, { useState, useEffect, useCallback } from 'react';
import {
  BarChart3,
  ListChecks,
  FileEdit,
  Settings2,
  RefreshCw,
  CheckCircle2,
  AlertCircle,
  Globe,
  QrCode
} from 'lucide-react';
import { feedbackService } from '../../services/feedbackService';
import { adminService } from '../../services/adminService';
import { settingsService } from '../../services/settingsService';
import FeedbackDashboard from './FeedbackDashboard';
import FeedbackResponsesTable from './FeedbackResponsesTable';
import QuestionnaireBuilder from './QuestionnaireBuilder';
import FeedbackDeploymentsTab from './FeedbackDeploymentsTab';
import './FeedbackManagement.css';

function getTodayStr() {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi' }).format(new Date());
  } catch (_) {
    return new Date().toISOString().slice(0, 10);
  }
}

function getPastDaysStr(daysAgo) {
  const d = new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000);
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi' }).format(d);
  } catch (_) {
    return d.toISOString().slice(0, 10);
  }
}

const FeedbackManagement = () => {
  const [activeSubTab, setActiveSubTab] = useState('dashboard'); // 'dashboard' | 'responses' | 'questionnaires' | 'settings'
  const [departments, setDepartments] = useState([]);
  const [services, setServices] = useState([]);
  const [questionnaires, setQuestionnaires] = useState([]);
  const [syncStatus, setSyncStatus] = useState(null);
  const [pulling, setPulling] = useState(false);

  const [fbSettings, setFbSettings] = useState({
    enabled: true,
    publicBaseUrl: '',
    qrMode: 'unified_track_feedback',
    organizationProfile: 'universal',
    defaultLanguage: 'en',
    supportedLanguages: ['en', 'ur'],
    qrFallbackToAnonymous: true,
    defaultDispenserAutoResetSeconds: 6,
    defaultDispenserInactivityTimeoutSeconds: 45
  });
  const [savingSettings, setSavingSettings] = useState(false);
  const [settingsMsg, setSettingsMsg] = useState(null);

  const [filters, setFilters] = useState(() => ({
    startDate: getPastDaysStr(29),
    endDate: getTodayStr(),
    departmentId: 'all',
    serviceId: 'all',
    questionnaireId: 'all',
    channel: 'all'
  }));

  const loadCatalogs = useCallback(async () => {
    try {
      const [deptsRes, svcRes, qRes, syncRes, sysRes] = await Promise.all([
        adminService.getDepartments().catch(() => []),
        feedbackService.listServices('all', 'all').catch(() => ({ services: [] })),
        feedbackService.listQuestionnaires({ includeInactive: 'true' }).catch(() => ({ questionnaires: [] })),
        feedbackService.getSyncStatus().catch(() => ({ status: null })),
        settingsService.getSettings().catch(() => null)
      ]);
      setDepartments(Array.isArray(deptsRes) ? deptsRes : (deptsRes?.departments || []));
      setServices(svcRes?.services || []);
      setQuestionnaires(qRes?.questionnaires || []);
      setSyncStatus(syncRes?.status || null);
      const loadedFb = sysRes?.feedbackSettings || sysRes?.feedback_settings;
      if (loadedFb && typeof loadedFb === 'object') {
        setFbSettings((prev) => ({ ...prev, ...loadedFb }));
      }
    } catch (_) {}
  }, []);

  useEffect(() => {
    loadCatalogs();
  }, [loadCatalogs]);

  const handleSaveSettings = async (e) => {
    e.preventDefault();
    setSavingSettings(true);
    setSettingsMsg(null);
    try {
      await settingsService.updateSettings({ feedbackSettings: fbSettings });
      setSettingsMsg({ type: 'success', text: 'Feedback & Public QR settings saved successfully.' });
    } catch (err) {
      setSettingsMsg({ type: 'error', text: err.message || 'Failed to save feedback settings.' });
    } finally {
      setSavingSettings(false);
    }
  };

  const handleManualPull = async () => {
    setPulling(true);
    setSettingsMsg(null);
    try {
      const res = await feedbackService.triggerPullSync();
      await loadCatalogs();
      setSettingsMsg({
        type: res.result?.status === 'success' ? 'success' : 'error',
        text: res.result?.status === 'success'
          ? `Synced ${res.result.templatesUpserted} global template(s) and ${res.result.qrSubmissionsPulled} cloud QR submission(s).`
          : (res.result?.error || `Sync status: ${res.result?.status}`)
      });
    } catch (err) {
      setSettingsMsg({ type: 'error', text: err.message });
    } finally {
      setPulling(false);
    }
  };

  return (
    <div className="fb-mgmt-shell">
      <div className="fb-mgmt-header">
        <div>
          <h2>Feedback Management</h2>
          <p>Universal questionnaires, touchscreen dispenser, secure QR feedback, and satisfaction analytics</p>
        </div>
        <div className="fb-subtabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={activeSubTab === 'dashboard'}
            className={activeSubTab === 'dashboard' ? 'active' : ''}
            onClick={() => setActiveSubTab('dashboard')}
          >
            <BarChart3 size={15} /> Dashboard &amp; Trends
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeSubTab === 'responses'}
            className={activeSubTab === 'responses' ? 'active' : ''}
            onClick={() => setActiveSubTab('responses')}
          >
            <ListChecks size={15} /> Responses &amp; Complaints
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeSubTab === 'questionnaires'}
            className={activeSubTab === 'questionnaires' ? 'active' : ''}
            onClick={() => setActiveSubTab('questionnaires')}
          >
            <FileEdit size={15} /> Questionnaires
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeSubTab === 'deployments'}
            className={activeSubTab === 'deployments' ? 'active' : ''}
            onClick={() => setActiveSubTab('deployments')}
          >
            <QrCode size={15} /> Deployments &amp; QR Posters
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeSubTab === 'settings'}
            className={activeSubTab === 'settings' ? 'active' : ''}
            onClick={() => setActiveSubTab('settings')}
          >
            <Settings2 size={15} /> QR &amp; Head Office Sync
          </button>
        </div>
      </div>

      {activeSubTab === 'dashboard' && (
        <FeedbackDashboard
          filters={filters}
          onFiltersChange={setFilters}
          departments={departments}
          services={services}
          questionnaires={questionnaires}
        />
      )}

      {activeSubTab === 'responses' && (
        <FeedbackResponsesTable filters={filters} />
      )}

      {activeSubTab === 'questionnaires' && (
        <QuestionnaireBuilder
          departments={departments}
          services={services}
          onChanged={loadCatalogs}
          onOpenDeployments={() => setActiveSubTab('deployments')}
        />
      )}

      {activeSubTab === 'deployments' && (
        <FeedbackDeploymentsTab
          questionnaires={questionnaires}
          departments={departments}
          services={services}
          onOpenSettings={() => setActiveSubTab('settings')}
        />
      )}

      {activeSubTab === 'settings' && (
        <div className="fb-settings-grid">
          <form className="fb-card" onSubmit={handleSaveSettings}>
            <h4><Globe size={16} style={{ verticalAlign: 'middle' }} /> Public Smartphone QR &amp; Organization Configuration</h4>
            <p className="fb-muted" style={{ marginBottom: 14 }}>
              Ticket QR codes scanned from external mobile networks require an internet-accessible HTTPS Head Office Portal URL (localhost and private LAN IPs are automatically rejected).
            </p>

            {settingsMsg && (
              <div className={`fb-banner fb-banner-${settingsMsg.type}`}>
                {settingsMsg.type === 'error' ? <AlertCircle size={15} /> : <CheckCircle2 size={15} />}
                <span>{settingsMsg.text}</span>
              </div>
            )}

            <label className="fb-field">
              <span>Public HTTPS Portal Base URL (for Ticket QR Codes)</span>
              <input
                type="url"
                placeholder="https://portal.yourorganization.org"
                value={fbSettings.publicBaseUrl || ''}
                onChange={(e) => setFbSettings({ ...fbSettings, publicBaseUrl: e.target.value })}
              />
            </label>

            <div className="fb-grid-2" style={{ marginTop: 12 }}>
              <label className="fb-field">
                <span>Ticket QR Landing Mode</span>
                <select
                  value={fbSettings.qrMode || 'unified_track_feedback'}
                  onChange={(e) => setFbSettings({ ...fbSettings, qrMode: e.target.value })}
                >
                  <option value="unified_track_feedback">Unified Live Queue + Feedback (/#/track?t=...)</option>
                  <option value="dedicated_feedback">Dedicated Feedback Page (/#/feedback?t=...)</option>
                </select>
              </label>
              <label className="fb-field">
                <span>Organization Profile</span>
                <select
                  value={fbSettings.organizationProfile || 'universal'}
                  onChange={(e) => setFbSettings({ ...fbSettings, organizationProfile: e.target.value })}
                >
                  <option value="universal">Universal Organization</option>
                  <option value="hospital">Hospital / Clinic</option>
                  <option value="government">Government / Public Service</option>
                  <option value="banking">Banking / Financial</option>
                </select>
              </label>
              <label className="fb-field">
                <span>Default Dispenser Auto-Reset (seconds)</span>
                <input
                  type="number"
                  min={3}
                  max={30}
                  value={fbSettings.defaultDispenserAutoResetSeconds ?? 6}
                  onChange={(e) => setFbSettings({ ...fbSettings, defaultDispenserAutoResetSeconds: Number(e.target.value) })}
                />
              </label>
              <label className="fb-field">
                <span>Default Language</span>
                <select
                  value={fbSettings.defaultLanguage || 'en'}
                  onChange={(e) => setFbSettings({ ...fbSettings, defaultLanguage: e.target.value })}
                >
                  <option value="en">English (LTR)</option>
                  <option value="ur">Urdu / اردو (RTL)</option>
                </select>
              </label>
            </div>

            <div className="fb-inline-checks" style={{ marginTop: 12 }}>
              <label>
                <input
                  type="checkbox"
                  checked={fbSettings.qrFallbackToAnonymous !== false}
                  onChange={(e) => setFbSettings({ ...fbSettings, qrFallbackToAnonymous: e.target.checked })}
                />
                Allow anonymous fallback if ticket QR is scanned while branch is offline
              </label>
            </div>

            <div style={{ marginTop: 16 }}>
              <button type="submit" className="fb-btn fb-btn-primary" disabled={savingSettings}>
                {savingSettings ? 'Saving...' : 'Save Feedback Settings'}
              </button>
            </div>
          </form>

          <div className="fb-card">
            <h4>Head Office Feedback Sync (DPAPI Cloud Pull)</h4>
            <p className="fb-muted" style={{ marginBottom: 14 }}>
              Pulls global Head Office questionnaire templates and cloud-originated mobile QR submissions into local PostgreSQL via DPAPI-authenticated HTTPS.
            </p>
            <div className="fb-sync-stats">
              <div><span>DPAPI Enrollment:</span> <strong>{syncStatus?.configured ? 'Configured' : 'Not Configured'}</strong></div>
              <div><span>Last Global Template Sync:</span> <strong>{syncStatus?.lastTemplatesSyncAt ? new Date(syncStatus.lastTemplatesSyncAt).toLocaleString() : 'Never'}</strong></div>
              <div><span>Last Cloud QR Pull:</span> <strong>{syncStatus?.lastQrFeedbackSyncAt ? new Date(syncStatus.lastQrFeedbackSyncAt).toLocaleString() : 'Never'}</strong></div>
              <div><span>Templates Synced:</span> <strong>{syncStatus?.totalTemplatesSynced ?? 0}</strong></div>
              <div><span>Cloud QR Submissions Pulled:</span> <strong>{syncStatus?.totalQrSubmissionsPulled ?? 0}</strong></div>
              {syncStatus?.lastError && <div className="fb-banner fb-banner-error">{syncStatus.lastError}</div>}
            </div>
            <button type="button" className="fb-btn fb-btn-outline" onClick={handleManualPull} disabled={pulling} style={{ marginTop: 14 }}>
              <RefreshCw size={14} /> {pulling ? 'Syncing...' : 'Pull Templates & QR Feedback Now'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
};

export default FeedbackManagement;
