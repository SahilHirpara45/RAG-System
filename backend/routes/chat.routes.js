const router = require("express").Router();
const chatController = require("../controllers/chat.controller");
const { auth, optionalAuth } = require("../middleware/auth.middleware");
const { validate, schemas } = require("../middleware/validate.middleware");
const { createRateLimiter } = require("../middleware/rateLimit.middleware");
const config = require("../config");

const chatLimiter = createRateLimiter({
  windowMs: config.security.rateLimitWindowMs,
  max: config.security.rateLimitMaxRequests,
  keyPrefix: "chat",
});

// Query & streaming endpoints (auth required if multi-tenant isolation is active)
router.post("/query", optionalAuth, chatLimiter, validate(schemas.chatQuery), chatController.query);
router.post("/stream", optionalAuth, chatLimiter, validate(schemas.chatQuery), chatController.streamQuery);

// Feedback loop
router.post("/messages/:id/feedback", auth, validate(schemas.feedback), chatController.submitFeedback);

// Session management requires auth + ownership check
router.get("/sessions", auth, chatController.getSessions);
router.get("/sessions/:id", auth, chatController.getSessionMessages);
router.delete("/sessions/:id", auth, chatController.deleteSession);

module.exports = router;
