ALTER TABLE "transactions" ADD COLUMN "ai_reviewed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "transactions" ADD COLUMN "ai_retry_at" timestamp with time zone;