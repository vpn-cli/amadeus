ALTER TABLE `turn_usage` ADD `stt_source` text DEFAULT 'pipeline' NOT NULL;--> statement-breakpoint
ALTER TABLE `turn_usage` ADD `tts_source` text DEFAULT 'pipeline' NOT NULL;