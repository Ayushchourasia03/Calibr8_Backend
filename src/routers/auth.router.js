import { Router } from 'express';
import {
  register,
  login,
  logout,
  refreshToken,
  verifyAuth,
  changePassword,
  logoutAll,
} from '../controllers/auth.controller.js';
import { startOAuthLogin, completeOAuthLogin } from '../controllers/oauthLogin.controller.js';
import { forgotPassword, resetPassword } from '../controllers/passwordReset.controller.js';
import { protect } from '../middlewares/auth.middleware.js';
import {
  authLimiter,
  loginFailureLimiter,
  passwordResetLimiter,
  registerLimiter,
  sessionLimiter,
} from '../middlewares/rateLimit.middleware.js';

const router = Router();

router.post('/register', authLimiter, registerLimiter, register);
router.post('/login', authLimiter, loginFailureLimiter, login);
// "Continue with Google / GitHub" (see oauthLogin.controller.js). Starting only
// signs a state (global /api limiter); completing signs in or creates an
// account, so it shares the login budgets (account creation also counts
// against the register limit).
router.post('/oauth/complete', authLimiter, loginFailureLimiter, completeOAuthLogin);
router.post('/oauth/:provider/start', startOAuthLogin);
router.post('/forgot-password', passwordResetLimiter, forgotPassword);
router.post('/reset-password', passwordResetLimiter, resetPassword);
router.post('/logout', protect, logout);
router.post('/logout-all', protect, sessionLimiter, logoutAll);
router.post('/refresh', protect, sessionLimiter, refreshToken);
router.get('/me', protect, verifyAuth);
router.get('/verify', protect, verifyAuth);
router.post('/change-password', protect, sessionLimiter, changePassword);

export default router;
