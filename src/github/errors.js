// One error type for the whole integration. `code` is stable and safe to show
// to the frontend; `status` is the HTTP status the API route should use.

export class GithubError extends Error {
  constructor(code, message = code, extra = {}) {
    super(message);
    this.name = 'GithubError';
    this.code = code;
    Object.assign(this, extra);
  }
}

export const HTTP_STATUS = {
  INVALID_STATE: 400,
  ACCESS_DENIED: 400,
  CONFIGURATION: 503,
  LOGIN_FLOW_DISABLED: 404,
  OAUTH_EXCHANGE_FAILED: 502,
  SESSION_REQUIRED: 401,
  GITHUB_ALREADY_LINKED: 409,
  USER_HAS_OTHER_GITHUB: 409,
  EMAIL_IN_USE_LOGIN_FIRST: 409,
  NOT_LINKED: 404,
  REAUTH_REQUIRED: 409,
  CANNOT_UNLINK_ONLY_LOGIN: 409,
  COOLDOWN: 429,
  RATE_LIMITED: 503,
  BAD_TOKEN: 502,
  NO_TOKEN: 500,
  FORBIDDEN: 502,
  NOT_FOUND: 404,
  GITHUB_UNAVAILABLE: 502,
  GRAPHQL_ERROR: 502,
  INVALID_PROJECT: 400,
  PROJECT_EXISTS: 409,
  PROJECT_NOT_FOUND: 404,
  FORBIDDEN_PROJECT: 403,
};

export const statusFor = (err) =>
  (err instanceof GithubError && HTTP_STATUS[err.code]) || 500;
