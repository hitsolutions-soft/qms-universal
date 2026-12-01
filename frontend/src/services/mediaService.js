import { apiService } from './apiService';
import { getBaseUrl } from '../utils/getBaseUrl';

class MediaService {
  /**
   * Fetch all uploaded and ready media assets.
   */
  async getMediaList() {
    try {
      const res = await apiService.get('/media');
      return res.media || [];
    } catch (err) {
      console.error('Error fetching media assets:', err);
      throw err;
    }
  }

  /**
   * Fetch a single media asset by ID.
   */
  async getMediaById(id) {
    try {
      const res = await apiService.get(`/media/${id}`);
      return res.media || null;
    } catch (err) {
      console.error(`Error fetching media asset ${id}:`, err);
      throw err;
    }
  }

  /**
   * Upload video file with progress tracking and server-side validation.
   * @param {FormData} formData
   * @param {Function} onProgress callback receiving percentage (0-100)
   */
  async uploadMedia(formData, onProgress = null) {
    try {
      const res = await apiService.upload('/media/upload', formData, onProgress);
      return res;
    } catch (err) {
      console.error('Error uploading media asset:', err);
      throw err;
    }
  }

  /**
   * FFmpeg / FFprobe health and upload limits for admin warnings.
   */
  async getToolsStatus() {
    try {
      return await apiService.get('/media/tools-status');
    } catch (err) {
      console.error('Error fetching media tools status:', err);
      throw err;
    }
  }

  /**
   * Delete media asset (safe: fails if assigned to active display).
   */
  async deleteMedia(id) {
    try {
      const res = await apiService.delete(`/media/${id}`);
      return res;
    } catch (err) {
      console.error(`Error deleting media asset ${id}:`, err);
      throw err;
    }
  }

  /**
   * Resolves a media stream or file path to an absolute LAN playback URL.
   */
  resolvePlaybackUrl(urlOrPath) {
    if (!urlOrPath) return '';
    if (urlOrPath.startsWith('http://') || urlOrPath.startsWith('https://')) {
      return urlOrPath;
    }
    const base = getBaseUrl();
    const cleanPath = urlOrPath.startsWith('/') ? urlOrPath : `/${urlOrPath}`;
    return `${base}${cleanPath}`;
  }
}

export const mediaService = new MediaService();
export default mediaService;
