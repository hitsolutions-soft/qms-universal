import React, { useState, useEffect, useCallback } from 'react';
import { Eye, Search, AlertTriangle, CheckCircle2, X } from 'lucide-react';
import { feedbackService } from '../../services/feedbackService';
import { pickLocale } from './FeedbackFormRenderer';

const FeedbackResponsesTable = ({ filters }) => {
  const [data, setData] = useState({ items: [], total: 0, page: 1, totalPages: 1 });
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const [complaintsOnly, setComplaintsOnly] = useState(false);
  const [loading, setLoading] = useState(true);
  const [selectedDetail, setSelectedDetail] = useState(null);
  const [triageStatus, setTriageStatus] = useState('open');
  const [triageNotes, setTriageNotes] = useState('');
  const [savingTriage, setSavingTriage] = useState(false);

  const loadResponses = useCallback(async () => {
    setLoading(true);
    try {
      const res = await feedbackService.listResponses({
        ...filters,
        page,
        pageSize: 15,
        search: search.trim() || undefined,
        complaintsOnly: complaintsOnly ? 'true' : undefined
      });
      setData({
        items: res.items || [],
        total: res.total || 0,
        page: res.page || 1,
        totalPages: res.totalPages || 1
      });
    } catch (_) {} finally {
      setLoading(false);
    }
  }, [filters, page, search, complaintsOnly]);

  useEffect(() => {
    loadResponses();
  }, [loadResponses]);

  const openDetail = async (id) => {
    try {
      const res = await feedbackService.getResponseDetail(id);
      setSelectedDetail(res.response);
      setTriageStatus(res.response.complaintStatus === 'none' ? 'open' : res.response.complaintStatus);
      setTriageNotes(res.response.resolutionNotes || '');
    } catch (_) {}
  };

  const handleSaveTriage = async () => {
    if (!selectedDetail) return;
    setSavingTriage(true);
    try {
      await feedbackService.updateComplaintStatus(selectedDetail.id, {
        complaintStatus: triageStatus,
        resolutionNotes: triageNotes
      });
      await openDetail(selectedDetail.id);
      await loadResponses();
    } catch (_) {} finally {
      setSavingTriage(false);
    }
  };

  return (
    <div className="fb-responses-wrap">
      <div className="fb-responses-toolbar">
        <div className="fb-search-box">
          <Search size={15} />
          <input
            type="text"
            placeholder="Search ticket #, department, or comment..."
            value={search}
            onChange={(e) => { setSearch(e.target.value); setPage(1); }}
          />
        </div>
        <label className="fb-check-toggle">
          <input
            type="checkbox"
            checked={complaintsOnly}
            onChange={(e) => { setComplaintsOnly(e.target.checked); setPage(1); }}
          />
          Complaints Only
        </label>
        <span className="fb-muted">{data.total} response(s)</span>
      </div>

      <div className="fb-card" style={{ padding: 0, overflowX: 'auto' }}>
        <table className="fb-table">
          <thead>
            <tr>
              <th>Submitted At</th>
              <th>Department / Service</th>
              <th>Questionnaire</th>
              <th>Channel</th>
              <th>Ticket</th>
              <th>Score</th>
              <th>Complaint</th>
              <th>Comment Preview</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr><td colSpan={9} className="fb-muted">Loading responses...</td></tr>
            ) : data.items.length === 0 ? (
              <tr><td colSpan={9} className="fb-muted">No feedback responses match the current filters.</td></tr>
            ) : (
              data.items.map((item) => (
                <tr key={item.id}>
                  <td>{new Date(item.submittedAt).toLocaleString()}</td>
                  <td>
                    <strong>{item.departmentName}</strong>
                    {item.serviceName && <div className="fb-muted">{item.serviceName}</div>}
                  </td>
                  <td>
                    {pickLocale(item.questionnaireTitle, 'en') || item.questionnaireCode}
                    {item.versionNumber && <span className="fb-badge fb-badge-ver"> v{item.versionNumber}</span>}
                  </td>
                  <td>{item.channel === 'qr' ? 'Mobile QR' : 'Dispenser'}</td>
                  <td>{item.ticketNumber || 'Anonymous'}</td>
                  <td>
                    {item.overallScore !== null ? <strong>{item.overallScore}%</strong> : '—'}
                  </td>
                  <td>
                    {item.isComplaint ? (
                      <span className={`fb-status-pill ${item.complaintStatus}`}>
                        <AlertTriangle size={12} /> {item.complaintStatus}
                      </span>
                    ) : (
                      <span className="fb-status-pill ok"><CheckCircle2 size={12} /> OK</span>
                    )}
                  </td>
                  <td className="fb-comment-cell">{item.commentPreview || '—'}</td>
                  <td>
                    <button type="button" className="fb-btn fb-btn-outline fb-btn-xs" onClick={() => openDetail(item.id)}>
                      <Eye size={13} /> Inspect
                    </button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <div className="fb-pagination">
        <button type="button" className="fb-btn fb-btn-outline fb-btn-xs" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
          Previous
        </button>
        <span>Page {data.page} of {data.totalPages}</span>
        <button type="button" className="fb-btn fb-btn-outline fb-btn-xs" disabled={page >= data.totalPages} onClick={() => setPage((p) => p + 1)}>
          Next
        </button>
      </div>

      {selectedDetail && (
        <div className="fb-modal-backdrop" onClick={() => setSelectedDetail(null)}>
          <div className="fb-modal" onClick={(e) => e.stopPropagation()}>
            <div className="fb-modal-head">
              <div>
                <h3>Feedback Response Detail</h3>
                <small>
                  {pickLocale(selectedDetail.questionnaireTitle, 'en')} (v{selectedDetail.versionNumber}) · {new Date(selectedDetail.submittedAt).toLocaleString()}
                </small>
              </div>
              <button type="button" className="fb-btn-icon-sm" onClick={() => setSelectedDetail(null)}><X size={18} /></button>
            </div>

            <div className="fb-detail-meta">
              <span><strong>Department:</strong> {selectedDetail.departmentName}</span>
              {selectedDetail.serviceName && <span><strong>Service:</strong> {selectedDetail.serviceName}</span>}
              <span><strong>Channel:</strong> {selectedDetail.channel} ({selectedDetail.originSource})</span>
              <span><strong>Ticket:</strong> {selectedDetail.ticketNumber || 'Anonymous'}</span>
              <span><strong>Score:</strong> {selectedDetail.overallScore !== null ? `${selectedDetail.overallScore}% (${selectedDetail.ratingEquivalent}/5)` : 'N/A'}</span>
            </div>

            <div className="fb-answers-list">
              {(selectedDetail.answers || []).map((a) => (
                <div key={a.id} className={`fb-answer-row ${a.isComplaintFlag ? 'flagged' : ''}`}>
                  <div className="fb-answer-q">
                    <strong>{pickLocale(a.label, 'en') || a.questionKey}</strong>
                    {a.label?.ur && <span className="fb-answer-q-ur" dir="rtl">{a.label.ur}</span>}
                  </div>
                  <div className="fb-answer-val">
                    {a.textValue
                      ? a.textValue
                      : (Array.isArray(a.optionValues) && a.optionValues.length > 0
                        ? a.optionValues.join(', ')
                        : (a.booleanValue !== null && a.booleanValue !== undefined
                          ? (a.booleanValue ? 'Yes' : 'No')
                          : (a.numericValue !== null ? String(a.numericValue) : '—')))}
                  </div>
                </div>
              ))}
            </div>

            {selectedDetail.isComplaint && (
              <div className="fb-triage-box">
                <h4>Complaint Follow-Up</h4>
                <div className="fb-grid-2">
                  <label className="fb-field">
                    <span>Status</span>
                    <select value={triageStatus} onChange={(e) => setTriageStatus(e.target.value)}>
                      <option value="open">Open</option>
                      <option value="reviewed">Reviewed</option>
                      <option value="resolved">Resolved</option>
                    </select>
                  </label>
                  <label className="fb-field">
                    <span>Resolution Notes (internal, PII-free)</span>
                    <input value={triageNotes} onChange={(e) => setTriageNotes(e.target.value)} />
                  </label>
                </div>
                <button type="button" className="fb-btn fb-btn-primary fb-btn-sm" onClick={handleSaveTriage} disabled={savingTriage}>
                  {savingTriage ? 'Saving...' : 'Update Complaint Status'}
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

export default FeedbackResponsesTable;
