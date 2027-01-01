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
import { authLimiter, registerLimiter, sessionLimiter } from '../middlewares/rateLimit.middleware.js';

const router = Router();

router.post('/register', authLimiter, registerLimiter, register);
router.post('/login', authLimiter, login);
// "Continue with Google / GitHub" (see oauthLogin.controller.js). Starting only
// signs a state (global /api limiter); completing signs in or creates an
// account, so it shares the login budget (account creation also counts
// against the register limit).
router.post('/oauth/complete', authLimiter, completeOAuthLogin);
router.post('/oauth/:provider/start', startOAuthLogin);
router.post('/forgot-password', authLimiter, forgotPassword);
router.post('/reset-password', authLimiter, resetPassword);
router.post('/logout', protect, logout);
router.post('/logout-all', protect, sessionLimiter, logoutAll);
router.post('/refresh', protect, sessionLimiter, refreshToken);
router.get('/me', protect, verifyAuth);
router.get('/verify', protect, verifyAuth);
router.post('/change-password', protect, sessionLimiter, changePassword);

export default router;
