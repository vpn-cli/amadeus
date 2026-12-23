CREATE TABLE `turn_usage` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`session_id` text NOT NULL,
	`turn_id` integer NOT NULL,
	`stage` text NOT NULL,
	`adapter` text NOT NULL,
	`model` text NOT NULL,
	`stt_audio_ms` integer DEFAULT 0 NOT NULL,
	`llm_prompt_tokens` integer DEFAULT 0 NOT NULL,
	`llm_completion_tokens` integer DEFAULT 0 NOT NULL,
	`llm_requests` integer DEFAULT 0 NOT NULL,
	`llm_requests_without_usage` integer DEFAULT 0 NOT NULL,
	`tts_chars` integer DEFAULT 0 NOT NULL,
	CONSTRAINT `fk_turn_usage_session_id_sessions_id_fk` FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE UNIQUE INDEX `turn_usage_key_idx` ON `turn_usage` (`session_id`,`turn_id`,`stage`,`adapter`,`model`);