const express = require("express");
const crypto = require("crypto");
const { admin, getAuth, getFirestore } = require("../config/firebaseAdmin");
const { sendSMS, isSignalWireConfigured } = require("../lib/signalwireSms");
const {
  requireAuth,
  loadAuthContext,
  requireAdmin,
  requirePartnerAccount,
  requireApprovedPartner,
} = require("../middleware/firebaseAuth");

const router = express.Router();
const getDb = () => getFirestore();
const PREFERRED_LOCATION_LOCK_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_GROUP_EMAIL_ATTACHMENT_COUNT = 5;
const MAX_GROUP_EMAIL_ATTACHMENT_SIZE = 3 * 1024 * 1024;
const MAX_GROUP_EMAIL_TOTAL_ATTACHMENT_SIZE = 3 * 1024 * 1024;

const passwordProviderStatus = (authUser) => {
  const providers = authUser.providerData || [];
  return providers.length
    ? providers.some((provider) => provider.providerId === "password")
    : null;
};

const getAuthUserForUid = async (uid) => {
  try {
    return await getAuth().getUser(uid);
  } catch (error) {
    if (error.code === "auth/user-not-found") {
      return null;
    }
    throw error;
  }
};

const getPasswordProviderStatus = async (uid) => {
  const authUser = await getAuthUserForUid(uid);
  return authUser ? passwordProviderStatus(authUser) : null;
};

router.post("/login-account-type", async (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ message: "A valid email is required." });
  }

  try {
    const db = getDb();
    const [partnersByEmail, customersByEmail] = await Promise.all([
      db.collection("partners").where("email", "==", email).limit(2).get(),
      db.collection("users").where("email", "==", email).limit(2).get(),
    ]);

    const partnerCount = partnersByEmail.docs.length;
    const customerCount = customersByEmail.docs.length;
    if (partnerCount && customerCount) {
      return res.json({ accountType: "conflict" });
    }
    if (partnerCount > 1 || customerCount > 1) {
      return res.json({ accountType: "conflict" });
    }
    if (partnerCount) {
      const hasPasswordProvider = await getPasswordProviderStatus(
        partnersByEmail.docs[0].id,
      );
      return res.json({
        accountType: "partner",
        ...(hasPasswordProvider === null ? {} : { hasPasswordProvider }),
      });
    }
    if (customerCount) {
      const customerProfile = customersByEmail.docs[0];
      const hasPasswordProvider = await getPasswordProviderStatus(
        customerProfile.id,
      );
      return res.json({
        accountType: customerProfile.data()?.isAdmin === true
          ? "admin"
          : "customer",
        ...(hasPasswordProvider === null ? {} : { hasPasswordProvider }),
      });
    }

    const adminProfiles = await db
      .collection("users")
      .where("isAdmin", "==", true)
      .get();
    const matchingAdmins = [];
    for (const profile of adminProfiles.docs) {
      const authUser = await getAuthUserForUid(profile.id);
      if (authUser?.email?.trim().toLowerCase() === email) {
        matchingAdmins.push({ profile, authUser });
      }
    }
    if (matchingAdmins.length > 1) {
      return res.json({ accountType: "conflict" });
    }
    if (matchingAdmins.length === 1) {
      const { authUser, profile } = matchingAdmins[0];
      const hasPasswordProvider = passwordProviderStatus(authUser);
      return res.json({
        accountType: "admin",
        ...(hasPasswordProvider === null ? {} : { hasPasswordProvider }),
      });
    }

    let user;
    try {
      user = await getAuth().getUserByEmail(email);
    } catch (error) {
      if (error.code === "auth/user-not-found") {
        return res.json({ accountType: "unknown" });
      }
      throw error;
    }

    const [partnerDoc, customerDoc] = await Promise.all([
      db.doc(`partners/${user.uid}`).get(),
      db.doc(`users/${user.uid}`).get(),
    ]);

    const accountType = partnerDoc.exists
      ? "partner"
      : customerDoc.exists
        ? customerDoc.data()?.isAdmin === true
          ? "admin"
          : "customer"
        : "unknown";
    const hasPasswordProvider = passwordProviderStatus(user);
    return res.json({
      accountType,
      ...(hasPasswordProvider === null ? {} : { hasPasswordProvider }),
    });
  } catch (error) {
    console.error("Login account type lookup failed:", error);
    return res.status(500).json({ message: "Unable to check account type." });
  }
});

