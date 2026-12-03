CREATE TABLE "ai_usage_daily" (
	"usage_date" date NOT NULL,
	"bucket" text NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "ai_usage_daily_usage_date_bucket_pk" PRIMARY KEY("usage_date","bucket")
);
--> statement-breakpoint
CREATE TABLE "ai_usage_unlock" (
	"user_id" text PRIMARY KEY NOT NULL,
	"granted_by" text NOT NULL,
	"granted_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ai_usage_unlock" ADD CONSTRAINT "ai_usage_unlock_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;