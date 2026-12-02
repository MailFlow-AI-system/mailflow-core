CREATE TABLE "mail"."inbound_email" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"object_key" text NOT NULL,
	"source" text NOT NULL,
	"envelope_from" text,
	"envelope_to" text,
	"received_at" timestamp (3) with time zone,
	"size" bigint,
	"state" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"first_attempt_at" timestamp (3) with time zone,
	"available_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"lease_token" text,
	"lease_until" timestamp (3) with time zone,
	"last_error" text,
	"failure_kind" text,
	"workspace_id" text,
	"message_id" uuid,
	"internet_message_id" text,
	"dropped_attachments" integer DEFAULT 0 NOT NULL,
	"body_truncated" boolean DEFAULT false NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbound_email_state_check" CHECK ("mail"."inbound_email"."state" in ('pending', 'leased', 'processed', 'failed')),
	CONSTRAINT "inbound_email_source_check" CHECK ("mail"."inbound_email"."source" in ('webhook', 'reconcile')),
	CONSTRAINT "inbound_email_object_key_check" CHECK ("mail"."inbound_email"."object_key" ~ '^inbound/[0-9]{4}/[0-9]{2}/[0-9]{2}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[.]eml$'),
	CONSTRAINT "inbound_email_attempts_check" CHECK ("mail"."inbound_email"."attempts" >= 0),
	CONSTRAINT "inbound_email_failure_kind_check" CHECK ("mail"."inbound_email"."failure_kind" is null or "mail"."inbound_email"."failure_kind" in ('transient', 'permanent')),
	CONSTRAINT "inbound_email_lease_check" CHECK (("mail"."inbound_email"."state" = 'leased') = ("mail"."inbound_email"."lease_token" is not null and "mail"."inbound_email"."lease_until" is not null))
);
--> statement-breakpoint
ALTER TABLE "mail"."inbound_email" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "mail"."message" ADD COLUMN "thread_id" uuid;--> statement-breakpoint
ALTER TABLE "mail"."message" ADD COLUMN "internet_message_id" text;--> statement-breakpoint
ALTER TABLE "mail"."message" ADD COLUMN "inbound_object_key" text;--> statement-breakpoint
CREATE UNIQUE INDEX "inbound_email_object_key_idx" ON "mail"."inbound_email" USING btree ("object_key");--> statement-breakpoint
CREATE INDEX "inbound_email_ready_idx" ON "mail"."inbound_email" USING btree ("available_at","id") WHERE "mail"."inbound_email"."state" in ('pending', 'leased');--> statement-breakpoint
CREATE UNIQUE INDEX "message_inbound_object_key_idx" ON "mail"."message" USING btree ("inbound_object_key");--> statement-breakpoint
CREATE UNIQUE INDEX "message_workspace_internet_message_idx" ON "mail"."message" USING btree ("workspace_id","internet_message_id") WHERE "mail"."message"."internet_message_id" is not null;--> statement-breakpoint
CREATE INDEX "message_workspace_thread_idx" ON "mail"."message" USING btree ("workspace_id","thread_id") WHERE "mail"."message"."thread_id" is not null;--> statement-breakpoint
CREATE POLICY "inbound_email_processor" ON "mail"."inbound_email" AS PERMISSIVE FOR ALL TO public USING (current_setting('mailflow.inbound_email', true) = 'enabled') WITH CHECK (current_setting('mailflow.inbound_email', true) = 'enabled');--> statement-breakpoint
ALTER TABLE "mail"."inbound_email" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mailflow_runtime') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON mail.inbound_email TO mailflow_runtime;
  END IF;
END $$;
