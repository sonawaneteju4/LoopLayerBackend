import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import mailTransporter, {
  verifyMailConnection,
  getSMTPDiagnostics,
} from '../config/mail.js';
import env from '../config/env.js';
import mongoose from 'mongoose';
import EmailLog from '../models/EmailLog.js';
import sseService from './sse.service.js';
import logger, { logEmailFailure } from '../utils/logger.js';
import { ApiError } from '../utils/response.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const EMAIL_ASSETS_DIR = path.resolve(__dirname, '../../public/assets');

const INLINE_ASSET_MAP = {
  'looplayer-logo': 'logo.png',
  'wise-payment-qr': 'wise-payment-qr.png',
};

const getInlineAssetAttachments = (html = '') => {
  if (!html || typeof html !== 'string') return [];
  const inlineAttachments = [];
  for (const [cid, fileName] of Object.entries(INLINE_ASSET_MAP)) {
    if (html.includes(`cid:${cid}`)) {
      const assetPath = path.join(EMAIL_ASSETS_DIR, fileName);
      if (fs.existsSync(assetPath)) {
        inlineAttachments.push({
          filename: fileName,
          path: assetPath,
          cid,
          contentDisposition: 'inline',
        });
      }
    }
  }
  return inlineAttachments;
};

const resolvePreviewCids = (rendered) => {
  if (!rendered?.html) return rendered;
  let html = rendered.html;
  for (const [cid, fileName] of Object.entries(INLINE_ASSET_MAP)) {
    if (html.includes(`cid:${cid}`)) {
      const assetPath = path.join(EMAIL_ASSETS_DIR, fileName);
      if (fs.existsSync(assetPath)) {
        const b64 = fs.readFileSync(assetPath).toString('base64');
        html = html.replaceAll(`cid:${cid}`, `data:image/png;base64,${b64}`);
      }
    }
  }
  return { ...rendered, html };
};

// Import templates
import renderQuoteConfirmation from '../templates/quoteConfirmation.template.js';
import renderQuoteNotification from '../templates/quoteNotification.template.js';
import renderContactConfirmation from '../templates/contactConfirmation.template.js';
import renderContactNotification from '../templates/contactNotification.template.js';
import renderAdminReply from '../templates/reply.template.js';

/**
 * Sanitizes email subjects to prevent header injection attacks (CRLF injection)
 */
