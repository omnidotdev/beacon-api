ALTER TABLE "memories" ADD COLUMN "changed_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
CREATE INDEX "memories_user_changed_at" ON "memories" USING btree ("user_id","changed_at","id");--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_user_gateway_memory_id" UNIQUE("user_id","gateway_memory_id");