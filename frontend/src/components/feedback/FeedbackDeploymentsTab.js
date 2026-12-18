import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  QrCode,
  Tablet,
  MonitorSmartphone,
  Printer,
  Download,
  Copy,
  Check,
  ExternalLink,
  AlertCircle,
  Sparkles,
  CheckCircle2,
  RefreshCw,
  Settings2,
  ShieldCheck,
  Building2
} from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { feedbackService } from '../../services/feedbackService';
import { pickLocale } from './FeedbackFormRenderer';

const FeedbackDeploymentsTab = ({
  questionnaires = [],
  departments = [],
  services = [],
  onOpenSettings
}) => {
  const publishedQuestionnaires = useMemo(
    () => (questionnaires || []).filter((q) => q.isActive !== false && q.publishedVersionNumber),
    [questionnaires]
  );

  // Deployment A: Touchscreen Feedback Kiosks
  const [devices, setDevices] = useState([]);
  const [serverOrigin, setServerOrigin] = useState(() => window.location.origin);
  const [loadingDevices, setLoadingDevices] = useState(true);

  // Deployment B: Printable QR Feedback Poster
  const [posterQId, setPosterQId] = useState('');
  const [posterDeptId, setPosterDeptId] = useState('');
  const [posterServiceId, setPosterServiceId] = useState('');
  const [posterData, setPosterData] = useState(null);
  const [posterLoading, setPosterLoading] = useState(false);
  const [posterError, setPosterError] = useState(null);
  const [downloadingPdf, setDownloadingPdf] = useState(false);

  // Deployment C: Existing Screen / Tablet URL
  const [stationQId, setStationQId] = useState('');
  const [stationDeptId, setStationDeptId] = useState('');
  const [stationLang, setStationLang] = useState('en');

  const [copiedKey, setCopiedKey] = useState(null);

  const loadDevices = useCallback(async () => {
    setLoadingDevices(true);
    try {
      const res = await feedbackService.listFeedbackDevices();
      setDevices(res.devices || []);
      if (res.serverOrigin) setServerOrigin(res.serverOrigin);
    } catch (_) {
      setDevices([]);
    } finally {
      setLoadingDevices(false);
    }
  }, []);

  useEffect(() => {
    loadDevices();
  }, [loadDevices]);

  // Default questionnaire selection when published forms arrive
  useEffect(() => {
    if (publishedQuestionnaires.length > 0) {
      const defaultQ = publishedQuestionnaires.find((q) => q.isDefault) || publishedQuestionnaires[0];
      if (!posterQId) setPosterQId(defaultQ.id);
      if (!stationQId) setStationQId(defaultQ.id);
    }
  }, [publishedQuestionnaires, posterQId, stationQId]);

  const loadPoster = useCallback(async (qId, deptId, svcId) => {
    if (!qId) {
      setPosterData(null);
      return;
    }
    setPosterLoading(true);
    setPosterError(null);
    try {
      const res = await feedbackService.getQrPoster(qId, {
        ...(deptId ? { departmentId: deptId } : {}),
        ...(svcId ? { serviceId: svcId } : {})
      });
      setPosterData(res.poster || null);
    } catch (err) {
      setPosterData(null);
      setPosterError(err.message || 'Unable to generate QR feedback poster.');
    } finally {
      setPosterLoading(false);
    }
  }, []);

  useEffect(() => {
    if (posterQId) {
      loadPoster(posterQId, posterDeptId, posterServiceId);
    }
  }, [posterQId, posterDeptId, posterServiceId, loadPoster]);

  const handleCopy = async (text, key) => {
    try {
      await navigator.clipboard.writeText(text);
    } catch (_) {
      const el = document.createElement('textarea');
      el.value = text;
      document.body.appendChild(el);
      el.select();
      document.execCommand('copy');
      el.remove();
    }
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 2000);
  };

  const handleDownloadPdf = async () => {
    if (!posterQId) return;
    setDownloadingPdf(true);
    setPosterError(null);
    try {
      await feedbackService.downloadQrPosterPdf(posterQId, {
        ...(posterDeptId ? { departmentId: posterDeptId } : {}),
        ...(posterServiceId ? { serviceId: posterServiceId } : {})
      });
    } catch (err) {
      setPosterError(err.message || 'Failed to download poster PDF.');
    } finally {
      setDownloadingPdf(false);
    }
  };

  const handleBrowserPrintPoster = () => {
    if (!posterData) return;
    const titleEn = pickLocale(posterData.title, 'en') || 'Customer Feedback';
    const titleUr = posterData.title?.ur || '';
    const welcomeEn =
      pickLocale(posterData.welcomeText, 'en') ||
      pickLocale(posterData.description, 'en') ||
      'Scan this QR code with your smartphone camera to share your feedback.';
    const welcomeUr = posterData.welcomeText?.ur || posterData.description?.ur || '';
    const scopeLine = [posterData.departmentName, posterData.serviceName].filter(Boolean).join(' • ');

    const escapeHtml = (str) => String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

    const printWin = window.open('', '_blank', 'width=860,height=1040');
    if (!printWin) {
      window.print();
      return;
    }

    printWin.document.write(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Feedback QR Poster - ${escapeHtml(titleEn)}</title>
  <style>
    @page { size: A4 portrait; margin: 14mm; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: "Segoe UI", system-ui, -apple-system, sans-serif;
      color: #0f172a;
      background: #ffffff;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    .poster {
      max-width: 720px;
      margin: 0 auto;
      border: 2px solid #ccfbf1;
      border-radius: 24px;
      overflow: hidden;
      text-align: center;
    }
    .accent {
      height: 16px;
      background: linear-gradient(90deg, #0f766e, #14b8a6);
    }
    .body {
      padding: 36px 40px 32px;
    }
    .logo {
      max-height: 70px;
      margin-bottom: 12px;
    }
    .org {
      font-size: 26px;
      font-weight: 800;
      margin: 0;
    }
    .tagline {
      color: #475569;
      margin: 4px 0 18px;
      font-size: 14px;
    }
    .badge {
      display: inline-block;
      background: #f0fdfa;
      border: 1px solid #5eead4;
      color: #0f766e;
      font-weight: 700;
      font-size: 12px;
      letter-spacing: 0.08em;
      padding: 6px 18px;
      border-radius: 999px;
      margin-bottom: 16px;
    }
    .title {
      font-size: 30px;
      font-weight: 800;
      margin: 0 0 8px;
    }
    .title-ur {
      font-size: 24px;
      font-family: "Noto Nastaliq Urdu", "Segoe UI", Tahoma, sans-serif;
      direction: rtl;
      margin: 0 0 12px;
      color: #0f766e;
    }
    .sub {
      font-size: 15px;
      color: #334155;
      max-width: 540px;
      margin: 0 auto 10px;
      line-height: 1.5;
    }
    .sub-ur {
      font-size: 16px;
      font-family: "Noto Nastaliq Urdu", "Segoe UI", Tahoma, sans-serif;
      direction: rtl;
      color: #475569;
      margin: 0 auto 16px;
    }
    .scope {
      display: inline-block;
      background: #f1f5f9;
      color: #334155;
      font-weight: 700;
      padding: 6px 16px;
      border-radius: 999px;
      font-size: 13px;
      margin-bottom: 18px;
    }
    .qr-frame {
      display: inline-flex;
      padding: 20px;
      border: 3px solid #0f766e;
      border-radius: 22px;
      background: #ffffff;
      margin: 10px 0 24px;
    }
    .qr-frame svg {
      width: 260px;
      height: 260px;
      display: block;
    }
    .steps {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 12px;
      text-align: left;
      margin-top: 8px;
    }
    .step {
      background: #f8fafc;
      border: 1px solid #e2e8f0;
      border-radius: 12px;
      padding: 12px 14px;
    }
    .step strong {
      display: block;
      color: #0f766e;
      margin-bottom: 4px;
      font-size: 13px;
    }
    .step span {
      font-size: 12px;
      color: #475569;
    }
    .footer {
      border-top: 1px solid #e2e8f0;
      padding: 14px 24px;
      background: #f8fafc;
      font-size: 11px;
      color: #64748b;
      word-break: break-all;
    }
  </style>
</head>
<body>
  <div class="poster">
    <div class="accent"></div>
    <div class="body">
      ${posterData.organizationLogo ? `<img src="${escapeHtml(posterData.organizationLogo)}" class="logo" alt="" />` : ''}
      <h1 class="org">${escapeHtml(posterData.organizationName)}</h1>
      ${posterData.organizationTagline ? `<p class="tagline">${escapeHtml(posterData.organizationTagline)}</p>` : '<div style="height:14px"></div>'}
      <div class="badge">SHARE YOUR EXPERIENCE</div>
      <h2 class="title">${escapeHtml(titleEn)}</h2>
      ${titleUr ? `<div class="title-ur">${escapeHtml(titleUr)}</div>` : ''}
      <p class="sub">${escapeHtml(welcomeEn)}</p>
      ${welcomeUr ? `<p class="sub-ur">${escapeHtml(welcomeUr)}</p>` : ''}
      ${scopeLine ? `<div class="scope">${escapeHtml(scopeLine)}</div>` : ''}
      <div><div class="qr-frame">${posterData.qrSvg}</div></div>
      <div class="steps">
        <div class="step"><strong>1. Open Camera</strong><span>Point your smartphone camera at the QR code.</span></div>
        <div class="step"><strong>2. Tap Link</strong><span>Open the secure feedback survey in your browser.</span></div>
        <div class="step"><strong>3. Submit</strong><span>Rate your experience in English or اردو.</span></div>
      </div>
    </div>
    <div class="footer">
      <div>${escapeHtml(posterData.url)}</div>
      <div style="margin-top:4px;">Form: ${escapeHtml(posterData.questionnaireCode)} (v${posterData.versionNumber}) · Anonymous &amp; Secure</div>
    </div>
  </div>
  <script>window.onload = function () { setTimeout(function () { window.print(); }, 250); };</script>
</body>
</html>`);
    printWin.document.close();
  };

  // Build Existing Screen / Tablet Feedback-Only URL
  const stationUrl = useMemo(() => {
    const base = serverOrigin.replace(/\/+$/, '');
    const qs = new URLSearchParams();
    if (stationDeptId) qs.set('departmentId', stationDeptId);
    if (stationLang && stationLang !== 'en') qs.set('lang', stationLang);
    const queryStr = qs.toString();
    const path = stationQId ? `/#/feedback-station/${stationQId}` : '/#/feedback-station';
    return `${base}${path}${queryStr ? `?${queryStr}` : ''}`;
  }, [serverOrigin, stationQId, stationDeptId, stationLang]);

  const filteredPosterServices = useMemo(() => {
    if (!posterDeptId) return services;
    return services.filter((s) => s.departmentId === posterDeptId);
  }, [services, posterDeptId]);

  return (
    <div className="fb-deploy-shell">
      <div className="fb-deploy-intro">
        <div>
          <h3>Three Independent Feedback Deployment Channels</h3>
          <p className="fb-muted" style={{ margin: '4px 0 0' }}>
            Deploy customer-experience surveys via dedicated touchscreen kiosks, standalone printable QR posters, or any existing tablet/screen — all feeding one unified local-first database and Head Office sync pipeline.
          </p>
        </div>
        <span className="fb-deploy-pill">
          <ShieldCheck size={14} /> Zero Ticket / Printer Dependency
        </span>
      </div>

      {/* DEPLOYMENT B: PRINTABLE QR FEEDBACK POSTER */}
      <section className="fb-card fb-deploy-section">
        <div className="fb-deploy-head">
          <div className="fb-deploy-title">
            <div className="fb-deploy-icon teal"><QrCode size={20} /></div>
            <div>
              <h4>Printable QR Feedback Poster (Standalone)</h4>
              <p className="fb-muted" style={{ margin: 0 }}>
                Print A4 posters for reception desks, waiting rooms, and exits. Uses a validated public HTTPS endpoint — never creates tickets or thermal receipts.
              </p>
            </div>
          </div>
          <div className="fb-deploy-actions">
            <button
              type="button"
              className="fb-btn fb-btn-outline"
              onClick={handleBrowserPrintPoster}
              disabled={!posterData || posterLoading}
            >
              <Printer size={15} /> Print Poster
            </button>
            <button
              type="button"
              className="fb-btn fb-btn-primary"
              onClick={handleDownloadPdf}
              disabled={!posterData || downloadingPdf}
            >
              <Download size={15} /> {downloadingPdf ? 'Generating PDF...' : 'Download Print-Ready PDF'}
            </button>
          </div>
        </div>

        {publishedQuestionnaires.length === 0 ? (
          <div className="fb-empty-inline">
            Publish at least one questionnaire first to generate a printable QR poster.
          </div>
        ) : (
          <>
            <div className="fb-deploy-controls">
              <label className="fb-field">
                <span>Questionnaire (Published)</span>
                <select value={posterQId} onChange={(e) => setPosterQId(e.target.value)}>
                  {publishedQuestionnaires.map((q) => (
                    <option key={q.id} value={q.id}>
                      {pickLocale(q.title, 'en') || q.code} (v{q.publishedVersionNumber})
                    </option>
                  ))}
                </select>
              </label>

              <label className="fb-field">
                <span>Department Scope (Optional)</span>
                <select
                  value={posterDeptId}
                  onChange={(e) => {
                    setPosterDeptId(e.target.value);
                    setPosterServiceId('');
                  }}
                >
                  <option value="">All Departments (General)</option>
                  {departments.map((d) => (
                    <option key={d.id || d._id} value={d.id || d._id}>{d.name}</option>
                  ))}
                </select>
              </label>

              <label className="fb-field">
                <span>Service Scope (Optional)</span>
                <select value={posterServiceId} onChange={(e) => setPosterServiceId(e.target.value)}>
                  <option value="">All Services</option>
                  {filteredPosterServices.map((s) => (
                    <option key={s.id} value={s.id}>{s.name}</option>
                  ))}
                </select>
              </label>
            </div>

            {posterError && (
              <div className="fb-banner fb-banner-error" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <AlertCircle size={16} />
                  <span>{posterError}</span>
                </div>
                {onOpenSettings && (
                  <button type="button" className="fb-btn fb-btn-outline fb-btn-sm" onClick={onOpenSettings}>
                    <Settings2 size={14} /> Configure Public HTTPS URL
                  </button>
                )}
              </div>
            )}

            {posterLoading && <div className="fb-muted" style={{ padding: '16px 0' }}>Building QR poster preview...</div>}

            {posterData && !posterLoading && (
              <div className="fb-poster-split">
                <div className="fb-poster-preview-sheet" aria-label="Printable QR Feedback Poster Preview">
                  <div className="fb-poster-accent" />
                  <div className="fb-poster-sheet-body">
                    {posterData.organizationLogo && (
                      <img src={posterData.organizationLogo} alt="" className="fb-poster-logo" />
                    )}
                    <div className="fb-poster-org">{posterData.organizationName}</div>
                    {posterData.organizationTagline && (
                      <div className="fb-poster-tagline">{posterData.organizationTagline}</div>
                    )}
                    <div className="fb-poster-badge">SHARE YOUR EXPERIENCE</div>
                    <h3 className="fb-poster-title">{pickLocale(posterData.title, 'en')}</h3>
                    {posterData.title?.ur && (
                      <div className="fb-poster-title-ur" dir="rtl">{posterData.title.ur}</div>
                    )}
                    <p className="fb-poster-sub">
                      {pickLocale(posterData.welcomeText, 'en') || pickLocale(posterData.description, 'en') || 'Scan with your smartphone camera to share your feedback.'}
                    </p>
                    {(posterData.departmentName || posterData.serviceName) && (
                      <div className="fb-poster-scope">
                        <Building2 size={12} /> {[posterData.departmentName, posterData.serviceName].filter(Boolean).join(' • ')}
                      </div>
                    )}
                    <div
                      className="fb-poster-qr-frame"
                      dangerouslySetInnerHTML={{ __html: posterData.qrSvg }}
                    />
                    <div className="fb-poster-steps">
                      <div><strong>1. Camera</strong><span>Scan QR code</span></div>
                      <div><strong>2. Open</strong><span>Tap secure link</span></div>
                      <div><strong>3. Rate</strong><span>English or اردو</span></div>
                    </div>
                  </div>
                  <div className="fb-poster-sheet-footer">
                    <span>{posterData.url}</span>
                  </div>
                </div>

                <div className="fb-poster-meta-col">
                  <div className="fb-info-box">
                    <h5>Poster Details</h5>
                    <div className="fb-kv-list">
                      <div><span>Questionnaire</span><strong>{posterData.questionnaireCode} (v{posterData.versionNumber})</strong></div>
                      <div><span>Languages</span><strong>{(posterData.supportedLanguages || ['en', 'ur']).map((l) => l.toUpperCase()).join(' / ')}</strong></div>
                      <div><span>Ticket Creation</span><strong style={{ color: '#0f766e' }}>Disabled (Feedback Only)</strong></div>
                      <div><span>Endpoint Validation</span><strong style={{ color: '#0f766e' }}>Public HTTPS Verified</strong></div>
                    </div>
                  </div>

                  <div className="fb-url-copy-box">
                    <label>Public Smartphone Feedback URL</label>
                    <div className="fb-url-copy-row">
                      <input type="text" readOnly value={posterData.url} />
                      <button
                        type="button"
                        className="fb-btn fb-btn-outline fb-btn-sm"
                        onClick={() => handleCopy(posterData.url, 'poster-url')}
                      >
                        {copiedKey === 'poster-url' ? <><Check size={14} /> Copied</> : <><Copy size={14} /> Copy</>}
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </>
        )}
      </section>

      <div className="fb-deploy-two-col">
        {/* DEPLOYMENT C: EXISTING SCREEN / TABLET */}
        <section className="fb-card fb-deploy-section">
          <div className="fb-deploy-title" style={{ marginBottom: 14 }}>
            <div className="fb-deploy-icon indigo"><Tablet size={20} /></div>
            <div>
              <h4>Existing Screen / Tablet Station</h4>
              <p className="fb-muted" style={{ margin: 0 }}>
                Open a clean, feedback-only survey URL on any compatible iPad, Android tablet, or reception monitor — no ticket dispenser setup required.
              </p>
            </div>
          </div>

          <div className="fb-grid-2" style={{ marginBottom: 12 }}>
            <label className="fb-field">
              <span>Assigned Form</span>
              <select value={stationQId} onChange={(e) => setStationQId(e.target.value)}>
                <option value="">Auto-resolve (Branch Default)</option>
                {publishedQuestionnaires.map((q) => (
                  <option key={q.id} value={q.id}>
                    {pickLocale(q.title, 'en') || q.code} (v{q.publishedVersionNumber})
                  </option>
                ))}
              </select>
            </label>
            <label className="fb-field">
              <span>Department (Optional)</span>
              <select value={stationDeptId} onChange={(e) => setStationDeptId(e.target.value)}>
                <option value="">Visitor chooses department</option>
                {departments.map((d) => (
                  <option key={d.id || d._id} value={d.id || d._id}>{d.name}</option>
                ))}
              </select>
            </label>
          </div>

          <label className="fb-field" style={{ marginBottom: 14 }}>
            <span>Default Start Language</span>
            <select value={stationLang} onChange={(e) => setStationLang(e.target.value)}>
              <option value="en">English (LTR)</option>
              <option value="ur">Urdu / اردو (RTL)</option>
            </select>
          </label>

          <div className="fb-station-launch-card">
            <div className="fb-station-qr">
              <QRCodeSVG value={stationUrl} size={116} level="M" includeMargin />
              <span>Scan on LAN tablet</span>
            </div>
            <div className="fb-station-url-col">
              <label>Dedicated Tablet / Screen URL (LAN)</label>
              <code className="fb-station-url-code">{stationUrl}</code>
              <div className="fb-station-btns">
                <button
                  type="button"
                  className="fb-btn fb-btn-primary fb-btn-sm"
                  onClick={() => window.open(stationUrl, '_blank', 'noopener,noreferrer')}
                >
                  <ExternalLink size={14} /> Open on This Screen
                </button>
                <button
                  type="button"
                  className="fb-btn fb-btn-outline fb-btn-sm"
                  onClick={() => handleCopy(stationUrl, 'station-url')}
                >
                  {copiedKey === 'station-url' ? <><Check size={14} /> Copied</> : <><Copy size={14} /> Copy URL</>}
                </button>
              </div>
            </div>
          </div>
        </section>

        {/* DEPLOYMENT A: DEDICATED TOUCHSCREEN FEEDBACK KIOSKS */}
        <section className="fb-card fb-deploy-section">
          <div className="fb-deploy-head" style={{ marginBottom: 14 }}>
            <div className="fb-deploy-title">
              <div className="fb-deploy-icon emerald"><MonitorSmartphone size={20} /></div>
              <div>
                <h4>Touchscreen Feedback Kiosks</h4>
                <p className="fb-muted" style={{ margin: 0 }}>
                  Managed kiosks registered in <strong>Feedback Mode</strong> (authenticated, auto-resetting, zero ticket or printer controls).
                </p>
              </div>
            </div>
            <button type="button" className="fb-btn fb-btn-outline fb-btn-sm" onClick={loadDevices} disabled={loadingDevices}>
              <RefreshCw size={14} /> Refresh
            </button>
          </div>

          {loadingDevices ? (
            <div className="fb-muted">Loading feedback kiosks...</div>
          ) : devices.length === 0 ? (
            <div className="fb-empty-inline">
              <Sparkles size={20} style={{ color: '#0f766e', marginBottom: 6 }} />
              <div><strong>No dedicated feedback kiosks registered yet.</strong></div>
              <p className="fb-muted" style={{ margin: '6px 0 0' }}>
                Go to <strong>Dispensers → Register New</strong> and select <strong>Dedicated Feedback Kiosk</strong> mode to provision an authenticated touchscreen kiosk without printer or ticket settings.
              </p>
            </div>
          ) : (
            <div className="fb-device-list">
              {devices.map((dev) => {
                const assignedQ = publishedQuestionnaires.find((q) => q.id === dev.assignedQuestionnaireId);
                return (
                  <div key={dev.id} className="fb-device-row">
                    <div>
                      <div className="fb-device-name">
                        <strong>{dev.name}</strong>
                        <span className={`fb-badge ${dev.deviceMode === 'feedback' ? 'fb-badge-teal' : (dev.deviceMode === 'hybrid' ? 'fb-badge-global' : 'fb-badge-ver')}`}>
                          {dev.deviceMode === 'feedback' ? 'Feedback Only' : (dev.deviceMode === 'hybrid' ? 'Hybrid' : 'Ticket + Feedback')}
                        </span>
                        {dev.enabled ? (
                          <span className="fb-badge fb-badge-ver"><CheckCircle2 size={10} /> Active</span>
                        ) : (
                          <span className="fb-badge fb-badge-draft">Disabled</span>
                        )}
                      </div>
                      <div className="fb-muted" style={{ fontSize: '0.8rem', marginTop: 2 }}>
                        {dev.dispenserId}{dev.location ? ` · ${dev.location}` : ''} · Form:{' '}
                        <strong>{assignedQ ? (pickLocale(assignedQ.title, 'en') || assignedQ.code) : 'Auto-resolve'}</strong>
                      </div>
                    </div>
                    <div className="fb-device-row-actions">
                      <button
                        type="button"
                        className="fb-btn fb-btn-outline fb-btn-xs"
                        onClick={() => handleCopy(dev.loginUrl || dev.feedbackKioskUrl, `dev-${dev.id}`)}
                      >
                        {copiedKey === `dev-${dev.id}` ? <Check size={12} /> : <Copy size={12} />}
                        {copiedKey === `dev-${dev.id}` ? 'Copied' : 'URL'}
                      </button>
                      <button
                        type="button"
                        className="fb-btn fb-btn-primary fb-btn-xs"
                        onClick={() => window.open(dev.feedbackKioskUrl, '_blank', 'noopener,noreferrer')}
                      >
                        <ExternalLink size={12} /> Launch
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );
};

export default FeedbackDeploymentsTab;
