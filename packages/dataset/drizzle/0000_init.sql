CREATE TABLE "attempt_images" (
	"attempt_id" integer NOT NULL,
	"kind" text NOT NULL,
	"idx" integer NOT NULL,
	"sha256" text NOT NULL,
	CONSTRAINT "attempt_images_attempt_id_kind_idx_pk" PRIMARY KEY("attempt_id","kind","idx")
);
--> statement-breakpoint
CREATE TABLE "attempts" (
	"id" serial PRIMARY KEY NOT NULL,
	"script_id" integer NOT NULL,
	"source" text NOT NULL,
	"variant" text DEFAULT '' NOT NULL,
	"model" text,
	"solved_at" timestamp with time zone NOT NULL,
	"note" text,
	"reference_sha" text,
	"reference_mode" text,
	"finished" boolean NOT NULL,
	"marks" real,
	"max_marks" real,
	"confidence" real,
	"summary" text,
	"flags" text[],
	"stop_reason" text,
	"error" text,
	"pages" jsonb,
	"metrics" jsonb,
	"usage" jsonb,
	"seconds" integer,
	"options" jsonb,
	"git_commit" text,
	"git_dirty" boolean,
	"transcript" text,
	"raw" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "attempts_once" UNIQUE("script_id","source","variant","solved_at")
);
--> statement-breakpoint
CREATE TABLE "decisions" (
	"id" serial PRIMARY KEY NOT NULL,
	"portal_id" text NOT NULL,
	"question_key" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"decision" text NOT NULL,
	"solver_marks" real,
	"max_marks" real,
	"confidence" real,
	"flags" text[],
	"auto" boolean,
	"submitted" boolean,
	"model" text,
	"raw" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "decisions_once" UNIQUE("portal_id","at")
);
--> statement-breakpoint
CREATE TABLE "exchanges" (
	"attempt_id" integer NOT NULL,
	"seq" integer NOT NULL,
	"at_ms" integer,
	"ms" integer,
	"status" integer,
	"url" text,
	"request" jsonb NOT NULL,
	"response" jsonb,
	CONSTRAINT "exchanges_attempt_id_seq_pk" PRIMARY KEY("attempt_id","seq")
);
--> statement-breakpoint
CREATE TABLE "images" (
	"sha256" text PRIMARY KEY NOT NULL,
	"mime" text NOT NULL,
	"bytes" integer NOT NULL,
	"data" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "questions" (
	"key" text PRIMARY KEY NOT NULL,
	"exam_id" text NOT NULL,
	"course_id" text,
	"subject_id" text,
	"set" integer,
	"serial" integer,
	"version" integer,
	"flow" text,
	"max_marks" real,
	"reference_sha" text,
	"question_md" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "scripts" (
	"id" serial PRIMARY KEY NOT NULL,
	"question_key" text NOT NULL,
	"portal_id" text NOT NULL,
	"flow" text,
	"max_marks" real,
	"page_shas" text[] NOT NULL,
	"folder" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scripts_question_portal" UNIQUE("question_key","portal_id")
);
--> statement-breakpoint
CREATE TABLE "steps" (
	"attempt_id" integer NOT NULL,
	"seq" integer NOT NULL,
	"kind" text NOT NULL,
	"name" text,
	"input" jsonb,
	"output" jsonb,
	"is_error" boolean,
	"at_ms" integer,
	"ms" integer,
	CONSTRAINT "steps_attempt_id_seq_pk" PRIMARY KEY("attempt_id","seq")
);
--> statement-breakpoint
ALTER TABLE "attempt_images" ADD CONSTRAINT "attempt_images_attempt_id_attempts_id_fk" FOREIGN KEY ("attempt_id") REFERENCES "public"."attempts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attempt_images" ADD CONSTRAINT "attempt_images_sha256_images_sha256_fk" FOREIGN KEY ("sha256") REFERENCES "public"."images"("sha256") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attempts" ADD CONSTRAINT "attempts_script_id_scripts_id_fk" FOREIGN KEY ("script_id") REFERENCES "public"."scripts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attempts" ADD CONSTRAINT "attempts_reference_sha_images_sha256_fk" FOREIGN KEY ("reference_sha") REFERENCES "public"."images"("sha256") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "exchanges" ADD CONSTRAINT "exchanges_attempt_id_attempts_id_fk" FOREIGN KEY ("attempt_id") REFERENCES "public"."attempts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "questions" ADD CONSTRAINT "questions_reference_sha_images_sha256_fk" FOREIGN KEY ("reference_sha") REFERENCES "public"."images"("sha256") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scripts" ADD CONSTRAINT "scripts_question_key_questions_key_fk" FOREIGN KEY ("question_key") REFERENCES "public"."questions"("key") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "steps" ADD CONSTRAINT "steps_attempt_id_attempts_id_fk" FOREIGN KEY ("attempt_id") REFERENCES "public"."attempts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "attempts_model" ON "attempts" USING btree ("model");--> statement-breakpoint
CREATE INDEX "decisions_question" ON "decisions" USING btree ("question_key");