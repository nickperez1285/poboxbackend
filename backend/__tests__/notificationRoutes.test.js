const express = require("express");
const request = require("supertest");

jest.mock("../middleware/firebaseAuth", () => ({
  requireAuth: (req, res, next) => {
    req.authUid = req.headers["x-test-uid"] || "test-user";
    req.auth = { uid: req.authUid, email: req.headers["x-test-email"] || "test@example.com" };
    next();
  },
  loadAuthContext: (req, res, next) => {
    req.isAdmin = req.headers["x-test-admin"] === "true";
    next();
  },
  requireAdmin: (req, res, next) => {
    if (!req.isAdmin) {
      return res.status(403).json({ message: "Admin access required" });
    }
    next();
  },
  requirePartnerAccount: (req, res, next) => next(),
  requireApprovedPartner: (req, res, next) => {
    const partnerId =
      req.body?.partnerId || req.params?.partnerId || req.query?.partnerId;
    if (partnerId && !req.isAdmin && req.authUid !== partnerId) {
      return res.status(403).json({ message: "Cannot act on behalf of another partner" });
    }
    req.partnerId = partnerId || req.authUid;
    req.partnerProfile = mockDocState.get(`partners/${req.authUid}`) || {};
    next();
  },
}));

const mockDocState = new Map();
const mockCollectionDocs = new Map();
const mockAuthUsers = new Map();

const applyMerge = (existing, updates) => {
  const next = { ...(existing || {}) };
  Object.entries(updates).forEach(([key, value]) => {
    if (value && typeof value === "object" && value.__delete) {
      delete next[key];
      return;
    }
    if (value && typeof value === "object" && Object.prototype.hasOwnProperty.call(value, "__increment")) {
      next[key] = (Number(existing?.[key]) || 0) + value.__increment;
      return;
    }
    if (value && typeof value === "object" && value.__serverTimestamp) {
      next[key] = value;
      return;
    }
    next[key] = value;
  });
  return next;
};

jest.mock("../config/firebaseAdmin", () => {
  const admin = {
    firestore: {
      FieldValue: {
        increment: jest.fn((v) => ({ __increment: v })),
        serverTimestamp: jest.fn(() => ({ __serverTimestamp: true })),
        delete: jest.fn(() => ({ __delete: true })),
      },
      Timestamp: {
        fromDate: jest.fn((d) => ({ toDate: () => d, toMillis: () => d.getTime() })),
        fromMillis: jest.fn((millis) => ({
          toDate: () => new Date(millis),
          toMillis: () => millis,
        })),
      }
    }
  };

  const getFirestore = () => ({
    doc: (path) => ({
      path,
      async get() {
        const data = mockDocState.get(path);
        return { exists: data !== undefined, data: () => data };
      },
      async set(payload, options = {}) {
        const current = mockDocState.get(path);
        const next = options.merge ? applyMerge(current, payload) : payload;
        mockDocState.set(path, next);
      },
      async update(payload) {
        const current = mockDocState.get(path) || {};
        mockDocState.set(path, applyMerge(current, payload));
      },
      get ref() {
        return {
          async update(payload) {
            const current = mockDocState.get(path) || {};
            mockDocState.set(path, applyMerge(current, payload));
          }
        };
      }
    }),
    async runTransaction(callback) {
      const writes = [];
      const result = await callback({
        get: (ref) => ref.get(),
        set: (ref, payload, options = {}) =>
          writes.push({ ref, payload, options }),
      });

      writes.forEach(({ ref, payload, options }) => {
        const current = mockDocState.get(ref.path);
        const next = options.merge ? applyMerge(current, payload) : payload;
        mockDocState.set(ref.path, next);
      });

      return result;
    },
    collection: (path) => ({
      async add(payload) {
        const existing = mockCollectionDocs.get(path) || [];
        existing.push(payload);
        mockCollectionDocs.set(path, existing);
      },
      async get() {
        const docs = [];
        mockDocState.forEach((data, docPath) => {
          if (
            docPath.startsWith(`${path.replace(/\/$/, "")}/`) &&
            docPath.split("/").length === 2
          ) {
            docs.push({
              id: docPath.split("/").pop(),
              data: () => data,
            });
          }
        });
        return { empty: docs.length === 0, docs };
      },
      where: (field, op, value) => {
        const query = {
          async get() {
            const matches = [];
            mockDocState.forEach((data, docPath) => {
              if (
                docPath.startsWith(`${path.replace(/\/$/, "")}/`) &&
                docPath.split("/").length === 2 &&
                data?.[field] === value
              ) {
                matches.push({
                  id: docPath.split("/").pop(),
                  data: () => data,
                  ref: {
                    async update(updates) {
                      mockDocState.set(docPath, applyMerge(data, updates));
                    },
                  },
                });
              }
            });
            return { empty: matches.length === 0, docs: matches };
          },
          limit: () => query,
        };
        return query;
      },
    })
  });

  return {
    admin,
    getAuth: () => ({
      verifyIdToken: jest.fn(),
      getUser: async (uid) => {
        const user = [...mockAuthUsers.values()].find(
          (authUser) => authUser.uid === uid,
        );
        if (!user) {
          const error = new Error("User not found");
          error.code = "auth/user-not-found";
          throw error;
        }
        return user;
      },
      getUserByEmail: async (email) => {
        const user = mockAuthUsers.get(email);
        if (!user) {
          const error = new Error("User not found");
          error.code = "auth/user-not-found";
          throw error;
        }
        return user;
      },
    }),
    getFirestore,
  };
});

jest.mock("../lib/deliveryReceipt", () => ({
  formatAddress: jest.fn(({ streetAddress, city, state, zipCode } = {}) =>
    [streetAddress, city, state, zipCode].filter(Boolean).join(", "),
  ),
  generateDeliveryReceiptPdf: jest.fn(async () => null),
}));

const { admin } = require("../config/firebaseAdmin");
const { generateDeliveryReceiptPdf } = require("../lib/deliveryReceipt");
const notificationRoutes = require("../routes/notificationRoutes");

