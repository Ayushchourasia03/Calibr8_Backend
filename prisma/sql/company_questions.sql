-- CreateTable
CREATE TABLE IF NOT EXISTS "public"."companies" (
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "questionCount" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "companies_pkey" PRIMARY KEY ("slug")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "public"."interview_questions" (
    "slug" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "difficulty" TEXT NOT NULL,
    "topics" TEXT[] DEFAULT ARRAY[]::TEXT[],

    CONSTRAINT "interview_questions_pkey" PRIMARY KEY ("slug")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "public"."company_questions" (
    "companySlug" TEXT NOT NULL,
    "questionSlug" TEXT NOT NULL,
    "frequency" DOUBLE PRECISION,
    "lastAsked" TEXT NOT NULL,

    CONSTRAINT "company_questions_pkey" PRIMARY KEY ("companySlug","questionSlug")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "company_questions_questionSlug_idx" ON "public"."company_questions"("questionSlug");

-- AddForeignKey
ALTER TABLE "public"."company_questions" ADD CONSTRAINT "company_questions_companySlug_fkey" FOREIGN KEY ("companySlug") REFERENCES "public"."companies"("slug") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."company_questions" ADD CONSTRAINT "company_questions_questionSlug_fkey" FOREIGN KEY ("questionSlug") REFERENCES "public"."interview_questions"("slug") ON DELETE CASCADE ON UPDATE CASCADE;

