CREATE TABLE `errors` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`session_id` text NOT NULL,
	`turn_id` integer,
	`stage` text NOT NULL,
	`code` text NOT NULL,
	`message` text NOT NULL,
	`recoverable` integer NOT NULL,
	`at` integer NOT NULL,
	CONSTRAINT `fk_errors_session_id_sessions_id_fk` FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `sessions` (
	`id` text PRIMARY KEY,
	`started_at` integer NOT NULL,
	`ended_at` integer,
	`end_reason` text,
	`timezone` text NOT NULL,
	`config_json` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `tool_calls` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`session_id` text NOT NULL,
	`turn_id` integer NOT NULL,
	`name` text NOT NULL,
	`args_json` text NOT NULL,
	`result_json` text,
	`ok` integer NOT NULL,
	`duration_ms` real NOT NULL,
	`created_at` integer NOT NULL,
	CONSTRAINT `fk_tool_calls_session_id_sessions_id_fk` FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `turn_metrics` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`session_id` text NOT NULL,
	`turn_id` integer NOT NULL,
	`t0_seq` integer,
	`vad_end_ms` real,
	`stt_final_ms` real,
	`llm_first_token_ms` real,
	`first_sentence_ms` real,
	`tool_ms` real,
	`ack_audio_ms` real,
	`tts_first_audio_ms` real,
	`total_ms` real,
	`total_client_ms` real,
	`client_latency_source` text,
	`llm_provider` text,
	`outcome` text NOT NULL,
	CONSTRAINT `fk_turn_metrics_session_id_sessions_id_fk` FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `turns` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`session_id` text NOT NULL,
	`turn_id` integer NOT NULL,
	`role` text NOT NULL,
	`kind` text NOT NULL,
	`text` text NOT NULL,
	`spoken_text` text,
	`played_ms` real,
	`interrupted` integer DEFAULT false NOT NULL,
	`heard_estimated` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	CONSTRAINT `fk_turns_session_id_sessions_id_fk` FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX `errors_session_idx` ON `errors` (`session_id`);--> statement-breakpoint
CREATE INDEX `tool_calls_session_turn_idx` ON `tool_calls` (`session_id`,`turn_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `turn_metrics_session_turn_idx` ON `turn_metrics` (`session_id`,`turn_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `turns_session_turn_role_idx` ON `turns` (`session_id`,`turn_id`,`role`);