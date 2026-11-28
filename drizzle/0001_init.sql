CREATE TYPE "public"."category" AS ENUM('billing', 'technical', 'account', 'feedback', 'other');--> statement-breakpoint
CREATE TYPE "public"."llm_outcome" AS ENUM('ok', 'invalid_output', 'timeout', 'rate_limited', 'provider_error', 'permanent_error');--> statement-breakpoint
CREATE TYPE "public"."llm_purpose" AS ENUM('triage', 'reply', 'embedding');--> statement-breakpoint
CREATE TYPE "public"."priority" AS ENUM('low', 'medium', 'high', 'urgent');--> statement-breakpoint
CREATE TYPE "public"."ticket_status" AS ENUM('queued', 'processing', 'triaged', 'needs_review', 'failed');--> statement-breakpoint
CREATE TYPE "public"."triage_source" AS ENUM('llm', 'cache');--> statement-breakpoint
CREATE TABLE "llm_calls" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "llm_calls_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"ticket_id" uuid,
	"purpose" "llm_purpose" NOT NULL,
	"model" text NOT NULL,
	"input_tokens" integer,
	"output_tokens" integer,
	"latency_ms" integer NOT NULL,
	"outcome" "llm_outcome" NOT NULL,
	"error" text,
	"raw_output" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "llm_calls_raw_output_length" CHECK ("llm_calls"."raw_output" is null or char_length("llm_calls"."raw_output") <= 2000)
);
--> statement-breakpoint
CREATE TABLE "ticket_events" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "ticket_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"ticket_id" uuid NOT NULL,
	"from_status" "ticket_status",
	"to_status" "ticket_status" NOT NULL,
	"actor" text NOT NULL,
	"reason" text NOT NULL,
	"detail" jsonb,
	"request_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tickets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"subject" text NOT NULL,
	"body" text NOT NULL,
	"customer_email" text NOT NULL,
	"content_hash" text NOT NULL,
	"idempotency_key" text,
	"status" "ticket_status" DEFAULT 'queued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"locked_until" timestamp with time zone,
	"lock_token" uuid,
	"last_claimed_by" text,
	"last_error" text,
	"embedding" vector(1024),
	"embedding_model" text,
	"duplicate_of_ticket_id" uuid,
	"duplicate_similarity" real,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tickets_subject_length" CHECK (char_length("tickets"."subject") between 1 and 200),
	CONSTRAINT "tickets_body_length" CHECK (char_length("tickets"."body") between 1 and 10000),
	CONSTRAINT "tickets_email_lowercase" CHECK ("tickets"."customer_email" = lower("tickets"."customer_email")),
	CONSTRAINT "tickets_attempts_non_negative" CHECK ("tickets"."attempts" >= 0),
	CONSTRAINT "tickets_lease_matches_status" CHECK (("tickets"."status" = 'processing') = ("tickets"."lock_token" is not null and "tickets"."locked_until" is not null))
);
--> statement-breakpoint
CREATE TABLE "triage_cache" (
	"content_hash" text NOT NULL,
	"model" text NOT NULL,
	"prompt_version" text NOT NULL,
	"category" "category" NOT NULL,
	"priority" "priority" NOT NULL,
	"summary" text NOT NULL,
	"suggested_reply" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "triage_cache_content_hash_model_prompt_version_pk" PRIMARY KEY("content_hash","model","prompt_version"),
	CONSTRAINT "triage_cache_summary_length" CHECK (char_length("triage_cache"."summary") between 1 and 300),
	CONSTRAINT "triage_cache_reply_length" CHECK ("triage_cache"."suggested_reply" is null or char_length("triage_cache"."suggested_reply") between 1 and 2000)
);
--> statement-breakpoint
CREATE TABLE "triage_results" (
	"ticket_id" uuid PRIMARY KEY NOT NULL,
	"category" "category" NOT NULL,
	"priority" "priority" NOT NULL,
	"summary" text NOT NULL,
	"suggested_reply" text,
	"model" text NOT NULL,
	"prompt_version" text NOT NULL,
	"source" "triage_source" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "triage_results_summary_length" CHECK (char_length("triage_results"."summary") between 1 and 300),
	CONSTRAINT "triage_results_reply_length" CHECK ("triage_results"."suggested_reply" is null or char_length("triage_results"."suggested_reply") between 1 and 2000)
);
--> statement-breakpoint
ALTER TABLE "llm_calls" ADD CONSTRAINT "llm_calls_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_events" ADD CONSTRAINT "ticket_events_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_duplicate_of_ticket_id_tickets_id_fk" FOREIGN KEY ("duplicate_of_ticket_id") REFERENCES "public"."tickets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "triage_results" ADD CONSTRAINT "triage_results_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "llm_calls_created_idx" ON "llm_calls" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "llm_calls_ticket_idx" ON "llm_calls" USING btree ("ticket_id");--> statement-breakpoint
CREATE INDEX "ticket_events_ticket_created_idx" ON "ticket_events" USING btree ("ticket_id","created_at");--> statement-breakpoint
CREATE INDEX "tickets_claim_queued_idx" ON "tickets" USING btree ("next_attempt_at") WHERE "tickets"."status" = 'queued';--> statement-breakpoint
CREATE INDEX "tickets_claim_expired_idx" ON "tickets" USING btree ("locked_until") WHERE "tickets"."status" = 'processing';--> statement-breakpoint
CREATE INDEX "tickets_created_idx" ON "tickets" USING btree ("created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "tickets_status_created_idx" ON "tickets" USING btree ("status","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "tickets_customer_created_idx" ON "tickets" USING btree ("customer_email","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "tickets_idempotency_idx" ON "tickets" USING btree ("customer_email","idempotency_key") WHERE "tickets"."idempotency_key" is not null;--> statement-breakpoint
CREATE INDEX "triage_results_category_priority_idx" ON "triage_results" USING btree ("category","priority");