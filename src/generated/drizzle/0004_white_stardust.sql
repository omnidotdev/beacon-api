CREATE TABLE "deleted_identity" (
	"identity_hash" text PRIMARY KEY NOT NULL,
	"deleted_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "memories" DROP CONSTRAINT "memories_user_content_hash";--> statement-breakpoint
ALTER TABLE "memories" ALTER COLUMN "content_hash" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "changed_at" timestamp with time zone DEFAULT date_trunc('milliseconds', clock_timestamp()) NOT NULL;--> statement-breakpoint
CREATE INDEX "memories_user_changed_at" ON "memories" USING btree ("user_id","changed_at","id");--> statement-breakpoint
CREATE INDEX "memories_user_content_hash" ON "memories" USING btree ("user_id","content_hash");--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_user_gateway_memory_id" UNIQUE("user_id","gateway_memory_id");