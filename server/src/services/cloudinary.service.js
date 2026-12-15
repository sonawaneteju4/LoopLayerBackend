import fs from 'fs';
import path from 'path';
import axios from 'axios';
import cloudinary from '../config/cloudinary.js';
import env from '../config/env.js';
import logger from '../utils/logger.js';
import { ApiError } from '../utils/response.js';

/**
 * Determines whether the file should be treated as an image or raw binary asset in Cloudinary
 * Formats like .dst, .pes, .ai, .eps, .zip are binary embroidery/vector/archive files.
 */
export const getResourceType = (filename = '') => {
  const ext = path.extname(filename).toLowerCase().replace('.', '');
  const imageExtensions = ['jpg', 'jpeg', 'png', 'svg', 'webp', 'tiff', 'tif'];

  if (imageExtensions.includes(ext)) {
    return 'image';
  }
  return 'raw';
};

/**
 * Upload a single file from local temporary disk storage to Cloudinary
 *
 * @param {Object} file - Express Multer file object
 * @param {string} [customFolder] - Target folder in Cloudinary
 * @returns {Promise<Object>} Upload metadata
 */
export const uploadFile = async (file, customFolder = null) => {
  const folder = customFolder || env.CLOUDINARY.FOLDER;
  const resourceType = getResourceType(file.originalname);
  const ext = path.extname(file.originalname).toLowerCase().replace('.', '');

  try {
    const uploadOptions = {
      folder,
      resource_type: resourceType,
      use_filename: true,
      unique_filename: true,
      discard_original_filename: false,
    };

    // For raw files, keep original extension in public_id
    if (resourceType === 'raw') {
      uploadOptions.format = ext;
    }

    const result = await cloudinary.uploader.upload(file.path, uploadOptions);

    return {
      fileName: file.originalname,
      originalName: file.originalname,
      url: result.secure_url,
      size: file.size,
      fileSize: file.size,
      mime: file.mimetype || `application/${ext}`,
      type: file.mimetype || `application/${ext}`,
      publicId: result.public_id,
      cloudinaryId: result.public_id,
      format: result.format || ext,
      resourceType: result.resource_type || resourceType,
    };
  } catch (error) {
    logger.error(`[Cloudinary] Upload failed for ${file.originalname}: ${error.message}`, {
      filename: file.originalname,
      error: error.message,
    });
    throw new ApiError(500, `Failed to upload file '${file.originalname}' to cloud storage: ${error.message}`);
  } finally {
    // Safely remove local temp file after upload attempt
    if (file.path && fs.existsSync(file.path)) {
      try {
        fs.unlinkSync(file.path);
      } catch (err) {
        // Silently continue
      }
    }
  }
};

/**
 * Upload multiple files to Cloudinary in parallel
 *
 * @param {Array<Object>} files - Array of Express Multer file objects
 * @param {string} [folder] - Target folder
 * @returns {Promise<Array<Object>>}
 */
export const uploadMultipleFiles = async (files = [], folder = null) => {
  if (!files || files.length === 0) return [];
  const uploadPromises = files.map((file) => uploadFile(file, folder));
  return Promise.all(uploadPromises);
};

/**
 * Delete a file from Cloudinary by its public ID and resource type
 *
 * @param {string} publicId - Cloudinary public ID
 * @param {string} [resourceType='image'] - Resource type ('image' or 'raw')
 */
export const deleteFile = async (publicId, resourceType = 'image') => {
  try {
    const result = await cloudinary.uploader.destroy(publicId, {
      resource_type: resourceType,
    });
    logger.info(`[Cloudinary] Deleted file ${publicId} (result: ${result.result})`);
    return result;
  } catch (error) {
    logger.error(`[Cloudinary] Failed to delete file ${publicId}: ${error.message}`);
    // Do not throw to avoid blocking parent deletions
    return null;
  }
};

/**
 * Deletes multiple files from Cloudinary
 *
 * @param {Array<Object>} files - Array of { publicId, resourceType }
 */
export const deleteMultipleFiles = async (files = []) => {
  if (!files || files.length === 0) return;
  const deletePromises = files.map((f) => deleteFile(f.publicId, f.resourceType || 'image'));
  await Promise.allSettled(deletePromises);
};

/**
 * Extracts Cloudinary resource metadata (publicId, resourceType, format) from a file object or URL
 */
