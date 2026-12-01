import React, { useState, useEffect, useCallback } from 'react';
import { Layers, Plus, Trash2, ChevronDown, ChevronRight } from 'lucide-react';
import { feedbackService } from '../../services/feedbackService';

/**
 * Optional collapsible Services sub-catalog under Department Management.
 * Allows hospitals (e.g., Cardiology -> ECG / Consultation) and organizations
 * (e.g., Attestation -> Urgent / Normal) to attach sub-services for feedback targeting & reporting.
 */
const DepartmentServicesPanel = ({ departments = [] }) => {
  const [expanded, setExpanded] = useState(false);
  const [services, setServices] = useState([]);
  const [loading, setLoading] = useState(false);
  const [deptId, setDeptId] = useState('');
  const [nameEn, setNameEn] = useState('');
  const [nameUr, setNameUr] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState(null);
  const [saving, setSaving] = useState(false);

  const loadServices = useCallback(async () => {
    setLoading(true);
    try {
      const res = await feedbackService.listServices('all', 'all');
      setServices(res.services || []);
    } catch (_) {} finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (expanded) loadServices();
  }, [expanded, loadServices]);

  useEffect(() => {
    if (!deptId && departments.length > 0) {
      setDeptId(departments[0].id || departments[0]._id || '');
    }
  }, [departments, deptId]);

  const handleAdd = async (e) => {
    e.preventDefault();
    if (!deptId || !nameEn.trim()) return;
    setSaving(true);
    setError(null);
    try {
      await feedbackService.createService({
        departmentId: deptId,
        name: nameEn.trim(),
        code: code.trim() || undefined,
        labels: { en: nameEn.trim(), ...(nameUr.trim() ? { ur: nameUr.trim() } : {}) }
      });
      setNameEn('');
      setNameUr('');
      setCode('');
      await loadServices();
    } catch (err) {
      setError(err.message || 'Failed to add service.');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id) => {
    try {
      await feedbackService.deleteService(id);
      await loadServices();
    } catch (err) {
      setError(err.message);
    }
  };

  return (
    <div style={{ marginTop: 18, background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: 14, overflow: 'hidden' }}>
      <button
        type="button"
        onClick={() => setExpanded((p) => !p)}
        style={{
          width: '100%',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '14px 18px',
          background: '#f8fafc',
          border: 'none',
          cursor: 'pointer',
          fontWeight: 700,
          fontSize: '0.95rem',
          color: '#0f172a'
        }}
      >
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <Layers size={17} color="#0284c7" />
          Optional Department Services Catalog (for Feedback Targeting &amp; Reporting)
        </span>
        {expanded ? <ChevronDown size={18} /> : <ChevronRight size={18} />}
      </button>

      {expanded && (
        <div style={{ padding: 18 }}>
          {error && (
            <div style={{ marginBottom: 12, padding: '8px 12px', borderRadius: 8, background: '#fee2e2', color: '#991b1b', fontSize: '0.85rem', fontWeight: 600 }}>
              {error}
            </div>
          )}

          <form onSubmit={handleAdd} style={{ display: 'flex', flexWrap: 'wrap', gap: 10, marginBottom: 16 }}>
            <select
              value={deptId}
              onChange={(e) => setDeptId(e.target.value)}
              style={{ padding: '8px 10px', borderRadius: 8, border: '1px solid #cbd5e1', minWidth: 180 }}
              required
            >
              {departments.map((d) => (
                <option key={d.id || d._id} value={d.id || d._id}>{d.name}</option>
              ))}
            </select>
            <input
              type="text"
              placeholder="Service Name (English, e.g. ECG)"
              value={nameEn}
              onChange={(e) => setNameEn(e.target.value)}
              style={{ padding: '8px 10px', borderRadius: 8, border: '1px solid #cbd5e1', flex: 1, minWidth: 160 }}
              required
            />
            <input
              type="text"
              dir="rtl"
              placeholder="سروس کا نام (اردو اختیاری)"
              value={nameUr}
              onChange={(e) => setNameUr(e.target.value)}
              style={{ padding: '8px 10px', borderRadius: 8, border: '1px solid #cbd5e1', flex: 1, minWidth: 160 }}
            />
            <input
              type="text"
              placeholder="Code (optional)"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              style={{ padding: '8px 10px', borderRadius: 8, border: '1px solid #cbd5e1', width: 120 }}
            />
            <button
              type="submit"
              disabled={saving}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                padding: '8px 14px',
                borderRadius: 8,
                border: 'none',
                background: '#0284c7',
                color: '#ffffff',
                fontWeight: 600,
                cursor: 'pointer'
              }}
            >
              <Plus size={15} /> {saving ? 'Adding...' : 'Add Service'}
            </button>
          </form>

          {loading ? (
            <div style={{ color: '#64748b', fontSize: '0.85rem' }}>Loading services...</div>
          ) : services.length === 0 ? (
            <div style={{ color: '#64748b', fontSize: '0.85rem' }}>No sub-services defined yet. Branches operating strictly by department do not need to add services.</div>
          ) : (
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.85rem' }}>
              <thead>
                <tr style={{ background: '#f8fafc', textAlign: 'left' }}>
                  <th style={{ padding: '8px 10px', borderBottom: '1px solid #e2e8f0' }}>Department</th>
                  <th style={{ padding: '8px 10px', borderBottom: '1px solid #e2e8f0' }}>Service Name</th>
                  <th style={{ padding: '8px 10px', borderBottom: '1px solid #e2e8f0' }}>Urdu Label</th>
                  <th style={{ padding: '8px 10px', borderBottom: '1px solid #e2e8f0' }}>Code</th>
                  <th style={{ padding: '8px 10px', borderBottom: '1px solid #e2e8f0', textAlign: 'right' }}>Action</th>
                </tr>
              </thead>
              <tbody>
                {services.map((s) => (
                  <tr key={s.id}>
                    <td style={{ padding: '8px 10px', borderBottom: '1px solid #e2e8f0' }}>{s.departmentName}</td>
                    <td style={{ padding: '8px 10px', borderBottom: '1px solid #e2e8f0', fontWeight: 600 }}>{s.name}</td>
                    <td style={{ padding: '8px 10px', borderBottom: '1px solid #e2e8f0' }} dir="rtl">{s.labels?.ur || '—'}</td>
                    <td style={{ padding: '8px 10px', borderBottom: '1px solid #e2e8f0', fontFamily: 'monospace' }}>{s.code}</td>
                    <td style={{ padding: '8px 10px', borderBottom: '1px solid #e2e8f0', textAlign: 'right' }}>
                      <button
                        type="button"
                        onClick={() => handleDelete(s.id)}
                        title="Remove Service"
                        style={{ border: '1px solid #fecaca', background: '#fee2e2', color: '#dc2626', borderRadius: 6, padding: '4px 8px', cursor: 'pointer' }}
                      >
                        <Trash2 size={13} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
    </div>
  );
};

export default DepartmentServicesPanel;
