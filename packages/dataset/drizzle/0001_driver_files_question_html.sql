CREATE TABLE "driver_calls" (
	"id" serial PRIMARY KEY NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"model" text NOT NULL,
	"messages" integer,
	"sent" integer,
	"first_output_ms" integer,
	"ms" integer,
	"tokens" jsonb,
	"error" text,
	"request" jsonb,
	"response" jsonb,
	"raw" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "driver_calls_once" UNIQUE("at","model")
);
--> statement-breakpoint
CREATE TABLE "driver_events" (
	"hash" text PRIMARY KEY NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"kind" text NOT NULL,
	"text" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "files" (
	"path" text PRIMARY KEY NOT NULL,
	"mime" text NOT NULL,
	"bytes" integer NOT NULL,
	"data" text NOT NULL,
	"modified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "question_html" text;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "answer_html" text;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "styles" text;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "text_meta" jsonb;--> statement-breakpoint
CREATE INDEX "driver_events_at" ON "driver_events" USING btree ("at");