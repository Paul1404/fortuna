CREATE TABLE worth_days (
 user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
 date date NOT NULL,
 observed_at timestamptz NOT NULL,
 snapshot jsonb NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX worth_day ON worth_days(user_id,date);
--> statement-breakpoint
CREATE TABLE broker_days (
 user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
 account_id text NOT NULL REFERENCES investment_source_accounts(id) ON DELETE CASCADE,
 date date NOT NULL,
 currency text NOT NULL,
 cash_minor bigint,
 portfolio_minor bigint NOT NULL,
 chart_minor bigint,
 quoted_at timestamptz,
 source text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX broker_day ON broker_days(user_id,account_id,date);
