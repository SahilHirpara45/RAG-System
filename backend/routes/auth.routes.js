const router = require("express").Router();
const authController = require("../controllers/auth.controller");
const { auth } = require("../middleware/auth.middleware");
const { validate, schemas } = require("../middleware/validate.middleware");

router.post("/register", validate(schemas.register), authController.register);
router.post("/login", validate(schemas.login), authController.login);
router.get("/me", auth, authController.getMe);

module.exports = router;
