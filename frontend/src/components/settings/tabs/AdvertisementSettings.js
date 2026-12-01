import React, { useState } from 'react';
import { 
  Megaphone, 
  Plus, 
  Trash2, 
  Clock, 
  Video, 
  FileText, 
  UploadCloud, 
  Sparkles, 
  Check, 
  AlertCircle 
} from 'lucide-react';
import { settingsService } from '../../../services/settingsService';

const MAX_VIDEO_UPLOAD_SIZE = 100 * 1024 * 1024; // 100MB

const AdvertisementSettings = ({ settings, onSettingsChange, setHasUnsavedChanges, setMessage }) => {
  const [videoUploading, setVideoUploading] = useState(null);

  const ads = settings.advertisements || [];

  const handleAdvertisementChange = (index, field, value) => {
    const updatedAds = [...ads];
    updatedAds[index] = {
      ...updatedAds[index],
      [field]: value
    };
    
    onSettingsChange(prev => ({
      ...prev,
      advertisements: updatedAds
    }));
    setHasUnsavedChanges(true);
  };

  const addAdvertisement = () => {
    if (ads.length >= 10) {
      setMessage('Maximum 10 advertisements reached');
      setTimeout(() => setMessage(''), 3000);
      return;
    }

    const orgName = settings?.hospitalName?.trim() || 'Queue Management System';
    const newAd = {
      text: `Welcome to ${orgName}`,
      duration: 30,
      active: true,
      type: 'text'
    };

    onSettingsChange(prev => ({
      ...prev,
      advertisements: [...ads, newAd]
    }));
    setHasUnsavedChanges(true);
    setMessage('New advertisement banner added');
    setTimeout(() => setMessage(''), 3000);
  };

  const removeAdvertisement = (index) => {
    if (ads.length <= 1) {
      setMessage('At least one active announcement is required');
      setTimeout(() => setMessage(''), 3000);
      return;
    }

    const updatedAds = ads.filter((_, i) => i !== index);
    onSettingsChange(prev => ({
      ...prev,
      advertisements: updatedAds
    }));
    setHasUnsavedChanges(true);
  };

  const handleVideoUpload = async (event, adIndex) => {
    const file = event.target.files?.[0];
    if (!file) return;

    if (!file.type.startsWith('video/')) {
      setMessage('Please select a valid video file (MP4, WebM, AVI)');
      setTimeout(() => setMessage(''), 3000);
      event.target.value = '';
      return;
    }

    if (file.size > MAX_VIDEO_UPLOAD_SIZE) {
      setMessage('Video file too large. Maximum size is 100MB.');
      setTimeout(() => setMessage(''), 3000);
      event.target.value = '';
      return;
    }

    try {
      setVideoUploading(adIndex);
      setMessage('Uploading video advertisement...');
      
      const formData = new FormData();
      formData.append('video', file);

      const result = await settingsService.uploadVideo(formData);
      
      const updatedAds = [...ads];
      updatedAds[adIndex] = {
        ...updatedAds[adIndex],
        video: result.videoUrl,
        type: 'video'
      };
      
      onSettingsChange(prev => ({
        ...prev,
        advertisements: updatedAds
      }));
      
      setHasUnsavedChanges(true);
      setMessage('Video advertisement uploaded successfully!');
      setTimeout(() => setMessage(''), 3500);
      
      event.target.value = '';
    } catch (error) {
      console.error('Error uploading video:', error);
      setMessage('Error uploading video: ' + (error.message || 'Server error'));
      setTimeout(() => setMessage(''), 4000);
    } finally {
      setVideoUploading(null);
    }
  };

  return (
    <div className="settings-tab-content-root">
      <div className="settings-section-card">
        <div className="settings-section-header">
          <div className="section-title-wrap">
            <h2>
              <Megaphone size={20} color="#0284c7" />
              Digital Signage & Waiting Room Announcements
            </h2>
            <p>
              Manage informational banners and video commercials displayed on waiting area screens •{' '}
              <span className="settings-ad-count-badge">
                {ads.length === 0 
                  ? 'No active advertisements' 
                  : ads.length === 1 
                    ? '1 advertisement' 
                    : `${ads.length} advertisements`}
              </span>
            </p>
          </div>
          <button
            type="button"
            className="btn-primary-action"
            onClick={addAdvertisement}
            disabled={ads.length >= 10}
          >
            <Plus size={16} />
            <span>Add Announcement ({ads.length}/10)</span>
          </button>
        </div>

        <div className="ads-cards-stack">
          {ads.map((ad, index) => (
            <div key={index} className="ad-item-row-card">
              <div className="ad-card-top-bar">
                <div className="ad-card-badge">
                  <span style={{ width: 22, height: 22, borderRadius: '50%', background: '#e0f2fe', color: '#0284c7', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '0.72rem', fontWeight: 800 }}>
                    {index + 1}
                  </span>
                  <span>Announcement #{index + 1}</span>
                </div>

                <div className="ad-actions-strip">
                  <label className="custom-toggle-wrap" style={{ gap: 8 }}>
                    <span style={{ fontSize: '0.76rem', fontWeight: 600, color: ad.active ? '#059669' : '#94a3b8' }}>
                      {ad.active ? 'Active' : 'Disabled'}
                    </span>
                    <span className="custom-switch" style={{ width: 36, height: 20 }}>
                      <input
                        type="checkbox"
                        checked={!!ad.active}
                        onChange={(e) => handleAdvertisementChange(index, 'active', e.target.checked)}
                      />
                      <span className="custom-slider-round" />
                    </span>
                  </label>

                  <button
                    type="button"
                    className="btn-danger-action"
                    style={{ padding: '5px 8px' }}
                    onClick={() => removeAdvertisement(index)}
                    disabled={ads.length === 1}
                    title="Delete this advertisement"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              </div>

              {/* Text & Timing Grid */}
              <div className="settings-grid-2col">
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <label className="setting-field-label">Announcement Text Content</label>
                  <textarea
                    className="form-input-textarea"
                    value={ad.text || ''}
                    onChange={(e) => handleAdvertisementChange(index, 'text', e.target.value)}
                    placeholder="Enter broadcast message text..."
                    rows={2}
                  />
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                  <div>
                    <label className="setting-field-label">Display Duration on Screen</label>
                    <div className="input-with-unit-wrap" style={{ marginTop: 6 }}>
                      <input
                        type="number"
                        className="form-input-text"
                        min="10"
                        max="180"
                        value={ad.duration || 30}
                        onChange={(e) => handleAdvertisementChange(index, 'duration', parseInt(e.target.value, 10) || 30)}
                      />
                      <span className="input-unit-badge">seconds</span>
                    </div>
                  </div>

                  {/* Video Attachment */}
                  <div>
                    <label className="setting-field-label">Optional Video Media</label>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 6 }}>
                      <label className="btn-secondary-action" style={{ cursor: 'pointer', fontSize: '0.78rem' }}>
                        <Video size={14} />
                        <span>{videoUploading === index ? 'Uploading...' : ad.video ? 'Replace Video' : 'Attach Video (MP4)'}</span>
                        <input
                          type="file"
                          accept="video/mp4,video/webm"
                          onChange={(e) => handleVideoUpload(e, index)}
                          style={{ display: 'none' }}
                          disabled={videoUploading === index}
                        />
                      </label>
                      {ad.video && (
                        <span style={{ fontSize: '0.72rem', color: '#059669', fontWeight: 600, display: 'flex', alignItems: 'center', gap: 4 }}>
                          <Check size={12} /> Video Attached
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              </div>

              {/* Video Player Preview if attached */}
              {ad.video && (
                <div style={{ marginTop: 6, borderRadius: 8, overflow: 'hidden', border: '1px solid #cbd5e1', maxWidth: 400 }}>
                  <video
                    controls
                    muted
                    defaultMuted
                    playsInline
                    preload="metadata"
                    style={{ width: '100%', maxHeight: 200, display: 'block', background: '#000000' }}
                    aria-label="Staff media preview (starts muted; unmute with player controls)"
                    data-staff-media-preview="true"
                  >
                    <source src={ad.video} type="video/mp4" />
                    Your browser does not support HTML5 video preview.
                  </video>
                  <div style={{ fontSize: '0.7rem', color: '#64748b', padding: '6px 8px', background: '#f8fafc' }}>
                    Staff preview starts muted. Use the player controls to unmute deliberately.
                    Waiting-area advertisement playback remains permanently silent.
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};

export default AdvertisementSettings;
