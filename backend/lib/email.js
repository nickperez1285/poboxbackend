const resendApiUrl = "https://api.resend.com/emails";
const adminInbox = "contact@porchpobox.com";
const frontendUrl = process.env.FRONTEND_URL || "https://porchpobox.com";

const sendEmail = async ({ to, replyTo, subject, html, text, attachments }) => {
  const apiKey = process.env.RESEND_API_KEY;
  const from = `PorchPOBox <${process.env.MAIL_FROM_EMAIL || process.env.SMTP_FROM_EMAIL}>`;

  if (!apiKey) {
    throw new Error("Missing RESEND_API_KEY");
  }

  if (!from) {
    throw new Error("Missing MAIL_FROM_EMAIL or SMTP_FROM_EMAIL");
  }

  const payload = { from, to, subject };
  if (replyTo) payload.reply_to = replyTo;
  if (html) payload.html = html;
  if (text) payload.text = text;
  if (!html && !text) payload.text = "";
  if (attachments?.length) payload.attachments = attachments;

  const response = await fetch(resendApiUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const errorBody = await response.json().catch(() => null);
    console.error("Resend API error:", {
      status: response.status,
      errorBody,
      payload,
    });
    throw new Error(
      errorBody?.message ||
        errorBody?.error?.message ||
        `Resend API request failed with status ${response.status}`,
    );
  }
};

const htmlEmail = (body) =>
  `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;padding:0;background:#f4f4f4;font-family:Arial,sans-serif"><table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f4;padding:40px 0"><tr><td align="center"><table width="600" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 4px 16px rgba(0,0,0,0.08);max-width:600px;width:100%"><tr><td style="background:#121212;padding:28px 32px;text-align:center"><a href="${frontendUrl}" style="display:inline-block"><img src="https://porchpobox.com/porchlogo.png" alt="Porch P.O. Box home" style="height:56px;display:block;margin:0 auto;border:0" /></a></td></tr><tr><td style="padding:36px 32px;color:#222;font-size:15px;line-height:1.7">${body}</td></tr><tr><td style="background:#f8f8f8;border-top:1px solid #eee;padding:20px 32px;text-align:center"><a href="${frontendUrl}" style="display:inline-block"><img src="https://porchpobox.com/logo.png" alt="Porch P.O. Box home" style="height:48px;display:block;margin:0 auto 12px;border:0" /></a><p style="margin:0 0 4px;font-size:13px;color:#888">Porch P.O. Box &mdash; Convenient Package Receiving</p><p style="margin:0;font-size:13px"><a href="mailto:contact@porchpobox.com" style="color:#d4af37;text-decoration:none">contact@porchpobox.com</a></p></td></tr></table></td></tr></table></body></html>`;

module.exports = { sendEmail, htmlEmail, adminInbox, frontendUrl };