const sanitizeHeader = (str = '') => {
  if (typeof str !== 'string') return '';
  return str
    .replace(/[\r\n]+/g, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .trim();
};

/**
 * Core dispatch function with zero-throw safety, delivery logging, and audit tracking
 *
 * @param {Object} options
 * @param {string} options.to - Recipient email
 * @param {string} [options.recipientName] - Recipient name
 * @param {string} options.subject - Subject line
 * @param {string} options.html - Rendered HTML
 * @param {string} [options.text] - Plain text version
 * @param {string} options.type - Email type enum for audit log
 * @param {string} [options.relatedId] - Related request ID (e.g. LLD-2026-000001)
 * @param {string} [options.relatedType] - 'Quote' | 'Contact' | 'Direct' | 'System'
 * @param {Array<Object>} [options.attachments] - Nodemailer attachments
 * @param {Object} [options.metadata] - Extra context
 * @returns {Promise<{success: boolean, messageId?: string, emailLogId?: string, error?: string}>}
 */
export const sendMail = async ({
  to,
  recipientName = '',
  subject,
  html,
  text = '',
  type = 'custom',
  relatedId = null,
  relatedType = 'System',
  attachments = [],
  metadata = {},
}) => {
  const cleanSubject = sanitizeHeader(subject);
  const cleanTo = to.toLowerCase().trim();
  const fallbackText = text || html.replace(/<[^>]*>?/gm, ' ').replace(/\s+/g, ' ').trim();

  // Create initial pending/in-flight EmailLog record (if MongoDB is connected)
  let logRecord = null;
  if (mongoose.connection.readyState === 1) {
    try {
      const pendingLog = new EmailLog({
        recipient: cleanTo,
        recipientName: recipientName.trim(),
        subject: cleanSubject,
        type,
        relatedId,
        relatedType,
        htmlContent: html,
        textContent: fallbackText,
        status: 'Failed', // Initial pessimistic state until delivery succeeds
        attachments: attachments.map((a) => ({
          filename: a.filename || 'attachment',
          url: a.path || a.href || '',
          size: a.size || 0,
        })),
        metadata,
      });
      logRecord = await pendingLog.save();
    } catch (dbErr) {
      logRecord = null;
      logger.error(`[Mail] Could not create EmailLog record: ${dbErr.message}`);
    }
  }

  // Handle development mode when credentials are not yet configured
  const hasCredentials =
    (env.EMAIL_PROVIDER === 'ses' && env.AWS_SES.ACCESS_KEY_ID && env.AWS_SES.SECRET_ACCESS_KEY) ||
    (env.EMAIL_PROVIDER === 'resend' && env.RESEND_API_KEY) ||
    (env.EMAIL_PROVIDER === 'zoho' && env.SMTP.USER && env.SMTP.PASS);

  if (!hasCredentials) {
    const providerName = env.EMAIL_PROVIDER ? env.EMAIL_PROVIDER.toUpperCase() : 'MAIL';
    logger.warn(`[Mail] Simulated send (missing ${providerName} credentials) -> To: ${cleanTo} | Subject: "${cleanSubject}"`);
    if (logRecord) {
      logRecord.status = 'Delivered';
      logRecord.sentAt = new Date();
      logRecord.messageId = `simulated-${Date.now()}`;
      logRecord.metadata = { ...logRecord.metadata, simulated: true, provider: providerName };
      await logRecord.save();
    }
    return {
      success: true,
      simulated: true,
      messageId: `simulated-${Date.now()}`,
      emailLogId: logRecord?._id,
    };
  }

  // 1. If explicit Resend provider is configured, dispatch via HTTPS (Port 443)
  if (env.EMAIL_PROVIDER === 'resend' && env.RESEND_API_KEY) {
    try {
      const resendPayload = {
        from: env.RESEND_FROM || env.SMTP.FROM,
        to: [cleanTo],
        subject: cleanSubject,
        html,
        text: fallbackText,
      };

      if (attachments && Array.isArray(attachments) && attachments.length > 0) {
        const resendAttachments = attachments
          .filter((a) => a && (a.content || a.path))
          .map((a) => ({
            filename: a.filename || a.name || 'attachment',
            content: a.content,
            path: a.path,
          }));
        if (resendAttachments.length > 0) {
          resendPayload.attachments = resendAttachments;
        }
      }

      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.RESEND_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(resendPayload),
      });

      const resData = await res.json();
      if (!res.ok) {
        throw new Error(resData.message || `Resend HTTP Error ${res.status}`);
      }

      const messageId = resData.id || `resend-${Date.now()}`;
      if (logRecord) {
        logRecord.status = 'Delivered';
        logRecord.sentAt = new Date();
        logRecord.messageId = messageId;
        logRecord.errorMessage = null;
        logRecord.metadata = { ...logRecord.metadata, provider: 'Resend HTTPS' };
        await logRecord.save();
      }

      logger.info(`[Mail:Resend] Delivered successfully to ${cleanTo} (${type}) | ID: ${messageId}`);
      return {
        success: true,
        messageId,
        emailLogId: logRecord?._id,
      };
    } catch (httpError) {
      logger.error(`[Mail:Resend] HTTPS dispatch error: ${httpError.message}`);
      // Render Free / Standard blocks outbound SMTP ports 25, 465, 587 at the network firewall.
      // Falling back to Zoho SMTP guarantees a 30s connection timeout that masks the real Resend error.
      // Therefore, unless explicitly enabled via ENABLE_SMTP_FALLBACK=true, fail fast with actionable Resend error.
      if (!env.ENABLE_SMTP_FALLBACK) {
        if (logRecord) {
          logRecord.status = 'Failed';
          logRecord.errorMessage = `Resend API Error: ${httpError.message}`;
          logRecord.lastAttemptAt = new Date();
          await logRecord.save();
        }
        logEmailFailure(cleanTo, cleanSubject, httpError);
        return {
          success: false,
          error: httpError.message,
          emailLogId: logRecord?._id,
        };
      }
      logger.warn(`[Mail:Resend] Fallback to SMTP explicitly enabled. Retrying via Zoho SMTP...`);
    }
  }

  // 2. Execute SMTP/SES transport
  try {
    const userAttachments = Array.isArray(attachments)
      ? attachments.map((a) => {
          if (typeof a === 'string') return { filename: a };
          return {
            filename: a.filename || a.name || 'attachment',
            content: a.content ? Buffer.from(a.content, 'base64') : undefined,
            path: a.path || (a.url && a.url.startsWith('http') ? a.url : undefined),
          };
        })
      : [];

    const mailOptions = {
      from: env.SMTP.FROM,
      to: cleanTo,
      subject: cleanSubject,
      html,
      text: fallbackText,
      attachments: [...userAttachments, ...getInlineAssetAttachments(html)],
    };

    const info = await mailTransporter.sendMail(mailOptions);

    // Update EmailLog on success
    const providerLabel = env.EMAIL_PROVIDER === 'ses' ? 'AWS SES' : 'Zoho Mail SMTP';
    if (logRecord && mongoose.connection.readyState === 1) {
      try {
        logRecord.status = 'Delivered';
        logRecord.sentAt = new Date();
        logRecord.messageId = info.messageId;
        logRecord.errorMessage = null;
        logRecord.metadata = { ...logRecord.metadata, provider: providerLabel };
        await logRecord.save();
      } catch (err) {
        logger.warn(`[Mail] Could not update EmailLog status: ${err.message}`);
      }
    }

    sseService.broadcast('EMAIL_LOG_UPDATED', {
      emailLogId: logRecord?._id,
      status: 'Delivered',
      recipient: cleanTo,
      type,
    });

    logger.info(`[Mail:${providerLabel}] Delivered successfully to ${cleanTo} (${type}) | Message ID: ${info.messageId}`);
    return {
      success: true,
      messageId: info.messageId,
      emailLogId: logRecord?._id,
    };
  } catch (error) {
    // Record delivery failure in audit log
    if (logRecord && mongoose.connection.readyState === 1) {
      try {
        logRecord.status = 'Failed';
        logRecord.errorMessage = error.message;
        logRecord.lastAttemptAt = new Date();
        await logRecord.save();
      } catch (dbErr) {
        logger.warn(`[Mail] Could not update failed EmailLog status: ${dbErr.message}`);
      }
    }

    logEmailFailure(cleanTo, cleanSubject, error);
    return {
      success: false,
      error: error.message,
      emailLogId: logRecord?._id,
    };
  }
};

