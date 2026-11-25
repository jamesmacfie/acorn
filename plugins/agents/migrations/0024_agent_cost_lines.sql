CREATE TABLE `agent_cost_line_sessions` (
	`session_id` text PRIMARY KEY NOT NULL,
	`version` integer NOT NULL,
	`covered_through` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `agent_cost_lines` (
	`turn_id` text NOT NULL,
	`line` integer NOT NULL,
	`session_id` text NOT NULL,
	`task_id` text NOT NULL,
	`project_id` text,
	`provider` text NOT NULL,
	`completed_at` integer NOT NULL,
	`thread` text NOT NULL,
	`parent_thread` text,
	`role` text NOT NULL,
	`model` text NOT NULL,
	`piece` text NOT NULL,
	`tool` text,
	`requests` integer NOT NULL,
	`input_tokens` integer NOT NULL,
	`cache_read_tokens` integer NOT NULL,
	`cache_write_tokens` integer NOT NULL,
	`output_tokens` integer NOT NULL,
	PRIMARY KEY(`turn_id`, `line`)
);
--> statement-breakpoint
CREATE INDEX `agent_cost_lines_session_idx` ON `agent_cost_lines` (`session_id`);--> statement-breakpoint
CREATE INDEX `agent_cost_lines_task_completed_idx` ON `agent_cost_lines` (`task_id`,`completed_at`);--> statement-breakpoint
CREATE INDEX `agent_cost_lines_completed_idx` ON `agent_cost_lines` (`completed_at`);