router.post("/preferred-location", requireAuth, async (req, res) => {
  const partnerId = String(req.body?.partnerId || "").trim();
  if (!partnerId) {
    return res.status(400).json({ message: "A partner location is required." });
  }

  try {
    const db = getDb();
    const userRef = db.doc(`users/${req.auth.uid}`);
    const partnerRef = db.doc(`partners/${partnerId}`);
    let preferredLocation;
    let partnerNotification = null;

    await db.runTransaction(async (transaction) => {
      partnerNotification = null;
      const [userSnap, partnerSnap] = await Promise.all([
        transaction.get(userRef),
        transaction.get(partnerRef),
      ]);

      if (!userSnap.exists) {
        const error = new Error("Customer profile was not found.");
        error.statusCode = 404;
        throw error;
      }

      if (!partnerSnap.exists || partnerSnap.data()?.approved !== true) {
        const error = new Error("This partner location is unavailable.");
        error.statusCode = 404;
        throw error;
      }

      const userData = userSnap.data();
      const partnerData = partnerSnap.data();
      const firstCheckInAt = timestampToDate(userData.firstPackageCheckedInAt);
      const lockedUntil =
        timestampToDate(userData.prefLocationLockedUntil) ||
        (firstCheckInAt
          ? new Date(firstCheckInAt.getTime() + PREFERRED_LOCATION_LOCK_MS)
          : null);

      if (lockedUntil && lockedUntil.getTime() > Date.now()) {
        const error = new Error(
          "Your preferred location is locked after your first package check-in.",
        );
        error.statusCode = 423;
        error.lockedUntil = lockedUntil.toISOString();
        throw error;
      }

      const address = partnerAddressFromPartnerDoc(partnerData);
      preferredLocation = {
        id: partnerId,
        ...([partnerData.firstName, partnerData.lastName].some(Boolean)
          ? {
              partnerContactName: [partnerData.firstName, partnerData.lastName]
                .filter(Boolean)
                .join(" "),
            }
          : {}),
        businessName: address.businessName || "Unknown Partner",
        streetAddress: address.streetAddress,
        city: address.city,
        state: address.state,
        zipCode: address.zipCode,
        email: String(partnerData.email || "").trim(),
        phoneNumber: String(partnerData.phoneNumber || partnerData.phone || "").trim(),
        status: "pending",
      };

      const currentPreferredPartnerId =
        typeof userData.prefLocation === "string"
          ? userData.prefLocation
          : userData.prefLocation?.id;
      if (currentPreferredPartnerId !== partnerId) {
        partnerNotification = {
          to: String(partnerData.email || "").trim(),
          partnerName: String(partnerData.firstName || "").trim(),
          businessName: preferredLocation.businessName,
          customerName: String(userData.name || "").trim(),
        };
      } else if (!userData.prefLocation?.status) {
        preferredLocation.status = "accepted";
      } else {
        preferredLocation.status = userData.prefLocation.status;
      }

      transaction.set(
        userRef,
        {
          prefLocation: preferredLocation,
          prefLocationLastChangedAt:
            admin.firestore.FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
    });

    if (partnerNotification?.to) {
      const customerLabel = partnerNotification.customerName || "A customer";
      const customerReference =
        partnerNotification.customerName || "this customer";
      try {
        const dashboardUrl = `${frontendUrl}/partner`;
        await sendEmail({
          to: partnerNotification.to,
          replyTo: adminInbox,
          subject: `${customerLabel} selected ${partnerNotification.businessName} as their preferred location`,
          html: htmlEmail(`
            <h2 style="margin:0 0 16px;color:#121212">New Customer Request</h2>
            <p>Hello ${esc(partnerNotification.partnerName || "Partner")},</p>
            <p><strong>${esc(customerLabel)}</strong> selected ${esc(partnerNotification.businessName)} as their preferred Porch P.O. Box location.</p>
            <p>Review the request and accept or reject ${esc(customerReference)} from your partner dashboard.</p>
            <p style="text-align:center;margin:28px 0">
              <a href="${esc(dashboardUrl)}" style="background:#d4af37;color:#121212;text-decoration:none;padding:12px 28px;border-radius:8px;font-weight:bold;font-size:15px">Review Customer</a>
            </p>
          `),
          text: `Hello ${partnerNotification.partnerName || "Partner"},\n\n${customerLabel} selected ${partnerNotification.businessName} as their preferred Porch P.O. Box location. Review the request in your partner dashboard and accept or reject the customer: ${dashboardUrl}\n\nPorch P.O. Box`,
        });
      } catch (emailError) {
        console.error("Preferred-location partner email failed:", emailError);
      }
    } else if (partnerNotification) {
      console.warn("Preferred-location partner email skipped: partner has no email.", {
        partnerId,
      });
    }

    return res.json({ success: true, prefLocation: preferredLocation });
  } catch (error) {
    if (error.statusCode === 423) {
      return res.status(423).json({
        message: error.message,
        lockedUntil: error.lockedUntil,
      });
    }
    if (error.statusCode === 404) {
      return res.status(404).json({ message: error.message });
    }
    console.error("Preferred location update failed:", error);
    return res.status(500).json({ message: "Unable to update preferred location." });
  }
});

router.post("/pickup-request", requireAuth, async (req, res) => {
  const partnerId = String(req.body?.partnerId || "").trim();
  const pickupTime = String(req.body?.pickupTime || "").trim();
  if (!partnerId) {
    return res.status(400).json({ message: "A partner location is required." });
  }
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(pickupTime)) {
    return res.status(400).json({
      message: "Choose a valid pickup time during the partner's operating hours.",
    });
  }

  try {
    const db = getDb();
    const customerRef = db.doc(`users/${req.auth.uid}`);
    const partnerPackageRef = db.doc(
      `partners/${partnerId}/packageCounts/${req.auth.uid}`,
    );
    const customerHistoryRef = db.doc(
      `users/${req.auth.uid}/packageHistory/${partnerId}`,
    );
    const [customerSnap, packageSnap, partnerSnap] = await Promise.all([
      customerRef.get(),
      partnerPackageRef.get(),
      db.doc(`partners/${partnerId}`).get(),
    ]);
    if (!customerSnap.exists || !partnerSnap.exists) {
      return res.status(404).json({ message: "Customer or partner was not found." });
    }

    const customer = customerSnap.data();
    const preferred = customer.prefLocation;
    if (
      preferred?.id !== partnerId ||
      (preferred?.status || "accepted") !== "accepted"
    ) {
      return res.status(403).json({
        message: "This location must be your accepted preferred location.",
      });
    }

    const packageData = packageSnap.exists ? packageSnap.data() : {};
    const partner = partnerSnap.data();
    if (!isPickupTimeWithinHours(pickupTime, partner.storeHours)) {
      return res.status(400).json({
        message:
          "Choose a pickup time within the partner's listed operating hours.",
      });
    }
    const waitingCount = Math.max(0, Number(packageData.count) || 0);
    if (waitingCount === 0) {
      return res.status(409).json({
        message: "There are no packages waiting for pickup at this location.",
      });
    }

    const requestedAt = packageData.pickupRequestedAt;
    const requestedMillis = requestedAt?.toMillis?.() || 0;
    if (requestedMillis && Date.now() - requestedMillis < 10 * 60 * 1000) {
      return res.status(429).json({
        message: "Your pickup request was already sent to the partner.",
      });
    }

    const requestUpdates = {
      pickupRequestedAt: admin.firestore.FieldValue.serverTimestamp(),
      pickupRequestStatus: "pending",
      pickupTime,
    };
    await Promise.all([
      partnerPackageRef.set(requestUpdates, { merge: true }),
      customerHistoryRef.set(requestUpdates, { merge: true }),
    ]);

    const partnerEmail = String(partner.email || "").trim();
    if (partnerEmail) {
      const customerName = customer.name || "A customer";
      const dashboardUrl = `${frontendUrl}/partner`;
      const pickupTimeLabel = formatPickupTime(pickupTime);
      try {
        await sendEmail({
          to: partnerEmail,
          replyTo: customer.email || adminInbox,
          subject: `${customerName} is ready to pick up ${waitingCount} package${waitingCount === 1 ? "" : "s"}`,
          html: htmlEmail(`
            <h2 style="margin:0 0 16px;color:#121212">Customer Pickup Request</h2>
            <p>Hello ${esc(partner.firstName || "Partner")},</p>
            <p><strong>${esc(customerName)}</strong> wants to pick up <strong>${waitingCount}</strong> package${waitingCount === 1 ? "" : "s"} from ${esc(partner.businessName || "your location")}.</p>
            <p><strong>Planned pickup time:</strong> ${esc(pickupTimeLabel)}</p>
            <p>Please have their package${waitingCount === 1 ? "" : "s"} ready during your listed pickup hours.</p>
            <p style="text-align:center;margin:28px 0">
              <a href="${esc(dashboardUrl)}" style="background:#d4af37;color:#121212;text-decoration:none;padding:12px 28px;border-radius:8px;font-weight:bold;font-size:15px">Open Partner Dashboard</a>
            </p>
          `),
          text: `Hello ${partner.firstName || "Partner"},\n\n${customerName} wants to pick up ${waitingCount} package${waitingCount === 1 ? "" : "s"} at ${pickupTimeLabel}. Open your partner dashboard: ${dashboardUrl}`,
        });
      } catch (emailError) {
        console.error("Pickup request partner email failed:", emailError);
      }
    }

    return res.json({ success: true, waitingCount });
  } catch (error) {
    console.error("Pickup request failed:", error);
    return res.status(500).json({ message: "Unable to notify the partner." });
  }
});

router.get(
  "/partner-customers",
  requireAuth,
  loadAuthContext,
  requireApprovedPartner,
  async (req, res) => {
    try {
      const partnerId = req.auth.uid;
      const snapshot = await getDb().collection("users").get();
      const customers = snapshot.docs
        .filter((customer) => customer.data()?.prefLocation?.id === partnerId)
        .map((customer) => {
          const data = customer.data();
          return {
            id: customer.id,
            name: data.name || "",
            email: data.email || "",
            phoneNumber: data.phoneNumber || "",
            streetAddress: data.streetAddress || "",
            city: data.city || "",
            state: data.state || "",
            zipCode: data.zipCode || "",
            accountStatus: getEffectiveUserStatus(data),
            authProvider: data.authProvider || "email",
            notificationsEnabled: data.notificationsEnabled !== false,
            packagesCheckedIn: Number(data.packagesCheckedIn) || 0,
            packagesDelivered: Number(data.packagesDelivered) || 0,
            createdAt: timestampToDate(data.createdAt)?.toISOString() || null,
            subscribedAt:
              timestampToDate(data.subscribedAt)?.toISOString() || null,
            subscriptionEndsAt:
              timestampToDate(data.subscriptionEndsAt)?.toISOString() || null,
            termsAccepted: data.termsAccepted === true,
            termsAcceptedAt:
              timestampToDate(data.termsAcceptedAt)?.toISOString() || null,
            termsVersion: data.termsVersion || "",
            status: data.prefLocation?.status || "accepted",
            requestedAt:
              timestampToDate(data.prefLocationLastChangedAt)?.toISOString() ||
              null,
            acceptedAt:
              timestampToDate(data.prefLocationAcceptedAt)?.toISOString() ||
              null,
          };
        })
        .sort((a, b) => {
          if (a.status !== b.status) return a.status === "pending" ? -1 : 1;
          return String(a.name).localeCompare(String(b.name));
        });

      return res.json(customers);
    } catch (error) {
      console.error("Partner customer lookup failed:", error);
      return res.status(500).json({ message: "Unable to load customers." });
    }
  },
);

router.post(
  "/partner-customers/:customerId/decision",
  requireAuth,
  loadAuthContext,
  requireApprovedPartner,
  async (req, res) => {
    const customerId = String(req.params.customerId || "").trim();
    const decision = String(req.body?.decision || "").trim().toLowerCase();
    if (!customerId || !["accept", "reject"].includes(decision)) {
      return res.status(400).json({
        message: "A customer and valid accept or reject decision are required.",
      });
    }

    try {
      const db = getDb();
      const partnerId = req.auth.uid;
      const customerRef = db.doc(`users/${customerId}`);
      const customerSnap = await customerRef.get();
      if (!customerSnap.exists) {
        return res.status(404).json({ message: "Customer profile was not found." });
      }

      const customerData = customerSnap.data();
      const location = customerData.prefLocation;
      if (
        location?.id !== partnerId ||
        (location?.status || "accepted") !== "pending"
      ) {
        return res.status(409).json({
          message:
            "This customer no longer has a pending request for your location.",
        });
      }

      const partnerSnap = await db.doc(`partners/${partnerId}`).get();
      const partnerData = partnerSnap.exists
        ? partnerSnap.data()
        : req.partnerProfile || {};
      if (decision === "accept") {
        await customerRef.update({
          prefLocation: {
            ...location,
            status: "accepted",
          },
          prefLocationAcceptedAt: admin.firestore.FieldValue.serverTimestamp(),
          prefLocationRejectedAt: admin.firestore.FieldValue.delete(),
        });

        const customerEmail = String(customerData.email || "").trim();
        if (customerEmail) {
          const address = partnerAddressFromPartnerDoc(partnerData);
          const formattedAddress = formatAddress(address);
          try {
            await sendEmail({
              to: customerEmail,
              replyTo: adminInbox,
              subject: `Your request to use ${address.businessName || "a Porch P.O. Box location"} was accepted`,
              html: htmlEmail(`
                <h2 style="margin:0 0 16px;color:#121212">You're Approved!</h2>
                <p>Hello ${esc(customerData.name || "there")},</p>
                <p><strong>${esc(address.businessName || "Your preferred location")}</strong> accepted your Porch P.O. Box location request.</p>
                <p>You can now use this shipping address:</p>
                ${address.partnerContactName ? `<p style="margin:0 0 4px"><strong>${esc(address.partnerContactName)}</strong></p>` : ""}
                <p style="padding:12px 16px;background:#f8f5ea;border-radius:8px;font-weight:bold">${esc(formattedAddress)}</p>
                <p style="text-align:center;margin:28px 0">
                  <a href="${esc(`${frontendUrl}/profile`)}" style="background:#d4af37;color:#121212;text-decoration:none;padding:12px 28px;border-radius:8px;font-weight:bold;font-size:15px">View My Location</a>
                </p>
              `),
              text: `Hello ${customerData.name || "there"},\n\n${address.businessName || "Your preferred location"} accepted your request. You can now use this shipping address:\n${formattedAddress}\n\nView your profile: ${frontendUrl}/profile`,
            });
          } catch (emailError) {
            console.error("Preferred-location acceptance email failed:", emailError);
          }
        }
      } else {
        await customerRef.update({
          prefLocation: admin.firestore.FieldValue.delete(),
          prefLocationRejectedAt: admin.firestore.FieldValue.serverTimestamp(),
          prefLocationAcceptedAt: admin.firestore.FieldValue.delete(),
        });
      }

      return res.json({
        success: true,
        status: decision === "accept" ? "accepted" : "rejected",
      });
    } catch (error) {
      console.error("Partner customer decision failed:", error);
      return res
        .status(500)
        .json({ message: "Unable to update customer status." });
    }
  },
);

const esc = (s) => String(s ?? "")
  .replace(/&/g, "&amp;")
  .replace(/</g, "&lt;")
  .replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;")
  .replace(/'/g, "&#39;");

function isPickupTimeWithinHours(pickupTime, storeHours) {
  const [hour, minute] = pickupTime.split(":").map(Number);
  const selected = hour * 60 + minute;
  const matches = [
    ...String(storeHours || "").matchAll(
      /(\d{1,2})(?::(\d{2}))?\s*(AM|PM)\s*[–-]\s*(\d{1,2})(?::(\d{2}))?\s*(AM|PM)/gi,
    ),
  ];
  const toMinutes = (rangeHour, rangeMinute, period) =>
    (Number(rangeHour) % 12) * 60 +
    Number(rangeMinute || 0) +
    (String(period).toUpperCase() === "PM" ? 12 * 60 : 0);

  return matches.some((match) => {
    const start = toMinutes(match[1], match[2], match[3]);
    let end = toMinutes(match[4], match[5], match[6]);
    if (end <= start) {
      end += 1440;
      return selected >= start || selected + 1440 <= end;
    }
    return selected >= start && selected <= end;
  });
}

function formatPickupTime(pickupTime) {
  const [hour, minute] = pickupTime.split(":").map(Number);
  const period = hour >= 12 ? "PM" : "AM";
  return `${hour % 12 || 12}:${String(minute).padStart(2, "0")} ${period}`;
}

/** True if the user has a saved preferred partner location (non-empty partner id). */
function userHasPreferredLocation(userData) {
  const pl = userData && userData.prefLocation;
  if (pl?.status === "pending") return false;
  const id = pl && pl.id;
  if (typeof id === "string" && id.length > 0) return true;
  // Firestore may deserialize document IDs as DocumentReference in some paths
  if (
    id &&
    typeof id === "object" &&
    typeof id.path === "string" &&
    id.path.includes("partners/")
  ) {
    return true;
  }
  return false;
}

/** Normalize partner profile fields (camelCase or legacy snake_case). */
function partnerAddressFromPartnerDoc(partnerData) {
  const p = partnerData || {};
  return {
    partnerContactName: [p.firstName || "", p.lastName || ""]
      .filter(Boolean)
      .join(" "),
    businessName: p.businessName || p.business_name || "",
    streetAddress: p.streetAddress || p.street_address || "",
    city: p.city || "",
    state: p.state || "",
    zipCode: p.zipCode || p.zip_code || "",
  };
}

const timestampToDate = (value) => {
  if (!value) return null;
  if (typeof value.toDate === "function") return value.toDate();
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

const hasActiveSubscription = (userData, nowMs = Date.now()) => {
  const endsAt = timestampToDate(userData?.subscriptionEndsAt);
  return Boolean(endsAt && endsAt.getTime() > nowMs);
};

const getEffectiveUserStatus = (userData, nowMs = Date.now()) => {
  const storedStatus = String(userData?.status || "")
    .trim()
    .toLowerCase();

  if (storedStatus === "active" || storedStatus === "member") return "active";
  if (hasActiveSubscription(userData, nowMs)) return "active";
  if (storedStatus === "trial") return "trial";
  return "inactive";
};

const {
  sendEmail,
  htmlEmail,
  adminInbox,
  frontendUrl,
} = require("../lib/email");
const {
  formatAddress,
  generateDeliveryReceiptPdf,
} = require("../lib/deliveryReceipt");

/** Helper to geocode a string address into {lat, lng} using Google Maps API. */
const geocodeAddress = async (address) => {
  const apiKey = process.env.GOOGLE_MAPS_API_KEY;
  if (!apiKey) {
    console.warn("[Geocoding] Missing GOOGLE_MAPS_API_KEY. Skipping.");
    return null;
  }
  try {
    const url = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(address)}&key=${apiKey}`;
    const response = await fetch(url);
    const data = await response.json();
    if (data.status === "OK" && data.results && data.results.length > 0) {
      return data.results[0].geometry.location;
    }
    console.error(
      `[Geocoding] Failed for "${address}":`,
      data.status,
      data.error_message || "",
    );
  } catch (err) {
    console.error(`[Geocoding] Network error for "${address}":`, err.message);
  }
  return null;
};

router.get(
  "/search-customers",
  requireAuth,
  loadAuthContext,
  requireApprovedPartner,
  async (req, res) => {
    const { q } = req.query;
    const partnerId = req.auth.uid;
    if (!q || String(q).trim().length < 1) return res.json([]);

    try {
      const db = getDb();
      const searchTerm = String(q).trim().toLowerCase();

      // Perform parallel prefix searches for both email and nameLower
      const [emailMatch, nameMatch] = await Promise.all([
        db
          .collection("users")
          .where("email", ">=", searchTerm)
          .where("email", "<=", searchTerm + "\uf8ff")
          .limit(10)
          .get(),
        db
          .collection("users")
          .where("nameLower", ">=", searchTerm)
          .where("nameLower", "<=", searchTerm + "\uf8ff")
          .limit(10)
          .get(),
      ]);

      // Use a Map to deduplicate results if a user matches both queries
      const userMap = new Map();
      emailMatch.docs.forEach((doc) => userMap.set(doc.id, doc));
      nameMatch.docs.forEach((doc) => userMap.set(doc.id, doc));

      const userDocs = Array.from(userMap.values()).slice(0, 15);

      const results = await Promise.all(
        userDocs.map(async (uDoc) => {
          const u = uDoc.data();
          const effectiveStatus = getEffectiveUserStatus(u);
          const countSnap = await db
            .doc(`partners/${partnerId}/packageCounts/${uDoc.id}`)
            .get();
          const c = countSnap.exists ? countSnap.data() : {};

          return {
            id: uDoc.id,
            name: u.name || "",
            email: u.email || "",
            status: effectiveStatus,
            phoneNumber: u.phoneNumber || "",
            streetAddress: u.streetAddress || "",
            city: u.city || "",
            state: u.state || "",
            zipCode: u.zipCode || "",
            packageCount: Number(c.count) || 0,
            totalReceived: Number(c.totalReceived) || Number(c.count) || 0,
            totalPickedUp: Number(c.totalPickedUp) || 0,
          };
        }),
      );

      return res.json(results);
    } catch (error) {
      console.error("[search-customers] Error:", error);
      return res.status(500).json({ message: error.message });
    }
  },
);

router.post(
  "/test-email",
  requireAuth,
  loadAuthContext,
  requireAdmin,
  async (req, res) => {
    const { email } = req.body || {};

    // Production lockdown: disable test routes
    if (
      process.env.NODE_ENV === "production" &&
      process.env.ALLOW_DEBUG_IN_PROD !== "true"
    ) {
      return res
        .status(404)
        .json({ message: "Endpoint disabled in production" });
    }

    if (!email) return res.status(400).json({ message: "Missing email" });
    try {
      await sendEmail({
        to: email,
        replyTo: adminInbox,
        subject: "Porch P.O. Box — Email Test",
        html: htmlEmail(`
        <h2 style="margin:0 0 16px;color:#121212">Email Test</h2>
        <p>This is a test email from Porch P.O. Box. If you received this, email notifications are working correctly.</p>
      `),
      });
      return res
        .status(200)
        .json({ success: true, message: `Test email sent to ${email}` });
    } catch (error) {
      console.error("Test email failed:", error);
      return res.status(500).json({ message: error.message });
    }
  },
);

router.post(
  "/test-sms",
  requireAuth,
  loadAuthContext,
  requireAdmin,
  async (req, res) => {
    const { phoneNumber, message } = req.body || {};

    // Production lockdown: disable test routes
    if (
      process.env.NODE_ENV === "production" &&
      process.env.ALLOW_DEBUG_IN_PROD !== "true"
    ) {
      return res
        .status(404)
        .json({ message: "Endpoint disabled in production" });
    }

    if (!phoneNumber)
      return res.status(400).json({ message: "Missing phoneNumber" });

    console.log(`[SignalWire] Manual test trigger for ${phoneNumber}`);
    try {
      if (!isSignalWireConfigured()) {
        return res.status(500).json({
          message:
            "SignalWire is not configured. Set SIGNALWIRE_SPACE_URL, SIGNALWIRE_PROJECT_ID, SIGNALWIRE_API_TOKEN, and SIGNALWIRE_PHONE_NUMBER.",
        });
      }

      // SMS notifications are paused for now.
      // await sendSMS(
      //   phoneNumber,
      //   message || "Test message from Porch P.O. Box! 📦",
      // );
      return res.status(200).json({
        success: true,
        message: `Test request processed. Check your server logs for   results.`,
      });
    } catch (error) {
      console.error("Test SMS route crash:", error);
      return res.status(500).json({ message: error.message });
    }
  },
);

const validateVendorRegistration = (req, res, next) => {
  const {
    businessName,
    email,
    phoneNumber,
    streetAddress,
    city,
    state,
    zipCode,
  } = req.body || {};

  if (
    !businessName ||
    !email ||
    !phoneNumber ||
    !streetAddress ||
    !city ||
    !state ||
    !zipCode
  ) {
    return res
      .status(400)
      .json({ message: "Missing vendor registration fields" });
  }

  const tokenEmail = (req.auth.email || "").toLowerCase();
  if (tokenEmail !== String(email).toLowerCase()) {
    return res
      .status(403)
      .json({ message: "Email must match signed-in account" });
  }

  next();
};

router.get(
  "/partner-auth-status",
  requireAuth,
  loadAuthContext,
  async (req, res) => {
    try {
      const db = getDb();
      const uid = req.auth.uid;
      const email = String(req.auth.email || "").trim();

      const ownDoc = await db.collection("partners").doc(uid).get();
      if (ownDoc.exists) {
        return res.json({
          hasPartnerAccount: true,
          approved: ownDoc.data().approved === true,
        });
      }

      if (email) {
        const byEmail = await db
          .collection("partners")
          .where("email", "==", email)
          .limit(1)
          .get();
        if (!byEmail.empty && byEmail.docs[0].id !== uid) {
          return res.json({
            hasPartnerAccount: false,
            registeredWithDifferentAuth: true,
          });
        }
      }

      return res.json({
        hasPartnerAccount: false,
        registeredWithDifferentAuth: false,
      });
    } catch (error) {
      return res.status(500).json({ message: error.message });
    }
  },
);

router.post(
  "/vendor-registration",
  requireAuth,
  loadAuthContext,
  validateVendorRegistration,
  requirePartnerAccount,
  async (req, res) => {
    const { businessName, email, phoneNumber, streetAddress, city, state, zipCode } = req.body || {};

    try {
      const customerProfile = await getDb().doc(`users/${req.auth.uid}`).get();
      if (customerProfile.exists) {
        return res.status(409).json({
          message:
            "This email is already registered as a customer. Use a different email address for a partner account.",
        });
      }

      await sendEmail({
        to: adminInbox,
        replyTo: email,
        subject: `New Vendor Registration: ${esc(businessName)}`,
        html: htmlEmail(`
        <h2 style="margin:0 0 16px;color:#121212">New Vendor Registration</h2>
        <p>A new vendor has registered and is awaiting review.</p>
        <table cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;margin:16px 0">
          <tr><td style="padding:8px 12px;background:#f8f5ea;font-weight:bold;width:40%">Business Name</td><td style="padding:8px 12px;background:#fafafa">${esc(businessName)}</td></tr>
          <tr><td style="padding:8px 12px;background:#f8f5ea;font-weight:bold">Email</td><td style="padding:8px 12px;background:#fafafa">${esc(email)}</td></tr>
          <tr><td style="padding:8px 12px;background:#f8f5ea;font-weight:bold">Phone</td><td style="padding:8px 12px;background:#fafafa">${esc(phoneNumber)}</td></tr>
          <tr><td style="padding:8px 12px;background:#f8f5ea;font-weight:bold">Address</td><td style="padding:8px 12px;background:#fafafa">${esc(streetAddress)}, ${esc(city)}, ${esc(state)} ${esc(zipCode)}</td></tr>
        </table>
        <p style="text-align:center;margin:28px 0">
          <a href="https://porchpobox.com/admin" style="background:#d4af37;color:#121212;text-decoration:none;padding:12px 28px;border-radius:8px;font-weight:bold;font-size:15px">Review in Admin Portal</a>
        </p>
      `),
      });

      await sendEmail({
        to: email,
        replyTo: adminInbox,
        subject: "Porch P.O. Box — Vendor Request Received",
        html: htmlEmail(`
        <h2 style="margin:0 0 16px;color:#121212">Request Received, ${esc(businessName)}!</h2>
        <p>Thank you for applying to become a Porch P.O. Box vendor.</p>
        <p>Your registration has been received and is currently under review. We'll reach out once the review is complete.</p>
        <p style="color:#666;font-size:14px">Questions? Just reply to this email and we'll be happy to help.</p>
      `),
      });

      return res.status(200).json({ success: true });
    } catch (error) {
      return res
        .status(500)
        .json({ message: error.message || "Email delivery failed" });
    }
  },
);

router.post("/contact", async (req, res) => {
  const { name, email, message, subject } = req.body || {};

  if (!name || !email || !message) {
    return res.status(400).json({ message: "Missing contact form fields" });
  }

  try {
    await sendEmail({
      to: adminInbox,
      replyTo: email,
      subject: `New Contact Form Submission: ${esc(subject || "General Inquiry")}`,
      html: htmlEmail(`
        <h2 style="margin:0 0 16px;color:#121212">New Contact Form Submission</h2>
        <table cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;margin:16px 0">
          <tr><td style="padding:8px 12px;background:#f8f5ea;font-weight:bold;width:40%">Name</td><td style="padding:8px 12px;background:#fafafa">${esc(name)}</td></tr>
          <tr><td style="padding:8px 12px;background:#f8f5ea;font-weight:bold">Email</td><td style="padding:8px 12px;background:#fafafa">${esc(email)}</td></tr>
          <tr><td style="padding:8px 12px;background:#f8f5ea;font-weight:bold">Subject</td><td style="padding:8px 12px;background:#fafafa">${esc(subject || "General Inquiry")}</td></tr>
        </table>
        <p><strong>Message:</strong></p>
        <div style="padding:16px;background:#f9f9f9;border-radius:8px;border:1px solid #eee;white-space:pre-wrap;color:#333">${esc(message)}</div>
      `),
    });

    return res.status(200).json({ success: true });
  } catch (error) {
    return res
      .status(500)
      .json({ message: error.message || "Contact email delivery failed" });
  }
});

router.post("/welcome", async (req, res) => {
  const { name, email } = req.body || {};

  if (!email) {
    return res.status(400).json({ message: "Missing email" });
  }

  try {
    await sendEmail({
      to: email,
      replyTo: adminInbox,
      subject: "Welcome to Porch P.O. Box",
      html: htmlEmail(`
        <h2 style="margin:0 0 16px;color:#121212">Welcome, ${esc(name || "there")}!</h2>
        <p>Your Porch P.O. Box account has been created successfully.</p>
        <p>Your <strong>first package delivery is on us</strong> — no subscription needed to try the service.</p>
        <h3 style="color:#8a6a00;margin:24px 0 12px">How to get started</h3>
        <ol style="padding-left:22px;margin:0 0 24px;line-height:1.7">
          <li>Choose your preferred Porch P.O. Box location.</li>
          <li>Wait for the partner to accept you as their customer. You will receive confirmation by email and on your user profile.</li>
          <li>Your new Porch P.O. Box shipping address and contact information will appear after your partner accepts you.</li>
          <li>When shipping to your partner, include your name, “c/o Porch P.O. Box,” and the partner address.</li>
          <li>Await notification that your package has arrived.</li>
          <li>Pick up your package during the listed partner hours.</li>
        </ol>
        <p style="text-align:center;margin:28px 0">
          <a href="${frontendUrl}/profile" style="background:#d4af37;color:#121212;text-decoration:none;padding:12px 28px;border-radius:8px;font-weight:bold;font-size:15px">Choose My Location</a>
        </p>
        <p style="color:#666;font-size:14px">Questions? Just reply to this email and we'll be happy to help.</p>
      `),
    });

    return res.status(200).json({ success: true });
  } catch (error) {
    return res
      .status(500)
      .json({ message: error.message || "Welcome email delivery failed" });
  }
});

router.post("/referral", async (req, res) => {
  const { email, referralCode, additionalInfo } = req.body || {};

  if (!email) {
    return res.status(400).json({ message: "Referral email is required" });
  }

  try {
    let referrerName = null;
    if (referralCode) {
      try {
        const db = getDb();
        const referrerSnap = await db
          .collection("users")
          .where("referralCode", "==", referralCode.toUpperCase())
          .limit(1)
          .get();
        if (!referrerSnap.empty) {
          referrerName =
            referrerSnap.docs[0].data().name ||
            referrerSnap.docs[0].data().email ||
            null;
        }
      } catch (err) {
        console.error("Error looking up referral code:", err);
      }
    }

    await sendEmail({
      to: adminInbox,
      replyTo: email,
      subject: "New Porch P.O. Box Referral Submission",
      html: htmlEmail(`
        <h2 style="margin:0 0 16px;color:#121212">New Referral Submission</h2>
        <table cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;margin:16px 0">
          <tr><td style="padding:8px 12px;background:#f8f5ea;font-weight:bold;width:40%">Referral Email</td><td style="padding:8px 12px;background:#fafafa">${esc(email)}</td></tr>
          <tr><td style="padding:8px 12px;background:#f8f5ea;font-weight:bold">Referral Code</td><td style="padding:8px 12px;background:#fafafa">${referralCode ? `<strong>${esc(referralCode.toUpperCase())}</strong>${referrerName ? ` &mdash; submitted by <strong>${esc(referrerName)}</strong>` : " (code not matched to any user)"}` : "Not provided"}</td></tr>
          <tr><td style="padding:8px 12px;background:#f8f5ea;font-weight:bold">Additional Info</td><td style="padding:8px 12px;background:#fafafa">${esc(additionalInfo || "None provided")}</td></tr>
        </table>
      `),
    });

    return res.status(200).json({ success: true });
  } catch (error) {
    return res
      .status(500)
      .json({ message: error.message || "Referral email delivery failed" });
  }
});

router.post(
  "/partner-approved",
  requireAuth,
  loadAuthContext,
  requireAdmin,
  async (req, res) => {
    const {
      businessName,
      email,
      streetAddress,
      city,
      state,
      zipCode,
      referredBy,
    } = req.body || {};

    if (!businessName || !email) {
      return res
        .status(400)
        .json({ message: "Missing partner approval email fields" });
    }

    try {
      const db = getDb();
      // Find and update partner document with geocoded coordinates
      const partnerSnap = await db
        .collection("partners")
        .where("email", "==", email)
        .limit(1)
        .get();

      if (!partnerSnap.empty) {
        const partnerDoc = partnerSnap.docs[0];
        const fullAddress = `${streetAddress || ""}, ${city || ""}, ${state || ""} ${zipCode || ""}`;
        const coords = await geocodeAddress(fullAddress);

        const updateData = {
          approved: true,
          status: "active",
        };
        if (coords) {
          updateData.lat = coords.lat;
          updateData.lng = coords.lng;
        }
        await partnerDoc.ref.update(updateData);
      }

      // Send approval email to partner
      await sendEmail({
        to: email,
        replyTo: adminInbox,
        subject: "Welcome to Porch P.O. Box! Your Partner Account is Active 📦",
        html: htmlEmail(`
        <h2 style="margin:0 0 16px;color:#121212">Welcome to the Porch P.O. Box Network!</h2>
        <p>Hello <strong>${esc(businessName)}</strong>,</p>
        <p>We are excited to inform you that your application has been <strong>approved</strong> and your location is now <strong>active</strong> on the Porch P.O. Box network! Welcome to the community.</p>
        <hr style="border:none;border-top:1px solid #eee;margin:24px 0" />
        <h3 style="color:#d4af37;margin-bottom:12px">📋 Partner Quick-Start Guide</h3>
        <p style="font-size:14px;margin-bottom:16px">Follow these steps to start receiving packages and managing deliveries.</p>

        <table style="width:100%;border-collapse:collapse;font-size:14px;line-height:1.6">
          <tr>
            <td style="padding:10px 0;border-bottom:1px solid #f0f0f0;vertical-align:top;width:32px;font-weight:700;color:#d4af37">1.</td>
            <td style="padding:10px 0;border-bottom:1px solid #f0f0f0;vertical-align:top"><strong>Log In</strong> — Go to <a href="https://porchpobox.com/partner" style="color:#d4af37;text-decoration:none;font-weight:bold">porchpobox.com/partner</a> and sign in with the email and password you registered with. This is your Partner Dashboard.</td>
          </tr>
          <tr>
            <td style="padding:10px 0;border-bottom:1px solid #f0f0f0;vertical-align:top;font-weight:700;color:#d4af37">2.</td>
            <td style="padding:10px 0;border-bottom:1px solid #f0f0f0;vertical-align:top"><strong>Verify Your Hours &amp; Info</strong> — Click "Partner Profile" from your dashboard to review your hours, address, and contact info. Keeping these accurate helps customers find you.</td>
          </tr>
          <tr>
            <td style="padding:10px 0;border-bottom:1px solid #f0f0f0;vertical-align:top;font-weight:700;color:#d4af37">3.</td>
            <td style="padding:10px 0;border-bottom:1px solid #f0f0f0;vertical-align:top"><strong>Set Up Payment Info</strong> — In your Partner Profile, choose your preferred payout method (Venmo, Cash App, PayPal, or check). Payouts are processed monthly for active subscribers at your location.</td>
          </tr>
          <tr>
            <td style="padding:10px 0;border-bottom:1px solid #f0f0f0;vertical-align:top;font-weight:700;color:#d4af37">4.</td>
            <td style="padding:10px 0;border-bottom:1px solid #f0f0f0;vertical-align:top"><strong>When a Package Arrives</strong> — Click "Check In Packages" on your dashboard. Search for the customer by name and enter how many packages arrived. The customer is <em>automatically notified</em> by email.</td>
          </tr>
          <tr>
            <td style="padding:10px 0;border-bottom:1px solid #f0f0f0;vertical-align:top;font-weight:700;color:#d4af37">5.</td>
            <td style="padding:10px 0;border-bottom:1px solid #f0f0f0;vertical-align:top"><strong>Customer Pickup</strong> — When the customer arrives, verify their photo ID matches the name on the package. In the "Active Deliveries" section on your dashboard, check the box next to the customer and click "Mark Selected as Delivered."</td>
          </tr>
          <tr>
            <td style="padding:10px 0;border-bottom:1px solid #f0f0f0;vertical-align:top;font-weight:700;color:#d4af37">6.</td>
            <td style="padding:10px 0;border-bottom:1px solid #f0f0f0;vertical-align:top"><strong>Track Activity</strong> — Your dashboard shows a live Activity Log of all check-ins, deliveries, and new subscribers. You can also click "Info" next to any customer name to see their full history with your location.</td>
          </tr>
          <tr>
            <td style="padding:10px 0;vertical-align:top;font-weight:700;color:#d4af37">7.</td>
            <td style="padding:10px 0;vertical-align:top"><strong>View Earnings</strong> — Your Partner Profile includes a "Payout Tracking" section showing your current month earnings and payout history. For every customer that selects you as their "Porch PO Box" and pays for a subscription ,you will earn $20 per subscriber per month.</td>
          </tr>
          <tr>
            <td style="padding:10px 0;vertical-align:top;font-weight:700;color:#d4af37">8.</td>
            <td style="padding:10px 0;vertical-align:top"><strong>Sign Up for Delivery Notices</strong> — To ensure you never miss a package, sign up for free delivery notifications from the major carriers. This way you'll know when to expect deliveries for your customers.
              <br /><br />
              &nbsp;—&nbsp;
              <a href="https://www.ups.com/us/en/tracking/manage-delivery.page" style="color:#d4af37;font-weight:bold;text-decoration:none">UPS Delivery Manager</a><br />
              &nbsp;—&nbsp;
              <a href="https://www.fedex.com/en-us/delivery-manager.html" style="color:#d4af37;font-weight:bold;text-decoration:none">FedEx Delivery Manager</a>
            </td>
          </tr>
        </table>

        <hr style="border:none;border-top:1px solid #eee;margin:24px 0" />
        <h3 style="color:#d4af37;margin-bottom:12px">✅ Best Practices</h3>
        <ul style="padding-left:20px;font-size:14px;line-height:1.7">
          <li><strong>Mark packages delivered promptly</strong> — This keeps your package count accurate and helps customers get timely notifications.</li>
          <li><strong>Store packages securely indoors</strong> — Keep Porch P.O. Box packages in a safe, dry, indoor area away from public access.</li>
          <li><strong>Never open customer packages</strong> — Customer packages are private property. Do not open, inspect contents, or photograph them.</li>
          <li><strong>Place a small sign</strong> — A designated shelf or bin helps keep Porch P.O. Box packages organized and separate from store inventory.</li>
        </ul>

        <p style="text-align:center;margin:32px 0">
          <a href="https://porchpobox.com/partner" style="background:#121212;color:#fff;text-decoration:none;padding:14px 32px;border-radius:10px;font-weight:bold;font-size:16px;box-shadow:0 4px 12px rgba(0,0,0,0.15)">Access Your Dashboard</a>
        </p>
        <p style="color:#666;font-size:14px;margin-top:24px">If you have any questions, simply reply to this email. We're here to help you succeed!</p>
      `),
      });

      // Handle referral reward if a referral code was used
      if (referredBy) {
        try {
          const referrerSnap = await db
            .collection("users")
            .where("referralCode", "==", referredBy)
            .limit(1)
            .get();
          if (!referrerSnap.empty) {
            const referrerDoc = referrerSnap.docs[0];
            const referrer = referrerDoc.data();

            // Grant 1 year of free service
            const now = new Date();
            const oneYearFromNow = new Date(now);
            oneYearFromNow.setFullYear(oneYearFromNow.getFullYear() + 1);

            await referrerDoc.ref.update({
              status: "active",
              subscribedAt: admin.firestore.Timestamp.fromDate(now),
              subscriptionEndsAt:
                admin.firestore.Timestamp.fromDate(oneYearFromNow),
              referralRewardGranted: true,
              referralRewardGrantedAt:
                admin.firestore.FieldValue.serverTimestamp(),
            });

            // Send reward email to referrer
            if (referrer.email) {
              await sendEmail({
                to: referrer.email,
                replyTo: adminInbox,
                subject: "🎉 You've earned a FREE year of Porch P.O. Box!",
                html: htmlEmail(`
                <h2 style="margin:0 0 16px;color:#121212">You've Earned Free Service for a Year!</h2>
                <p>Hello ${esc(referrer.name || "there")},</p>
                <p>Great news! The business you referred &mdash; <strong>${esc(businessName)}</strong> &mdash; has just been approved as a Porch P.O. Box partner.</p>
                <p>As a thank you for your referral, you've been awarded <strong style="color:#1a7f37">one full year of free Porch P.O. Box service</strong>!</p>
                <p>Your subscription is now active through <strong>${oneYearFromNow.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" })}</strong>.</p>
                <p style="text-align:center;margin:28px 0">
                  <a href="https://porchpobox.com/profile" style="background:#d4af37;color:#121212;text-decoration:none;padding:12px 28px;border-radius:8px;font-weight:bold;font-size:15px">View My Profile</a>
                </p>
                <p style="color:#666;font-size:14px">Thank you for helping grow the Porch P.O. Box community!</p>
              `),
              });
            }
          }
        } catch (referralErr) {
          console.error("Referral reward error:", referralErr.message);
        }
      }

      return res.status(200).json({ success: true });
    } catch (error) {
      return res
        .status(500)
        .json({ message: error.message || "Partner approval email failed" });
    }
  },
);

router.post(
  "/package-check-in",
  requireAuth,
  loadAuthContext,
  requireApprovedPartner,
  async (req, res) => {
    const { vendorName, partnerId, recipients } = req.body || {};

    if (
      !vendorName ||
      !partnerId ||
      !Array.isArray(recipients) ||
      recipients.length === 0
    ) {
      return res
        .status(400)
        .json({ message: "Missing package check in recipients or partner ID" });
    }

    const invalidRecipient = recipients.find(
      (recipient) => !recipient?.id || !recipient?.packageCount,
    );
    if (invalidRecipient) {
      return res.status(400).json({
        message: "All package recipients must include id and packageCount",
      });
    }

    try {
      const db = getDb();
      const partnerRef = db.doc(`partners/${partnerId}`);
      const partnerSnap = await partnerRef.get();
      const partnerData = partnerSnap.exists ? partnerSnap.data() : {};
      const partnerEmail = String(partnerData.email || "").trim();
      const partnerPhone = String(
        partnerData.phoneNumber || partnerData.phone || "",
      ).trim();
      const partnerStoreHours = String(partnerData.storeHours || "").trim();
      const partnerContactHtml = [
        partnerEmail &&
          `<p style="margin:4px 0"><strong>Email:</strong> <a href="mailto:${esc(partnerEmail)}">${esc(partnerEmail)}</a></p>`,
        partnerPhone &&
          `<p style="margin:4px 0"><strong>Phone:</strong> <a href="tel:${esc(partnerPhone)}">${esc(partnerPhone)}</a></p>`,
      ]
        .filter(Boolean)
        .join("");
      const partnerContactText = [
        partnerEmail && `Email: ${partnerEmail}`,
        partnerPhone && `Phone: ${partnerPhone}`,
      ]
        .filter(Boolean)
        .join("\n");
      const now = Date.now();
      const TEN_MINUTES = 10 * 60 * 1000;

      const partnerPackageUpdates = recipients.map(async (recipient) => {
        const userRef = db.doc(`users/${recipient.id}`);
        const userSnap = await userRef.get();
        const userData = userSnap.exists ? userSnap.data() : {};
        const currentCheckedIn = Number(userData.packagesCheckedIn) || 0;
        const effectiveStatus = getEffectiveUserStatus(userData, now);

        const partnerPackageRef = db.doc(
          `partners/${partnerId}/packageCounts/${recipient.id}`,
        );
        const userPackageHistoryRef = db.doc(
          `users/${recipient.id}/packageHistory/${partnerId}`,
        );
        const packageCountSnap = await partnerPackageRef.get();
        const packageCountData = packageCountSnap.exists
          ? packageCountSnap.data()
          : {};
        const currentCount = Number(packageCountData.count) || 0;
        const currentTotalReceived =
          Number(packageCountData.totalReceived) || 0;
        const currentTotalPickedUp =
          Number(packageCountData.totalPickedUp) || 0;

        const userUpdates = {
          packagesCheckedIn: admin.firestore.FieldValue.increment(
            recipient.packageCount,
          ),
        };
        if (effectiveStatus === "active") {
          userUpdates.status = "active";
        } else {
          userUpdates.status = currentCheckedIn === 0 ? "trial" : "inactive";
        }

        const partnerAddress = partnerAddressFromPartnerDoc(partnerData);
        const checkedInLocation = {
          id: String(partnerId),
          ...(partnerAddress.partnerContactName
            ? { partnerContactName: partnerAddress.partnerContactName }
            : {}),
          businessName:
            partnerAddress.businessName || vendorName || "Unknown Partner",
          streetAddress: partnerAddress.streetAddress,
          city: partnerAddress.city,
          state: partnerAddress.state,
          zipCode: partnerAddress.zipCode,
        };

        // Send email if notifications enabled. Dedup only applies if they've been emailed before — always send on first check-in.
        const lastEmailAt =
          packageCountData.lastCheckInEmailAt?.toMillis?.() || 0;
        const isFirstCheckIn =
          !packageCountData.lastCheckInEmailAt ||
          packageCountData.lastCheckInEmailAt === null;
        const shouldSendEmail =
          recipient.email &&
          userData.notificationsEnabled !== false &&
          (isFirstCheckIn || now - lastEmailAt > TEN_MINUTES);

        if (shouldSendEmail) {
          try {
            await sendEmail({
              to: recipient.email,
              replyTo: adminInbox,
              subject: `YOU RECEIVED A PACKAGE @ ${vendorName}`,
              html: htmlEmail(`
              <h2 style="margin:0 0 16px;color:#121212">Your Package Has Arrived!</h2>
              <p>Hello ${recipient.name || "there"},</p>
              <p>A package has been checked in for you at <strong>${vendorName}</strong>.</p>
              <p>Visit your profile and select the time when you would like to pick up your package. Your selection will notify the partner.</p>
              <p style="text-align:center;margin:22px 0">
                <a href="${esc(`${frontendUrl}/profile`)}" style="background:#d4af37;color:#121212;text-decoration:none;padding:12px 28px;border-radius:8px;font-weight:bold;font-size:15px">Choose Pickup Time</a>
              </p>
              ${
                partnerStoreHours
                  ? `<div style="margin:16px 0;padding:14px;background:#fff8df;border-radius:8px"><p style="margin:0"><strong>Pickup hours:</strong> ${esc(partnerStoreHours)}</p></div>`
                  : ""
              }
              ${
                partnerContactHtml
                  ? `<div style="margin:20px 0;padding:14px;background:#f8f8f8;border-radius:8px"><p style="margin:0 0 8px"><strong>Partner contact</strong></p>${partnerContactHtml}</div>`
                  : ""
              }
              <p style="color:#666;font-size:14px">Questions? Just reply to this email and we'll be happy to help.</p>
            `),
              text: `Hello ${recipient.name || "there"},\n\nA package has been checked in for you at ${vendorName}.\nVisit your profile and select the time when you would like to pick up your package. Your selection will notify the partner:\n${frontendUrl}/profile${
                partnerStoreHours
                  ? `\n\nPickup hours:\n${partnerStoreHours}`
                  : ""
              }${
                partnerContactText
                  ? `\n\nPartner contact:\n${partnerContactText}`
                  : ""
              }\n\nQuestions? Just reply to this email and we'll be happy to help.`,
            });
            console.log(`Check-in email sent to ${recipient.email}`);
          } catch (emailErr) {
            console.error(
              `Package email to ${recipient.email} failed:`,
              emailErr.message,
            );
          }
        } else if (!recipient.email) {
          console.warn(
            `Recipient ${recipient.id} has no email — skipping notification`,
          );
        } else {
          console.log(
            `Skipping duplicate check-in email for ${recipient.email} — sent within last 10 minutes`,
          );
        }

        // Send SMS alert if notifications are enabled and number exists
        const userPhone = userData.phoneNumber || recipient.phoneNumber;
        if (
          userPhone &&
          userData.notificationsEnabled !== false &&
          (isFirstCheckIn || now - lastEmailAt > TEN_MINUTES)
        ) {
          // SMS notifications are paused for now.
          // await sendSMS(
          //   userPhone,
          //   `📦 Porch P.O. Box: A package has arrived for you at ${vendorName}! Pick it up during open hours.`,
          // );
        }

        await db.runTransaction(async (transaction) => {
          const latestUserSnap = await transaction.get(userRef);
          const latestUserData = latestUserSnap.exists
            ? latestUserSnap.data()
            : {};
          const hasPriorCheckIn =
            Boolean(latestUserData.firstPackageCheckedInAt) ||
            (Number(latestUserData.packagesCheckedIn) || 0) > 0;
          const transactionUpdates = { ...userUpdates };

          if (!hasPriorCheckIn) {
            transactionUpdates.prefLocation = checkedInLocation;
            transactionUpdates.firstPackageCheckedInAt =
              admin.firestore.FieldValue.serverTimestamp();
            transactionUpdates.prefLocationLockedUntil =
              admin.firestore.Timestamp.fromMillis(
                now + PREFERRED_LOCATION_LOCK_MS,
              );
            transactionUpdates.prefLocationLastChangedAt =
              admin.firestore.FieldValue.serverTimestamp();
          } else if (!userHasPreferredLocation(latestUserData)) {
            transactionUpdates.prefLocation = checkedInLocation;
          }

          transaction.set(userRef, transactionUpdates, { merge: true });
        });

        await Promise.all([
          partnerPackageRef.set(
            {
              count: currentCount + recipient.packageCount,
              totalReceived: currentTotalReceived + recipient.packageCount,
              totalPickedUp: currentTotalPickedUp,
              name: recipient.name || "Unnamed user",
              email: recipient.email || "",
              status: userUpdates.status || effectiveStatus,
              ...(shouldSendEmail
                ? {
                    lastCheckInEmailAt:
                      admin.firestore.FieldValue.serverTimestamp(),
                  }
                : {}),
            },
            { merge: true },
          ),
          userPackageHistoryRef.set(
            {
              partnerId,
              partnerName: vendorName || "Unknown Partner",
              totalReceived: currentTotalReceived + recipient.packageCount,
              totalPickedUp: currentTotalPickedUp,
              currentWaiting: currentCount + recipient.packageCount,
            },
            { merge: true },
          ),
          db.collection(`partners/${partnerId}/activityLog`).add({
            type: "check-in",
            customerId: recipient.id,
            customerName: recipient.name || "Unknown",
            customerEmail: recipient.email || "",
            packageCount: recipient.packageCount,
            timestamp: admin.firestore.FieldValue.serverTimestamp(),
          }),
        ]);
      });

      await Promise.all(partnerPackageUpdates);
      const totalNewPackages = recipients.reduce(
        (sum, r) => sum + r.packageCount,
        0,
      );
      await partnerRef.update({
        packageCheckInCount:
          admin.firestore.FieldValue.increment(totalNewPackages),
        activePackagesCount:
          admin.firestore.FieldValue.increment(totalNewPackages),
        lastActivityAt: admin.firestore.FieldValue.serverTimestamp(),
      });

      return res.status(200).json({ success: true });
    } catch (error) {
      return res.status(500).json({
        message: error.message || "Package check in email delivery failed",
      });
    }
  },
);