const buildApp = () => {
  const app = express();
  app.use(express.json({ limit: "4.5mb" }));
  app.use("/api/notifications", notificationRoutes);
  return app;
};

const partnerRequest = (app) => ({
  post: (url) =>
    request(app).post(url).set("x-test-uid", "p1").set("x-test-email", "a@test.com"),
});

const customerRequest = (app) => ({
  post: (url) =>
    request(app).post(url).set("x-test-uid", "u1").set("x-test-email", "a@test.com"),
});

const adminRequest = (app) => ({
  post: (url) =>
    request(app)
      .post(url)
      .set("x-test-uid", "admin-1")
      .set("x-test-admin", "true")
      .set("x-test-email", "admin@porchpobox.com"),
});

beforeEach(() => {
  mockDocState.clear();
  mockCollectionDocs.clear();
  mockAuthUsers.clear();
  process.env.RESEND_API_KEY = "test-key";
  process.env.MAIL_FROM_EMAIL = "noreply@porchpobox.com";
  generateDeliveryReceiptPdf.mockReset();
  generateDeliveryReceiptPdf.mockResolvedValue(null);
  global.fetch = jest.fn(() => Promise.resolve({ ok: true, json: async () => ({}) }));
});

afterEach(() => {
  delete process.env.RESEND_API_KEY;
  delete process.env.MAIL_FROM_EMAIL;
});

describe("POST /login-account-type", () => {
  it("returns partner for a known partner profile", async () => {
    mockAuthUsers.set("partner@test.com", { uid: "partner-1" });
    mockDocState.set("partners/partner-1", { email: "partner@test.com" });

    const res = await request(buildApp())
      .post("/api/notifications/login-account-type")
      .send({ email: " Partner@Test.com " });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ accountType: "partner" });
  });

  it("returns customer for a known customer profile", async () => {
    mockAuthUsers.set("customer@test.com", { uid: "customer-1" });
    mockDocState.set("users/customer-1", { email: "customer@test.com" });

    const res = await request(buildApp())
      .post("/api/notifications/login-account-type")
      .send({ email: "customer@test.com" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ accountType: "customer" });
  });

  it("finds a partner profile by email when its Auth UID differs", async () => {
    mockAuthUsers.set("partner@test.com", { uid: "google-account" });
    mockDocState.set("partners/password-account", {
      email: "partner@test.com",
    });

    const res = await request(buildApp())
      .post("/api/notifications/login-account-type")
      .send({ email: "partner@test.com" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ accountType: "partner" });
  });

  it("reports whether a partner account supports password sign-in", async () => {
    mockAuthUsers.set("partner@test.com", {
      uid: "google-partner",
      providerData: [{ providerId: "google.com" }],
    });
    mockDocState.set("partners/google-partner", {
      email: "partner@test.com",
    });

    const res = await request(buildApp())
      .post("/api/notifications/login-account-type")
      .send({ email: "partner@test.com" });

    expect(res.body).toEqual({
      accountType: "partner",
      hasPasswordProvider: false,
    });
  });

  it("reports password sign-in for an email/password partner account", async () => {
    mockAuthUsers.set("partner@test.com", {
      uid: "password-partner",
      providerData: [{ providerId: "password" }],
    });
    mockDocState.set("partners/password-partner", {
      email: "partner@test.com",
    });

    const res = await request(buildApp())
      .post("/api/notifications/login-account-type")
      .send({ email: "partner@test.com" });

    expect(res.body).toEqual({
      accountType: "partner",
      hasPasswordProvider: true,
    });
  });

  it("finds admin accounts by their Auth email when the profile has no email field", async () => {
    mockAuthUsers.set("admin@test.com", {
      uid: "admin-1",
      email: "admin@test.com",
      providerData: [{ providerId: "google.com" }],
    });
    mockDocState.set("users/admin-1", { isAdmin: true });

    const res = await request(buildApp())
      .post("/api/notifications/login-account-type")
      .send({ email: "admin@test.com" });

    expect(res.body).toEqual({
      accountType: "admin",
      hasPasswordProvider: false,
    });
  });

  it("reports conflicting customer and partner profiles for one email", async () => {
    mockDocState.set("partners/partner-1", { email: "shared@test.com" });
    mockDocState.set("users/customer-1", { email: "shared@test.com" });

    const res = await request(buildApp())
      .post("/api/notifications/login-account-type")
      .send({ email: "shared@test.com" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ accountType: "conflict" });
  });

  it("does not reveal an account type for an unknown email", async () => {
    const res = await request(buildApp())
      .post("/api/notifications/login-account-type")
      .send({ email: "unknown@test.com" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ accountType: "unknown" });
  });

  it("rejects malformed email input", async () => {
    const res = await request(buildApp())
      .post("/api/notifications/login-account-type")
      .send({ email: "not-an-email" });

    expect(res.status).toBe(400);
  });
});

