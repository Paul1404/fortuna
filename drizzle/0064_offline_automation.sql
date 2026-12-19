CREATE TABLE "automation_jobs" (
	"user_id" text NOT NULL,
	"task" text NOT NULL,
	"next_at" timestamp with time zone NOT NULL,
	"completed_at" timestamp with time zone,
	"failed" boolean DEFAULT false NOT NULL,
	"report" jsonb
);
--> statement-breakpoint
ALTER TABLE "bank_connections" ADD COLUMN "background_reads" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "transactions" ADD COLUMN "offline_filed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "automation_jobs" ADD CONSTRAINT "automation_jobs_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "automation_owner_task" ON "automation_jobs" USING btree ("user_id","task");