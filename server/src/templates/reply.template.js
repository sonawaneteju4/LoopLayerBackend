import { EmailLayout } from './components/index.js';

/**
 * Admin Reply / Custom Studio Email Template
 * Clean, simple, professional correspondence with optional Wise Payment QR Code.
 */
export const renderAdminReply = ({
  recipientName = '',
  subject = 'Message regarding your project',
  message = '',
  threadHistory = [],
  attachments = [],
  includePaymentQr = false,
  referenceId = null,
}) => {
  const cleanSubject = referenceId && !subject.includes(referenceId)
    ? `[${referenceId}] ${subject}`
    : subject;

  // Clean recipient name (strip any "Customer" suffix)
  const cleanRecipientName = (recipientName || '').replace(/\s+Customer$/i, '').trim();

  // Optional Wise Payment QR block (automatically included on Estimate / Pricing emails or when toggled)
  const paymentQrHtml = includePaymentQr
    ? `
      <div style="margin: 22px 0; padding: 18px 20px; background-color: #F8FAFC; border: 1px solid #E2E8F0; border-radius: 8px; text-align: left;">
        <div style="font-size: 12px; font-weight: 700; color: #0F172A; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 10px;">
          Wise Payment QR Code
        </div>
        <img src="cid:wise-payment-qr" alt="Wise Payment QR Code" width="175" style="display: block; width: 175px; max-width: 100%; height: auto; border: 1px solid #E2E8F0; border-radius: 8px; background-color: #FFFFFF; padding: 6px;" />
        <div style="font-size: 12px; color: #64748B; margin-top: 8px; line-height: 18px;">
          Scan to pay via Wise, then reply to this email with your payment confirmation or transaction reference.
        </div>
      </div>
    `
    : '';

  // Render attachment pills/links if provided
  let attachmentsHtml = '';
  if (attachments && attachments.length > 0) {
    const list = attachments
      .map(
        (att) => `
        <li style="margin-bottom: 6px; font-size: 13px; line-height: 20px;">
          ${
            att.url && att.url !== '#'
              ? `<a href="${att.url}" target="_blank" rel="noopener noreferrer" style="color: #2563EB; font-weight: 600; text-decoration: underline;">${att.filename || 'Attachment'}</a>`
              : `<span style="color: #0F172A; font-weight: 600;">${att.filename || (typeof att === 'string' ? att : 'Attachment')}</span>`
          }
          ${att.size ? `<span style="color: #64748B;"> (${Math.round(att.size / 1024)} KB)</span>` : ''}
        </li>
      `
      )
      .join('');

    attachmentsHtml = `
      <div style="background-color: #F8FAFC; border: 1px solid #E2E8F0; border-radius: 6px; padding: 12px 16px; margin: 20px 0;">
        <div style="font-size: 12px; font-weight: 700; color: #0F172A; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 6px;">
          Attached Files (${attachments.length})
        </div>
        <ul style="margin: 0; padding-left: 20px; color: #334155;">${list}</ul>
      </div>
    `;
  }

  // Render previous conversation thread if present
  let threadHtml = '';
  if (threadHistory && threadHistory.length > 0) {
    const threadEntries = threadHistory
      .map((entry) => {
        const authorLabel = entry.role === 'admin' ? 'LoopLayer Support' : (entry.author || 'Client');
        const isCurrentAdmin = entry.role === 'admin';
        const dateStr = entry.date ? new Date(entry.date).toLocaleString('en-US') : '';

        return `
          <div style="border-left: 3px solid ${isCurrentAdmin ? '#2563EB' : '#CBD5E1'}; padding-left: 12px; margin-bottom: 12px;">
            <div style="font-size: 12px; font-weight: 600; color: #475569; margin-bottom: 2px;">
              <span style="color: ${isCurrentAdmin ? '#2563EB' : '#0F172A'}; font-weight: 700;">${authorLabel}</span>
              ${dateStr ? `<span style="color: #94A3B8; margin-left: 8px; font-weight: 400;">${dateStr}</span>` : ''}
            </div>
            <div style="font-size: 13px; color: #334155; line-height: 18px; white-space: pre-wrap;">
              ${entry.message}
            </div>
          </div>
        `;
      })
      .join('');

    threadHtml = `
      <div style="margin-top: 28px; padding-top: 18px; border-top: 1px dashed #E2E8F0;">
        <div style="font-size: 12px; font-weight: 700; color: #64748B; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 12px;">
          Previous Conversation History
        </div>
        <div style="background-color: #F8FAFC; border: 1px solid #E2E8F0; border-radius: 6px; padding: 14px 16px;">
          ${threadEntries}
        </div>
      </div>
    `;
  }

  // Strip duplicate closing signature if already added manually at end of message, since official studio footer renders logo + signature
  const trimmedMsg = message.trim();

  // Normalize message HTML
  const formattedMessage = trimmedMsg.includes('<p>') || trimmedMsg.includes('<br>')
    ? trimmedMsg
    : trimmedMsg.split('\n\n').map((p) => `<p style="margin: 0 0 14px 0;">${p.replace(/\n/g, '<br>')}</p>`).join('');

  // Check if message already starts with a greeting
  const startsWithGreeting = /^\s*(<p>)?(Hi|Hello|Dear|Hey)\b/i.test(trimmedMsg);
  const greetingHtml = !startsWithGreeting && cleanRecipientName
    ? `<p style="margin: 0 0 16px 0; font-weight: 600; color: #0F172A;">Hello ${cleanRecipientName},</p>`
    : '';

  const bodyContent = `
    ${greetingHtml}
    <div style="font-size: 15px; color: #1E293B; line-height: 24px;">
      ${formattedMessage}
    </div>
    ${paymentQrHtml}
    ${attachmentsHtml}
    ${threadHtml}
  `;

  const html = EmailLayout({
    title: cleanSubject,
    previewText: trimmedMsg.replace(/<[^>]*>?/gm, '').slice(0, 100),
    content: bodyContent,
    showHeader: true,
    showFooter: true,
  });

  const plainMessage = trimmedMsg.replace(/<[^>]*>?/gm, '').trim();
  const textGreeting = !startsWithGreeting && cleanRecipientName ? `Hello ${cleanRecipientName},\n\n` : '';

  const text = `
${textGreeting}${plainMessage}

Regards,
Team LoopLayer Design
Professional Embroidery Digitizing & Vector Artwork Services
Email: orders@looplayerdesign.com
Website: www.looplayerdesign.com
  `.trim();

  return { subject: cleanSubject, html, text };
};

export default renderAdminReply;
