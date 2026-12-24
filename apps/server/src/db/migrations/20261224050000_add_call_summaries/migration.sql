CREATE TABLE `call_summaries` (
	`session_id` text PRIMARY KEY,
	`status` text NOT NULL,
	`intent` text,
	`orders_json` text,
	`result` text,
	`follow_up` text,
	`model` text NOT NULL,
	`prompt_version` text NOT NULL,
	`reason` text,
	`created_at` integer NOT NULL,
	CONSTRAINT `fk_call_summaries_session_id_sessions_id_fk` FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON DELETE CASCADE
);
