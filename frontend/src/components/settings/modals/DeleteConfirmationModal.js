import React, { useState } from 'react';
import { AlertTriangle, Trash2, X, Users, Monitor, Building2, ShieldAlert } from 'lucide-react';

const DeleteConfirmationModal = ({ onClose, onConfirm, saving }) => {
  const [deleteConfirmText, setDeleteConfirmText] = useState('');
  const isMatch = deleteConfirmText === 'DELETE ALL DATA';

  const handleConfirm = () => {
    if (!isMatch || saving) return;
    onConfirm();
  };

  return (
    <div className="settings-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="modal-danger-title">
      <div className="settings-danger-modal-box">
        <div className="settings-modal-header">
          <div className="modal-danger-title">
            <div className="modal-danger-icon">
              <AlertTriangle size={20} />
            </div>
            <div>
              <h3 id="modal-danger-title">Delete All System Data</h3>
              <p>Irreversible Emergency Operation</p>
            </div>
          </div>
          <button 
            type="button" 
            className="modal-close-icon-btn" 
            onClick={onClose}
            aria-label="Close modal"
            disabled={saving}
          >
            <X size={18} />
          </button>
        </div>

        <div className="settings-modal-body">
          <div className="danger-bullets-box">
            <div className="danger-bullet-row">
              <Users size={16} />
              <span>All applicant tickets, wait times, and queue history</span>
            </div>
            <div className="danger-bullet-row">
              <Monitor size={16} />
              <span>All counter session states and operator activity logs</span>
            </div>
            <div className="danger-bullet-row">
              <Building2 size={16} />
              <span>All department analytics and serving sequences</span>
            </div>
          </div>

          <div className="danger-type-confirm-box">
            <label htmlFor="confirm-delete-input" className="danger-type-label">
              Type <strong style={{ color: '#dc2626' }}>DELETE ALL DATA</strong> to confirm:
            </label>
            <input
              id="confirm-delete-input"
              type="text"
              value={deleteConfirmText}
              onChange={(e) => setDeleteConfirmText(e.target.value)}
              placeholder="DELETE ALL DATA"
              className="danger-input-confirm"
              autoFocus
              disabled={saving}
            />
          </div>
        </div>

        <div className="settings-modal-footer">
          <button
            type="button"
            className="btn-secondary-action"
            onClick={onClose}
            disabled={saving}
          >
            Cancel
          </button>
          <button
            type="button"
            className="btn-danger-action"
            onClick={handleConfirm}
            disabled={!isMatch || saving}
          >
            {saving ? (
              <>
                <div className="settings-skeleton-spinner" style={{ width: 14, height: 14, borderWidth: 2 }} />
                Deleting System Data...
              </>
            ) : (
              <>
                <Trash2 size={15} />
                Permanently Delete All Data
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};

export default DeleteConfirmationModal;