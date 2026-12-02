-- Images moved to files on disk (src/images.ts). Run `pnpm --filter @repo/dataset move-images` first:
-- this refuses to drop a column that still holds an image.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM "images" WHERE "data" IS NOT NULL OR "path" IS NULL) THEN
    RAISE EXCEPTION 'Some images are still in the database: run pnpm --filter @repo/dataset move-images first.';
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "images" ALTER COLUMN "path" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "images" DROP COLUMN "data";