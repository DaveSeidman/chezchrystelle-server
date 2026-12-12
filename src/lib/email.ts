import PostalMime, { addressParser } from 'postal-mime';
import { Resend } from 'resend';

import { env } from '../config/env';

const resend = env.emailEnabled ? new Resend(env.RESEND_API_KEY) : null;

type EmailLineItem = {
  productId: unknown;
  quantity: number;
  lineTotal: number;
};

type EmailOrder = {
  _id?: unknown;
  status?: string;
  fulfillmentDate: string;
  notes: string;
  lineItems: EmailLineItem[];
  totals: {
    total: number;
  };
};

type EmailUser = {
  email: string;
  displayName: string;
};

type ForwardReceivedEmailInput =
  | {
      emailId: string;
      to: string | string[];
      passthrough?: true;
    }
  | ({
      emailId: string;
      to: string | string[];
      passthrough: false;
    } & ({ text: string; html?: string } | { text?: string; html: string }));

type VerifyReceivedEmailWebhookInput = {
  payload: string;
  id: string;
  timestamp: string;
  signature: string;
};

export function verifyReceivedEmailWebhook(input: VerifyReceivedEmailWebhookInput) {
  if (!resend || !env.RESEND_WEBHOOK_SECRET) {
    throw new Error('Received email webhook is not configured');
  }

  return resend.webhooks.verify({
    payload: input.payload,
    headers: {
      id: input.id,
      timestamp: input.timestamp,
      signature: input.signature
    },
    webhookSecret: env.RESEND_WEBHOOK_SECRET
  });
}

function renderOrderLines(order: EmailOrder, productNames: Record<string, string>) {
  const items = order.lineItems
    .map((item) => {
      const productName = productNames[String(item.productId)] ?? 'Product';
      return `<li>${productName} x ${item.quantity} - $${item.lineTotal.toFixed(2)}</li>`;
    })
    .join('');

  return `
    <p>Fulfillment date: <strong>${order.fulfillmentDate}</strong></p>
    <ul>${items}</ul>
    <p>Total: <strong>$${order.totals.total.toFixed(2)}</strong></p>
    <p>Notes: ${order.notes || 'None'}</p>
  `;
}

export async function forwardReceivedEmail(input: ForwardReceivedEmailInput) {
  if (!resend) {
    console.warn('Email disabled: skipping received email forward');
    return null;
  }

  const response =
    input.passthrough === false
      ? await forwardReceivedEmailWithIntro(input)
      : await forwardReceivedEmailWithReplyTo(resend, input);

  if (response.error) {
    throw new Error(`Received email forward failed: ${response.error.message}`);
  }

  return response.data;
}

async function forwardReceivedEmailWithReplyTo(client: Resend, input: Pick<ForwardReceivedEmailInput, 'emailId' | 'to'>) {
  const { data: email, error } = await client.emails.receiving.get(input.emailId);
  if (error) {
    throw new Error(`Received email lookup failed: ${error.message}`);
  }

  if (!email.raw?.download_url) {
    throw new Error('Raw email content is not available for this email');
  }

  const rawResponse = await fetch(email.raw.download_url);
  if (!rawResponse.ok) {
    throw new Error(`Failed to download raw email content: ${rawResponse.status}`);
  }

  const message = await PostalMime.parse(await rawResponse.arrayBuffer(), { attachmentEncoding: 'base64' });
  const replyTo = addressParser(email.reply_to?.filter(Boolean).join(', ') || email.from, { flatten: true })
    .flatMap((mailbox) => mailbox.address ? [mailbox.address] : []);

  return client.emails.send({
    from: env.EMAIL_FROM,
    to: input.to,
    subject: email.subject || '(no subject)',
    text: message.text || (message.html ? '' : '(No message body)'),
    html: message.html || undefined,
    replyTo: replyTo.length ? replyTo : undefined,
    attachments: message.attachments.map((attachment) => ({
      filename: attachment.filename ?? undefined,
      content: attachment.content.toString(),
      contentType: attachment.mimeType,
      contentId: attachment.contentId?.replace(/^<|>$/g, '') || undefined
    }))
  });
}

