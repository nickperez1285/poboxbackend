const mockDocState = new Map();
const mockCollectionDocs = new Map();

const applyMerge = (existing, updates) => ({
  ...(existing || {}),
  ...(updates || {}),
});

jest.mock("../config/stripeConfig", () => ({
  getStripe: jest.fn(() => ({
    subscriptions: {
      retrieve: jest.fn().mockResolvedValue({
        id: "sub_test",
        status: "active",
        customer: "cus_test",
        current_period_end: 1893456000,
      }),
    },
  })),
}));

jest.mock("../controllers/createOneTimePayment", () => ({
  createOneTimePayment: jest.fn(),
}));

jest.mock("../lib/email", () => ({
  sendEmail: jest.fn(),
  adminInbox: "admin@example.com",
}));

jest.mock("../config/firebaseAdmin", () => {
  const admin = {
    firestore: {
      Timestamp: {
        fromDate: jest.fn((date) => ({
          toDate: () => date,
          toMillis: () => date.getTime(),
        })),
      },
      FieldValue: {
        serverTimestamp: jest.fn(() => ({ __serverTimestamp: true })),
      },
    },
  };

  const collectionRef = (path) => {
    const ref = {
      doc(id) {
        const docPath = `${path}/${id}`;
        return {
          async get() {
            const data = mockDocState.get(docPath);
            return { exists: data !== undefined, data: () => data };
          },
          async set(payload, options = {}) {
            const current = mockDocState.get(docPath);
            mockDocState.set(
              docPath,
              options.merge ? applyMerge(current, payload) : payload,
            );
          },
          collection(collectionName) {
            return collectionRef(`${docPath}/${collectionName}`);
          },
        };
      },
      async add(payload) {
        const existing = mockCollectionDocs.get(path) || [];
        existing.push(payload);
        mockCollectionDocs.set(path, existing);
        return { id: `generated-${existing.length}` };
      },
      async get() {
        const prefix = `${path}/`;
        const docs = [];
        mockDocState.forEach((data, docPath) => {
          if (docPath.startsWith(prefix) && !docPath.slice(prefix.length).includes("/")) {
            docs.push({
              id: docPath.slice(prefix.length),
              data: () => data,
            });
          }
        });
        return {
          docs,
          empty: docs.length === 0,
        };
      },
    };
    return ref;
  };

  const firestore = {
    collection: (path) => collectionRef(path),
  };

  return {
    admin,
    getFirestore: () => firestore,
  };
});

const { activateUserSubscription } =
  require("../controllers/checkoutController");

describe("preferred partner subscription payout tracking", () => {
  beforeEach(() => {
    mockDocState.clear();
    mockCollectionDocs.clear();
    delete process.env.RESEND_API_KEY;

    mockDocState.set("users/u1", {
      name: "Taylor Customer",
      email: "taylor@example.com",
      prefLocation: { id: "partner-1" },
    });
  });

  it("adds a paid subscriber to the preferred partner payout account", async () => {
    const result = await activateUserSubscription({
      id: "cs_paid_123",
      client_reference_id: "u1",
      customer_email: "taylor@example.com",
      customer: "cus_test",
      subscription: "sub_test",
    });

    expect(result.alreadyProcessed).toBe(false);
    expect(mockDocState.get("users/u1")).toEqual(
      expect.objectContaining({
        status: "active",
        prefLocation: { id: "partner-1" },
        lastCheckoutSessionId: "cs_paid_123",
      }),
    );

    expect(
      mockDocState.get("partners/partner-1/packageCounts/u1"),
    ).toEqual(
      expect.objectContaining({
        status: "active",
        name: "Taylor Customer",
        email: "taylor@example.com",
      }),
    );

    expect(mockCollectionDocs.get("partners/partner-1/activityLog")).toEqual([
      expect.objectContaining({
        type: "subscription",
        customerId: "u1",
        customerName: "Taylor Customer",
        packageCount: 0,
      }),
    ]);
  });
});
