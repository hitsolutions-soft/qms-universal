import React, { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { X, Loader2, CheckCircle2, ArrowRight } from 'lucide-react';
import { useSocket } from '../context/SocketContext';
import { adminService } from '../services/adminService';
import { useSettings } from '../context/SettingsContext';
import '../styles/CounterPopup.css';

const CounterPopup = ({ counter, onClose, getLocalizedText }) => {
  const navigate = useNavigate();
  const socket = useSocket();
  const { settings } = useSettings();
  const [counterData, setCounterData] = useState(counter);
  const [queue, setQueue] = useState([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    loadCounterDetails();
    setupSocketListeners();
    
    return () => {
      if (socket) {
        socket.off('counter-updated');
        socket.off('token-called');
        socket.off('token-completed');
        socket.off('all-tickets-reset');
        socket.off('tickets-cleared');
      }
    };
  }, [counter._id]);

  const loadCounterDetails = async () => {
    try {
      setLoading(true);
      const details = await adminService.getCounters();
      const currentCounter = details.find(c => c._id === counter._id);
      
      if (currentCounter) {
        setCounterData(currentCounter);
        
        if (currentCounter.department?._id) {
          const queueData = await adminService.getQueue(currentCounter.department._id);
          setQueue(queueData);
        }
      }
    } catch (error) {
      console.error('❌ Error loading counter details:', error);
    } finally {
      setLoading(false);
    }
  };

  const setupSocketListeners = () => {
    if (!socket) return;

    socket.emit('join-counter', counter._id);

    const handleReset = () => {
      setQueue([]);
      setCounterData(prev => ({ ...prev, currentTicket: null }));
      loadCounterDetails();
    };

    socket.on('counter-updated', (updatedCounter) => {
      if (updatedCounter._id === counter._id) {
        setCounterData(updatedCounter);
      }
    });

    socket.on('token-called', (data) => {
      if (data.counter._id === counter._id) {
        loadCounterDetails();
      }
    });

    socket.on('token-completed', (data) => {
      if (data.counter._id === counter._id) {
        loadCounterDetails();
      }
    });

    socket.on('all-tickets-reset', handleReset);
    socket.on('tickets-cleared', handleReset);
  };

  const currentToken = counterData.currentTicket?.ticketNumber || '---';

  // Next-in-queue from actual queue array (database truth), NOT client-side calculation
  const nextInQueue = queue.length > 0 ? queue[0].ticketNumber : '---';

  const getLocalizedTextDefault = (key) => {
    const translations = {
      'counter': 'Counter',
      'currentlyServing': 'Currently Serving',
      'available': 'Available',
      'currentToken': 'Current Token',
      'nextInQueue': 'Next in Queue',
      'patients': 'Applicant',
      'serving': 'Serving Since',
      'waiting': 'Waiting Queue',
      'noPatients': 'No applicants waiting'
    };
    return getLocalizedText ? getLocalizedText(key) : translations[key] || key;
  };

  const counterUuid = counterData.id || counterData._id || counter._id || counter.id;

  return (
    <div
      className="counter-popup-overlay"
      onClick={onClose}
      role="presentation"
    >
      <div
        className="counter-popup"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="counter-popup-title"
      >
        {/* Admin preview only — patient-facing monitor is IndividualWaitingScreen */}
        <div className="popup-header">
          <div className="popup-title">
            <div className="logo-section">
              {settings?.hospitalLogo && (
                <img 
                  src={settings.hospitalLogo} 
                  alt="" 
                  className="hospital-logo" 
                />
              )}
              <div className="title-content">
                <h2 id="counter-popup-title">
                  {getLocalizedTextDefault('counter')} {counterData.counterNumber}
                </h2>
                <div className="department">{counterData.department?.name}</div>
                <span className="counter-popup-preview-badge">Admin preview</span>
              </div>
            </div>
          </div>
          <button
            type="button"
            className="popup-close-btn close-btn"
            onClick={onClose}
            aria-label="Close counter preview"
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>

        {/* Current Status */}
        <div className="current-status-section">
          <div className="status-indicator large">
            <div className={`status-dot ${counterData.status}`}></div>
            <span className="status-text">
              {counterData.status === 'busy' ? 
                getLocalizedTextDefault('currentlyServing') : 
                getLocalizedTextDefault('available')
              }
            </span>
          </div>

          <div className="tokens-display-large">
            <div className="token-display">
              <div className="token-label">{getLocalizedTextDefault('currentToken')}</div>
              <div className="token-number-large">{currentToken}</div>
            </div>
            <div className="token-display">
              <div className="token-label">{getLocalizedTextDefault('nextInQueue')}</div>
              <div className="token-number-large next">{nextInQueue}</div>
            </div>
          </div>

          {counterData.currentTicket && (
            <div className="current-patient-info">
              <div className="patient-name">
                {getLocalizedTextDefault('applicants')}: {counterData.currentTicket.patientName || 'Anonymous'}
              </div>
              <div className="call-time">
                {getLocalizedTextDefault('serving')}: {counterData.currentTicket.calledAt ? 
                  new Date(counterData.currentTicket.calledAt).toLocaleTimeString() : 'Recently'
                }
              </div>
            </div>
          )}
        </div>

        {/* Queue - View Only */}
        <div className="queue-section">
          <h3>{getLocalizedTextDefault('waiting')} ({queue.length})</h3>
          <div className="queue-list">
            {loading ? (
              <div className="loading-queue">
                <Loader2 size={18} className="spin" aria-hidden="true" />
                Loading queue...
              </div>
            ) : queue.slice(0, Math.max(3, Math.min(25, Number(settings?.counterScreen?.queueLimit) || 8))).map((ticket, index) => (
              <div key={ticket._id} className="queue-item">
                <div className="queue-position">#{index + 1}</div>
                <div className="ticket-info">
                  <span className="ticket-number">{ticket.ticketNumber}</span>
                  {ticket.patientName && (
                    <span className="patient-name-small">{ticket.patientName}</span>
                  )}
                </div>
                <div className="wait-time">
                  {new Date(ticket.generatedAt).toLocaleTimeString()}
                </div>
              </div>
            ))}
            {!loading && queue.length === 0 && (
              <div className="empty-queue">
                <CheckCircle2 size={18} aria-hidden="true" />
                {getLocalizedTextDefault('noPatients')}
              </div>
            )}
          </div>
        </div>

        {/* Footer Actions — operator console (not applicant screen) */}
        <div className="popup-footer">
          <button 
            type="button"
            className="btn btn-primary"
            onClick={() => {
              onClose();
              if (counterUuid) navigate(`/counter/${counterUuid}`);
            }}
            disabled={!counterUuid}
          >
            <ArrowRight size={16} aria-hidden="true" style={{ marginInlineEnd: 6 }} /> Open Counter Interface
          </button>
          <button 
            type="button"
            className="btn btn-outline"
            onClick={onClose}
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
};

export default CounterPopup;