/**
 * 1. Customer Quote Confirmation
 */
export const sendQuoteConfirmation = async (quote) => {
  const { subject, html, text } = renderQuoteConfirmation(quote);

  return sendMail({
    to: quote.customer.email,
    recipientName: `${quote.customer.firstName || ''} ${quote.customer.lastName || ''}`.trim(),
    subject,
    html,
    text,
    type: 'quote_confirmation',
    relatedId: quote.requestId,
    relatedType: 'Quote',
    metadata: {
      service: quote.service,
      quoteId: quote._id,
    },
  });
};

/**
 * 2. Admin Quote Notification
 */
export const sendQuoteNotification = async (quote) => {
  const { subject, html, text } = renderQuoteNotification(quote);

  return sendMail({
    to: env.SMTP.ADMIN_EMAIL,
    recipientName: 'LoopLayer Admin Desk',
    subject,
    html,
    text,
    type: 'quote_notification',
    relatedId: quote.requestId,
    relatedType: 'Quote',
    metadata: {
      service: quote.service,
      customerEmail: quote.customer?.email,
      quoteId: quote._id,
    },
  });
};

/**
 * 3. Customer Contact Confirmation
 */
export const sendContactConfirmation = async (contact) => {
  const { subject, html, text } = renderContactConfirmation(contact);

  return sendMail({
    to: contact.email,
    recipientName: contact.name,
    subject,
    html,
    text,
    type: 'contact_confirmation',
    relatedId: String(contact._id),
    relatedType: 'Contact',
    metadata: {
      subject: contact.subject,
      contactId: contact._id,
    },
  });
};

/**
 * 4. Admin Contact Notification
 */
export const sendContactNotification = async (contact) => {
  const { subject, html, text } = renderContactNotification(contact);

  return sendMail({
    to: env.SMTP.ADMIN_EMAIL,
    recipientName: 'LoopLayer Admin Desk',
    subject,
    html,
    text,
    type: 'contact_notification',
    relatedId: String(contact._id),
    relatedType: 'Contact',
    metadata: {
      contactName: contact.name,
      contactEmail: contact.email,
      contactId: contact._id,
    },
  });
};

/**
 * 5. Admin Reply Email (Sent directly from dashboard)
 */
