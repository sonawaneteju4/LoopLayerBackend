import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import mongoose from 'mongoose';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '../.env') });

import {
  sendQuoteConfirmation,
  sendReplyEmail,
} from '../src/services/mail.service.js';

const TEST_RECIPIENT = 'sonawaneteju4@gmail.com';

async function run() {
  if (process.env.MONGODB_URI) {
    try {
      await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 3000 });
      console.log('Connected to MongoDB for logging.');
    } catch {
      console.log('MongoDB connection skipped/timed out; proceeding with direct SES dispatch.');
    }
  }

  console.log(`Starting test email dispatch to: ${TEST_RECIPIENT} using AWS SES...`);

  // 1. Quote Confirmation Test (Logo in Footer + "soon")
  console.log('\n--- 1. Sending Quote Confirmation (Logo Footer) ---');
  const quoteRes = await sendQuoteConfirmation({
    requestId: 'LLD-2026-000030',
    service: 'Embroidery Digitizing',
    turnaround: 'Rush (4-6 hrs)',
    isRush: true,
    createdAt: new Date(),
    customer: {
      firstName: 'Swapnil',
      lastName: '',
      email: TEST_RECIPIENT,
      phone: '+91 8087720342',
      country: 'India',
    },
    dimensions: {
      width: 3.5,
      height: 2.5,
      unit: 'in',
    },
    uploadedFiles: [{ filename: 'left-chest-logo.ai', size: 145000 }],
    projectRequirements: 'Left chest polo logo. Format: DST.',
  });
  console.log('Quote Confirmation:', quoteRes);

  // 2. Estimate & Pricing Email WITH Embedded Wise Payment QR Code
  console.log('\n--- 2. Sending Estimate & Pricing Email (With Wise QR + Formats EXP/CND/DST/PES/PEC) ---');
  const estimateRes = await sendReplyEmail({
    to: TEST_RECIPIENT,
    recipientName: 'Swapnil',
    subject: 'Embroidery Digitizing Estimate – Inquiry #LLD-2026-000030 | LoopLayer Design',
    message: `Hi Swapnil,

Thank you for sharing your design and embroidery specifications with LoopLayer Design.

We have completed the initial analysis of your submitted artwork. Based on our assessment, please find the estimated stitch count and applicable pricing below:

Design & Pricing Details
• Inquiry Reference: #LLD-2026-000030
• Design Name: Left Chest Crest
• Estimated Stitch Count: 8,500 Stitches
• Design Size: 3.5 × 2.5 in
• Digitizing Charges: $15 USD
• Deliverable Formats: EXP, CND, DST, PES & PEC

Payment Information
For your convenience, our Wise payment QR code is included below.
Once the payment is completed, kindly share the payment confirmation or transaction reference by replying to this email.

A Few Important Notes:
• The stitch count mentioned above is an approximate estimate and may vary slightly during final digitization based on stitch pathing, density, underlay, and design complexity.
• Our digitizing process focuses on manual stitch planning, appropriate underlay, density control, and sequencing to achieve reliable embroidery results.
• Minor revisions are included in our service at no additional charge, subject to the original design specifications.
• We will share the completed production-ready files once the order is processed.

We appreciate the opportunity to work with you and look forward to delivering quality embroidery digitizing services.

Thank you for choosing LoopLayer Design.`,
    includePaymentQr: true,
    relatedId: 'LLD-2026-000030',
    relatedType: 'Quote',
  });
  console.log('Estimate & Wise QR:', estimateRes);

  // 3. Payment Received – Digitizing Work in Progress
  console.log('\n--- 3. Sending Payment Received Confirmation ---');
  const paymentRes = await sendReplyEmail({
    to: TEST_RECIPIENT,
    recipientName: 'Swapnil',
    subject: 'Payment Received – Digitizing Work in Progress | Inquiry #LLD-2026-000030',
    message: `Hi Swapnil,

We are pleased to confirm that your payment has been successfully received.
Our team at LoopLayer Design has initiated the embroidery digitizing process for your submitted design.

Order Details:
• Inquiry Reference: #LLD-2026-000030
• Design Name: Left Chest Crest
• Estimated Stitch Count: 8,500 Stitches
• Design Size: 3.5 × 2.5 in
• Payment Status: Received
• Order Status: Digitizing in Progress

Our digitizing team is now working on the stitch pathing, underlay structure, density, and sequencing to ensure a production-ready embroidery file with optimal stitch quality and machine performance.
Once the digitizing process and quality checks are completed, we will share the final files with you through this email.

Thank you for choosing LoopLayer Design. We appreciate your trust in our services and look forward to delivering quality work.`,
    relatedId: 'LLD-2026-000030',
    relatedType: 'Quote',
  });
  console.log('Payment Confirmation:', paymentRes);

  console.log('\n=== ALL TEST EMAILS DISPATCHED SUCCESSFULLY ===');
  if (mongoose.connection.readyState === 1) {
    await mongoose.disconnect();
  }
}

run().catch((err) => {
  console.error('Test dispatch failed:', err);
  process.exit(1);
});
