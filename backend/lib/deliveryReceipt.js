const { generatePdfFromHtml, isFoxitConfigured } = require("./foxit");

const esc = (value) =>
  String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const formatAddress = ({ streetAddress, city, state, zipCode }) => {
  const parts = [streetAddress, city, state, zipCode].filter(Boolean);
  return parts.join(", ");
};

const buildReceiptHtml = ({
  customerName,
  customerEmail,
  partnerName,
  partnerAddress,
  packageCount,
  deliveredAt,
  receiptId,
}) => {
  const deliveredDate = deliveredAt.toLocaleDateString("en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
  });
  const deliveredTime = deliveredAt.toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
  });
  const packageLabel = packageCount === 1 ? "1 package" : `${packageCount} packages`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>Delivery Receipt</title>
  <style>
    @page { size: letter; margin: 0.75in; }
    body {
      font-family: Arial, Helvetica, sans-serif;
      color: #222;
      margin: 0;
      padding: 0;
      font-size: 14px;
      line-height: 1.5;
    }
    .header {
      background: #121212;
      color: #fff;
      padding: 24px 28px;
      border-radius: 8px;
      margin-bottom: 28px;
    }
    .header h1 {
      margin: 0 0 4px;
      font-size: 22px;
      color: #d4af37;
    }
    .header p { margin: 0; font-size: 13px; color: #ccc; }
    .meta {
      display: flex;
      justify-content: space-between;
      margin-bottom: 24px;
      font-size: 13px;
      color: #666;
    }
    table.details {
      width: 100%;
      border-collapse: collapse;
      margin-bottom: 28px;
    }
    table.details td {
      padding: 10px 14px;
      border-bottom: 1px solid #eee;
      vertical-align: top;
    }
    table.details td.label {
      background: #f8f5ea;
      font-weight: bold;
      width: 38%;
      color: #121212;
    }
    .confirmation {
      background: #f8f8f8;
      border: 1px solid #eee;
      border-radius: 8px;
      padding: 18px 20px;
      margin-bottom: 24px;
    }
    .confirmation p { margin: 0; }
    .footer {
      border-top: 1px solid #eee;
      padding-top: 16px;
      font-size: 12px;
      color: #888;
      text-align: center;
    }
  </style>
</head>
<body>
  <div class="header">
    <h1>Porch P.O. Box</h1>
    <p>Package Delivery Receipt</p>
  </div>

  <div class="meta">
    <span>Receipt #${esc(receiptId)}</span>
    <span>${esc(deliveredDate)} at ${esc(deliveredTime)}</span>
  </div>

  <div class="confirmation">
    <p>This confirms that <strong>${esc(packageLabel)}</strong> ${packageCount === 1 ? "was" : "were"} picked up by <strong>${esc(customerName || "Customer")}</strong> at <strong>${esc(partnerName || "Porch P.O. Box location")}</strong>.</p>
  </div>

  <table class="details">
    <tr>
      <td class="label">Customer</td>
      <td>${esc(customerName || "Customer")}${customerEmail ? `<br /><span style="color:#666;font-size:13px">${esc(customerEmail)}</span>` : ""}</td>
    </tr>
    <tr>
      <td class="label">Pickup Location</td>
      <td>${esc(partnerName || "Porch P.O. Box location")}${partnerAddress ? `<br /><span style="color:#666;font-size:13px">${esc(partnerAddress)}</span>` : ""}</td>
    </tr>
    <tr>
      <td class="label">Packages Delivered</td>
      <td>${esc(packageCount)}</td>
    </tr>
    <tr>
      <td class="label">Delivery Date</td>
      <td>${esc(deliveredDate)}</td>
    </tr>
    <tr>
      <td class="label">Delivery Time</td>
      <td>${esc(deliveredTime)}</td>
    </tr>
  </table>

  <div class="footer">
    Porch P.O. Box &mdash; Convenient Package Receiving<br />
    contact@porchpobox.com &bull; porchpobox.com
  </div>
</body>
</html>`;
};

const generateDeliveryReceiptPdf = async (receiptData) => {
  if (!isFoxitConfigured()) {
    return null;
  }

  const html = buildReceiptHtml(receiptData);
  const filename = `delivery-receipt-${receiptData.receiptId}.html`;
  return generatePdfFromHtml(html, filename);
};

module.exports = {
  buildReceiptHtml,
  formatAddress,
  generateDeliveryReceiptPdf,
};
