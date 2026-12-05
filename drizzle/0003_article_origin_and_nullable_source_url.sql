ALTER TABLE "articles" ALTER COLUMN "source_url" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "articles" ADD COLUMN "origin" text DEFAULT 'feed' NOT NULL;--> statement-breakpoint
CREATE INDEX "articles_audio_asset_id_idx" ON "articles" USING btree ("audio_asset_id") WHERE "articles"."audio_asset_id" is not null;--> statement-breakpoint
ALTER TABLE "articles" ADD CONSTRAINT "articles_origin_check" CHECK ("articles"."origin" in ('feed', 'import'));