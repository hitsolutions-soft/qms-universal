const fs = require('fs');
const path = require('path');

const deptCss = `/* ==========================================================================
   DEPARTMENT MANAGEMENT — Enterprise Healthcare Design System
   High-density clinical layout, data tables, color badges, responsive modals
   ========================================================================== */

.dept-mgmt-wrapper {
  display: flex;
  flex-direction: column;
  gap: 16px;
  width: 100%;
  box-sizing: border-box;
  font-family: var(--font-sans);
  color: var(--text-main);
}

/* ==========================================================================
   1. FLOATING TOAST NOTIFICATIONS
   ========================================================================== */
.dept-toast {
  position: fixed;
  top: 20px;
  right: 24px;
  z-index: 10000;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 18px;
  border-radius: var(--radius-md);
  font-weight: 600;
  font-size: var(--text-sm);
  box-shadow: var(--shadow-lg);
  animation: toastSlideIn 0.25s cubic-bezier(0.16, 1, 0.3, 1);
  color: #ffffff;
  max-width: 440px;
}

@keyframes toastSlideIn {
  from {
    transform: translateY(-12px) scale(0.95);
    opacity: 0;
  }
  to {
    transform: translateY(0) scale(1);
    opacity: 1;
  }
}

.toast-icon-wrap {
  display: flex;
  align-items: center;
  justify-content: center;
}

.toast-message-text {
  flex: 1;
  line-height: 1.35;
}

.toast-close-btn {
  background: transparent;
  border: none;
  color: rgba(255, 255, 255, 0.8);
  cursor: pointer;
  padding: 2px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-xs);
  transition: var(--transition-fast);
}

.toast-close-btn:hover {
  color: #ffffff;
  background: rgba(255, 255, 255, 0.2);
}

.dept-toast.toast-success {
  background: #059669;
  border: 1px solid #10b981;
}

.dept-toast.toast-error {
  background: #dc2626;
  border: 1px solid #ef4444;
}

.dept-toast.toast-warning {
  background: #d97706;
  border: 1px solid #f59e0b;
}

.dept-toast.toast-info {
  background: #0284c7;
  border: 1px solid #38bdf8;
}

/* ==========================================================================
   2. KPI METRICS STRIP (4 COLUMNS)
   ========================================================================== */
.dept-kpi-grid {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 14px;
}

.dept-kpi-card {
  background: var(--bg-card);
  border-radius: var(--radius-md);
  border: 1px solid var(--border-color);
  padding: 16px 20px;
  display: flex;
  align-items: center;
  gap: 16px;
  box-shadow: var(--shadow-xs);
  transition: var(--transition-fast);
}

.dept-kpi-card:hover {
  transform: translateY(-1px);
  box-shadow: var(--shadow-md);
  border-color: var(--border-dark);
}

.dept-kpi-card .kpi-icon-wrap {
  width: 46px;
  height: 46px;
  border-radius: var(--radius-md);
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.dept-kpi-card.blue-theme .kpi-icon-wrap {
  background: #e0f2fe;
  color: var(--primary);
}

.dept-kpi-card.emerald-theme .kpi-icon-wrap {
  background: var(--status-active-bg);
  color: var(--status-active);
}

.dept-kpi-card.amber-theme .kpi-icon-wrap {
  background: var(--status-warning-bg);
  color: var(--status-warning);
}

.dept-kpi-card.purple-theme .kpi-icon-wrap {
  background: #f3e8ff;
  color: #7c3aed;
}

.dept-kpi-card .kpi-body {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.dept-kpi-card .kpi-label {
  font-size: var(--text-2xs);
  font-weight: 700;
  color: var(--text-muted);
  text-transform: uppercase;
  letter-spacing: 0.06em;
}

.dept-kpi-card .kpi-value {
  font-size: 32px;
  font-weight: 800;
  color: var(--text-main);
  line-height: 1.1;
  font-variant-numeric: tabular-nums;
}

.dept-kpi-card .kpi-subtext,
.dept-kpi-card .kpi-subtitle {
  font-size: var(--text-xs);
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* ==========================================================================
   3. ACTION TOOLBAR & FILTERS
   ========================================================================== */
.dept-toolbar-card {
  background: var(--bg-card);
  border-radius: var(--radius-md);
  border: 1px solid var(--border-color);
  padding: 12px 16px;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  box-shadow: var(--shadow-xs);
}

.dept-toolbar-left {
  display: flex;
  align-items: center;
  gap: 10px;
  flex: 1;
  min-width: 280px;
  flex-wrap: wrap;
}

.dept-search-box {
  position: relative;
  display: flex;
  align-items: center;
  min-width: 240px;
  flex: 1;
  max-width: 360px;
}

.dept-search-box .search-icon {
  position: absolute;
  left: 12px;
  color: var(--text-muted);
  pointer-events: none;
}

.dept-search-input {
  width: 100%;
  height: 40px;
  padding: 0 32px 0 36px;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
  background: var(--bg-input);
  color: var(--text-main);
  font-size: var(--text-sm);
  font-family: inherit;
  outline: none;
  transition: var(--transition-fast);
  box-sizing: border-box;
}

.dept-search-input:focus {
  border-color: var(--primary);
  box-shadow: 0 0 0 3px var(--primary-glow);
}

.clear-search-btn {
  position: absolute;
  right: 8px;
  background: transparent;
  border: none;
  color: var(--text-muted);
  cursor: pointer;
  padding: 4px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-xs);
}

.clear-search-btn:hover {
  color: var(--text-main);
}

.dept-filter-wrap {
  position: relative;
  display: flex;
  align-items: center;
}

.dept-filter-wrap .filter-icon {
  position: absolute;
  left: 10px;
  color: var(--text-muted);
  pointer-events: none;
  z-index: 1;
}

.dept-filter-select {
  height: 40px;
  padding: 0 30px 0 30px;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
  background-color: var(--bg-input);
  color: var(--text-secondary);
  font-size: var(--text-xs);
  font-weight: 500;
  outline: none;
  cursor: pointer;
  transition: var(--transition-fast);
  font-family: inherit;
  box-sizing: border-box;
}

.dept-filter-select:focus {
  border-color: var(--primary);
  box-shadow: 0 0 0 2px var(--primary-glow);
}

.dept-refresh-btn {
  width: 40px;
  height: 40px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-color);
  background: var(--bg-card);
  color: var(--text-secondary);
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: var(--transition-fast);
  flex-shrink: 0;
}

.dept-refresh-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text-main);
  border-color: var(--border-dark);
}

.dept-refresh-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.spin-icon {
  animation: qmsSpin 1s linear infinite;
}

@keyframes qmsSpin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}

.dept-toolbar-right {
  display: flex;
  align-items: center;
  gap: 8px;
}

.btn-create-dept {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 0 18px;
  height: 40px;
  border-radius: var(--radius-sm);
  background: var(--primary);
  color: #ffffff;
  font-weight: 600;
  font-size: var(--text-sm);
  border: none;
  cursor: pointer;
  transition: var(--transition-fast);
  font-family: inherit;
  box-sizing: border-box;
}

.btn-create-dept:hover {
  background: var(--primary-hover);
  box-shadow: var(--shadow-sm);
}

/* ==========================================================================
   4. DATA TABLE VIEW
   ========================================================================== */
.dept-table-container {
  background: var(--bg-card);
  border-radius: var(--radius-md);
  border: 1px solid var(--border-color);
  box-shadow: var(--shadow-xs);
  overflow: hidden;
}

.dept-loading-view {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 48px 24px;
  gap: 16px;
  color: var(--text-secondary);
}

.dept-spinner {
  width: 32px;
  height: 32px;
  border: 3px solid var(--border-color);
  border-top-color: var(--primary);
  border-radius: 50%;
  animation: qmsSpin 0.8s linear infinite;
}

.dept-loading-text {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  font-size: var(--text-sm);
}

.dept-loading-text strong {
  color: var(--text-main);
}

.dept-table-scroll {
  overflow-x: auto;
  width: 100%;
}

.dept-pro-table {
  width: 100%;
  border-collapse: collapse;
  text-align: left;
}

.dept-pro-table th {
  padding: 12px 14px;
  font-size: var(--text-xs);
  font-weight: 700;
  color: var(--text-muted);
  text-transform: uppercase;
  letter-spacing: 0.05em;
  background: var(--bg-stripe);
  border-bottom: 1px solid var(--border-color);
  white-space: nowrap;
}

.dept-pro-table td {
  padding: 12px 14px;
  font-size: var(--text-sm);
  color: var(--text-secondary);
  border-bottom: 1px solid var(--border-light);
  vertical-align: middle;
}

.dept-pro-table tr:hover td {
  background: #f8fafc;
}

.dept-pro-table tr:last-child td {
  border-bottom: none;
}

.dept-pro-table tr.row-muted td {
  background: #fbfcfe;
  opacity: 0.75;
}

.cell-center {
  text-align: center;
}

.cell-right {
  text-align: right;
}

/* Department Info Cell */
.dept-cell-identity {
  display: flex;
  align-items: center;
  gap: 12px;
}

.dept-badge-icon {
  width: 36px;
  height: 36px;
  border-radius: var(--radius-sm);
  display: flex;
  align-items: center;
  justify-content: center;
  color: #ffffff;
  flex-shrink: 0;
  box-shadow: var(--shadow-xs);
}

.dept-identity-meta {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.dept-name-heading {
  font-size: var(--text-sm);
  font-weight: 700;
  color: var(--text-main);
  line-height: 1.25;
}

.dept-tag-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.kiosk-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  padding: 1px 6px;
  border-radius: var(--radius-xs);
  font-weight: 600;
}

.kiosk-tag.visible {
  background: #ecfdf5;
  color: #059669;
  border: 1px solid #a7f3d0;
}

.kiosk-tag.hidden {
  background: #f1f5f9;
  color: #64748b;
  border: 1px solid #cbd5e1;
}

.counter-count-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  padding: 1px 6px;
  border-radius: var(--radius-xs);
  font-weight: 600;
  background: #f0f9ff;
  color: #0284c7;
  border: 1px solid #bae6fd;
}

/* Code & Prefix */
.dept-code-wrap {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.code-pill {
  display: inline-block;
  padding: 2px 7px;
  border-radius: var(--radius-xs);
  background: #f1f5f9;
  color: #334155;
  font-family: var(--font-mono);
  font-size: 12px;
  font-weight: 700;
  border: 1px solid var(--border-color);
}

.prefix-pill {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 2px 7px;
  border-radius: var(--radius-xs);
  background: #ede9fe;
  color: #6d28d9;
  font-family: var(--font-mono);
  font-size: 12px;
  font-weight: 700;
  border: 1px solid #ddd6fe;
}

/* Wait Time Pill */
.wait-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 8px;
  border-radius: var(--radius-full);
  background: #f8fafc;
  border: 1px solid var(--border-color);
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 600;
}

/* Status Toggle Switch Pill */
.status-toggle-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  min-height: 36px;
  border-radius: var(--radius-full);
  font-size: 12px;
  font-weight: 700;
  cursor: pointer;
  transition: var(--transition-fast);
  font-family: inherit;
  border: 1px solid transparent;
  box-sizing: border-box;
}

.status-toggle-pill.active {
  background: var(--status-active-bg);
  color: var(--status-active);
  border-color: var(--status-active-border);
}

.status-toggle-pill.inactive {
  background: #f1f5f9;
  color: #64748b;
  border-color: #cbd5e1;
}

.status-dot-pulse {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
}

/* Queue Status Badge */
.queue-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 9px;
  border-radius: var(--radius-full);
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
}

.queue-badge.q-active {
  background: var(--status-active-bg);
  color: var(--status-active);
  border: 1px solid var(--status-active-border);
}

.queue-badge.q-paused {
  background: var(--status-warning-bg);
  color: var(--status-warning);
  border: 1px solid var(--status-warning-border);
}

.queue-badge.q-ended {
  background: #f1f5f9;
  color: #64748b;
  border: 1px solid #cbd5e1;
}

.q-dot {
  font-size: 8px;
}

/* Metric Bubbles */
.metric-bubble {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 28px;
  height: 24px;
  padding: 0 6px;
  border-radius: var(--radius-full);
  font-size: 12px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  border: 1px solid transparent;
}

.metric-bubble.blue {
  background: #f0f9ff;
  color: #0284c7;
  border-color: #bae6fd;
}

.metric-bubble.blue.highlight {
  background: #0284c7;
  color: #ffffff;
  border-color: #0284c7;
}

.metric-bubble.amber {
  background: #fffbeb;
  color: #b45309;
  border-color: #fde68a;
}

.metric-bubble.amber.highlight {
  background: #d97706;
  color: #ffffff;
  border-color: #d97706;
}

.metric-bubble.emerald {
  background: #ecfdf5;
  color: #059669;
  border-color: #a7f3d0;
}

/* Queue Action Buttons - 40px clickable area per design specifications */
.queue-action-btn-group {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.q-action-btn {
  width: 40px;
  height: 40px;
  min-width: 40px;
  min-height: 40px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-color);
  background: var(--bg-card);
  color: var(--text-secondary);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: var(--transition-fast);
  box-sizing: border-box;
}

.q-action-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text-main);
  border-color: var(--border-dark);
}

.q-action-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.q-action-btn.resume:hover:not(:disabled) {
  background: #ecfdf5;
  color: #059669;
  border-color: #10b981;
}

.q-action-btn.pause:hover:not(:disabled) {
  background: #fffbeb;
  color: #b45309;
  border-color: #f59e0b;
}

.q-action-btn.start:hover:not(:disabled) {
  background: #f0f9ff;
  color: #0284c7;
  border-color: #38bdf8;
}

.q-action-btn.end:hover:not(:disabled) {
  background: #fef2f2;
  color: #dc2626;
  border-color: #f87171;
}

/* Row Action Buttons (Edit, Delete) - 40px clickable area */
.row-action-buttons {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.btn-row-action {
  width: 40px;
  height: 40px;
  min-width: 40px;
  min-height: 40px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-color);
  background: var(--bg-card);
  color: var(--text-secondary);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: var(--transition-fast);
  box-sizing: border-box;
}

.btn-row-action:hover {
  background: var(--bg-hover);
  color: var(--text-main);
  border-color: var(--border-dark);
}

.btn-row-action.edit:hover {
  background: #f0f9ff;
  color: #0284c7;
  border-color: #38bdf8;
}

.btn-row-action.delete:hover {
  background: #fef2f2;
  color: #dc2626;
  border-color: #f87171;
}

/* Empty State */
.dept-empty-box {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 48px 20px;
  text-align: center;
  gap: 12px;
}

.empty-icon-shield {
  width: 56px;
  height: 56px;
  border-radius: 50%;
  background: #f1f5f9;
  color: var(--text-muted);
  display: flex;
  align-items: center;
  justify-content: center;
}

.dept-empty-box h4 {
  font-size: var(--text-md);
  font-weight: 700;
  color: var(--text-main);
  margin: 0;
}

.dept-empty-box p {
  font-size: var(--text-sm);
  color: var(--text-secondary);
  max-width: 420px;
  margin: 0;
  line-height: 1.4;
}

.btn-clear-all-filters {
  padding: 8px 16px;
  min-height: 40px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-color);
  background: var(--bg-card);
  color: var(--text-main);
  font-weight: 600;
  font-size: var(--text-sm);
  cursor: pointer;
  box-sizing: border-box;
}

.btn-empty-create {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 0 16px;
  height: 40px;
  min-height: 40px;
  border-radius: var(--radius-sm);
  background: var(--primary);
  color: #ffffff;
  font-weight: 600;
  font-size: var(--text-sm);
  border: none;
  cursor: pointer;
  box-sizing: border-box;
}

/* ==========================================================================
   5. MODAL FORM & CONFIGURATION
   ========================================================================== */
.dept-modal-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(15, 23, 42, 0.5);
  backdrop-filter: blur(4px);
  z-index: 1000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  animation: qmsOverlayFade 0.15s ease-out;
}

.dept-modal-sheet {
  background: var(--bg-card);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-xl);
  width: 100%;
  max-width: 560px;
  max-height: calc(100vh - 32px);
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  animation: qmsModalSlide 0.2s cubic-bezier(0.16, 1, 0.3, 1);
  border: 1px solid var(--border-color);
}

.dept-modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 16px 20px;
  border-bottom: 1px solid var(--border-color);
}

.modal-title-group {
  display: flex;
  align-items: center;
  gap: 12px;
}

.modal-title-icon {
  width: 40px;
  height: 40px;
  border-radius: var(--radius-md);
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.modal-title-group h3 {
  font-size: var(--text-md);
  font-weight: 700;
  color: var(--text-main);
  margin: 0;
}

.modal-subtitle-text {
  font-size: var(--text-xs);
  color: var(--text-muted);
  display: block;
  margin-top: 2px;
}

.modal-close-icon-btn {
  background: transparent;
  border: none;
  color: var(--text-muted);
  cursor: pointer;
  padding: 8px;
  width: 36px;
  height: 36px;
  border-radius: var(--radius-xs);
  display: flex;
  align-items: center;
  justify-content: center;
}

.modal-close-icon-btn:hover {
  background: var(--bg-hover);
  color: var(--text-main);
}

.dept-modal-body {
  padding: 20px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.dept-form-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 14px;
}

.dept-input-group {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.dept-input-group.full-col {
  grid-column: 1 / -1;
}

.dept-label {
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--text-main);
}

.dept-label.required::after {
  content: ' *';
  color: var(--status-danger);
}

.dept-text-input {
  width: 100%;
  height: 40px;
  padding: 0 12px;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
  background: var(--bg-input);
  color: var(--text-main);
  font-size: var(--text-sm);
  font-family: inherit;
  outline: none;
  transition: var(--transition-fast);
  box-sizing: border-box;
}

.dept-text-input:focus {
  border-color: var(--primary);
  box-shadow: 0 0 0 3px var(--primary-glow);
}

.dept-text-input.uppercase {
  text-transform: uppercase;
}

.dept-text-input.monospace {
  font-family: var(--font-mono);
  font-weight: 700;
  letter-spacing: 0.05em;
}

.dept-help-text {
  font-size: 11px;
  color: var(--text-muted);
  line-height: 1.3;
}

.prefix-input-wrap {
  display: flex;
  align-items: center;
  gap: 8px;
}

.prefix-preview-tag {
  white-space: nowrap;
  font-size: 11px;
  font-weight: 700;
  font-family: var(--font-mono);
  background: #f1f5f9;
  color: #334155;
  padding: 6px 10px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--border-color);
}

.wait-input-wrap {
  position: relative;
  display: flex;
  align-items: center;
}

.input-unit-tag {
  position: absolute;
  right: 12px;
  font-size: 12px;
  color: var(--text-muted);
  pointer-events: none;
}

.preset-chips-row {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  margin-top: 4px;
}

.preset-chip {
  padding: 6px 12px;
  min-height: 32px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--border-color);
  background: var(--bg-card);
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
  cursor: pointer;
  transition: var(--transition-fast);
}

.preset-chip:hover {
  background: var(--bg-hover);
  color: var(--text-main);
}

.preset-chip.selected {
  background: #f0f9ff;
  color: #0284c7;
  border-color: #38bdf8;
}

/* Color Picker */
.color-palette-selection {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.preset-colors-row {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}

.color-swatch {
  width: 32px;
  height: 32px;
  border-radius: 50%;
  border: 2px solid transparent;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: var(--transition-fast);
}

.color-swatch:hover {
  transform: scale(1.15);
}

.color-swatch.active {
  box-shadow: 0 0 0 2px #ffffff, 0 0 0 4px var(--primary);
}

.custom-color-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.custom-color-input {
  width: 36px;
  height: 36px;
  padding: 0;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-xs);
  cursor: pointer;
  background: transparent;
}

.color-hex-text {
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--text-muted);
}

/* Switch */
.switch-container {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  cursor: pointer;
  padding: 8px 0;
}

.switch-container input {
  opacity: 0;
  width: 0;
  height: 0;
  position: absolute;
}

.switch-slider {
  width: 38px;
  height: 22px;
  background-color: #cbd5e1;
  border-radius: 22px;
  position: relative;
  transition: 0.2s;
  flex-shrink: 0;
  margin-top: 2px;
}

.switch-slider::before {
  content: "";
  position: absolute;
  height: 16px;
  width: 16px;
  left: 3px;
  bottom: 3px;
  background-color: white;
  border-radius: 50%;
  transition: 0.2s;
}

.switch-container input:checked + .switch-slider {
  background-color: var(--primary);
}

.switch-container input:checked + .switch-slider::before {
  transform: translateX(16px);
}

.switch-label-group {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.switch-label-group strong {
  font-size: var(--text-sm);
  color: var(--text-main);
}

.switch-label-group span {
  font-size: 11px;
  color: var(--text-muted);
}

.dept-modal-foot {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 10px;
  padding: 14px 20px;
  border-top: 1px solid var(--border-color);
}

.btn-modal-cancel {
  padding: 0 16px;
  height: 40px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-color);
  background: var(--bg-card);
  color: var(--text-secondary);
  font-weight: 600;
  font-size: var(--text-sm);
  cursor: pointer;
  transition: var(--transition-fast);
  box-sizing: border-box;
}

.btn-modal-cancel:hover {
  background: var(--bg-hover);
  color: var(--text-main);
}

.btn-modal-submit {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 0 18px;
  height: 40px;
  border-radius: var(--radius-sm);
  background: var(--primary);
  color: #ffffff;
  font-weight: 600;
  font-size: var(--text-sm);
  border: none;
  cursor: pointer;
  transition: var(--transition-fast);
  box-sizing: border-box;
}

.btn-modal-submit:hover:not(:disabled) {
  background: var(--primary-hover);
}

.btn-modal-submit:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

/* Delete Dialog */
.delete-dialog {
  max-width: 480px;
}

.delete-dialog-head {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 18px 20px;
  border-bottom: 1px solid var(--border-color);
}

.delete-warning-icon {
  width: 44px;
  height: 44px;
  border-radius: var(--radius-md);
  background: #fef2f2;
  color: var(--status-danger);
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.delete-dialog-head h3 {
  font-size: var(--text-md);
  font-weight: 700;
  color: var(--text-main);
  margin: 0;
}

.delete-dialog-sub {
  font-size: var(--text-xs);
  color: var(--status-danger);
  font-weight: 600;
}

.delete-dialog-body {
  padding: 20px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  font-size: var(--text-sm);
  color: var(--text-secondary);
}

.delete-consequences-box {
  background: #fffbeb;
  border: 1px solid #fde68a;
  border-radius: var(--radius-sm);
  padding: 12px 16px;
  color: #92400e;
  font-size: 12px;
}

.delete-consequences-box ul {
  margin: 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.btn-confirm-delete {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 0 18px;
  height: 40px;
  border-radius: var(--radius-sm);
  background: var(--status-danger);
  color: #ffffff;
  font-weight: 600;
  font-size: var(--text-sm);
  border: none;
  cursor: pointer;
  transition: var(--transition-fast);
  box-sizing: border-box;
}

.btn-confirm-delete:hover:not(:disabled) {
  background: #dc2626;
}

/* ==========================================================================
   6. RESPONSIVE MEDIA QUERIES
   ========================================================================== */
@media (max-width: 1200px) {
  .dept-kpi-grid {
    grid-template-columns: repeat(2, 1fr);
  }
}

@media (max-width: 768px) {
  .dept-kpi-grid {
    grid-template-columns: 1fr;
  }
  .dept-toolbar-card {
    flex-direction: column;
    align-items: stretch;
  }
  .dept-toolbar-left, .dept-toolbar-right {
    width: 100%;
  }
  .dept-search-box {
    max-width: 100%;
  }
  .btn-create-dept {
    flex: 1;
    justify-content: center;
  }
}
`;