router.post(
  "/package-delivery",
  requireAuth,
  loadAuthContext,
  requireApprovedPartner,
  async (req, res) => {
    const { partnerId, partnerName, recipients } = req.body || {};

    if (!Array.isArray(recipients) || recipients.length === 0) {
      return res
        .status(400)
        .json({ message: "Missing package delivery recipients" });
    }

    const invalidRecipient = recipients.find(
      (recipient) => !recipient?.id || !recipient?.packageCount,
    );
    if (invalidRecipient) {
      return res.status(400).json({
        message: "All delivery recipients must include id and packageCount",
      });
    }

    try {
      const db = getDb();
      let partnerAddress = "";
      if (partnerId) {
        const partnerSnap = await db.doc(`partners/${partnerId}`).get();
        if (partnerSnap.exists) {
          const addr = partnerAddressFromPartnerDoc(partnerSnap.data());
          partnerAddress = formatAddress(addr);
        }
      }

      for (const recipient of recipients) {
        const userRef = db.doc(`users/${recipient.id}`);
        const userSnap = await userRef.get();
        const userData = userSnap.exists ? userSnap.data() : {};
        const currentDelivered = Number(userData.packagesDelivered) || 0;
        const effectiveStatus = getEffectiveUserStatus(userData);
        const updates = {
          packagesDelivered: admin.firestore.FieldValue.increment(
            recipient.packageCount,
          ),
        };

        if (effectiveStatus === "active") {
          updates.status = "active";
        } else if (currentDelivered === 0) {
          updates.status = "inactive";
        }

        const writes = [userRef.set(updates, { merge: true })];
        const deliveredAt = new Date();
        const receiptId = crypto.randomUUID().slice(0, 8).toUpperCase();
        const resolvedPartnerName =
          partnerName || partnerAddress || "your Porch P.O. Box location";
        const shouldNotify =
          recipient.email && userData.notificationsEnabled !== false;

        if (shouldNotify) {
          let receiptAttachment = null;
          try {
            const receiptPdf = await generateDeliveryReceiptPdf({
              customerName: recipient.name || userData.name || "Customer",
              customerEmail: recipient.email,
              partnerName: partnerName || "Porch P.O. Box location",
              partnerAddress,
              packageCount: recipient.packageCount,
              deliveredAt,
              receiptId,
            });
            if (receiptPdf) {
              receiptAttachment = {
                filename: `porch-delivery-receipt-${receiptId}.pdf`,
                content: receiptPdf.toString("base64"),
              };
            }
          } catch (receiptErr) {
            console.error(
              `[package-delivery] Receipt PDF failed for ${recipient.email}:`,
              receiptErr.message,
            );
          }

          const attachments = receiptAttachment ? [receiptAttachment] : undefined;

          if (effectiveStatus !== "active") {
            const plansUrl = `${process.env.FRONTEND_URL || "https://porchpobox.com"}/plans`;
            const isFirstDelivery = currentDelivered === 0;
            writes.push(
              sendEmail({
                to: recipient.email,
                replyTo: adminInbox,
                subject: isFirstDelivery
                  ? "Welcome to Porch P.O. Box \u2014 Your first delivery is complete!"
                  : `Your package has been picked up at ${resolvedPartnerName}`,
                html: htmlEmail(`
              <h2 style="margin:0 0 16px;color:#121212">${isFirstDelivery ? "Your First Delivery is Complete!" : "Package Picked Up!"}</h2>
              <p>Hello ${recipient.name || "there"},</p>
              ${
                isFirstDelivery
                  ? `<p>Your first package has been picked up &mdash; welcome to Porch P.O. Box!</p><p>We hope the experience was convenient. Subscribe to keep receiving packages:</p>`
                  : `<p>Your package has been picked up at <strong>${esc(resolvedPartnerName)}</strong>. Subscribe to keep using the service:</p>`
              }
              ${receiptAttachment ? `<p>Your delivery receipt is attached to this email for your records.</p>` : ""}
              <p style="text-align:center;margin:28px 0">
                <a href="${plansUrl}" style="background:#d4af37;color:#121212;text-decoration:none;padding:12px 28px;border-radius:8px;font-weight:bold;font-size:15px">View Plans</a>
              </p>
              <p style="color:#666;font-size:14px">Questions? Just reply to this email and we'll be happy to help.</p>
            `),
                attachments,
              }),
            );
          } else {
            writes.push(
              sendEmail({
                to: recipient.email,
                replyTo: adminInbox,
                subject: `Package picked up at ${resolvedPartnerName}`,
                html: htmlEmail(`
              <h2 style="margin:0 0 16px;color:#121212">Package Picked Up!</h2>
              <p>Hello ${recipient.name || "there"},</p>
              <p>Your ${recipient.packageCount === 1 ? "package has" : `${recipient.packageCount} packages have`} been picked up at <strong>${esc(resolvedPartnerName)}</strong>.</p>
              ${receiptAttachment ? `<p>Your delivery receipt is attached to this email for your records.</p>` : ""}
              <p style="color:#666;font-size:14px">Questions? Just reply to this email and we'll be happy to help.</p>
            `),
                attachments,
              }),
            );
          }
        }

        if (partnerId) {
          const partnerPackageRef = db.doc(
            `partners/${partnerId}/packageCounts/${recipient.id}`,
          );
          const userPackageHistoryRef = db.doc(
            `users/${recipient.id}/packageHistory/${partnerId}`,
          );
          const partnerPackageSnap = await partnerPackageRef.get();
          const partnerPackageData = partnerPackageSnap.exists
            ? partnerPackageSnap.data()
            : {};
          const currentCount = Number(partnerPackageData.count) || 0;
          const currentTotalReceived =
            Number(partnerPackageData.totalReceived) || 0;
          const currentTotalPickedUp =
            Number(partnerPackageData.totalPickedUp) || 0;
          const nextWaiting = Math.max(
            currentCount - recipient.packageCount,
            0,
          );

          writes.push(
            userPackageHistoryRef.set(
              {
                partnerId,
                partnerName:
                  partnerName || partnerPackageData.name || "Unknown Partner",
                totalPickedUp: currentTotalPickedUp + recipient.packageCount,
                currentWaiting: nextWaiting,
                pickupRequestedAt: null,
                pickupRequestStatus: null,
                pickupTime: null,
              },
              { merge: true },
            ),
            db.collection(`partners/${partnerId}/activityLog`).add({
              type: "delivery",
              customerId: recipient.id,
              customerName: recipient.name || "Unknown",
              customerEmail: recipient.email || "",
              packageCount: recipient.packageCount,
              timestamp: admin.firestore.FieldValue.serverTimestamp(),
            }),
            partnerPackageRef.set(
              {
                count: nextWaiting,
                totalPickedUp: currentTotalPickedUp + recipient.packageCount,
                lastCheckInEmailAt: null,
                pickupRequestedAt: null,
                pickupRequestStatus: null,
                pickupTime: null,
                status: updates.status || effectiveStatus,
                ...(nextWaiting <= 0 ? { holdForResubscribe: false } : {}),
              },
              { merge: true },
            ),
          );
        }

        await Promise.all(writes);
      }

      // Update aggregate partner stats for active packages and pickups
      const totalDelivered = recipients.reduce(
        (sum, r) => sum + r.packageCount,
        0,
      );
      await db.doc(`partners/${partnerId}`).update({
        activePackagesCount:
          admin.firestore.FieldValue.increment(-totalDelivered),
        packagePickupCount:
          admin.firestore.FieldValue.increment(totalDelivered),
        lastActivityAt: admin.firestore.FieldValue.serverTimestamp(),
      });

      return res.status(200).json({ success: true });
    } catch (error) {
      return res
        .status(500)
        .json({ message: error.message || "Package delivery update failed" });
    }
  },
);

