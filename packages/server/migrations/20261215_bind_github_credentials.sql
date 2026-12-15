-- Leave earlier credentials unbound. A login name alone cannot prove ownership.
ALTER TABLE auth_sessions ADD COLUMN github_user_id integer;
ALTER TABLE api_tokens ADD COLUMN github_user_id integer;
