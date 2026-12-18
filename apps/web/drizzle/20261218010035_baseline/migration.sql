CREATE TABLE `account` (
	`id` text PRIMARY KEY,
	`account_id` text NOT NULL,
	`provider_id` text NOT NULL,
	`user_id` text NOT NULL,
	`access_token` text,
	`refresh_token` text,
	`id_token` text,
	`access_token_expires_at` integer,
	`refresh_token_expires_at` integer,
	`scope` text,
	`password` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT `fk_account_user_id_user_id_fk` FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `session` (
	`id` text PRIMARY KEY,
	`expires_at` integer NOT NULL,
	`token` text NOT NULL UNIQUE,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer NOT NULL,
	`ip_address` text,
	`user_agent` text,
	`user_id` text NOT NULL,
	CONSTRAINT `fk_session_user_id_user_id_fk` FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `user` (
	`id` text PRIMARY KEY,
	`name` text NOT NULL,
	`email` text NOT NULL UNIQUE,
	`email_verified` integer DEFAULT false NOT NULL,
	`image` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`username` text NOT NULL UNIQUE,
	`display_username` text,
	`api_id` integer DEFAULT 0 NOT NULL UNIQUE,
	`next_project_number` integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE `verification` (
	`id` text PRIMARY KEY,
	`identifier` text NOT NULL,
	`value` text NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL
);
--> statement-breakpoint
CREATE TABLE `activities` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`user_id` text NOT NULL,
	`repo_id` integer,
	`type` text NOT NULL,
	`metadata` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `fk_activities_user_id_user_id_fk` FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_activities_repo_id_repositories_id_fk` FOREIGN KEY (`repo_id`) REFERENCES `repositories`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `branch_protection_rules` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`repo_id` integer NOT NULL,
	`pattern` text NOT NULL,
	`requires_pull_request` integer DEFAULT false NOT NULL,
	`required_approving_review_count` integer DEFAULT 0 NOT NULL,
	`dismiss_stale_reviews` integer DEFAULT false NOT NULL,
	`require_code_owner_reviews` integer DEFAULT false NOT NULL,
	`required_status_checks_strict` integer,
	`enforce_admins` integer DEFAULT false NOT NULL,
	`allow_force_pushes` integer DEFAULT false NOT NULL,
	`allow_deletions` integer DEFAULT false NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `fk_branch_protection_rules_repo_id_repositories_id_fk` FOREIGN KEY (`repo_id`) REFERENCES `repositories`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `branch_protection_status_checks` (
	`rule_id` integer NOT NULL,
	`context` text NOT NULL,
	`app_id` integer,
	CONSTRAINT `branch_protection_status_checks_pk` PRIMARY KEY(`rule_id`, `context`),
	CONSTRAINT `fk_branch_protection_status_checks_rule_id_branch_protection_rules_id_fk` FOREIGN KEY (`rule_id`) REFERENCES `branch_protection_rules`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `check_runs` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`repo_id` integer NOT NULL,
	`suite_id` integer NOT NULL,
	`head_sha` text NOT NULL,
	`name` text NOT NULL,
	`external_id` text,
	`details_url` text,
	`status` text NOT NULL,
	`conclusion` text,
	`started_at` integer,
	`completed_at` integer,
	`output_title` text,
	`output_summary` text,
	`output_text` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `fk_check_runs_repo_id_repositories_id_fk` FOREIGN KEY (`repo_id`) REFERENCES `repositories`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_check_runs_suite_id_check_suites_id_fk` FOREIGN KEY (`suite_id`) REFERENCES `check_suites`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `check_suites` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`repo_id` integer NOT NULL,
	`head_sha` text NOT NULL,
	`head_branch` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `fk_check_suites_repo_id_repositories_id_fk` FOREIGN KEY (`repo_id`) REFERENCES `repositories`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `comments` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`repo_id` integer NOT NULL,
	`issue_id` integer NOT NULL,
	`author_id` text NOT NULL,
	`body` text NOT NULL,
	`reply_to_id` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`edited_at` integer,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `fk_comments_repo_id_repositories_id_fk` FOREIGN KEY (`repo_id`) REFERENCES `repositories`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_comments_issue_id_issues_id_fk` FOREIGN KEY (`issue_id`) REFERENCES `issues`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_comments_author_id_user_id_fk` FOREIGN KEY (`author_id`) REFERENCES `user`(`id`),
	CONSTRAINT `fk_comments_reply_to_id_comments_id_fk` FOREIGN KEY (`reply_to_id`) REFERENCES `comments`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `commit_comments` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`repo_id` integer NOT NULL,
	`commit_sha` text NOT NULL,
	`author_id` text NOT NULL,
	`body` text NOT NULL,
	`path` text,
	`position` integer,
	`line` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`edited_at` integer,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `fk_commit_comments_repo_id_repositories_id_fk` FOREIGN KEY (`repo_id`) REFERENCES `repositories`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_commit_comments_author_id_user_id_fk` FOREIGN KEY (`author_id`) REFERENCES `user`(`id`)
);
--> statement-breakpoint
CREATE TABLE `commit_statuses` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`repo_id` integer NOT NULL,
	`sha` text NOT NULL,
	`context` text NOT NULL,
	`state` text NOT NULL,
	`target_url` text,
	`description` text,
	`creator_id` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `fk_commit_statuses_repo_id_repositories_id_fk` FOREIGN KEY (`repo_id`) REFERENCES `repositories`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_commit_statuses_creator_id_user_id_fk` FOREIGN KEY (`creator_id`) REFERENCES `user`(`id`)
);
--> statement-breakpoint
CREATE TABLE `device_codes` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`device_code_hash` text NOT NULL UNIQUE,
	`user_code` text NOT NULL UNIQUE,
	`client_id` text NOT NULL,
	`scopes` text NOT NULL,
	`status` text NOT NULL,
	`user_id` text,
	`interval` integer NOT NULL,
	`last_polled_at` integer,
	`expires_at` integer NOT NULL,
	`consumed_at` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `fk_device_codes_user_id_user_id_fk` FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `discussion_categories` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`repo_id` integer NOT NULL,
	`name` text NOT NULL,
	`slug` text NOT NULL,
	`emoji` text NOT NULL,
	`description` text,
	`format` text DEFAULT 'open' NOT NULL,
	`position` integer DEFAULT 0 NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `fk_discussion_categories_repo_id_repositories_id_fk` FOREIGN KEY (`repo_id`) REFERENCES `repositories`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `discussion_upvotes` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`issue_id` integer NOT NULL,
	`comment_id` integer,
	`user_id` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `fk_discussion_upvotes_issue_id_issues_id_fk` FOREIGN KEY (`issue_id`) REFERENCES `issues`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_discussion_upvotes_comment_id_comments_id_fk` FOREIGN KEY (`comment_id`) REFERENCES `comments`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_discussion_upvotes_user_id_user_id_fk` FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `discussions` (
	`issue_id` integer PRIMARY KEY,
	`category_id` integer NOT NULL,
	`answer_comment_id` integer,
	`answer_chosen_at` integer,
	`answer_chosen_by_id` text,
	`locked` integer DEFAULT false NOT NULL,
	`pinned_at` integer,
	`state_reason` text,
	CONSTRAINT `fk_discussions_issue_id_issues_id_fk` FOREIGN KEY (`issue_id`) REFERENCES `issues`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_discussions_category_id_discussion_categories_id_fk` FOREIGN KEY (`category_id`) REFERENCES `discussion_categories`(`id`) ON DELETE RESTRICT,
	CONSTRAINT `fk_discussions_answer_comment_id_comments_id_fk` FOREIGN KEY (`answer_comment_id`) REFERENCES `comments`(`id`) ON DELETE SET NULL,
	CONSTRAINT `fk_discussions_answer_chosen_by_id_user_id_fk` FOREIGN KEY (`answer_chosen_by_id`) REFERENCES `user`(`id`) ON DELETE SET NULL
);
--> statement-breakpoint
CREATE TABLE `follows` (
	`follower_id` text NOT NULL,
	`followee_id` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `follows_pk` PRIMARY KEY(`follower_id`, `followee_id`),
	CONSTRAINT `fk_follows_follower_id_user_id_fk` FOREIGN KEY (`follower_id`) REFERENCES `user`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_follows_followee_id_user_id_fk` FOREIGN KEY (`followee_id`) REFERENCES `user`(`id`) ON DELETE CASCADE,
	CONSTRAINT "follow_not_self" CHECK("follower_id" <> "followee_id")
);
--> statement-breakpoint
CREATE TABLE `gist_comments` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`gist_id` text NOT NULL,
	`user_id` text NOT NULL,
	`body` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `fk_gist_comments_gist_id_gists_id_fk` FOREIGN KEY (`gist_id`) REFERENCES `gists`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_gist_comments_user_id_user_id_fk` FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `gist_stars` (
	`gist_id` text NOT NULL,
	`user_id` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `gist_stars_pk` PRIMARY KEY(`gist_id`, `user_id`),
	CONSTRAINT `fk_gist_stars_gist_id_gists_id_fk` FOREIGN KEY (`gist_id`) REFERENCES `gists`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_gist_stars_user_id_user_id_fk` FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `gists` (
	`id` text PRIMARY KEY,
	`owner_id` text NOT NULL,
	`description` text,
	`visibility` text DEFAULT 'public' NOT NULL,
	`fork_of_id` text,
	`is_fork` integer DEFAULT false NOT NULL,
	`pushed_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `fk_gists_owner_id_user_id_fk` FOREIGN KEY (`owner_id`) REFERENCES `user`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_gists_fork_of_id_gists_id_fk` FOREIGN KEY (`fork_of_id`) REFERENCES `gists`(`id`) ON DELETE SET NULL
);
--> statement-breakpoint
CREATE TABLE `gpg_keys` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`user_id` text NOT NULL,
	`primary_key_id` text NOT NULL,
	`key_ids` text NOT NULL,
	`public_key` text NOT NULL,
	`emails` text DEFAULT '[]' NOT NULL,
	`can_sign` integer DEFAULT true NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`expires_at` integer,
	CONSTRAINT `fk_gpg_keys_user_id_user_id_fk` FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `issues` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`repo_id` integer NOT NULL,
	`number` integer NOT NULL,
	`kind` text DEFAULT 'issue' NOT NULL,
	`author_id` text NOT NULL,
	`title` text NOT NULL,
	`body` text,
	`status` text DEFAULT 'open' NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`edited_at` integer,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`closed_at` integer,
	`closed_by_id` text,
	`state_reason` text,
	`milestone_id` integer,
	CONSTRAINT `fk_issues_repo_id_repositories_id_fk` FOREIGN KEY (`repo_id`) REFERENCES `repositories`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_issues_author_id_user_id_fk` FOREIGN KEY (`author_id`) REFERENCES `user`(`id`),
	CONSTRAINT `fk_issues_closed_by_id_user_id_fk` FOREIGN KEY (`closed_by_id`) REFERENCES `user`(`id`) ON DELETE SET NULL,
	CONSTRAINT `fk_issues_milestone_id_milestones_id_fk` FOREIGN KEY (`milestone_id`) REFERENCES `milestones`(`id`) ON DELETE SET NULL
);
--> statement-breakpoint
CREATE TABLE `labels` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`repo_id` integer NOT NULL,
	`name` text NOT NULL,
	`color` text NOT NULL,
	`description` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `fk_labels_repo_id_repositories_id_fk` FOREIGN KEY (`repo_id`) REFERENCES `repositories`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `logins` (
	`login` text NOT NULL,
	`kind` text NOT NULL,
	`ref_id` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL
);
--> statement-breakpoint
CREATE TABLE `milestones` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`repo_id` integer NOT NULL,
	`number` integer NOT NULL,
	`title` text NOT NULL,
	`description` text,
	`state` text DEFAULT 'open' NOT NULL,
	`due_on` integer,
	`creator_id` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`closed_at` integer,
	CONSTRAINT `fk_milestones_repo_id_repositories_id_fk` FOREIGN KEY (`repo_id`) REFERENCES `repositories`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_milestones_creator_id_user_id_fk` FOREIGN KEY (`creator_id`) REFERENCES `user`(`id`) ON DELETE SET NULL
);
--> statement-breakpoint
CREATE TABLE `notifications` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`user_id` text NOT NULL,
	`repo_id` integer NOT NULL,
	`issue_id` integer NOT NULL,
	`reason` text NOT NULL,
	`unread` integer DEFAULT true NOT NULL,
	`last_read_at` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `fk_notifications_user_id_user_id_fk` FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_notifications_repo_id_repositories_id_fk` FOREIGN KEY (`repo_id`) REFERENCES `repositories`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_notifications_issue_id_issues_id_fk` FOREIGN KEY (`issue_id`) REFERENCES `issues`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `oauth_apps` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`user_id` text NOT NULL,
	`name` text NOT NULL,
	`callback_url` text NOT NULL,
	`client_id` text NOT NULL UNIQUE,
	`client_secret_hash` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `fk_oauth_apps_user_id_user_id_fk` FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `oauth_codes` (
	`code_hash` text PRIMARY KEY,
	`app_id` integer NOT NULL,
	`user_id` text NOT NULL,
	`redirect_uri` text NOT NULL,
	`scopes` text NOT NULL,
	`expires_at` integer NOT NULL,
	`consumed_at` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `fk_oauth_codes_app_id_oauth_apps_id_fk` FOREIGN KEY (`app_id`) REFERENCES `oauth_apps`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_oauth_codes_user_id_user_id_fk` FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `org_memberships` (
	`org_id` integer NOT NULL,
	`user_id` text NOT NULL,
	`role` text DEFAULT 'member' NOT NULL,
	`state` text DEFAULT 'active' NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `org_memberships_pk` PRIMARY KEY(`org_id`, `user_id`),
	CONSTRAINT `fk_org_memberships_org_id_organizations_id_fk` FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_org_memberships_user_id_user_id_fk` FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `organizations` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`login` text NOT NULL,
	`name` text,
	`description` text,
	`blog` text,
	`location` text,
	`email` text,
	`twitter_username` text,
	`default_repository_permission` text DEFAULT 'read' NOT NULL,
	`members_can_create_repositories` integer DEFAULT true NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL
);
--> statement-breakpoint
CREATE TABLE `project_v2` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`owner_id` text NOT NULL,
	`number` integer NOT NULL,
	`title` text NOT NULL,
	`short_description` text,
	`readme` text,
	`public` integer DEFAULT false NOT NULL,
	`closed` integer DEFAULT false NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`closed_at` integer,
	CONSTRAINT `fk_project_v2_owner_id_user_id_fk` FOREIGN KEY (`owner_id`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `project_v2_fields` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`project_id` integer NOT NULL,
	`name` text NOT NULL,
	`data_type` text NOT NULL,
	`position` integer NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `fk_project_v2_fields_project_id_project_v2_id_fk` FOREIGN KEY (`project_id`) REFERENCES `project_v2`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `project_v2_item_field_values` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`item_id` integer NOT NULL,
	`field_id` integer NOT NULL,
	`value_text` text,
	`value_number` real,
	`value_date` text,
	`option_id` integer,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `fk_project_v2_item_field_values_item_id_project_v2_items_id_fk` FOREIGN KEY (`item_id`) REFERENCES `project_v2_items`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_project_v2_item_field_values_field_id_project_v2_fields_id_fk` FOREIGN KEY (`field_id`) REFERENCES `project_v2_fields`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_project_v2_item_field_values_option_id_project_v2_single_select_options_id_fk` FOREIGN KEY (`option_id`) REFERENCES `project_v2_single_select_options`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `project_v2_items` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`project_id` integer NOT NULL,
	`issue_id` integer,
	`draft_title` text,
	`draft_body` text,
	`archived` integer DEFAULT false NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `fk_project_v2_items_project_id_project_v2_id_fk` FOREIGN KEY (`project_id`) REFERENCES `project_v2`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_project_v2_items_issue_id_issues_id_fk` FOREIGN KEY (`issue_id`) REFERENCES `issues`(`id`) ON DELETE CASCADE,
	CONSTRAINT "project_v2_item_content" CHECK(("issue_id" is null) <> ("draft_title" is null))
);
--> statement-breakpoint
CREATE TABLE `project_v2_single_select_options` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`field_id` integer NOT NULL,
	`name` text NOT NULL,
	`color` text NOT NULL,
	`position` integer NOT NULL,
	CONSTRAINT `fk_project_v2_single_select_options_field_id_project_v2_fields_id_fk` FOREIGN KEY (`field_id`) REFERENCES `project_v2_fields`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `pull_request_review_comments` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`repo_id` integer NOT NULL,
	`pull_request_id` integer NOT NULL,
	`review_id` integer NOT NULL,
	`author_id` text NOT NULL,
	`body` text NOT NULL,
	`path` text NOT NULL,
	`side` text DEFAULT 'RIGHT' NOT NULL,
	`line` integer NOT NULL,
	`commit_sha` text,
	`in_reply_to_id` integer,
	`resolved_at` integer,
	`resolved_by_id` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `fk_pull_request_review_comments_repo_id_repositories_id_fk` FOREIGN KEY (`repo_id`) REFERENCES `repositories`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_pull_request_review_comments_pull_request_id_pull_requests_issue_id_fk` FOREIGN KEY (`pull_request_id`) REFERENCES `pull_requests`(`issue_id`) ON DELETE CASCADE,
	CONSTRAINT `fk_pull_request_review_comments_review_id_pull_request_reviews_id_fk` FOREIGN KEY (`review_id`) REFERENCES `pull_request_reviews`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_pull_request_review_comments_author_id_user_id_fk` FOREIGN KEY (`author_id`) REFERENCES `user`(`id`),
	CONSTRAINT `fk_pull_request_review_comments_in_reply_to_id_pull_request_review_comments_id_fk` FOREIGN KEY (`in_reply_to_id`) REFERENCES `pull_request_review_comments`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_pull_request_review_comments_resolved_by_id_user_id_fk` FOREIGN KEY (`resolved_by_id`) REFERENCES `user`(`id`)
);
--> statement-breakpoint
CREATE TABLE `pull_request_review_requests` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`issue_id` integer NOT NULL,
	`user_id` text NOT NULL,
	`requester_id` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `fk_pull_request_review_requests_issue_id_issues_id_fk` FOREIGN KEY (`issue_id`) REFERENCES `issues`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_pull_request_review_requests_user_id_user_id_fk` FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_pull_request_review_requests_requester_id_user_id_fk` FOREIGN KEY (`requester_id`) REFERENCES `user`(`id`) ON DELETE SET NULL
);
--> statement-breakpoint
CREATE TABLE `pull_request_reviews` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`repo_id` integer NOT NULL,
	`pull_request_id` integer NOT NULL,
	`author_id` text NOT NULL,
	`state` text DEFAULT 'pending' NOT NULL,
	`body` text,
	`commit_sha` text,
	`submitted_at` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `fk_pull_request_reviews_repo_id_repositories_id_fk` FOREIGN KEY (`repo_id`) REFERENCES `repositories`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_pull_request_reviews_pull_request_id_pull_requests_issue_id_fk` FOREIGN KEY (`pull_request_id`) REFERENCES `pull_requests`(`issue_id`) ON DELETE CASCADE,
	CONSTRAINT `fk_pull_request_reviews_author_id_user_id_fk` FOREIGN KEY (`author_id`) REFERENCES `user`(`id`)
);
--> statement-breakpoint
CREATE TABLE `pull_requests` (
	`issue_id` integer PRIMARY KEY,
	`source_branch` text NOT NULL,
	`target_branch` text NOT NULL,
	`head_repo_id` integer,
	`head_owner` text,
	`merged_at` integer,
	`merged_by` text,
	`merge_commit_sha` text,
	`is_draft` integer DEFAULT false NOT NULL,
	`base_sha` text,
	`head_sha` text,
	CONSTRAINT `fk_pull_requests_issue_id_issues_id_fk` FOREIGN KEY (`issue_id`) REFERENCES `issues`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_pull_requests_head_repo_id_repositories_id_fk` FOREIGN KEY (`head_repo_id`) REFERENCES `repositories`(`id`) ON DELETE SET NULL,
	CONSTRAINT `fk_pull_requests_merged_by_user_id_fk` FOREIGN KEY (`merged_by`) REFERENCES `user`(`id`)
);
--> statement-breakpoint
CREATE TABLE `rate_limits` (
	`key` text PRIMARY KEY,
	`count` integer NOT NULL,
	`window_started_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `reactions` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`issue_id` integer NOT NULL,
	`comment_id` integer,
	`user_id` text NOT NULL,
	`content` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `fk_reactions_issue_id_issues_id_fk` FOREIGN KEY (`issue_id`) REFERENCES `issues`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_reactions_comment_id_comments_id_fk` FOREIGN KEY (`comment_id`) REFERENCES `comments`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_reactions_user_id_user_id_fk` FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `release_assets` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`release_id` integer NOT NULL,
	`name` text NOT NULL,
	`label` text,
	`content_type` text NOT NULL,
	`size` integer NOT NULL,
	`state` text NOT NULL,
	`multipart` text,
	`download_count` integer DEFAULT 0 NOT NULL,
	`uploader_id` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `fk_release_assets_release_id_releases_id_fk` FOREIGN KEY (`release_id`) REFERENCES `releases`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_release_assets_uploader_id_user_id_fk` FOREIGN KEY (`uploader_id`) REFERENCES `user`(`id`)
);
--> statement-breakpoint
CREATE TABLE `releases` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`repo_id` integer NOT NULL,
	`tag_name` text NOT NULL,
	`target_commitish` text NOT NULL,
	`name` text,
	`body` text,
	`draft` integer DEFAULT false NOT NULL,
	`prerelease` integer DEFAULT false NOT NULL,
	`make_latest` text DEFAULT 'legacy' NOT NULL,
	`author_id` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`published_at` integer,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `fk_releases_repo_id_repositories_id_fk` FOREIGN KEY (`repo_id`) REFERENCES `repositories`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_releases_author_id_user_id_fk` FOREIGN KEY (`author_id`) REFERENCES `user`(`id`)
);
--> statement-breakpoint
CREATE TABLE `repositories` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`owner_id` text,
	`organization_id` integer,
	`name` text NOT NULL,
	`description` text,
	`visibility` text DEFAULT 'public' NOT NULL,
	`default_branch` text DEFAULT 'main' NOT NULL,
	`archived` integer DEFAULT false NOT NULL,
	`homepage` text,
	`topics` text DEFAULT '[]' NOT NULL,
	`is_template` integer DEFAULT false NOT NULL,
	`fork_of_id` integer,
	`is_fork` integer DEFAULT false NOT NULL,
	`has_issues` integer DEFAULT true NOT NULL,
	`has_wiki` integer DEFAULT true NOT NULL,
	`wiki_edit_restricted` integer DEFAULT false NOT NULL,
	`has_projects` integer DEFAULT false NOT NULL,
	`has_discussions` integer DEFAULT true NOT NULL,
	`allow_merge_commit` integer DEFAULT true NOT NULL,
	`allow_squash_merge` integer DEFAULT true NOT NULL,
	`allow_rebase_merge` integer DEFAULT true NOT NULL,
	`show_last_commit_column` integer DEFAULT false NOT NULL,
	`auto_refresh_pr_diffs` integer DEFAULT false NOT NULL,
	`next_issue_number` integer DEFAULT 1 NOT NULL,
	`next_milestone_number` integer DEFAULT 1 NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `fk_repositories_owner_id_user_id_fk` FOREIGN KEY (`owner_id`) REFERENCES `user`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_repositories_organization_id_organizations_id_fk` FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_repositories_fork_of_id_repositories_id_fk` FOREIGN KEY (`fork_of_id`) REFERENCES `repositories`(`id`) ON DELETE SET NULL,
	CONSTRAINT "repositories_single_owner" CHECK(("owner_id" is null) <> ("organization_id" is null))
);
--> statement-breakpoint
CREATE TABLE `repository_collaborators` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`repo_id` integer NOT NULL,
	`user_id` text NOT NULL,
	`role` text DEFAULT 'read' NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `fk_repository_collaborators_repo_id_repositories_id_fk` FOREIGN KEY (`repo_id`) REFERENCES `repositories`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_repository_collaborators_user_id_user_id_fk` FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `repository_subscriptions` (
	`repo_id` integer NOT NULL,
	`user_id` text NOT NULL,
	`ignored` integer DEFAULT false NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `repository_subscriptions_pk` PRIMARY KEY(`repo_id`, `user_id`),
	CONSTRAINT `fk_repository_subscriptions_repo_id_repositories_id_fk` FOREIGN KEY (`repo_id`) REFERENCES `repositories`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_repository_subscriptions_user_id_user_id_fk` FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `ssh_signing_keys` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`user_id` text NOT NULL,
	`title` text NOT NULL,
	`key` text NOT NULL,
	`fingerprint` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `fk_ssh_signing_keys_user_id_user_id_fk` FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `stars` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`repo_id` integer NOT NULL,
	`user_id` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `fk_stars_repo_id_repositories_id_fk` FOREIGN KEY (`repo_id`) REFERENCES `repositories`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_stars_user_id_user_id_fk` FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `team_memberships` (
	`team_id` integer NOT NULL,
	`user_id` text NOT NULL,
	`role` text DEFAULT 'member' NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `team_memberships_pk` PRIMARY KEY(`team_id`, `user_id`),
	CONSTRAINT `fk_team_memberships_team_id_teams_id_fk` FOREIGN KEY (`team_id`) REFERENCES `teams`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_team_memberships_user_id_user_id_fk` FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `team_repositories` (
	`team_id` integer NOT NULL,
	`repo_id` integer NOT NULL,
	`permission` text DEFAULT 'read' NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `team_repositories_pk` PRIMARY KEY(`team_id`, `repo_id`),
	CONSTRAINT `fk_team_repositories_team_id_teams_id_fk` FOREIGN KEY (`team_id`) REFERENCES `teams`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_team_repositories_repo_id_repositories_id_fk` FOREIGN KEY (`repo_id`) REFERENCES `repositories`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `teams` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`org_id` integer NOT NULL,
	`slug` text NOT NULL,
	`name` text NOT NULL,
	`description` text,
	`privacy` text DEFAULT 'closed' NOT NULL,
	`parent_team_id` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `fk_teams_org_id_organizations_id_fk` FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_teams_parent_team_id_teams_id_fk` FOREIGN KEY (`parent_team_id`) REFERENCES `teams`(`id`) ON DELETE SET NULL
);
--> statement-breakpoint
CREATE TABLE `thread_assignees` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`issue_id` integer NOT NULL,
	`user_id` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `fk_thread_assignees_issue_id_issues_id_fk` FOREIGN KEY (`issue_id`) REFERENCES `issues`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_thread_assignees_user_id_user_id_fk` FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `thread_labels` (
	`issue_id` integer NOT NULL,
	`label_id` integer NOT NULL,
	CONSTRAINT `thread_labels_pk` PRIMARY KEY(`issue_id`, `label_id`),
	CONSTRAINT `fk_thread_labels_issue_id_issues_id_fk` FOREIGN KEY (`issue_id`) REFERENCES `issues`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_thread_labels_label_id_labels_id_fk` FOREIGN KEY (`label_id`) REFERENCES `labels`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `thread_subscriptions` (
	`issue_id` integer NOT NULL,
	`user_id` text NOT NULL,
	`subscribed` integer DEFAULT true NOT NULL,
	`reason` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `thread_subscriptions_pk` PRIMARY KEY(`issue_id`, `user_id`),
	CONSTRAINT `fk_thread_subscriptions_issue_id_issues_id_fk` FOREIGN KEY (`issue_id`) REFERENCES `issues`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_thread_subscriptions_user_id_user_id_fk` FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `timeline_events` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`issue_id` integer NOT NULL,
	`actor_id` text NOT NULL,
	`event` text NOT NULL,
	`payload` text DEFAULT '{}' NOT NULL,
	`source_issue_id` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `fk_timeline_events_issue_id_issues_id_fk` FOREIGN KEY (`issue_id`) REFERENCES `issues`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_timeline_events_actor_id_user_id_fk` FOREIGN KEY (`actor_id`) REFERENCES `user`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_timeline_events_source_issue_id_issues_id_fk` FOREIGN KEY (`source_issue_id`) REFERENCES `issues`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `tokens` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`user_id` text NOT NULL,
	`name` text NOT NULL,
	`token_hash` text NOT NULL UNIQUE,
	`scopes` text NOT NULL,
	`last_used_at` integer,
	`expires_at` integer,
	`oauth_app_id` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `fk_tokens_user_id_user_id_fk` FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_tokens_oauth_app_id_oauth_apps_id_fk` FOREIGN KEY (`oauth_app_id`) REFERENCES `oauth_apps`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `user_api_id_counter` (
	`id` integer PRIMARY KEY,
	`value` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `webhook_deliveries` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`webhook_id` integer NOT NULL,
	`guid` text NOT NULL,
	`event` text NOT NULL,
	`action` text,
	`request_headers` text NOT NULL,
	`request_payload` text,
	`status` text NOT NULL,
	`status_code` integer,
	`response_headers` text,
	`response_payload` text,
	`duration_ms` integer NOT NULL,
	`redelivery` integer DEFAULT false NOT NULL,
	`delivered_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `fk_webhook_deliveries_webhook_id_webhooks_id_fk` FOREIGN KEY (`webhook_id`) REFERENCES `webhooks`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `webhooks` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`repo_id` integer NOT NULL,
	`url` text NOT NULL,
	`content_type` text DEFAULT 'form' NOT NULL,
	`secret_sealed` text,
	`events` text DEFAULT '["push"]' NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	`last_status_code` integer,
	`last_status` text,
	`last_message` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `fk_webhooks_repo_id_repositories_id_fk` FOREIGN KEY (`repo_id`) REFERENCES `repositories`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX `account_userId_idx` ON `account` (`user_id`);--> statement-breakpoint
CREATE INDEX `session_userId_idx` ON `session` (`user_id`);--> statement-breakpoint
CREATE INDEX `verification_identifier_idx` ON `verification` (`identifier`);--> statement-breakpoint
CREATE INDEX `activity_user_created_idx` ON `activities` (`user_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `activity_repo_created_idx` ON `activities` (`repo_id`,`created_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `branch_protection_repo_pattern_idx` ON `branch_protection_rules` (`repo_id`,`pattern`);--> statement-breakpoint
CREATE INDEX `branch_protection_repo_created_idx` ON `branch_protection_rules` (`repo_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `check_run_repo_sha_idx` ON `check_runs` (`repo_id`,`head_sha`,`id`);--> statement-breakpoint
CREATE INDEX `check_run_suite_idx` ON `check_runs` (`suite_id`,`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `check_suite_repo_sha_idx` ON `check_suites` (`repo_id`,`head_sha`);--> statement-breakpoint
CREATE INDEX `comment_issue_created_idx` ON `comments` (`issue_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `commit_comment_repo_commit_idx` ON `commit_comments` (`repo_id`,`commit_sha`,`created_at`);--> statement-breakpoint
CREATE INDEX `commit_comment_repo_created_idx` ON `commit_comments` (`repo_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `commit_status_repo_sha_context_idx` ON `commit_statuses` (`repo_id`,`sha`,`context`,`id`);--> statement-breakpoint
CREATE INDEX `device_code_expires_idx` ON `device_codes` (`expires_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `discussion_category_repo_slug_idx` ON `discussion_categories` (`repo_id`,`slug`);--> statement-breakpoint
CREATE UNIQUE INDEX `discussion_category_repo_name_idx` ON `discussion_categories` (`repo_id`,lower("name"));--> statement-breakpoint
CREATE UNIQUE INDEX `discussion_upvote_discussion_idx` ON `discussion_upvotes` (`issue_id`,`user_id`) WHERE "discussion_upvotes"."comment_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX `discussion_upvote_comment_idx` ON `discussion_upvotes` (`comment_id`,`user_id`) WHERE "discussion_upvotes"."comment_id" is not null;--> statement-breakpoint
CREATE INDEX `discussion_category_pinned_idx` ON `discussions` (`category_id`,`pinned_at`);--> statement-breakpoint
CREATE INDEX `discussion_answer_idx` ON `discussions` (`answer_comment_id`);--> statement-breakpoint
CREATE INDEX `follow_followee_idx` ON `follows` (`followee_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `gist_comment_gist_created_idx` ON `gist_comments` (`gist_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `gist_comment_user_idx` ON `gist_comments` (`user_id`);--> statement-breakpoint
CREATE INDEX `gist_star_user_idx` ON `gist_stars` (`user_id`);--> statement-breakpoint
CREATE INDEX `gist_owner_created_idx` ON `gists` (`owner_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `gist_visibility_updated_idx` ON `gists` (`visibility`,`updated_at`);--> statement-breakpoint
CREATE INDEX `gist_fork_of_idx` ON `gists` (`fork_of_id`);--> statement-breakpoint
CREATE INDEX `gpg_key_user_idx` ON `gpg_keys` (`user_id`);--> statement-breakpoint
CREATE INDEX `issue_milestone_idx` ON `issues` (`milestone_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `issue_repo_number_idx` ON `issues` (`repo_id`,`number`);--> statement-breakpoint
CREATE INDEX `issue_repo_state_created_idx` ON `issues` (`repo_id`,`status`,`created_at`);--> statement-breakpoint
CREATE INDEX `issue_repo_state_updated_idx` ON `issues` (`repo_id`,`status`,`updated_at`);--> statement-breakpoint
CREATE INDEX `issue_repo_kind_state_created_idx` ON `issues` (`repo_id`,`kind`,`status`,`created_at`);--> statement-breakpoint
CREATE INDEX `issue_repo_kind_state_updated_idx` ON `issues` (`repo_id`,`kind`,`status`,`updated_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `label_repo_name_idx` ON `labels` (`repo_id`,lower("name"));--> statement-breakpoint
CREATE UNIQUE INDEX `logins_login_idx` ON `logins` (lower("login"));--> statement-breakpoint
CREATE UNIQUE INDEX `logins_ref_idx` ON `logins` (`kind`,`ref_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `milestone_repo_number_idx` ON `milestones` (`repo_id`,`number`);--> statement-breakpoint
CREATE UNIQUE INDEX `milestone_repo_title_idx` ON `milestones` (`repo_id`,lower("title"));--> statement-breakpoint
CREATE UNIQUE INDEX `notification_user_issue_idx` ON `notifications` (`user_id`,`issue_id`);--> statement-breakpoint
CREATE INDEX `notification_user_updated_idx` ON `notifications` (`user_id`,`updated_at`);--> statement-breakpoint
CREATE INDEX `notification_user_unread_idx` ON `notifications` (`user_id`,`updated_at`) WHERE "notifications"."unread";--> statement-breakpoint
CREATE INDEX `notification_issue_idx` ON `notifications` (`issue_id`);--> statement-breakpoint
CREATE INDEX `oauth_app_user_idx` ON `oauth_apps` (`user_id`);--> statement-breakpoint
CREATE INDEX `oauth_code_expires_idx` ON `oauth_codes` (`expires_at`);--> statement-breakpoint
CREATE INDEX `org_membership_user_idx` ON `org_memberships` (`user_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `org_login_idx` ON `organizations` (lower("login"));--> statement-breakpoint
CREATE UNIQUE INDEX `project_v2_owner_number_idx` ON `project_v2` (`owner_id`,`number`);--> statement-breakpoint
CREATE UNIQUE INDEX `project_v2_field_name_idx` ON `project_v2_fields` (`project_id`,lower("name"));--> statement-breakpoint
CREATE UNIQUE INDEX `project_v2_value_item_field_idx` ON `project_v2_item_field_values` (`item_id`,`field_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `project_v2_item_issue_idx` ON `project_v2_items` (`project_id`,`issue_id`);--> statement-breakpoint
CREATE INDEX `project_v2_item_created_idx` ON `project_v2_items` (`project_id`,`created_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `project_v2_option_name_idx` ON `project_v2_single_select_options` (`field_id`,lower("name"));--> statement-breakpoint
CREATE INDEX `review_comment_pr_created_idx` ON `pull_request_review_comments` (`pull_request_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `review_comment_review_idx` ON `pull_request_review_comments` (`review_id`);--> statement-breakpoint
CREATE INDEX `review_comment_reply_idx` ON `pull_request_review_comments` (`in_reply_to_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `review_request_issue_user_idx` ON `pull_request_review_requests` (`issue_id`,`user_id`);--> statement-breakpoint
CREATE INDEX `review_request_user_idx` ON `pull_request_review_requests` (`user_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `review_pending_idx` ON `pull_request_reviews` (`repo_id`,`pull_request_id`,`author_id`) WHERE "pull_request_reviews"."state" = 'pending';--> statement-breakpoint
CREATE INDEX `review_pr_created_idx` ON `pull_request_reviews` (`pull_request_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `review_author_idx` ON `pull_request_reviews` (`author_id`);--> statement-breakpoint
CREATE INDEX `pr_branches_idx` ON `pull_requests` (`source_branch`,`target_branch`);--> statement-breakpoint
CREATE INDEX `rate_limit_window_idx` ON `rate_limits` (`window_started_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `reaction_issue_user_content_idx` ON `reactions` (`issue_id`,`user_id`,`content`) WHERE "reactions"."comment_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX `reaction_comment_user_content_idx` ON `reactions` (`comment_id`,`user_id`,`content`) WHERE "reactions"."comment_id" is not null;--> statement-breakpoint
CREATE INDEX `reaction_user_idx` ON `reactions` (`user_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `release_asset_release_name_idx` ON `release_assets` (`release_id`,`name`);--> statement-breakpoint
CREATE INDEX `release_repo_created_idx` ON `releases` (`repo_id`,`created_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `release_published_tag_idx` ON `releases` (`repo_id`,`tag_name`) WHERE "releases"."draft" = false;--> statement-breakpoint
CREATE UNIQUE INDEX `repo_owner_name_idx` ON `repositories` (`owner_id`,`name`);--> statement-breakpoint
CREATE UNIQUE INDEX `repo_org_name_idx` ON `repositories` (`organization_id`,`name`);--> statement-breakpoint
CREATE INDEX `repo_name_idx` ON `repositories` (`name`);--> statement-breakpoint
CREATE INDEX `repo_visibility_idx` ON `repositories` (`visibility`);--> statement-breakpoint
CREATE INDEX `repo_fork_of_idx` ON `repositories` (`fork_of_id`);--> statement-breakpoint
CREATE INDEX `repo_org_idx` ON `repositories` (`organization_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `collab_repo_user_idx` ON `repository_collaborators` (`repo_id`,`user_id`);--> statement-breakpoint
CREATE INDEX `collab_user_idx` ON `repository_collaborators` (`user_id`);--> statement-breakpoint
CREATE INDEX `repository_subscription_user_idx` ON `repository_subscriptions` (`user_id`);--> statement-breakpoint
CREATE INDEX `ssh_signing_key_user_idx` ON `ssh_signing_keys` (`user_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `star_repo_user_idx` ON `stars` (`repo_id`,`user_id`);--> statement-breakpoint
CREATE INDEX `star_user_idx` ON `stars` (`user_id`);--> statement-breakpoint
CREATE INDEX `team_membership_user_idx` ON `team_memberships` (`user_id`);--> statement-breakpoint
CREATE INDEX `team_repository_repo_idx` ON `team_repositories` (`repo_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `team_org_slug_idx` ON `teams` (`org_id`,lower("slug"));--> statement-breakpoint
CREATE INDEX `team_org_idx` ON `teams` (`org_id`);--> statement-breakpoint
CREATE INDEX `team_parent_idx` ON `teams` (`parent_team_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `thread_assignee_issue_user_idx` ON `thread_assignees` (`issue_id`,`user_id`);--> statement-breakpoint
CREATE INDEX `thread_assignee_user_idx` ON `thread_assignees` (`user_id`);--> statement-breakpoint
CREATE INDEX `thread_label_label_idx` ON `thread_labels` (`label_id`);--> statement-breakpoint
CREATE INDEX `thread_subscription_user_idx` ON `thread_subscriptions` (`user_id`);--> statement-breakpoint
CREATE INDEX `timeline_issue_idx` ON `timeline_events` (`issue_id`,`created_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `timeline_cross_reference_idx` ON `timeline_events` (`issue_id`,`source_issue_id`) WHERE "timeline_events"."event" = 'cross-referenced';--> statement-breakpoint
CREATE INDEX `token_user_idx` ON `tokens` (`user_id`);--> statement-breakpoint
CREATE INDEX `token_oauth_app_idx` ON `tokens` (`oauth_app_id`);--> statement-breakpoint
CREATE INDEX `webhook_delivery_webhook_idx` ON `webhook_deliveries` (`webhook_id`,`id`);--> statement-breakpoint
CREATE INDEX `webhook_repo_idx` ON `webhooks` (`repo_id`);--> statement-breakpoint
-- Allocate the numeric API ID in the same SQLite write as the user.
CREATE TRIGGER user_allocate_api_id AFTER INSERT ON "user"
WHEN NEW.api_id = 0
BEGIN
	INSERT INTO user_api_id_counter (id, value) VALUES (1, 1)
	ON CONFLICT (id) DO UPDATE SET value = value + 1;
	UPDATE "user" SET api_id = (SELECT value FROM user_api_id_counter WHERE id = 1)
	WHERE id = NEW.id;
END;