export const parseCloudinaryAsset = (fileOrUrl) => {
  const isString = typeof fileOrUrl === 'string';
  const rawUrl = isString ? fileOrUrl : fileOrUrl?.url || '';
  let publicId = !isString ? (fileOrUrl?.publicId || fileOrUrl?.cloudinaryId || '') : '';
  let resourceType = !isString ? (fileOrUrl?.resourceType || '') : '';
  let format = !isString ? (fileOrUrl?.format || '') : '';

  const match = rawUrl.match(
    /res\.cloudinary\.com\/[^/]+\/(image|raw|video)\/upload\/(?:s--[^/]+--\/)?(?:v\d+\/)?(.+)$/i
  );

  if (match) {
    if (!resourceType) resourceType = match[1].toLowerCase();
    const extractedId = decodeURIComponent(match[2].split('?')[0]);
    if (!publicId) {
      publicId = extractedId;
    }
  }

  if (!resourceType && rawUrl) {
    resourceType = getResourceType(rawUrl);
  }
  resourceType = resourceType || 'raw';

  if (resourceType !== 'raw') {
    const extMatch = publicId.match(/\.([a-zA-Z0-9]+)$/);
    if (extMatch) {
      format = format || extMatch[1].toLowerCase();
      publicId = publicId.slice(0, -extMatch[0].length);
    } else if (!format && rawUrl) {
      const urlExt = path.extname(rawUrl.split('?')[0]).replace('.', '').toLowerCase();
      if (urlExt) format = urlExt;
    }
  } else {
    // Raw assets include extension inside publicId
    format = '';
  }

  return { rawUrl, publicId, resourceType, format };
};

/**
 * Generates an authenticated Cloudinary private_download_url that bypasses CDN PDF/ZIP ACL blocks
 */
export const getSignedDownloadUrl = (
  fileOrUrl,
  { expiresInSeconds = 3600, attachment = false } = {}
) => {
  const { rawUrl, publicId, resourceType, format } = parseCloudinaryAsset(fileOrUrl);
  if (!publicId || !env.CLOUDINARY.API_KEY || !env.CLOUDINARY.API_SECRET || !env.CLOUDINARY.CLOUD_NAME) {
    return rawUrl || null;
  }

  try {
    return cloudinary.utils.private_download_url(publicId, format, {
      resource_type: resourceType,
      type: 'upload',
      attachment: Boolean(attachment),
      expires_at: Math.floor(Date.now() / 1000) + expiresInSeconds,
    });
  } catch (err) {
    logger.warn(`[Cloudinary] Could not generate signed download URL for ${publicId}: ${err.message}`);
    return rawUrl || null;
  }
};

/**
 * Fetches a remote file as an HTTP readable stream for dynamic ZIP generation and file downloads.
 * Automatically uses authenticated Cloudinary download URLs to avoid 401 PDF/ZIP ACL failures.
 *
 * @param {string|Object} fileOrUrl - Secure URL or file metadata object
 * @returns {Promise<import('stream').Readable>}
 */
export const getFileStream = async (fileOrUrl) => {
  const { rawUrl } = parseCloudinaryAsset(fileOrUrl);
  const signedUrl = getSignedDownloadUrl(fileOrUrl, { expiresInSeconds: 3600, attachment: false });
  const primaryUrl = signedUrl || rawUrl;

  try {
    const response = await axios({
      method: 'get',
      url: primaryUrl,
      responseType: 'stream',
      timeout: 30000,
    });
    return response.data;
  } catch (err) {
    // Fallback to rawUrl if signed API download differs from direct asset URL
    if (rawUrl && primaryUrl !== rawUrl) {
      logger.warn(`[Cloudinary] Primary stream failed (${err.message}), falling back to raw URL`);
      const fallbackRes = await axios({
        method: 'get',
        url: rawUrl,
        responseType: 'stream',
        timeout: 30000,
      });
      return fallbackRes.data;
    }
    throw err;
  }
};

/**
 * Uploads an inbound email attachment (base64 string or remote URL) to Cloudinary
 *
 * @param {Object} options
 * @param {string} options.filename
 * @param {string} [options.mime]
 * @param {string} [options.content] - Base64 content
 * @param {string} [options.url] - Remote URL
 * @returns {Promise<{ url: string, publicId: string, size: number } | null>}
 */
export const uploadEmailAttachment = async ({ filename, mime = 'application/octet-stream', content, url }) => {
  if (!env.CLOUDINARY.CLOUD_NAME || !env.CLOUDINARY.API_KEY || !env.CLOUDINARY.API_SECRET) {
    logger.warn('[Cloudinary] Skipping attachment upload - Cloudinary credentials not configured');
    return null;
  }

  const folder = 'looplayer/email-attachments';
  const resourceType = getResourceType(filename);

  try {
    let uploadTarget = null;
    if (content) {
      uploadTarget = `data:${mime};base64,${content}`;
    } else if (url && url.startsWith('http')) {
      uploadTarget = url;
    }

    if (!uploadTarget) return null;

    const result = await cloudinary.uploader.upload(uploadTarget, {
      folder,
      resource_type: resourceType,
      use_filename: true,
      unique_filename: true,
    });

    return {
      url: result.secure_url,
      publicId: result.public_id,
      size: result.bytes || 0,
      format: result.format,
    };
  } catch (err) {
    logger.error(`[Cloudinary] Failed to upload email attachment '${filename}': ${err.message}`);
    return null;
  }
};

export default {
  getResourceType,
  parseCloudinaryAsset,
  getSignedDownloadUrl,
  uploadFile,
  uploadMultipleFiles,
  deleteFile,
  deleteMultipleFiles,
  getFileStream,
  uploadEmailAttachment,
};

