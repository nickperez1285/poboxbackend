const DEFAULT_HOST = "https://na1.fusion.foxit.com";
const POLL_INTERVAL_MS = 1500;
const MAX_POLL_ATTEMPTS = 40;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const getConfig = () => ({
  host: (process.env.FOXIT_API_HOST || DEFAULT_HOST).replace(/\/$/, ""),
  clientId: process.env.FOXIT_CLIENT_ID || "",
  clientSecret: process.env.FOXIT_CLIENT_SECRET || "",
});

const isFoxitConfigured = () => {
  const { clientId, clientSecret } = getConfig();
  return Boolean(clientId && clientSecret);
};

const authHeaders = () => {
  const { clientId, clientSecret } = getConfig();
  return {
    client_id: clientId,
    client_secret: clientSecret,
  };
};

const parseJson = async (response) => {
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const detail =
      body?.message || body?.error?.message || JSON.stringify(body) || response.statusText;
    throw new Error(`Foxit API error (${response.status}): ${detail}`);
  }
  return body;
};

const uploadHtml = async (html, filename = "document.html") => {
  const { host } = getConfig();
  const formData = new FormData();
  formData.append(
    "file",
    new Blob([html], { type: "text/html" }),
    filename,
  );

  const response = await fetch(`${host}/pdf-services/api/documents/upload`, {
    method: "POST",
    headers: authHeaders(),
    body: formData,
  });

  const body = await parseJson(response);
  if (!body?.documentId) {
    throw new Error("Foxit upload response missing documentId");
  }
  return body.documentId;
};

const createHtmlToPdfTask = async (documentId) => {
  const { host } = getConfig();
  const response = await fetch(
    `${host}/pdf-services/api/documents/create/pdf-from-html`,
    {
      method: "POST",
      headers: {
        ...authHeaders(),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ documentId }),
    },
  );

  const body = await parseJson(response);
  if (!body?.taskId) {
    throw new Error("Foxit HTML-to-PDF response missing taskId");
  }
  return body.taskId;
};

const pollTask = async (taskId) => {
  const { host } = getConfig();

  for (let attempt = 0; attempt < MAX_POLL_ATTEMPTS; attempt += 1) {
    const response = await fetch(`${host}/pdf-services/api/tasks/${taskId}`, {
      headers: authHeaders(),
    });
    const status = await parseJson(response);

    if (status.status === "COMPLETED") {
      if (!status.resultDocumentId) {
        throw new Error("Foxit task completed without resultDocumentId");
      }
      return status;
    }

    if (status.status === "FAILED") {
      throw new Error(
        `Foxit task failed: ${status.error?.message || status.message || "unknown error"}`,
      );
    }

    await sleep(POLL_INTERVAL_MS);
  }

  throw new Error(`Foxit task ${taskId} timed out after ${MAX_POLL_ATTEMPTS} polls`);
};

const downloadDocument = async (documentId) => {
  const { host } = getConfig();
  const response = await fetch(
    `${host}/pdf-services/api/documents/${documentId}/download`,
    { headers: authHeaders() },
  );

  if (!response.ok) {
    const detail = await response.text().catch(() => response.statusText);
    throw new Error(`Foxit download error (${response.status}): ${detail}`);
  }

  const arrayBuffer = await response.arrayBuffer();
  return Buffer.from(arrayBuffer);
};

const generatePdfFromHtml = async (html, filename = "document.html") => {
  const documentId = await uploadHtml(html, filename);
  const taskId = await createHtmlToPdfTask(documentId);
  const result = await pollTask(taskId);
  return downloadDocument(result.resultDocumentId);
};

module.exports = {
  isFoxitConfigured,
  uploadHtml,
  createHtmlToPdfTask,
  pollTask,
  downloadDocument,
  generatePdfFromHtml,
};