describe("POST /preferred-location", () => {
  it("emails a partner when a customer first selects their location", async () => {
    mockDocState.set("users/u1", {
      name: "Alice Rivera",
      email: "alice@example.com",
      packagesCheckedIn: 0,
    });
    mockDocState.set("partners/p1", {
      approved: true,
      businessName: "Main Street Shop",
      email: "partner@example.com",
      phoneNumber: "555-0100",
      firstName: "Jordan",
      lastName: "Lee",
      email: "partner@example.com",
    });

    const res = await customerRequest(buildApp())
      .post("/api/notifications/preferred-location")
      .send({ partnerId: "p1" });

    expect(res.status).toBe(200);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    const emailPayload = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(emailPayload.to).toBe("partner@example.com");
    expect(emailPayload.subject).toContain("Main Street Shop");
    expect(emailPayload.text).toContain("Alice Rivera");
    expect(emailPayload.text).toContain("accept or reject");
    expect(emailPayload.text).toContain("/partner");
    expect(emailPayload.html).toMatch(/href="https:\/\/[^"]+\/partner"/);
    expect(emailPayload.html).toContain(">Review Customer</a>");
    expect(mockDocState.get("users/u1").prefLocation.status).toBe("pending");
    expect(mockDocState.get("users/u1").prefLocation.partnerContactName).toBe(
      "Jordan Lee",
    );
  });

  it("does not resend the notification when the same preference is saved again", async () => {
    mockDocState.set("users/u1", {
      prefLocation: { id: "p1", businessName: "Main Street Shop" },
      packagesCheckedIn: 0,
    });
    mockDocState.set("partners/p1", {
      approved: true,
      businessName: "Main Street Shop",
      email: "partner@example.com",
    });

    const res = await customerRequest(buildApp())
      .post("/api/notifications/preferred-location")
      .send({ partnerId: "p1" });

    expect(res.status).toBe(200);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("allows repeated location changes before the first package check-in", async () => {
    mockDocState.set("users/u1", { packagesCheckedIn: 0 });
    mockDocState.set("partners/p2", {
      approved: true,
      businessName: "Oak Ave Post",
      streetAddress: "456 Oak Ave",
      city: "Beaverton",
      state: "OR",
      zipCode: "97005",
    });
    mockDocState.set("partners/p1", {
      approved: true,
      businessName: "Main Street Shop",
      email: "partner@example.com",
      phoneNumber: "555-0100",
    });

    const res = await customerRequest(buildApp())
      .post("/api/notifications/preferred-location")
      .send({ partnerId: "p2" });
    const secondRes = await customerRequest(buildApp())
      .post("/api/notifications/preferred-location")
      .send({ partnerId: "p1" });

    expect(res.status).toBe(200);
    expect(secondRes.status).toBe(200);
    expect(mockDocState.get("users/u1").prefLocation.id).toBe("p1");
    expect(mockDocState.get("users/u1").prefLocation.businessName).toBe("Main Street Shop");
    expect(mockDocState.get("users/u1").prefLocation.email).toBe(
      "partner@example.com",
    );
    expect(mockDocState.get("users/u1").prefLocation.phoneNumber).toBe(
      "555-0100",
    );
    expect(mockDocState.get("users/u1").prefLocationLockedUntil).toBeUndefined();
  });

  it("rejects location changes during the first-check-in lock", async () => {
    const lockedUntil = Date.now() + 10 * 24 * 60 * 60 * 1000;
    const existing = { id: "p1", businessName: "Main Street Shop" };
    mockDocState.set("users/u1", {
      packagesCheckedIn: 1,
      prefLocation: existing,
      prefLocationLockedUntil: admin.firestore.Timestamp.fromMillis(lockedUntil),
    });
    mockDocState.set("partners/p2", { approved: true, businessName: "Oak Ave Post" });

    const res = await customerRequest(buildApp())
      .post("/api/notifications/preferred-location")
      .send({ partnerId: "p2" });

    expect(res.status).toBe(423);
    expect(res.body.lockedUntil).toBe(new Date(lockedUntil).toISOString());
    expect(mockDocState.get("users/u1").prefLocation).toEqual(existing);
  });

  it("allows location changes after the first-check-in lock expires", async () => {
    mockDocState.set("users/u1", {
      packagesCheckedIn: 1,
      prefLocation: { id: "p1", businessName: "Main Street Shop" },
      prefLocationLockedUntil: admin.firestore.Timestamp.fromMillis(Date.now() - 1),
    });
    mockDocState.set("partners/p2", { approved: true, businessName: "Oak Ave Post" });

    const res = await customerRequest(buildApp())
      .post("/api/notifications/preferred-location")
      .send({ partnerId: "p2" });

    expect(res.status).toBe(200);
    expect(mockDocState.get("users/u1").prefLocation.id).toBe("p2");
  });

  it("lists pending and current customers for the signed-in partner", async () => {
    mockDocState.set("users/pending-1", {
      name: "Alice",
      email: "alice@example.com",
      phoneNumber: "555-0101",
      streetAddress: "10 Oak Street",
      city: "Portland",
      state: "OR",
      zipCode: "97201",
      status: "trial",
      packagesCheckedIn: 2,
      prefLocation: { id: "p1", status: "pending" },
    });
    mockDocState.set("users/current-1", {
      name: "Bob",
      email: "bob@example.com",
      phoneNumber: "555-0102",
      prefLocation: { id: "p1", status: "accepted" },
    });
    mockDocState.set("users/other-1", {
      name: "Charlie",
      prefLocation: { id: "p2", status: "pending" },
    });

    const res = await request(buildApp())
      .get("/api/notifications/partner-customers")
      .set("x-test-uid", "p1");

    expect(res.status).toBe(200);
    expect(res.body.map((customer) => customer.name)).toEqual(["Alice", "Bob"]);
    expect(res.body.map((customer) => customer.status)).toEqual([
      "pending",
      "accepted",
    ]);
    expect(res.body[0]).toMatchObject({
      email: "alice@example.com",
      phoneNumber: "555-0101",
      streetAddress: "10 Oak Street",
      city: "Portland",
      state: "OR",
      zipCode: "97201",
      accountStatus: "trial",
      packagesCheckedIn: 2,
    });
    expect(res.body[1]).toMatchObject({
      email: "bob@example.com",
      phoneNumber: "555-0102",
    });
  });

  it("accepts a pending customer and emails them the shipping address", async () => {
    mockDocState.set("partners/p1", {
      approved: true,
      businessName: "Main Street Shop",
      streetAddress: "123 Main St",
      city: "Portland",
      state: "OR",
      zipCode: "97201",
    });
    mockDocState.set("users/u1", {
      name: "Alice Rivera",
      email: "alice@example.com",
      prefLocation: {
        id: "p1",
        businessName: "Main Street Shop",
        streetAddress: "123 Main St",
        city: "Portland",
        state: "OR",
        zipCode: "97201",
        status: "pending",
      },
    });

    const res = await request(buildApp())
      .post("/api/notifications/partner-customers/u1/decision")
      .set("x-test-uid", "p1")
      .send({ decision: "accept" });

    expect(res.status).toBe(200);
    expect(mockDocState.get("users/u1").prefLocation).toMatchObject({
      id: "p1",
      status: "accepted",
      streetAddress: "123 Main St",
      city: "Portland",
      state: "OR",
      zipCode: "97201",
    });
    expect(global.fetch).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(payload.to).toBe("alice@example.com");
    expect(payload.text).toContain("123 Main St, Portland, OR, 97201");
  });

  it("rejects a pending customer and clears their location", async () => {
    mockDocState.set("users/u1", {
      email: "alice@example.com",
      prefLocation: { id: "p1", status: "pending" },
    });

    const res = await request(buildApp())
      .post("/api/notifications/partner-customers/u1/decision")
      .set("x-test-uid", "p1")
      .send({ decision: "reject" });

    expect(res.status).toBe(200);
    expect(mockDocState.get("users/u1").prefLocation).toBeUndefined();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("notifies the partner when an accepted customer requests pickup", async () => {
    mockDocState.set("users/u1", {
      name: "Alice Rivera",
      email: "alice@example.com",
      prefLocation: {
        id: "p1",
        status: "accepted",
      },
    });
    mockDocState.set("partners/p1/packageCounts/u1", {
      count: 2,
      name: "Alice Rivera",
    });
    mockDocState.set("partners/p1", {
      approved: true,
      firstName: "Jordan",
      businessName: "Main Street Shop",
      email: "partner@example.com",
      storeHours: "Mon-Fri | 9:00 AM – 5:00 PM",
    });

    const res = await customerRequest(buildApp())
      .post("/api/notifications/pickup-request")
      .send({ partnerId: "p1", pickupTime: "10:30" });

    expect(res.status).toBe(200);
    expect(
      mockDocState.get("partners/p1/packageCounts/u1").pickupRequestStatus,
    ).toBe("pending");
    expect(
      mockDocState.get("users/u1/packageHistory/p1").pickupRequestStatus,
    ).toBe("pending");
    expect(global.fetch).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(payload.to).toBe("partner@example.com");
    expect(payload.text).toContain("Alice Rivera wants to pick up 2 packages");
    expect(payload.text).toContain("10:30 AM");
    expect(payload.text).toContain("/partner");
  });

  it("rejects pickup requests for pending locations", async () => {
    mockDocState.set("users/u1", {
      prefLocation: { id: "p1", status: "pending" },
    });
    mockDocState.set("partners/p1", { approved: true });
    mockDocState.set("partners/p1/packageCounts/u1", { count: 1 });

    const res = await customerRequest(buildApp())
      .post("/api/notifications/pickup-request")
      .send({ partnerId: "p1", pickupTime: "10:30" });

    expect(res.status).toBe(403);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("rejects pickup times outside the partner operating hours", async () => {
    mockDocState.set("users/u1", {
      prefLocation: { id: "p1", status: "accepted" },
    });
    mockDocState.set("partners/p1", {
      approved: true,
      storeHours: "Mon-Fri | 9:00 AM – 5:00 PM",
    });
    mockDocState.set("partners/p1/packageCounts/u1", { count: 1 });

    const res = await customerRequest(buildApp())
      .post("/api/notifications/pickup-request")
      .send({ partnerId: "p1", pickupTime: "20:00" });

    expect(res.status).toBe(400);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

describe("POST /group-email", () => {
  it("sends the message and attachments only to approved partners", async () => {
    mockDocState.set("partners/p1", {
      approved: true,
      email: "approved@example.com",
    });
    mockDocState.set("partners/p2", {
      approved: false,
      email: "pending@example.com",
    });
    mockDocState.set("partners/p3", { approved: true });

    const attachments = [
      {
        filename: "partner-guide.pdf",
        content: Buffer.from("guide").toString("base64"),
        content_type: "application/pdf",
      },
    ];
    const res = await adminRequest(buildApp())
      .post("/api/notifications/group-email")
      .send({
        subject: "Partner update",
        html: "<p>Important information</p>",
        attachments,
      });

    expect(res.status).toBe(200);
      expect(res.body.sent).toBe(1);
    expect(res.body.skipped).toBe(1);
      expect(global.fetch).toHaveBeenCalledTimes(1);

    const sentPayloads = global.fetch.mock.calls.map(([, options]) =>
      JSON.parse(options.body),
    );
      expect(sentPayloads.map((payload) => payload.to)).toEqual(["approved@example.com"]);
    expect(sentPayloads[0].attachments).toEqual(attachments);
  });

  it("rejects invalid attachment counts", async () => {
    const attachments = Array.from({ length: 6 }, (_, index) => ({
      filename: `file-${index}.txt`,
      content: Buffer.from("file").toString("base64"),
      content_type: "text/plain",
    }));

    const res = await adminRequest(buildApp())
      .post("/api/notifications/group-email")
      .send({ subject: "Partner update", html: "<p>Message</p>", attachments });

    expect(res.status).toBe(400);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("rejects attachments larger than 3 MB", async () => {
    const oversizedContent = Buffer.alloc(3 * 1024 * 1024 + 1).toString(
      "base64",
    );
    const res = await adminRequest(buildApp())
      .post("/api/notifications/group-email")
      .send({
        subject: "Partner update",
        html: "<p>Message</p>",
        attachments: [
          {
            filename: "large.pdf",
            content: oversizedContent,
            content_type: "application/pdf",
          },
        ],
      });

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/no more than 3 MB/i);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

// ─── Package Check-In ────────────────────────────────────────────────────────

describe("POST /welcome", () => {
  it("includes the customer getting-started instructions", async () => {
    const res = await request(buildApp())
      .post("/api/notifications/welcome")
      .send({ name: "Alice", email: "alice@example.com" });

    expect(res.status).toBe(200);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(payload.to).toBe("alice@example.com");
    expect(payload.html).toContain("Choose your preferred Porch P.O. Box location.");
    expect(payload.html).toContain(
      "Await notification that your package has arrived.",
    );
    expect(payload.html).toContain(
      "Pick up your package during the listed partner hours.",
    );
    expect(payload.html).toContain("/profile");
  });
});

describe("POST /package-check-in", () => {
  it("returns 400 if required fields are missing", async () => {
    const res = await partnerRequest(buildApp()).post("/api/notifications/package-check-in").send({});
    expect(res.status).toBe(400);
  });

  it("sets first-time inactive user to trial and sends email", async () => {
    mockDocState.set("users/u1", { email: "a@test.com", status: "inactive", packagesCheckedIn: 0, notificationsEnabled: true });
    mockDocState.set("partners/p1", {
      packageCheckInCount: 0,
      email: "partner@example.com",
      phoneNumber: "555-123-4567",
      storeHours: "Monday-Friday: 9 AM-6 PM; Saturday: 10 AM-2 PM",
    });

    const res = await partnerRequest(buildApp()).post("/api/notifications/package-check-in").send({
      vendorName: "Shop A", partnerId: "p1",
      recipients: [{ id: "u1", name: "Alice", email: "a@test.com", packageCount: 1 }]
    });

    expect(res.status).toBe(200);
    expect(mockDocState.get("users/u1").status).toBe("trial");
    expect(mockDocState.get("users/u1").packagesCheckedIn).toBe(1);
    expect(mockDocState.get("partners/p1/packageCounts/u1").count).toBe(1);
    expect(mockDocState.get("partners/p1/packageCounts/u1").totalReceived).toBe(1);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    const emailPayload = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(emailPayload.html).toContain("partner@example.com");
    expect(emailPayload.html).toContain("555-123-4567");
    expect(emailPayload.text).toContain("Email: partner@example.com");
    expect(emailPayload.text).toContain("Phone: 555-123-4567");
    expect(emailPayload.html).toContain("Pickup hours:");
    expect(emailPayload.html).toContain("Choose Pickup Time");
    expect(emailPayload.html).toContain("/profile");
    expect(emailPayload.html).toContain(
      "select the time when you would like to pick up your package",
    );
    expect(emailPayload.html).not.toContain(
      "Contact Shop A during open hours to arrange pickup.",
    );
    expect(emailPayload.html).toContain(
      "Monday-Friday: 9 AM-6 PM; Saturday: 10 AM-2 PM",
    );
    expect(emailPayload.text).toContain(
      "Pickup hours:\nMonday-Friday: 9 AM-6 PM; Saturday: 10 AM-2 PM",
    );
    expect(emailPayload.text).toContain(
      "select the time when you would like to pick up your package",
    );
    expect(emailPayload.text).toContain("/profile");
    expect(mockDocState.get("users/u1").prefLocation).toEqual({
      id: "p1",
      businessName: "Shop A",
      streetAddress: "",
      city: "",
      state: "",
      zipCode: ""
    });
    expect(mockDocState.get("users/u1").firstPackageCheckedInAt.__serverTimestamp).toBe(true);
    expect(mockDocState.get("users/u1").prefLocationLockedUntil.toMillis()).toBeGreaterThan(Date.now());
  });

  it("sets prefLocation from partner document on first check-in when partner has address fields", async () => {
    mockDocState.set("users/u1", { email: "a@test.com", status: "trial", packagesCheckedIn: 0, notificationsEnabled: true });
    mockDocState.set("partners/p1", {
      packageCheckInCount: 0,
      businessName: "Main St Market",
      streetAddress: "10 Main St",
      city: "Austin",
      state: "TX",
      zipCode: "78701"
    });

    await partnerRequest(buildApp()).post("/api/notifications/package-check-in").send({
      vendorName: "Fallback Name",
      partnerId: "p1",
      recipients: [{ id: "u1", name: "Alice", email: "a@test.com", packageCount: 1 }]
    });

    expect(mockDocState.get("users/u1").prefLocation).toEqual({
      id: "p1",
      businessName: "Main St Market",
      streetAddress: "10 Main St",
      city: "Austin",
      state: "TX",
      zipCode: "78701"
    });
  });

  it("sets the first check-in partner as preferred even when the customer chose another location", async () => {
    const existing = {
      id: "p-other",
      businessName: "Other Shop",
      streetAddress: "99 Oak",
      city: "Dallas",
      state: "TX",
      zipCode: "75001"
    };
    mockDocState.set("users/u1", {
      email: "a@test.com",
      status: "active",
      packagesCheckedIn: 0,
      notificationsEnabled: true,
      prefLocation: existing
    });
    mockDocState.set("partners/p1", { packageCheckInCount: 0, businessName: "This Partner" });

    await partnerRequest(buildApp()).post("/api/notifications/package-check-in").send({
      vendorName: "This Partner",
      partnerId: "p1",
      recipients: [{ id: "u1", name: "Alice", email: "a@test.com", packageCount: 1 }]
    });

    expect(mockDocState.get("users/u1").prefLocation).toEqual({
      id: "p1",
      businessName: "This Partner",
      streetAddress: "",
      city: "",
      state: "",
      zipCode: ""
    });
    expect(mockDocState.get("users/u1").prefLocationLockedUntil.toMillis()).toBeGreaterThan(Date.now());
  });

  it("sets prefLocation on first check-in when prefLocation has no partner id", async () => {
    mockDocState.set("users/u1", {
      email: "a@test.com",
      status: "trial",
      packagesCheckedIn: 0,
      notificationsEnabled: true,
      prefLocation: { businessName: "stale", streetAddress: "" }
    });
    mockDocState.set("partners/p1", { packageCheckInCount: 0, businessName: "Real Partner", streetAddress: "1 Rd", city: "X", state: "YY", zipCode: "00000" });

    await partnerRequest(buildApp()).post("/api/notifications/package-check-in").send({
      vendorName: "Real Partner",
      partnerId: "p1",
      recipients: [{ id: "u1", name: "Alice", email: "a@test.com", packageCount: 1 }]
    });

    expect(mockDocState.get("users/u1").prefLocation.id).toBe("p1");
    expect(mockDocState.get("users/u1").prefLocation.businessName).toBe("Real Partner");
  });

  it("sets prefLocation when missing even if packagesCheckedIn was already > 0 (legacy / partial data)", async () => {
    mockDocState.set("users/u1", {
      email: "a@test.com",
      status: "trial",
      packagesCheckedIn: 2,
      notificationsEnabled: true
    });
    mockDocState.set("partners/p1", {
      packageCheckInCount: 0,
      business_name: "Snake Case Shop",
      street_address: "9 Elm St",
      city: "Dallas",
      state: "TX",
      zip_code: "75201"
    });

    await partnerRequest(buildApp()).post("/api/notifications/package-check-in").send({
      vendorName: "Snake Case Shop",
      partnerId: "p1",
      recipients: [{ id: "u1", name: "Alice", email: "a@test.com", packageCount: 1 }]
    });

    expect(mockDocState.get("users/u1").prefLocation).toEqual({
      id: "p1",
      businessName: "Snake Case Shop",
      streetAddress: "9 Elm St",
      city: "Dallas",
      state: "TX",
      zipCode: "75201"
    });
  });

  it("does not change prefLocation on second package check-in", async () => {
    const afterFirst = {
      id: "p1",
      businessName: "Shop A",
      streetAddress: "",
      city: "",
      state: "",
      zipCode: ""
    };
    mockDocState.set("users/u1", {
      email: "a@test.com",
      status: "trial",
      packagesCheckedIn: 1,
      notificationsEnabled: true,
      prefLocation: afterFirst
    });
    mockDocState.set("partners/p2", { packageCheckInCount: 0, businessName: "Other Location" });

    await partnerRequest(buildApp()).post("/api/notifications/package-check-in").send({
      vendorName: "Other Location",
      partnerId: "p2",
      recipients: [{ id: "u1", name: "Alice", email: "a@test.com", packageCount: 1 }]
    });

    expect(mockDocState.get("users/u1").prefLocation).toEqual(afterFirst);
  });

  it("sets already-trialed user to inactive on second check-in", async () => {
    mockDocState.set("users/u1", { email: "a@test.com", status: "trial", packagesCheckedIn: 1, notificationsEnabled: true });
    mockDocState.set("partners/p1", { packageCheckInCount: 1 });

    const res = await partnerRequest(buildApp()).post("/api/notifications/package-check-in").send({
      vendorName: "Shop A", partnerId: "p1",
      recipients: [{ id: "u1", name: "Alice", email: "a@test.com", packageCount: 1 }]
    });

    expect(res.status).toBe(200);
    expect(mockDocState.get("users/u1").status).toBe("inactive");
  });

  it("does not change status for active users", async () => {
    mockDocState.set("users/u1", { email: "a@test.com", status: "active", packagesCheckedIn: 5, notificationsEnabled: true });
    mockDocState.set("partners/p1", { packageCheckInCount: 5 });

    await partnerRequest(buildApp()).post("/api/notifications/package-check-in").send({
      vendorName: "Shop A", partnerId: "p1",
      recipients: [{ id: "u1", name: "Alice", email: "a@test.com", packageCount: 2 }]
    });

    expect(mockDocState.get("users/u1").status).toBe("active");
  });

  it("treats stale inactive users with future subscriptionEndsAt as active", async () => {
    const future = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    mockDocState.set("users/u1", {
      email: "a@test.com",
      status: "inactive",
      packagesCheckedIn: 5,
      notificationsEnabled: true,
      subscriptionEndsAt: admin.firestore.Timestamp.fromDate(future),
    });
    mockDocState.set("partners/p1", { packageCheckInCount: 5 });

    const res = await partnerRequest(buildApp()).post("/api/notifications/package-check-in").send({
      vendorName: "Shop A", partnerId: "p1",
      recipients: [{ id: "u1", name: "Mista Poom", email: "a@test.com", packageCount: 1 }]
    });

    expect(res.status).toBe(200);
    expect(mockDocState.get("users/u1").status).toBe("active");
    expect(mockDocState.get("partners/p1/packageCounts/u1").status).toBe("active");
  });

  it("skips email when notificationsEnabled is false", async () => {
    mockDocState.set("users/u1", { email: "a@test.com", status: "active", packagesCheckedIn: 1, notificationsEnabled: false });
    mockDocState.set("partners/p1", { packageCheckInCount: 1 });

    await partnerRequest(buildApp()).post("/api/notifications/package-check-in").send({
      vendorName: "Shop A", partnerId: "p1",
      recipients: [{ id: "u1", name: "Alice", email: "a@test.com", packageCount: 1 }]
    });

    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("always sends email on first check-in regardless of timing", async () => {
    // No lastCheckInEmailAt set — first time this user has been checked in
    mockDocState.set("users/u1", { email: "a@test.com", status: "trial", packagesCheckedIn: 0, notificationsEnabled: true });
    mockDocState.set("partners/p1/packageCounts/u1", { count: 0, totalReceived: 0, totalPickedUp: 0 }); // no lastCheckInEmailAt
    mockDocState.set("partners/p1", { packageCheckInCount: 0 });

    await partnerRequest(buildApp()).post("/api/notifications/package-check-in").send({
      vendorName: "Shop A", partnerId: "p1",
      recipients: [{ id: "u1", name: "Alice", email: "a@test.com", packageCount: 1 }]
    });

    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("skips duplicate email sent within 10 minutes", async () => {
    const recentTimestamp = { toMillis: () => Date.now() - 2 * 60 * 1000 }; // 2 min ago
    mockDocState.set("users/u1", { email: "a@test.com", status: "active", packagesCheckedIn: 1, notificationsEnabled: true });
    mockDocState.set("partners/p1/packageCounts/u1", { count: 1, totalReceived: 1, totalPickedUp: 0, lastCheckInEmailAt: recentTimestamp });
    mockDocState.set("partners/p1", { packageCheckInCount: 1 });

    await partnerRequest(buildApp()).post("/api/notifications/package-check-in").send({
      vendorName: "Shop A", partnerId: "p1",
      recipients: [{ id: "u1", name: "Alice", email: "a@test.com", packageCount: 1 }]
    });

    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("sends email again after 10 minutes have passed", async () => {
    const oldTimestamp = { toMillis: () => Date.now() - 15 * 60 * 1000 }; // 15 min ago
    mockDocState.set("users/u1", { email: "a@test.com", status: "active", packagesCheckedIn: 1, notificationsEnabled: true });
    mockDocState.set("partners/p1/packageCounts/u1", { count: 1, totalReceived: 1, totalPickedUp: 0, lastCheckInEmailAt: oldTimestamp });
    mockDocState.set("partners/p1", { packageCheckInCount: 1 });

    await partnerRequest(buildApp()).post("/api/notifications/package-check-in").send({
      vendorName: "Shop A", partnerId: "p1",
      recipients: [{ id: "u1", name: "Alice", email: "a@test.com", packageCount: 1 }]
    });

    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("correctly increments totalReceived on each check-in", async () => {
    mockDocState.set("users/u1", { email: "a@test.com", status: "active", packagesCheckedIn: 2, notificationsEnabled: true });
    mockDocState.set("partners/p1/packageCounts/u1", { count: 2, totalReceived: 2, totalPickedUp: 0 });
    mockDocState.set("partners/p1", { packageCheckInCount: 2 });

    await partnerRequest(buildApp()).post("/api/notifications/package-check-in").send({
      vendorName: "Shop A", partnerId: "p1",
      recipients: [{ id: "u1", name: "Alice", email: "a@test.com", packageCount: 3 }]
    });

    expect(mockDocState.get("partners/p1/packageCounts/u1").totalReceived).toBe(5);
    expect(mockDocState.get("partners/p1/packageCounts/u1").count).toBe(5);
  });

  it("handles multiple recipients in one call", async () => {
    mockDocState.set("users/u1", { email: "a@test.com", status: "active", packagesCheckedIn: 1, notificationsEnabled: true });
    mockDocState.set("users/u2", { email: "b@test.com", status: "active", packagesCheckedIn: 1, notificationsEnabled: true });
    mockDocState.set("partners/p1", { packageCheckInCount: 0 });

    const res = await partnerRequest(buildApp()).post("/api/notifications/package-check-in").send({
      vendorName: "Shop A", partnerId: "p1",
      recipients: [
        { id: "u1", name: "Alice", email: "a@test.com", packageCount: 1 },
        { id: "u2", name: "Bob", email: "b@test.com", packageCount: 2 }
      ]
    });

    expect(res.status).toBe(200);
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(mockDocState.get("partners/p1").packageCheckInCount).toBe(3);
  });
});

// ─── Package Delivery ─────────────────────────────────────────────────────────

describe("POST /package-delivery", () => {
  it("returns 400 if recipients are missing", async () => {
    const res = await partnerRequest(buildApp()).post("/api/notifications/package-delivery").send({});
    expect(res.status).toBe(400);
  });

  it("increments packagesDelivered and sets inactive on first delivery for non-active user", async () => {
    mockDocState.set("users/u1", { status: "trial", packagesDelivered: 0 });

    const res = await partnerRequest(buildApp()).post("/api/notifications/package-delivery").send({
      partnerId: "p1",
      recipients: [{ id: "u1", packageCount: 1 }],
    });

    expect(res.status).toBe(200);
    expect(mockDocState.get("users/u1").status).toBe("inactive");
    expect(mockDocState.get("users/u1").packagesDelivered).toBe(1);
  });

  it("decrements count on delivery so packages in stock is accurate", async () => {
    mockDocState.set("users/u1", { status: "active", packagesDelivered: 2 });
    mockDocState.set("partners/p1/packageCounts/u1", { count: 3, totalReceived: 3, totalPickedUp: 0 });

    await partnerRequest(buildApp()).post("/api/notifications/package-delivery").send({
      partnerId: "p1", partnerName: "Shop A",
      recipients: [{ id: "u1", name: "Alice", email: "a@test.com", packageCount: 2 }]
    });

    expect(mockDocState.get("partners/p1/packageCounts/u1").count).toBe(1);
    expect(mockDocState.get("partners/p1/packageCounts/u1").totalPickedUp).toBe(2);
  });

  it("does not change status for active users on delivery", async () => {
    mockDocState.set("users/u1", { status: "active", packagesDelivered: 3 });

    await partnerRequest(buildApp()).post("/api/notifications/package-delivery").send({
      partnerId: "p1",
      recipients: [{ id: "u1", packageCount: 1 }],
    });

    expect(mockDocState.get("users/u1").status).toBe("active");
  });

  it("sends first-delivery welcome email for non-active users", async () => {
    mockDocState.set("users/u1", { email: "a@test.com", name: "Alice", status: "trial", packagesDelivered: 0 });

    await partnerRequest(buildApp()).post("/api/notifications/package-delivery").send({
      partnerId: "p1",
      recipients: [{ id: "u1", name: "Alice", email: "a@test.com", packageCount: 1 }],
    });

    expect(global.fetch).toHaveBeenCalledTimes(1);
    const body = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(body.html).toContain("first package");
  });

  it("sends pickup email to active subscribers", async () => {
    mockDocState.set("users/u1", { email: "a@test.com", name: "Alice", status: "active", packagesDelivered: 2, notificationsEnabled: true });

    await partnerRequest(buildApp()).post("/api/notifications/package-delivery").send({
      partnerId: "p1",
      partnerName: "Shop A",
      recipients: [{ id: "u1", name: "Alice", email: "a@test.com", packageCount: 1 }],
    });

    expect(global.fetch).toHaveBeenCalledTimes(1);
    const body = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(body.to).toBe("a@test.com");
    expect(body.html).toContain("Package Picked Up!");
  });

  it("attaches delivery receipt PDF when Foxit generation succeeds", async () => {
    mockDocState.set("users/u1", { email: "a@test.com", name: "Alice", status: "active", packagesDelivered: 2, notificationsEnabled: true });
    generateDeliveryReceiptPdf.mockResolvedValue(Buffer.from("pdf-content"));

    await partnerRequest(buildApp()).post("/api/notifications/package-delivery").send({
      partnerId: "p1",
      partnerName: "Shop A",
      recipients: [{ id: "u1", name: "Alice", email: "a@test.com", packageCount: 1 }],
    });

    expect(generateDeliveryReceiptPdf).toHaveBeenCalledTimes(1);
    const body = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(body.attachments).toHaveLength(1);
    expect(body.attachments[0].filename).toMatch(/^porch-delivery-receipt-/);
    expect(body.attachments[0].content).toBe(Buffer.from("pdf-content").toString("base64"));
  });

  it("skips email when notifications are disabled", async () => {
    mockDocState.set("users/u1", { email: "a@test.com", status: "active", packagesDelivered: 2, notificationsEnabled: false });

    await partnerRequest(buildApp()).post("/api/notifications/package-delivery").send({
      partnerId: "p1",
      recipients: [{ id: "u1", name: "Alice", email: "a@test.com", packageCount: 1 }],
    });

    expect(global.fetch).not.toHaveBeenCalled();
  });
});

// ─── Partner Approved ─────────────────────────────────────────────────────────

describe("POST /partner-approved", () => {
  it("returns 400 if businessName or email missing", async () => {
    const res = await adminRequest(buildApp()).post("/api/notifications/partner-approved").send({ businessName: "Shop" });
    expect(res.status).toBe(400);
  });

  it("sends approval email to partner", async () => {
    const res = await adminRequest(buildApp()).post("/api/notifications/partner-approved").send({
      businessName: "Shop A", email: "shop@test.com"
    });

    expect(res.status).toBe(200);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    const body = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(body.to).toBe("shop@test.com");
    expect(body.html).toContain("approved");
  });

  it("sends referral reward email and grants 1 year when referredBy matches a user", async () => {
    mockDocState.set("users/referrer-1", {
      email: "referrer@test.com",
      name: "Jane",
      referralCode: "JA120525",
      status: "inactive"
    });

    const res = await adminRequest(buildApp()).post("/api/notifications/partner-approved").send({
      businessName: "Shop A", email: "shop@test.com", referredBy: "JA120525"
    });

    expect(res.status).toBe(200);
    // 2 emails: partner approval + referrer reward
    expect(global.fetch).toHaveBeenCalledTimes(2);
    const rewardBody = JSON.parse(global.fetch.mock.calls[1][1].body);
    expect(rewardBody.to).toBe("referrer@test.com");
    expect(rewardBody.html).toContain("free");

    const referrer = mockDocState.get("users/referrer-1");
    expect(referrer.status).toBe("active");
    expect(referrer.referralRewardGranted).toBe(true);
  });

  it("does not error if referredBy code does not match any user", async () => {
    const res = await adminRequest(buildApp()).post("/api/notifications/partner-approved").send({
      businessName: "Shop A", email: "shop@test.com", referredBy: "XX999999"
    });

    expect(res.status).toBe(200);
    expect(global.fetch).toHaveBeenCalledTimes(1); // only partner email
  });
});

// ─── Vendor Registration ──────────────────────────────────────────────────────

describe("POST /vendor-registration", () => {
  it("returns 400 if any required field is missing", async () => {
    const res = await partnerRequest(buildApp()).post("/api/notifications/vendor-registration").send({
      businessName: "Shop A"
    });
    expect(res.status).toBe(400);
  });

  it("rejects partner registration when the authenticated account is already a customer", async () => {
    mockDocState.set("users/p1", {
      email: "a@test.com",
      status: "active",
    });

    const res = await partnerRequest(buildApp())
      .post("/api/notifications/vendor-registration")
      .send({
        businessName: "Shop A",
        email: "a@test.com",
        phoneNumber: "5551234567",
        streetAddress: "123 Main St",
        city: "Springfield",
        state: "CA",
        zipCode: "90210",
      });

    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/already registered as a customer/i);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("sends two emails: admin alert and partner confirmation", async () => {
    const res = await partnerRequest(buildApp()).post("/api/notifications/vendor-registration").send({
      businessName: "Shop A", email: "a@test.com", phoneNumber: "5551234567",
      streetAddress: "123 Main St", city: "Springfield", state: "CA", zipCode: "90210"
    });

    expect(res.status).toBe(200);
    expect(global.fetch).toHaveBeenCalledTimes(2);
    const adminEmail = JSON.parse(global.fetch.mock.calls[0][1].body);
    const partnerEmail = JSON.parse(global.fetch.mock.calls[1][1].body);
    expect(adminEmail.to).toBe("contact@porchpobox.com");
    expect(partnerEmail.to).toBe("a@test.com");
  });
});

// ─── Referral ─────────────────────────────────────────────────────────────────

describe("POST /referral", () => {
  it("returns 400 if email is missing", async () => {
    const res = await request(buildApp()).post("/api/notifications/referral").send({});
    expect(res.status).toBe(400);
  });

  it("sends referral notification to admin", async () => {
    const res = await request(buildApp()).post("/api/notifications/referral").send({
      email: "referrer@test.com", additionalInfo: "Great local shop"
    });

    expect(res.status).toBe(200);
    const body = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(body.to).toBe("contact@porchpobox.com");
    expect(body.html).toContain("referrer@test.com");
  });
});

// ─── Missing env vars ─────────────────────────────────────────────────────────

describe("email env var validation", () => {
  it("returns 500 if RESEND_API_KEY is missing on partner approval", async () => {
    delete process.env.RESEND_API_KEY;

    const res = await adminRequest(buildApp()).post("/api/notifications/partner-approved").send({
      businessName: "Shop A", email: "shop@test.com"
    });

    expect(res.status).toBe(500);
  });
});
