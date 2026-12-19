ALTER TABLE "transactions" ADD COLUMN "ai_reason" text;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION reset_filing_on_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.ai_reason := NULL;
  NEW.ai_attempts := 0;
  NEW.ai_reviewed := false;
  NEW.ai_reviewed_at := NULL;
  NEW.ai_retry_at := NULL;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TRIGGER reconsider_filing ON transactions;
--> statement-breakpoint
CREATE TRIGGER reconsider_filing BEFORE UPDATE ON transactions
FOR EACH ROW WHEN (
  NEW.category_id IS NULL AND NEW.category_source IS DISTINCT FROM 'manual'
  AND (OLD.ai_reason IS NOT NULL OR OLD.ai_attempts > 0 OR OLD.ai_reviewed OR OLD.ai_retry_at IS NOT NULL)
  AND (OLD.description, OLD.merchant_name, OLD.counterparty_name, OLD.amount_minor, OLD.category_id, OLD.currency, OLD.booking_date, OLD.bank_details)
    IS DISTINCT FROM (NEW.description, NEW.merchant_name, NEW.counterparty_name, NEW.amount_minor, NEW.category_id, NEW.currency, NEW.booking_date, NEW.bank_details)
) EXECUTE FUNCTION reset_filing_on_evidence();