async function forwardReceivedEmailWithIntro(input: Extract<ForwardReceivedEmailInput, { passthrough: false }>) {
  if (input.html) {
    return resend!.emails.receiving.forward({
      emailId: input.emailId,
      to: input.to,
      from: env.EMAIL_FROM,
      passthrough: false,
      html: input.html,
      ...(input.text ? { text: input.text } : {})
    });
  }

  if (!input.text) {
    throw new Error('Received email forward failed: text or html is required when passthrough is false');
  }

  return resend!.emails.receiving.forward({
    emailId: input.emailId,
    to: input.to,
    from: env.EMAIL_FROM,
    passthrough: false,
    text: input.text
  });
}

export async function sendContactEmail(
  input: { name: string; email?: string; phone?: string; message: string; newsletter: boolean; contactReason?: string },
  config: { contactEmail: string }
) {
  if (!resend) {
    console.warn('Email disabled: skipping contact email');
    return;
  }

  await resend.emails.send({
    from: env.EMAIL_FROM,
    to: [config.contactEmail],
    ...(input.email ? { replyTo: input.email } : {}),
    subject: `Chez Chrystelle contact form: ${input.name}`,
    html: `
      <p><strong>Name:</strong> ${input.name}</p>
      <p><strong>Email:</strong> ${input.email || 'Not provided'}</p>
      <p><strong>Phone:</strong> ${input.phone || 'Not provided'}</p>
      ${input.contactReason ? `<p><strong>Contact reason:</strong> ${input.contactReason}</p>` : ''}
      <p><strong>Newsletter:</strong> ${input.newsletter ? 'Yes' : 'No'}</p>
      <p><strong>Message:</strong></p>
      <p>${input.message}</p>
    `
  });
}

export async function sendOrderConfirmationEmail(input: {
  order: EmailOrder;
  user: EmailUser;
  config: { orderThanksMessage: string };
  productNames: Record<string, string>;
}) {
  if (!resend) {
    console.warn('Email disabled: skipping order confirmation email');
    return;
  }

  await resend.emails.send({
    from: env.EMAIL_FROM,
    to: [input.user.email],
    subject: 'Chez Chrystelle order received',
    html: `
      <p>Hi ${input.user.displayName},</p>
      <p>${input.config.orderThanksMessage}</p>
      ${renderOrderLines(input.order, input.productNames)}
    `
  });
}

export async function sendAdminOrderNotificationEmail(input: {
  order: EmailOrder;
  user: EmailUser;
  store: { name: string };
  config: { orderNotificationEmails: string[] };
  productNames: Record<string, string>;
}) {
  if (!resend) {
    console.warn('Email disabled: skipping admin order notification email');
    return;
  }

  if (!input.config.orderNotificationEmails.length) {
    return;
  }

  await resend.emails.send({
    from: env.EMAIL_FROM,
    to: input.config.orderNotificationEmails,
    subject: `New Chez Chrystelle order from ${input.user.displayName}`,
    html: `
      <p><strong>Customer:</strong> ${input.user.displayName} (${input.user.email})</p>
      <p><strong>Store:</strong> ${input.store.name}</p>
      <p><strong>Order ID:</strong> ${input.order._id}</p>
      ${renderOrderLines(input.order, input.productNames)}
    `
  });
}

export async function sendSignupNotificationEmail(input: {
  user: EmailUser;
  config: { signupNotificationEmails: string[] };
}) {
  if (!resend) {
    console.warn('Email disabled: skipping signup notification email');
    return;
  }

  if (!input.config.signupNotificationEmails.length) {
    return;
  }

  await resend.emails.send({
    from: env.EMAIL_FROM,
    to: input.config.signupNotificationEmails,
    subject: `New Chez Chrystelle signup: ${input.user.displayName}`,
    html: `
      <p>A new client signed up and is waiting for review.</p>
      <p><strong>Name:</strong> ${input.user.displayName}</p>
      <p><strong>Email:</strong> ${input.user.email}</p>
    `
  });
}

export async function sendOrderStatusEmail(input: {
  order: EmailOrder & { status: string };
  user: EmailUser;
  productNames: Record<string, string>;
}) {
  if (!resend) {
    console.warn('Email disabled: skipping order status email');
    return;
  }

  await resend.emails.send({
    from: env.EMAIL_FROM,
    to: [input.user.email],
    subject: `Chez Chrystelle order update: ${input.order.status}`,
    html: `
      <p>Hi ${input.user.displayName},</p>
      <p>Your order status is now <strong>${input.order.status}</strong>.</p>
      ${renderOrderLines(input.order, input.productNames)}
    `
  });
}
