CREATE TABLE "github_accounts" (
  "user_id" TEXT NOT NULL,
  "github_id" BIGINT NOT NULL,
  "node_id" TEXT NOT NULL,
  "login" TEXT NOT NULL,
  "token_enc" TEXT,
  "scopes" TEXT,
  "token_valid" BOOLEAN NOT NULL DEFAULT TRUE,
  "linked_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "last_fetched_at" TIMESTAMP(3),
  "last_manual_refresh_at" TIMESTAMP(3),
  "next_refresh_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "last_error" JSONB,
  "profile" JSONB,

  CONSTRAINT "github_accounts_pkey" PRIMARY KEY ("user_id"),
  CONSTRAINT "github_accounts_github_id_key" UNIQUE ("github_id"),
  CONSTRAINT "github_accounts_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "github_accounts_next_refresh_at_idx" ON "github_accounts"("next_refresh_at");

CREATE TABLE "github_oauth_states" (
  "state" TEXT NOT NULL,
  "payload" JSONB NOT NULL,
  "expires_at" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "github_oauth_states_pkey" PRIMARY KEY ("state")
);

CREATE INDEX "github_oauth_states_expires_at_idx" ON "github_oauth_states"("expires_at");
