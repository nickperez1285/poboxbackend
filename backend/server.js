const path = require("path");

if (process.env.NODE_ENV !== "production" && process.env.NODE_ENV !== "test") {
  process.env.NODE_ENV = "development";
  require("dotenv").config({
    path:
      process.env.DOTENV_CONFIG_PATH ||
      path.resolve(__dirname, ".env.local"),
  });
  process.env.FIREBASE_PROJECT_ID = "demo-porchpobox-dev";
  process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
  process.env.FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:9099";
}

const express = require("express");
const checkoutRoutes = require("./routes/checkoutRoutes");
const customerRoutes = require("./routes/customerRoutes");
const priceRoutes = require("./routes/priceRoutes");
const couponRoutes = require("./routes/couponRoutes");
const stripeConfigRoutes = require("./routes/stripeConfig");
const subscriptionRoutes = require("./routes/subscriptionRoutes");
const productRoutes = require("./routes/productRoutes");
const notificationRoutes = require("./routes/notificationRoutes");
const geocodeRoutes = require("./routes/geocodeRoutes");
const debugRoutes = require("./routes/debugRoutes");
const {
  requireAuth,
  loadAuthContext,
  requireAdmin,
} = require("./middleware/firebaseAuth");
const renewalRemindersRoute = require("./routes/cron/renewalReminders");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");

const app = express();

// Security headers
app.use(helmet());

// CORS — use a simpler config that works reliably on Vercel serverless.
// We need to set headers and handle OPTIONS before any body parsing.
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
  }
  res.setHeader(
    "Access-Control-Allow-Methods",
    "GET, POST, PUT, DELETE, PATCH, OPTIONS",
  );
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization",
  );
  if (req.method === "OPTIONS") {
    return res.sendStatus(200);
  }
  next();
});

// Rate limiting for API routes
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 200,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: "Too many requests, please try again later" },
});
app.use("/api", apiLimiter);

app.post(
  "/api/webhook",
  express.raw({ type: "application/json" }),
  require("./routes/webhookRoutes"),
);

const standardJsonParser = express.json();
app.use((req, res, next) => {
  if (
    req.method === "POST" &&
    req.path === "/api/notifications/group-email"
  ) {
    return next();
  }
  return standardJsonParser(req, res, next);
});
app.use(express.urlencoded({ extended: true }));

app.use("/api/notifications", notificationRoutes);
app.use("/api", geocodeRoutes);
app.use("/api/debug", requireAuth, loadAuthContext, requireAdmin, debugRoutes);
app.use("/api/cron", renewalRemindersRoute);

app.use("/api", customerRoutes);
app.use("/api", priceRoutes);
app.use("/api", stripeConfigRoutes);
app.use("/api", subscriptionRoutes);
app.use("/api", checkoutRoutes);
app.use("/api", couponRoutes);
app.use("/api", productRoutes);

app.get("/api/health", (req, res) => {
  res.status(200).json({ status: "ok" });
});

const PORT = process.env.PORT || 3001;

if (require.main === module) {
  app.listen(PORT, () => console.log(`Server running on ${PORT}`));
}

module.exports = app;