export const sendReplyEmail = async ({
  to,
  recipientName = '',
  subject,
  message,
  threadHistory = [],
  attachments = [],
  relatedId = null,
  relatedType = 'System',
  sentBy = 'LoopLayer Designs Team',
  includePaymentQr = false,
}) => {
  const { subject: renderedSubject, html, text } = renderAdminReply({
    recipientName,
    subject,
    message,
    threadHistory,
    attachments,
    sentBy,
    referenceId: relatedId,
    includePaymentQr,
  });

  return sendMail({
    to,
    recipientName,
    subject: renderedSubject,
    html,
    text,
    type: 'admin_reply',
    relatedId,
    relatedType,
    attachments,
    metadata: {
      sentBy,
      threadCount: threadHistory.length,
    },
  });
};

/**
 * 6. Retry Failed Email from Dashboard
 */
export const retryEmail = async (emailLogId) => {
  const logRecord = await EmailLog.findById(emailLogId);
  if (!logRecord) {
    throw ApiError.notFound(`Email log record '${emailLogId}' not found`);
  }

  logRecord.attemptCount += 1;
  logRecord.lastAttemptAt = new Date();

  // If in simulated mode (no SMTP credentials and no Resend API key)
  if (!env.SMTP.USER && !env.SMTP.PASS && !env.RESEND_API_KEY) {
    logRecord.status = 'Delivered';
    logRecord.sentAt = new Date();
    logRecord.messageId = `simulated-retry-${Date.now()}`;
    logRecord.errorMessage = null;
    await logRecord.save();
    return {
      success: true,
      simulated: true,
      messageId: logRecord.messageId,
      emailLog: logRecord,
    };
  }

  // 1. If Resend is active provider, dispatch retry via Resend HTTPS API (Port 443)
  if (env.EMAIL_PROVIDER === 'resend' && env.RESEND_API_KEY) {
    try {
      const resendPayload = {
        from: env.RESEND_FROM || env.SMTP.FROM,
        to: [logRecord.recipient],
        subject: logRecord.subject,
        html: logRecord.htmlContent,
        text: logRecord.textContent,
      };

      if (logRecord.attachments && Array.isArray(logRecord.attachments) && logRecord.attachments.length > 0) {
        resendPayload.attachments = logRecord.attachments
          .filter((a) => a && (a.url || a.path))
          .map((a) => ({
            filename: a.filename || 'attachment',
            path: a.url || a.path,
          }));
      }

      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.RESEND_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(resendPayload),
      });

      const resData = await res.json();
      if (!res.ok) {
        throw new Error(resData.message || `Resend HTTP Error ${res.status}`);
      }

      const messageId = resData.id || `resend-retry-${Date.now()}`;
      logRecord.status = 'Delivered';
      logRecord.sentAt = new Date();
      logRecord.messageId = messageId;
      logRecord.errorMessage = null;
      logRecord.metadata = { ...logRecord.metadata, provider: 'Resend HTTPS' };
      await logRecord.save();

      logger.info(`[Mail:Resend] Retry succeeded for log ${emailLogId} to ${logRecord.recipient} | ID: ${messageId}`);
      return {
        success: true,
        messageId,
        emailLog: logRecord,
      };
    } catch (httpError) {
      logger.error(`[Mail:Resend] Retry HTTPS dispatch error: ${httpError.message}`);
      if (!env.ENABLE_SMTP_FALLBACK) {
        logRecord.status = 'Failed';
        logRecord.errorMessage = `Resend API Error: ${httpError.message}`;
        await logRecord.save();
        return {
          success: false,
          error: httpError.message,
          emailLog: logRecord,
        };
      }
      logger.warn(`[Mail:Resend] ENABLE_SMTP_FALLBACK is enabled for retry. Retrying via Zoho SMTP...`);
    }
  }

  try {
    const userAttachments = (logRecord.attachments || [])
      .filter((a) => a && a.url)
      .map((a) => ({
        filename: a.filename,
        path: a.url,
      }));

    const mailOptions = {
      from: env.SMTP.FROM,
      to: logRecord.recipient,
      subject: logRecord.subject,
      html: logRecord.htmlContent,
      text: logRecord.textContent,
      attachments: [...userAttachments, ...getInlineAssetAttachments(logRecord.htmlContent)],
    };

    const info = await mailTransporter.sendMail(mailOptions);

    const providerLabel = env.EMAIL_PROVIDER === 'ses' ? 'AWS SES' : 'Zoho Mail SMTP';
    logRecord.status = 'Delivered';
    logRecord.sentAt = new Date();
    logRecord.messageId = info.messageId;
    logRecord.errorMessage = null;
    logRecord.metadata = { ...logRecord.metadata, provider: providerLabel };
    await logRecord.save();

    sseService.broadcast('EMAIL_LOG_UPDATED', {
      emailLogId: logRecord._id,
      status: 'Delivered',
      recipient: logRecord.recipient,
      type: logRecord.type,
    });

    logger.info(`[Mail:${providerLabel}] Retry succeeded for log ${emailLogId} to ${logRecord.recipient}`);
    return {
      success: true,
      messageId: info.messageId,
      emailLog: logRecord,
    };
  } catch (error) {
    logRecord.status = 'Failed';
    logRecord.errorMessage = error.message;
    await logRecord.save();

    logger.error(`[Mail] Retry failed for log ${emailLogId}: ${error.message}`);
    return {
      success: false,
      error: error.message,
      emailLog: logRecord,
    };
  }
};

