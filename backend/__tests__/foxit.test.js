const {
  isFoxitConfigured,
  uploadHtml,
  createHtmlToPdfTask,
  pollTask,
  downloadDocument,
  generatePdfFromHtml,
} = require("../lib/foxit");

describe("foxit client", () => {
  beforeEach(() => {
    process.env.FOXIT_CLIENT_ID = "test-client-id";
    process.env.FOXIT_CLIENT_SECRET = "test-client-secret";
    process.env.FOXIT_API_HOST = "https://na1.fusion.foxit.com";
    global.fetch = jest.fn();
  });

  afterEach(() => {
    delete process.env.FOXIT_CLIENT_ID;
    delete process.env.FOXIT_CLIENT_SECRET;
    delete process.env.FOXIT_API_HOST;
  });

  describe("isFoxitConfigured", () => {
    it("returns true when credentials are set", () => {
      expect(isFoxitConfigured()).toBe(true);
    });

    it("returns false when credentials are missing", () => {
      delete process.env.FOXIT_CLIENT_ID;
      expect(isFoxitConfigured()).toBe(false);
    });
  });

  describe("uploadHtml", () => {
    it("uploads HTML and returns documentId", async () => {
      global.fetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ documentId: "doc-123" }),
      });

      const documentId = await uploadHtml("<html></html>", "receipt.html");

      expect(documentId).toBe("doc-123");
      expect(global.fetch).toHaveBeenCalledWith(
        "https://na1.fusion.foxit.com/pdf-services/api/documents/upload",
        expect.objectContaining({
          method: "POST",
          headers: {
            client_id: "test-client-id",
            client_secret: "test-client-secret",
          },
        }),
      );
    });
  });

  describe("createHtmlToPdfTask", () => {
    it("starts conversion and returns taskId", async () => {
      global.fetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ taskId: "task-456" }),
      });

      const taskId = await createHtmlToPdfTask("doc-123");

      expect(taskId).toBe("task-456");
      expect(global.fetch).toHaveBeenCalledWith(
        "https://na1.fusion.foxit.com/pdf-services/api/documents/create/pdf-from-html",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ documentId: "doc-123" }),
        }),
      );
    });
  });

  describe("pollTask", () => {
    it("returns completed task with resultDocumentId", async () => {
      global.fetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          status: "COMPLETED",
          resultDocumentId: "result-789",
        }),
      });

      const result = await pollTask("task-456");
      expect(result.resultDocumentId).toBe("result-789");
    });

    it("throws when task fails", async () => {
      global.fetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ status: "FAILED", message: "conversion error" }),
      });

      await expect(pollTask("task-456")).rejects.toThrow("Foxit task failed");
    });
  });

  describe("downloadDocument", () => {
    it("returns PDF bytes as a buffer", async () => {
      global.fetch.mockResolvedValueOnce({
        ok: true,
        arrayBuffer: async () => Uint8Array.from([1, 2, 3]).buffer,
      });

      const buffer = await downloadDocument("result-789");
      expect(buffer).toEqual(Buffer.from([1, 2, 3]));
    });
  });

  describe("generatePdfFromHtml", () => {
    it("runs upload, convert, poll, and download", async () => {
      global.fetch
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ documentId: "doc-123" }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ taskId: "task-456" }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            status: "COMPLETED",
            resultDocumentId: "result-789",
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          arrayBuffer: async () => Uint8Array.from([9, 8, 7]).buffer,
        });

      const pdf = await generatePdfFromHtml("<html></html>");
      expect(pdf).toEqual(Buffer.from([9, 8, 7]));
      expect(global.fetch).toHaveBeenCalledTimes(4);
    });
  });
});
