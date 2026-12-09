CREATE TABLE "github_projects" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "repo_full_name" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "tech_stack" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "screenshots" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "demo_url" TEXT,
    "position" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "github_projects_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "github_project_upvotes" (
    "project_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "github_project_upvotes_pkey" PRIMARY KEY ("project_id", "user_id")
);

CREATE UNIQUE INDEX "github_projects_user_id_repo_full_name_key"
    ON "github_projects"("user_id", "repo_full_name");
CREATE INDEX "github_projects_user_id_position_idx"
    ON "github_projects"("user_id", "position");

ALTER TABLE "github_projects"
    ADD CONSTRAINT "github_projects_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "github_project_upvotes"
    ADD CONSTRAINT "github_project_upvotes_project_id_fkey"
    FOREIGN KEY ("project_id") REFERENCES "github_projects"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "github_project_upvotes"
    ADD CONSTRAINT "github_project_upvotes_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