router.post("/user-signup", requireAuth, async (req, res) => {
  const { name, email, authProvider } = req.body || {};
  if (!email) {
    return res.status(400).json({ message: "Missing email" });
  }

  const tokenEmail = (req.auth.email || "").toLowerCase();
  if (tokenEmail !== String(email).toLowerCase()) {
    return res
      .status(403)
      .json({ message: "Email must match signed-in account" });
  }

  try {
    const db = getDb();
    await db.collection("activityLog").add({
      type: "signup",
      userName: name || "Unknown",
      userEmail: email,
      authProvider: authProvider || "email",
      timestamp: admin.firestore.FieldValue.serverTimestamp(),
    });
    return res.status(200).json({ success: true });
  } catch (error) {
    console.error("Failed to write signup log:", error);
    return res
      .status(500)
      .json({ message: error.message || "Failed to log signup" });
  }
});

router.post(
  "/group-email",
  requireAuth,
  loadAuthContext,
  requireAdmin,
  express.json({ limit: "4.5mb" }),
  async (req, res) => {
    const { subject, html } = req.body || {};

    if (
      typeof subject !== "string" ||
      !subject.trim() ||
      typeof html !== "string" ||
      !html.trim()
    ) {
      return res
        .status(400)
        .json({ message: "Subject and HTML body are required" });
    }

    const rawAttachments = req.body.attachments ?? [];
    if (
      !Array.isArray(rawAttachments) ||
      rawAttachments.length > MAX_GROUP_EMAIL_ATTACHMENT_COUNT
    ) {
      return res.status(400).json({
        message: `Attach no more than ${MAX_GROUP_EMAIL_ATTACHMENT_COUNT} files.`,
      });
    }

    const attachments = [];
    let totalAttachmentSize = 0;
    for (const attachment of rawAttachments) {
      if (
        !attachment ||
        typeof attachment !== "object" ||
        typeof attachment.filename !== "string" ||
        typeof attachment.content !== "string" ||
        (attachment.content_type != null &&
          typeof attachment.content_type !== "string")
      ) {
        return res.status(400).json({ message: "Invalid attachment." });
      }

      const filename = attachment.filename
        .split(/[\\/]/)
        .pop()
        .trim();
      const content = attachment.content;
      const contentType = (
        attachment.content_type || "application/octet-stream"
      ).trim();
      if (
        !filename ||
        filename.length > 255 ||
        /[\r\n\0]/.test(filename) ||
        !/^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/.test(contentType) ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(content)
      ) {
        return res.status(400).json({ message: "Invalid attachment details." });
      }

      const contentBuffer = Buffer.from(content, "base64");
      const fileSize = contentBuffer.length;
      if (fileSize === 0 || contentBuffer.toString("base64") !== content) {
        return res.status(400).json({ message: "Invalid attachment content." });
      }
      if (fileSize > MAX_GROUP_EMAIL_ATTACHMENT_SIZE) {
        return res.status(400).json({
          message: "Each attachment must be no more than 3 MB.",
        });
      }

      totalAttachmentSize += fileSize;
      if (totalAttachmentSize > MAX_GROUP_EMAIL_TOTAL_ATTACHMENT_SIZE) {
        return res.status(400).json({
          message: "Attachments must total no more than 3 MB.",
        });
      }

      attachments.push({
        filename,
        content,
        content_type: contentType,
      });
    }

    try {
      const db = getDb();
      const partnersSnap = await db
        .collection("partners")
        .where("approved", "==", true)
        .get();

      if (partnersSnap.empty) {
        return res
          .status(200)
          .json({ success: true, sent: 0, message: "No approved partners found" });
      }

      const results = { sent: 0, failed: 0, skipped: 0, errors: [] };

      await Promise.all(
        partnersSnap.docs.map(async (docSnap) => {
          const partner = docSnap.data();
          if (!partner.email) {
            results.skipped++;
            return;
          }
          try {
            await sendEmail({
              to: partner.email,
              replyTo: adminInbox,
              subject: `[Porch P.O. Box] ${subject.trim()}`,
              html: htmlEmail(html.trim()),
              attachments: attachments.length > 0 ? attachments : undefined,
            });
            results.sent++;
          } catch (err) {
            results.failed++;
            results.errors.push({ email: partner.email, error: err.message });
          }
        }),
      );

      return res.status(200).json({
        success: true,
        sent: results.sent,
        failed: results.failed,
        skipped: results.skipped,
        errors: results.errors,
        message: `Email sent to ${results.sent} partner(s)` +
          (results.failed ? ` (${results.failed} failed)` : "") +
          (results.skipped ? ` (${results.skipped} skipped: no email address)` : ""),
      });
    } catch (error) {
      console.error("Group email failed:", error);
      return res.status(500).json({ message: error.message });
    }
  },
);

module.exports = router;
