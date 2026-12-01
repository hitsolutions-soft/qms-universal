import React from 'react';
import { Palette, CheckCircle2, User, Clock, ArrowRight } from 'lucide-react';

const ThemePreview = ({ settings }) => {
  const themes = settings?.themes || {};
  const primaryColor = themes.primaryColor || '#0284c7';
  const secondaryColor = themes.secondaryColor || '#334155';
  const backgroundColor = themes.backgroundColor || '#f8fafc';
  const accentColor = themes.accentColor || '#10b981';
  const fontFamily = themes.fontFamily || 'Inter';

  return (
    <div className="setting-item-card full-width" style={{ flexDirection: 'column', gap: 12 }}>
      <div className="setting-card-label-row">
        <span className="setting-field-label">
          <Palette size={16} color="#0284c7" />
          Interactive Theme Preview
        </span>
        <span style={{ fontSize: '0.74rem', color: '#64748b', fontFamily }}>
          Font: <strong>{fontFamily}</strong> • Primary: <span style={{ color: primaryColor, fontWeight: 700 }}>{primaryColor}</span>
        </span>
      </div>

      <div 
        style={{
          backgroundColor,
          color: secondaryColor,
          fontFamily,
          borderRadius: 12,
          border: '1px solid #e2e8f0',
          padding: 16,
          display: 'flex',
          flexDirection: 'column',
          gap: 12,
          boxShadow: '0 2px 8px rgba(0,0,0,0.04)'
        }}
      >
        {/* Sample Top Header */}
        <div 
          style={{
            backgroundColor: primaryColor,
            color: '#ffffff',
            borderRadius: 8,
            padding: '10px 14px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between'
          }}
        >
          <span style={{ fontWeight: 800, fontSize: '0.9rem' }}>
            {settings?.hospitalName || 'Queue Management System'}
          </span>
          <div style={{ display: 'flex', gap: 10, fontSize: '0.76rem', fontWeight: 600 }}>
            <span>Dashboard</span>
            <span>Queues</span>
            <span>Reports</span>
          </div>
        </div>

        {/* Sample Card Grid */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 10 }}>
          <div style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: 8, padding: 12 }}>
            <span style={{ fontSize: '0.7rem', color: '#64748b', fontWeight: 600 }}>APPLICANTS SERVED</span>
            <div style={{ fontSize: '1.4rem', fontWeight: 800, color: primaryColor, margin: '2px 0' }}>148</div>
            <span style={{ fontSize: '0.72rem', color: accentColor, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 4 }}>
              <CheckCircle2 size={12} /> +12% vs yesterday
            </span>
          </div>

          <div style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: 8, padding: 12 }}>
            <span style={{ fontSize: '0.7rem', color: '#64748b', fontWeight: 600 }}>WAITING NOW</span>
            <div style={{ fontSize: '1.4rem', fontWeight: 800, color: secondaryColor, margin: '2px 0' }}>19</div>
            <span style={{ fontSize: '0.72rem', color: '#64748b' }}>Avg. 8 mins</span>
          </div>

          <div style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: 8, padding: 12, display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
            <span style={{ fontSize: '0.7rem', color: '#64748b', fontWeight: 600 }}>ACTION PREVIEW</span>
            <button 
              type="button" 
              style={{
                backgroundColor: primaryColor,
                color: '#ffffff',
                border: 'none',
                borderRadius: 6,
                padding: '6px 10px',
                fontSize: '0.75rem',
                fontWeight: 700,
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 4
              }}
            >
              <span>Call Next Token</span>
              <ArrowRight size={12} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default ThemePreview;