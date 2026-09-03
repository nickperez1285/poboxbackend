jest.mock("../lib/foxit", () => ({
  isFoxitConfigured: jest.fn(() => true),
  generatePdfFromHtml: jest.fn(),
}));

const foxit = require("../lib/foxit");
const { buildReceiptHtml, formatAddress, generateDeliveryReceiptPdf } = require("../lib/deliveryReceipt");

describe("formatAddress", () => {
  it("joins address parts with commas", () => {
    expect(
      formatAddress({
        streetAddress: "123 Main St",
        city: "Austin",
        state: "TX",
        zipCode: "78701",
      }),
    ).toBe("123 Main St, Austin, TX, 78701");
  });

  it("omits empty parts", () => {
    expect(formatAddress({ city: "Austin", state: "TX" })).toBe("Austin, TX");
  });
});

describe("buildReceiptHtml", () => {
  it("includes customer, partner, and package details", () => {
    const html = buildReceiptHtml({
      customerName: "Alice",
      customerEmail: "alice@test.com",
      partnerName: "Shop A",
      partnerAddress: "123 Main St, Austin, TX 78701",
      packageCount: 2,
      deliveredAt: new Date("2026-09-02T18:30:00Z"),
      receiptId: "AB12CD34",
    });

    expect(html).toContain("Alice");
    expect(html).toContain("alice@test.com");
    expect(html).toContain("Shop A");
    expect(html).toContain("123 Main St, Austin, TX 78701");
    expect(html).toContain("2 packages");
    expect(html).toContain("AB12CD34");
  });
});

describe("generateDeliveryReceiptPdf", () => {
  beforeEach(() => {
    foxit.isFoxitConfigured.mockReturnValue(true);
    foxit.generatePdfFromHtml.mockResolvedValue(Buffer.from("pdf-bytes"));
  });

  it("returns null when Foxit is not configured", async () => {
    foxit.isFoxitConfigured.mockReturnValue(false);

    const result = await generateDeliveryReceiptPdf({
      customerName: "Alice",
      partnerName: "Shop A",
      packageCount: 1,
      deliveredAt: new Date(),
      receiptId: "TEST1234",
    });

    expect(result).toBeNull();
    expect(foxit.generatePdfFromHtml).not.toHaveBeenCalled();
  });

  it("generates a PDF buffer via Foxit", async () => {
    const result = await generateDeliveryReceiptPdf({
      customerName: "Alice",
      partnerName: "Shop A",
      packageCount: 1,
      deliveredAt: new Date(),
      receiptId: "TEST1234",
    });

    expect(result).toEqual(Buffer.from("pdf-bytes"));
    expect(foxit.generatePdfFromHtml).toHaveBeenCalledTimes(1);
    expect(foxit.generatePdfFromHtml.mock.calls[0][0]).toContain("Alice");
  });
});