/**
 * 7. Live Email Preview for Dashboard Composer
 */
export const previewEmail = ({ type, data = {} }) => {
  let rendered;
  switch (type) {
    case 'quote_confirmation':
      rendered = renderQuoteConfirmation(data);
      break;
    case 'quote_notification':
      rendered = renderQuoteNotification(data);
      break;
    case 'contact_confirmation':
      rendered = renderContactConfirmation(data);
      break;
    case 'contact_notification':
      rendered = renderContactNotification(data);
      break;
    case 'admin_reply':
    default:
      rendered = renderAdminReply(data);
      break;
  }
  return resolvePreviewCids(rendered);
};

/**
 * 8. Query Email Delivery History / Logs
 */
export const getEmailLogs = async ({
  page = 1,
  limit = 20,
  status = '',
  type = '',
  search = '',
  recipient = '',
  relatedId = '',
  sortBy = 'createdAt',
  sortOrder = 'desc',
} = {}) => {
  const query = {};

  if (status && status !== 'All') {
    query.status = status;
  }

  if (type && type !== 'All') {
    query.type = type;
  }

  if (recipient) {
    query.recipient = { $regex: recipient.trim(), $options: 'i' };
  }

  if (relatedId) {
    query.relatedId = relatedId.trim();
  }

  if (search && search.trim() !== '') {
    const searchRegex = { $regex: search.trim(), $options: 'i' };
    query.$or = [
      { recipient: searchRegex },
      { recipientName: searchRegex },
      { subject: searchRegex },
      { relatedId: searchRegex },
    ];
  }

  const pageNum = Math.max(1, parseInt(page, 10));
  const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10)));
  const skip = (pageNum - 1) * limitNum;
  const sortDirection = sortOrder.toLowerCase() === 'asc' ? 1 : -1;

  const [logs, total] = await Promise.all([
    EmailLog.find(query).sort({ [sortBy]: sortDirection }).skip(skip).limit(limitNum).lean(),
    EmailLog.countDocuments(query),
  ]);

  return {
    logs,
    pagination: {
      total,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.ceil(total / limitNum) || 1,
    },
  };
};

/**
 * 9. Get Single Email Log Detail
 */
export const getEmailLogById = async (id) => {
  const log = await EmailLog.findById(id).lean();
  if (!log) {
    throw ApiError.notFound(`Email log with ID '${id}' not found`);
  }
  return log;
};

// ==========================================
// BACKWARD-COMPATIBILITY ALIASES
// ==========================================
export const sendQuoteConfirmationToCustomer = sendQuoteConfirmation;
export const sendQuoteAlertToAdmin = sendQuoteNotification;
export const sendContactConfirmationToCustomer = sendContactConfirmation;
export const sendContactAlertToAdmin = sendContactNotification;
export const sendDirectCustomerEmail = async ({ to, subject, richTextMessage, attachments = [] }) => {
  return sendReplyEmail({
    to,
    subject,
    message: richTextMessage,
    attachments,
  });
};

export { verifyMailConnection, getSMTPDiagnostics };

export default {
  sendMail,
  sendQuoteConfirmation,
  sendQuoteNotification,
  sendContactConfirmation,
  sendContactNotification,
  sendReplyEmail,
  verifySMTPConnection: verifyMailConnection,
  retryEmail,
  previewEmail,
  getEmailLogs,
  getEmailLogById,
  getSMTPDiagnostics,
  // Backward compatibility:
  sendQuoteConfirmationToCustomer,
  sendQuoteAlertToAdmin,
  sendContactConfirmationToCustomer,
  sendContactAlertToAdmin,
  sendDirectCustomerEmail,
};