const counterCss = `/* ==========================================================================
   COUNTER MANAGEMENT — Enterprise Healthcare Design System
   Clinical desk management, status monitors, live presence, responsive modals
   ========================================================================== */

.counter-mgmt-wrapper {
  display: flex;
  flex-direction: column;
  gap: 16px;
  width: 100%;
  box-sizing: border-box;
  font-family: var(--font-sans);
  color: var(--text-main);
}

/* ==========================================================================
   1. TOAST NOTIFICATIONS
   ========================================================================== */
.counter-toast {
  position: fixed;
  top: 20px;
  right: 24px;
  z-index: 10000;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 18px;
  border-radius: var(--radius-md);
  font-weight: 600;
  font-size: var(--text-sm);
  box-shadow: var(--shadow-lg);
  animation: toastSlideIn 0.25s cubic-bezier(0.16, 1, 0.3, 1);
  color: #ffffff;
  max-width: 440px;
}

@keyframes toastSlideIn {
  from {
    transform: translateY(-12px) scale(0.95);
    opacity: 0;
  }
  to {
    transform: translateY(0) scale(1);
  }
}

.counter-toast.toast-success { background: #059669; border: 1px solid #10b981; }
.counter-toast.toast-error   { background: #dc2626; border: 1px solid #ef4444; }
.counter-toast.toast-warning { background: #d97706; border: 1px solid #f59e0b; }
.counter-toast.toast-info    { background: #0284c7; border: 1px solid #38bdf8; }

.counter-toast .toast-icon-wrap {
  display: flex;
  align-items: center;
  justify-content: center;
}

.counter-toast .toast-message-text {
  flex: 1;
  line-height: 1.35;
}

.counter-toast .toast-close-btn {
  background: transparent;
  border: none;
  color: rgba(255, 255, 255, 0.8);
  cursor: pointer;
  padding: 2px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-xs);
  transition: var(--transition-fast);
}

.counter-toast .toast-close-btn:hover {
  color: #ffffff;
  background: rgba(255, 255, 255, 0.2);
}

/* ==========================================================================
   2. KPI METRICS STRIP (4 COLUMNS)
   ========================================================================== */
.counter-kpi-grid {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 14px;
}

.counter-kpi-card {
  background: var(--bg-card);
  border-radius: var(--radius-md);
  border: 1px solid var(--border-color);
  padding: 16px 20px;
  display: flex;
  align-items: center;
  gap: 16px;
  box-shadow: var(--shadow-xs);
  transition: var(--transition-fast);
}

.counter-kpi-card:hover {
  transform: translateY(-1px);
  box-shadow: var(--shadow-md);
  border-color: var(--border-dark);
}

.counter-kpi-card .kpi-icon-wrap {
  width: 46px;
  height: 46px;
  border-radius: var(--radius-md);
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.counter-kpi-card.blue-theme .kpi-icon-wrap {
  background: #e0f2fe;
  color: var(--primary);
}

.counter-kpi-card.emerald-theme .kpi-icon-wrap {
  background: var(--status-active-bg);
  color: var(--status-active);
}

.counter-kpi-card.amber-theme .kpi-icon-wrap {
  background: var(--status-warning-bg);
  color: var(--status-warning);
}

.counter-kpi-card.red-theme .kpi-icon-wrap {
  background: var(--status-danger-bg);
  color: var(--status-danger);
}

.counter-kpi-card .kpi-body {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.counter-kpi-card .kpi-label {
  font-size: var(--text-2xs);
  font-weight: 700;
  color: var(--text-muted);
  text-transform: uppercase;
  letter-spacing: 0.06em;
}

.counter-kpi-card .kpi-value {
  font-size: 32px;
  font-weight: 800;
  color: var(--text-main);
  line-height: 1.1;
  font-variant-numeric: tabular-nums;
}

.counter-kpi-card .kpi-subtext,
.counter-kpi-card .kpi-subtitle {
  font-size: var(--text-xs);
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* ==========================================================================
   3. ACTION TOOLBAR & FILTERS
   ========================================================================== */
.counter-toolbar-card {
  background: var(--bg-card);
  border-radius: var(--radius-md);
  border: 1px solid var(--border-color);
  padding: 12px 16px;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  box-shadow: var(--shadow-xs);
}

.counter-toolbar-left {
  display: flex;
  align-items: center;
  gap: 10px;
  flex: 1;
  min-width: 280px;
  flex-wrap: wrap;
}

.counter-search-box {
  position: relative;
  display: flex;
  align-items: center;
  min-width: 240px;
  flex: 1;
  max-width: 360px;
}

.counter-search-box .search-icon {
  position: absolute;
  left: 12px;
  color: var(--text-muted);
  pointer-events: none;
}

.counter-search-input {
  width: 100%;
  height: 40px;
  padding: 0 32px 0 36px;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
  background: var(--bg-input);
  color: var(--text-main);
  font-size: var(--text-sm);
  font-family: inherit;
  outline: none;
  transition: var(--transition-fast);
  box-sizing: border-box;
}

.counter-search-input:focus {
  border-color: var(--primary);
  box-shadow: 0 0 0 3px var(--primary-glow);
}

.clear-search-btn {
  position: absolute;
  right: 8px;
  background: transparent;
  border: none;
  color: var(--text-muted);
  cursor: pointer;
  padding: 4px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-xs);
}

.clear-search-btn:hover {
  color: var(--text-main);
}

.counter-filter-wrap {
  position: relative;
  display: flex;
  align-items: center;
}

.counter-filter-wrap .filter-icon {
  position: absolute;
  left: 10px;
  color: var(--text-muted);
  pointer-events: none;
  z-index: 1;
}

.counter-filter-select {
  height: 40px;
  padding: 0 30px 0 30px;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
  background-color: var(--bg-input);
  color: var(--text-secondary);
  font-size: var(--text-xs);
  font-weight: 500;
  outline: none;
  cursor: pointer;
  transition: var(--transition-fast);
  font-family: inherit;
  box-sizing: border-box;
}

.counter-filter-select:focus {
  border-color: var(--primary);
  box-shadow: 0 0 0 2px var(--primary-glow);
}

.counter-refresh-btn {
  width: 40px;
  height: 40px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-color);
  background: var(--bg-card);
  color: var(--text-secondary);
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: var(--transition-fast);
  flex-shrink: 0;
}

.counter-refresh-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text-main);
  border-color: var(--border-dark);
}

.counter-refresh-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.counter-toolbar-right {
  display: flex;
  align-items: center;
  gap: 8px;
}

.btn-create-counter {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 0 18px;
  height: 40px;
  border-radius: var(--radius-sm);
  background: var(--primary);
  color: #ffffff;
  font-weight: 600;
  font-size: var(--text-sm);
  border: none;
  cursor: pointer;
  transition: var(--transition-fast);
  font-family: inherit;
  box-sizing: border-box;
}

.btn-create-counter:hover {
  background: var(--primary-hover);
  box-shadow: var(--shadow-sm);
}

/* ==========================================================================
   4. DATA TABLE & CARD GRID VIEW
   ========================================================================== */
.counter-table-container {
  background: var(--bg-card);
  border-radius: var(--radius-md);
  border: 1px solid var(--border-color);
  box-shadow: var(--shadow-xs);
  overflow: hidden;
}

.counter-loading-view {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 48px 24px;
  gap: 16px;
  color: var(--text-secondary);
}

.counter-spinner {
  width: 32px;
  height: 32px;
  border: 3px solid var(--border-color);
  border-top-color: var(--primary);
  border-radius: 50%;
  animation: qmsSpin 0.8s linear infinite;
}

.counter-loading-text {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  font-size: var(--text-sm);
}

.counter-loading-text strong {
  color: var(--text-main);
}

.counter-table-scroll {
  overflow-x: auto;
  width: 100%;
}

.counter-pro-table {
  width: 100%;
  border-collapse: collapse;
  text-align: left;
}

.counter-pro-table th {
  padding: 12px 14px;
  font-size: var(--text-xs);
  font-weight: 700;
  color: var(--text-muted);
  text-transform: uppercase;
  letter-spacing: 0.05em;
  background: var(--bg-stripe);
  border-bottom: 1px solid var(--border-color);
  white-space: nowrap;
}

.counter-pro-table td {
  padding: 12px 14px;
  font-size: var(--text-sm);
  color: var(--text-secondary);
  border-bottom: 1px solid var(--border-light);
  vertical-align: middle;
}

.counter-pro-table tr:hover td {
  background: #f8fafc;
}

.counter-pro-table tr:last-child td {
  border-bottom: none;
}

.counter-pro-table tr.row-muted td {
  background: #fbfcfe;
  opacity: 0.75;
}

/* Counter Identity */
.counter-cell-identity {
  display: flex;
  align-items: center;
  gap: 12px;
}

.counter-number-badge {
  padding: 4px 8px;
  border-radius: var(--radius-xs);
  font-family: var(--font-mono);
  font-weight: 700;
  font-size: 13px;
  letter-spacing: 0.03em;
  flex-shrink: 0;
}

.counter-number-badge.enabled {
  background: #e0f2fe;
  color: var(--primary);
  border: 1px solid #bae6fd;
}

.counter-number-badge.disabled {
  background: #f1f5f9;
  color: #64748b;
  border: 1px solid #cbd5e1;
}

.counter-identity-meta {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.counter-name-heading {
  font-weight: 700;
  color: var(--text-main);
  font-size: var(--text-sm);
  line-height: 1.25;
}

.counter-type-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--text-muted);
  font-weight: 500;
}

/* Counter ID Badge */
.counter-id-badge {
  display: inline-block;
  padding: 2px 8px;
  border-radius: var(--radius-xs);
  background: #f8fafc;
  color: #334155;
  font-family: var(--font-mono);
  font-weight: 700;
  font-size: 12px;
  border: 1px solid var(--border-color);
}

/* Department Cell */
.counter-dept-cell {
  display: flex;
  align-items: center;
  gap: 8px;
}

.dept-color-indicator {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  flex-shrink: 0;
}

.dept-name-text {
  font-weight: 600;
  color: var(--text-main);
  font-size: var(--text-sm);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* Assigned User Pill */
.assigned-user-pill {
  display: flex;
  align-items: center;
  gap: 8px;
}

.user-avatar-mini {
  width: 26px;
  height: 26px;
  border-radius: 50%;
  background: #e0f2fe;
  color: var(--primary);
  font-weight: 700;
  font-size: 11px;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.user-info-mini {
  display: flex;
  flex-direction: column;
}

.user-name-str {
  font-weight: 600;
  font-size: 13px;
  color: var(--text-main);
}

.user-role-str {
  font-size: 10px;
  color: var(--text-muted);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}

.unassigned-user-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: var(--text-muted);
  font-style: italic;
}

/* Status & State Cluster */
.status-cell-cluster {
  display: inline-flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
}

.counter-status-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 8px;
  border-radius: var(--radius-full);
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.03em;
}

.counter-status-pill.st-active,
.counter-status-pill.st-available {
  background: var(--status-active-bg);
  color: var(--status-active);
  border: 1px solid var(--status-active-border);
}

.counter-status-pill.st-busy,
.counter-status-pill.st-serving {
  background: var(--status-warning-bg);
  color: #b45309;
  border: 1px solid var(--status-warning-border);
}

.counter-status-pill.st-break {
  background: #fef3c7;
  color: #d97706;
  border: 1px solid #fde68a;
}

.counter-status-pill.st-offline {
  background: #f1f5f9;
  color: #64748b;
  border: 1px solid #cbd5e1;
}

.counter-status-pill.st-disabled {
  background: var(--status-danger-bg);
  color: var(--status-danger);
  border: 1px solid var(--status-danger-border);
}

.st-dot {
  font-size: 7px;
}

.enable-toggle-btn {
  background: transparent;
  border: none;
  font-size: 11px;
  font-weight: 700;
  cursor: pointer;
  text-decoration: underline;
  padding: 6px 10px;
  min-height: 36px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
}

.enable-toggle-btn.btn-enabled {
  color: #059669;
}

.enable-toggle-btn.btn-disabled {
  color: #dc2626;
}

/* Presence Badge */
.connection-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 8px;
  border-radius: var(--radius-full);
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.05em;
}

.connection-badge.online {
  background: #ecfdf5;
  color: #059669;
  border: 1px solid #a7f3d0;
}

.connection-badge.offline {
  background: #f1f5f9;
  color: #64748b;
  border: 1px solid #cbd5e1;
}

.connection-pulse-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
}

.connection-badge.online .connection-pulse-dot {
  animation: qmsPulseDot 1.5s infinite;
}

@keyframes qmsPulseDot {
  0% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.4; transform: scale(1.3); }
  100% { opacity: 1; transform: scale(1); }
}

/* Serving Ticket Pill */
.current-ticket-pill {
  display: inline-block;
  padding: 3px 8px;
  border-radius: var(--radius-xs);
  font-family: var(--font-mono);
  font-size: 12px;
  font-weight: 700;
}

.current-ticket-pill.serving {
  background: #f0f9ff;
  color: #0284c7;
  border: 1px solid #bae6fd;
}

.current-ticket-pill.idle {
  color: var(--text-muted);
}

/* Created Date Text */
.created-date-text {
  font-size: 12px;
  color: var(--text-secondary);
}

/* Row Action Buttons - 40px clickable area */
.counter-row-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.btn-counter-action {
  width: 40px;
  height: 40px;
  min-width: 40px;
  min-height: 40px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-color);
  background: var(--bg-card);
  color: var(--text-secondary);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: var(--transition-fast);
  box-sizing: border-box;
}

.btn-counter-action:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text-main);
  border-color: var(--border-dark);
}

.btn-counter-action:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.btn-counter-action.key:hover {
  background: #f0f9ff;
  color: #0284c7;
  border-color: #38bdf8;
}

.btn-counter-action.ping:hover:not(:disabled) {
  background: #ecfdf5;
  color: #059669;
  border-color: #10b981;
}

.btn-counter-action.edit:hover {
  background: #fffbeb;
  color: #b45309;
  border-color: #f59e0b;
}

.btn-counter-action.delete:hover {
  background: #fef2f2;
  color: #dc2626;
  border-color: #f87171;
}

/* Empty State */
.counter-empty-box {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 48px 20px;
  text-align: center;
  gap: 12px;
}

.empty-icon-shield {
  width: 56px;
  height: 56px;
  border-radius: 50%;
  background: #f1f5f9;
  color: var(--text-muted);
  display: flex;
  align-items: center;
  justify-content: center;
}

.counter-empty-box h4 {
  font-size: var(--text-md);
  font-weight: 700;
  color: var(--text-main);
  margin: 0;
}

.counter-empty-box p {
  font-size: var(--text-sm);
  color: var(--text-secondary);
  max-width: 420px;
  margin: 0;
  line-height: 1.4;
}

.btn-clear-all-filters {
  padding: 8px 16px;
  min-height: 40px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-color);
  background: var(--bg-card);
  color: var(--text-main);
  font-weight: 600;
  font-size: var(--text-sm);
  cursor: pointer;
  box-sizing: border-box;
}

.btn-empty-create {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 0 16px;
  height: 40px;
  min-height: 40px;
  border-radius: var(--radius-sm);
  background: var(--primary);
  color: #ffffff;
  font-weight: 600;
  font-size: var(--text-sm);
  border: none;
  cursor: pointer;
  box-sizing: border-box;
}

/* ==========================================================================
   5. MODAL FORM & CONFIGURATION
   ========================================================================== */
.counter-modal-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(15, 23, 42, 0.5);
  backdrop-filter: blur(4px);
  z-index: 1000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  animation: qmsOverlayFade 0.15s ease-out;
}

.counter-modal-sheet {
  background: var(--bg-card);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-xl);
  width: 100%;
  max-width: 560px;
  max-height: calc(100vh - 32px);
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  animation: qmsModalSlide 0.2s cubic-bezier(0.16, 1, 0.3, 1);
  border: 1px solid var(--border-color);
}

.counter-modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 16px 20px;
  border-bottom: 1px solid var(--border-color);
}

.modal-title-group {
  display: flex;
  align-items: center;
  gap: 12px;
}

.modal-title-icon {
  width: 40px;
  height: 40px;
  border-radius: var(--radius-md);
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.modal-title-icon.blue { background: #0284c7; }
.modal-title-icon.amber { background: #d97706; }
.modal-title-icon.emerald { background: #059669; }
.modal-title-icon.red { background: #dc2626; }

.modal-title-group h3 {
  font-size: var(--text-md);
  font-weight: 700;
  color: var(--text-main);
  margin: 0;
}

.modal-subtitle-text {
  font-size: var(--text-xs);
  color: var(--text-muted);
  display: block;
  margin-top: 2px;
}

.modal-close-icon-btn {
  background: transparent;
  border: none;
  color: var(--text-muted);
  cursor: pointer;
  padding: 8px;
  width: 36px;
  height: 36px;
  border-radius: var(--radius-xs);
  display: flex;
  align-items: center;
  justify-content: center;
}

.modal-close-icon-btn:hover {
  background: var(--bg-hover);
  color: var(--text-main);
}

.counter-modal-body {
  padding: 20px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.counter-form-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 14px;
}

.counter-input-group {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.counter-input-group.full-col {
  grid-column: 1 / -1;
}

.counter-label {
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--text-main);
}

.counter-label.required::after {
  content: ' *';
  color: var(--status-danger);
}

.counter-text-input,
.counter-select-input {
  width: 100%;
  height: 40px;
  padding: 0 12px;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
  background: var(--bg-input);
  color: var(--text-main);
  font-size: var(--text-sm);
  font-family: inherit;
  outline: none;
  transition: var(--transition-fast);
  box-sizing: border-box;
}

.counter-text-input:focus,
.counter-select-input:focus {
  border-color: var(--primary);
  box-shadow: 0 0 0 3px var(--primary-glow);
}

.counter-help-text {
  font-size: 11px;
  color: var(--text-muted);
  line-height: 1.3;
}

.counter-modal-foot {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 10px;
  padding: 14px 20px;
  border-top: 1px solid var(--border-color);
}

.btn-modal-cancel {
  padding: 0 16px;
  height: 40px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-color);
  background: var(--bg-card);
  color: var(--text-secondary);
  font-weight: 600;
  font-size: var(--text-sm);
  cursor: pointer;
  transition: var(--transition-fast);
  box-sizing: border-box;
}

.btn-modal-cancel:hover {
  background: var(--bg-hover);
  color: var(--text-main);
}

.btn-modal-submit {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 0 18px;
  height: 40px;
  border-radius: var(--radius-sm);
  background: var(--primary);
  color: #ffffff;
  font-weight: 600;
  font-size: var(--text-sm);
  border: none;
  cursor: pointer;
  transition: var(--transition-fast);
  box-sizing: border-box;
}

.btn-modal-submit:hover:not(:disabled) {
  background: var(--primary-hover);
}

.btn-modal-submit:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

/* ==========================================================================
   CREDENTIALS & DIAGNOSTIC MODAL CUSTOM STYLES
   ========================================================================== */
.creds-modal {
  max-width: 580px;
}

.creds-credentials-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}

.creds-field-box {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.creds-label {
  font-size: 11px;
  font-weight: 700;
  color: var(--text-muted);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}

.creds-copy-input-row {
  display: flex;
  align-items: center;
  position: relative;
}

.creds-readonly-input {
  width: 100%;
  height: 40px;
  padding: 0 36px 0 10px;
  background: #f8fafc;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
  color: var(--text-main);
  font-size: var(--text-sm);
  box-sizing: border-box;
}

.creds-readonly-input.bold-txt {
  font-weight: 700;
}

.creds-readonly-input.counter-id-font {
  font-family: var(--font-mono);
  font-weight: 700;
  color: var(--primary);
}

.creds-readonly-input.link-font {
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--text-secondary);
}

.btn-copy-field {
  position: absolute;
  right: 6px;
  background: transparent;
  border: none;
  color: var(--text-muted);
  cursor: pointer;
  padding: 6px;
  width: 32px;
  height: 32px;
  display: flex;
  align-items: center;
  justify-content: center;
}

.btn-copy-field:hover {
  color: var(--primary);
}

.creds-action-buttons-grid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 8px;
  margin-top: 6px;
}

.btn-creds-action {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 40px;
  min-height: 40px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-color);
  background: var(--bg-card);
  font-size: 12px;
  font-weight: 700;
  color: var(--text-main);
  cursor: pointer;
  transition: var(--transition-fast);
  box-sizing: border-box;
}

.btn-creds-action:hover {
  background: var(--bg-hover);
  border-color: var(--border-dark);
}

.btn-creds-action.active-copied {
  background: #ecfdf5;
  color: #059669;
  border-color: #10b981;
}

.creds-foot-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.btn-regenerate-password {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 0 14px;
  height: 40px;
  min-height: 40px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-color);
  background: var(--bg-card);
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  box-sizing: border-box;
}

.btn-regenerate-password:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text-main);
}

.btn-open-counter-link {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 0 14px;
  height: 40px;
  min-height: 40px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--primary);
  background: #f0f9ff;
  color: var(--primary);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  box-sizing: border-box;
}

.btn-modal-done {
  padding: 0 20px;
  height: 40px;
  min-height: 40px;
  border-radius: var(--radius-sm);
  background: var(--primary);
  color: #ffffff;
  font-weight: 700;
  font-size: var(--text-sm);
  border: none;
  cursor: pointer;
  box-sizing: border-box;
}

/* Diagnostic Modal */
.diag-modal {
  max-width: 440px;
}

.diag-modal-body {
  padding: 24px;
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
}

.diag-status-avatar {
  width: 52px;
  height: 52px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  margin-bottom: 12px;
}

.diag-status-avatar.success {
  background: #ecfdf5;
  color: #059669;
}

.diag-status-avatar.error {
  background: #fef2f2;
  color: #dc2626;
}

.diag-modal-body h4 {
  font-size: var(--text-md);
  font-weight: 700;
  color: var(--text-main);
  margin: 0 0 12px 0;
}

.diag-details-table {
  width: 100%;
  background: #f8fafc;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
  padding: 10px 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 13px;
  text-align: left;
}

.diag-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.diag-row span {
  color: var(--text-muted);
}

.diag-row strong {
  color: var(--text-main);
}

.diag-row .emerald-txt {
  color: #059669;
}

.diag-error-msg {
  color: #dc2626;
  font-size: 13px;
  background: #fef2f2;
  padding: 10px;
  border-radius: var(--radius-sm);
  margin: 0;
}

/* Delete Dialog */
.delete-dialog {
  max-width: 480px;
}

.delete-dialog-head {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 18px 20px;
  border-bottom: 1px solid var(--border-color);
}

.delete-warning-icon {
  width: 44px;
  height: 44px;
  border-radius: var(--radius-md);
  background: #fef2f2;
  color: var(--status-danger);
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.delete-dialog-head h3 {
  font-size: var(--text-md);
  font-weight: 700;
  color: var(--text-main);
  margin: 0;
}

.delete-dialog-sub {
  font-size: var(--text-xs);
  color: var(--status-danger);
  font-weight: 600;
}

.delete-dialog-body {
  padding: 20px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  font-size: var(--text-sm);
  color: var(--text-secondary);
}

.delete-consequences-box {
  background: #fffbeb;
  border: 1px solid #fde68a;
  border-radius: var(--radius-sm);
  padding: 12px 16px;
  color: #92400e;
  font-size: 12px;
}

.delete-consequences-box ul {
  margin: 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.btn-confirm-delete {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 0 18px;
  height: 40px;
  min-height: 40px;
  border-radius: var(--radius-sm);
  background: var(--status-danger);
  color: #ffffff;
  font-weight: 600;
  font-size: var(--text-sm);
  border: none;
  cursor: pointer;
  transition: var(--transition-fast);
  box-sizing: border-box;
}

.btn-confirm-delete:hover:not(:disabled) {
  background: #dc2626;
}

/* ==========================================================================
   6. RESPONSIVE MEDIA QUERIES
   ========================================================================== */
@media (max-width: 1200px) {
  .counter-kpi-grid {
    grid-template-columns: repeat(2, 1fr);
  }
}

@media (max-width: 768px) {
  .counter-kpi-grid {
    grid-template-columns: 1fr;
  }
  .counter-toolbar-card {
    flex-direction: column;
    align-items: stretch;
  }
  .counter-toolbar-left, .counter-toolbar-right {
    width: 100%;
  }
  .counter-search-box {
    max-width: 100%;
  }
  .btn-create-counter {
    flex: 1;
    justify-content: center;
  }
  .creds-credentials-grid {
    grid-template-columns: 1fr;
  }
}
`;

const deptPath = path.join(__dirname, '..', 'frontend', 'src', 'styles', 'DepartmentManagement.css');
const counterPath = path.join(__dirname, '..', 'frontend', 'src', 'styles', 'CounterManagement.css');

fs.writeFileSync(deptPath, deptCss, 'utf8');
fs.writeFileSync(counterPath, counterCss, 'utf8');
console.log('Clean CSS files written successfully with 40px clickable areas.');
