CREATE TABLE "sentence_grammar" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"article_id" uuid NOT NULL,
	"sentence_index" integer NOT NULL,
	"chunks" jsonb NOT NULL,
	"main_verbs" jsonb NOT NULL,
	"tree" jsonb NOT NULL,
	"translation_zh" text NOT NULL,
	CONSTRAINT "sentence_grammar_article_sentence_key" UNIQUE("article_id","sentence_index"),
	CONSTRAINT "sentence_grammar_chunks_check" CHECK (jsonb_typeof("sentence_grammar"."chunks") = 'array' and jsonb_array_length("sentence_grammar"."chunks") between 1 and 12),
	CONSTRAINT "sentence_grammar_main_verbs_check" CHECK (jsonb_typeof("sentence_grammar"."main_verbs") = 'array' and jsonb_array_length("sentence_grammar"."main_verbs") between 1 and 4),
	CONSTRAINT "sentence_grammar_tree_check" CHECK (jsonb_typeof("sentence_grammar"."tree") = 'array' and jsonb_array_length("sentence_grammar"."tree") >= 1),
	CONSTRAINT "sentence_grammar_translation_zh_check" CHECK (char_length("sentence_grammar"."translation_zh") between 1 and 300)
);
--> statement-breakpoint
ALTER TABLE "usage_records" DROP CONSTRAINT "usage_records_kind_check";--> statement-breakpoint
ALTER TABLE "operation_receipts" DROP CONSTRAINT "operation_receipts_kind_check";--> statement-breakpoint
ALTER TABLE "sentence_grammar" ADD CONSTRAINT "sentence_grammar_article_sentence_fk" FOREIGN KEY ("article_id","sentence_index") REFERENCES "public"."article_sentences"("article_id","sentence_index") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_records" ADD CONSTRAINT "usage_records_kind_check" CHECK ("usage_records"."kind" in ('lookup', 'grammar', 'meaning_match', 'example', 'translation', 'article_tts', 'word_tts', 'example_tts', 'speak_transcribe', 'speak_homophone'));--> statement-breakpoint
ALTER TABLE "operation_receipts" ADD CONSTRAINT "operation_receipts_kind_check" CHECK ("operation_receipts"."kind" in ('lookup.create', 'lookup.refresh-example', 'grammar.refresh', 'vocabulary.save', 'vocabulary.replace', 'vocabulary.refresh-example', 'vocabulary.delete', 'vocabulary.bulk-delete', 'review.submit'));