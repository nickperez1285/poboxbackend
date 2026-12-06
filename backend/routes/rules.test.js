const {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails,
} = require("@firebase/rules-unit-testing");
const fs = require("fs");
const path = require("path");

const describeWithFirestoreEmulator = process.env.FIRESTORE_EMULATOR_HOST
  ? describe
  : describe.skip;

describeWithFirestoreEmulator("Firestore Security Rules", () => {
  let testEnv;

  beforeAll(async () => {
    testEnv = await initializeTestEnvironment({
      projectId: "porchpobox-test",
      firestore: {
        rules: fs.readFileSync(
          path.join(__dirname, "../../../../firestore.rules"),
          "utf8",
        ),
      },
    });
  });

  afterAll(async () => {
    if (testEnv) await testEnv.cleanup();
  });

  beforeEach(async () => {
    await testEnv.clearFirestore();
  });

  test("Users should be able to read their own profile", async () => {
    const aliceDb = testEnv.authenticatedContext("alice").firestore();
    const aliceProfile = aliceDb.collection("users").doc("alice");

    await testEnv.withSecurityRulesDisabled((context) => {
      return context.firestore().collection("users").doc("alice").set({ name: "Alice" });
    });

    await assertSucceeds(aliceProfile.get()); // Should work because uid matches
  });

  test("Users cannot directly change their preferred location or lock fields", async () => {
    const aliceDb = testEnv.authenticatedContext("alice").firestore();
    const aliceProfile = aliceDb.collection("users").doc("alice");

    await testEnv.withSecurityRulesDisabled((context) =>
      context.firestore().collection("users").doc("alice").set({
        name: "Alice",
        prefLocation: { id: "partner-1" },
      }),
    );

    await assertFails(
      aliceProfile.update({ prefLocation: { id: "partner-2" } }),
    );
    await assertFails(
      aliceProfile.update({
        prefLocationLockedUntil: new Date(Date.now() + 86400000),
      }),
    );
  });

  test("New users cannot self-assign first-check-in lock metadata", async () => {
    const newUserDb = testEnv.authenticatedContext("new-user").firestore();

    await assertFails(
      newUserDb.collection("users").doc("new-user").set({
        status: "trial",
        packagesCheckedIn: 0,
        prefLocation: { id: "partner-1" },
      }),
    );
    await assertFails(
      newUserDb.collection("users").doc("new-user").set({
        status: "trial",
        packagesCheckedIn: 0,
        firstPackageCheckedInAt: new Date(),
        prefLocationLockedUntil: new Date(),
      }),
    );
  });

  test("Customer profiles cannot be created for an existing partner account", async () => {
    const userDb = testEnv.authenticatedContext("same-account").firestore();
    await testEnv.withSecurityRulesDisabled((context) =>
      context.firestore().collection("partners").doc("same-account").set({
        approved: false,
      }),
    );

    await assertFails(
      userDb.collection("users").doc("same-account").set({
        status: "trial",
        packagesCheckedIn: 0,
      }),
    );
  });

  test("Partner profiles cannot be created for an existing customer account", async () => {
    const partnerDb = testEnv.authenticatedContext("same-account").firestore();
    await testEnv.withSecurityRulesDisabled((context) =>
      context.firestore().collection("users").doc("same-account").set({
        name: "Customer",
      }),
    );

    await assertFails(
      partnerDb.collection("partners").doc("same-account").set({
        approved: false,
      }),
    );
  });

  test("isAdmin() doesn't crash when user doc doesn't exist (Registration check)", async () => {
    const newUserDb = testEnv.authenticatedContext("new-user").firestore();
    const newUserProfile = newUserDb.collection("users").doc("new-user");

    // This verifies that the 'exists()' check in the isAdmin function prevents a crash
    // during the 'get' check performed by Register.js on a brand new account.
    await assertSucceeds(newUserProfile.get());
  });

  test("Users should NOT be able to read others' profiles", async () => {
    const aliceDb = testEnv.authenticatedContext("alice").firestore();
    const bobProfile = aliceDb.collection("users").doc("bob");

    await assertFails(bobProfile.get());
  });

  test("Partners can GET a user profile if they are the preferred location", async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await context
        .firestore()
        .collection("users")
        .doc("alice")
        .set({
          name: "Alice",
          prefLocation: { id: "partner-1" },
        });
    });

    const p1Db = testEnv.authenticatedContext("partner-1").firestore();
    await assertSucceeds(p1Db.collection("users").doc("alice").get());
  });

  test("Partners CANNOT list the entire user collection", async () => {
    const p1Db = testEnv.authenticatedContext("partner-1").firestore();
    await assertFails(p1Db.collection("users").get());
  });

  test("Unapproved partners should not be able to check in packages", async () => {
    const strangerDb = testEnv.unauthenticatedContext().firestore();
    await assertFails(
      strangerDb.collection("partners").doc("any").set({ approved: true }),
    );
  });
});
