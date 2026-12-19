ALTER TABLE "transactions" ADD COLUMN "ai_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "transactions" ADD COLUMN "ai_reviewed_at" timestamp with time zone;--> statement-breakpoint
UPDATE transactions SET ai_reviewed = false, ai_retry_at = NULL
WHERE ai_reviewed AND status = 'booked' AND type <> 'transfer'
  AND transfer_group_id IS NULL AND category_id IS NULL
  AND category_source IS DISTINCT FROM 'manual';
--> statement-breakpoint
CREATE FUNCTION reset_filing_on_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.ai_attempts := 0;
  NEW.ai_reviewed := false;
  NEW.ai_reviewed_at := NULL;
  NEW.ai_retry_at := NULL;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER reconsider_filing BEFORE UPDATE ON transactions
FOR EACH ROW WHEN (
  NEW.category_id IS NULL AND NEW.category_source IS DISTINCT FROM 'manual'
  AND (OLD.ai_attempts > 0 OR OLD.ai_reviewed OR OLD.ai_retry_at IS NOT NULL)
  AND (OLD.description, OLD.merchant_name, OLD.counterparty_name, OLD.amount_minor, OLD.category_id)
    IS DISTINCT FROM (NEW.description, NEW.merchant_name, NEW.counterparty_name, NEW.amount_minor, NEW.category_id)
) EXECUTE FUNCTION reset_filing_on_evidence();
