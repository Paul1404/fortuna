-- Changes to matching keys invalidate even a running turn through xmin.
CREATE TRIGGER reconsider_filing_keys BEFORE UPDATE ON transactions
FOR EACH ROW WHEN (
 NEW.category_id IS NULL AND NEW.category_source IS DISTINCT FROM 'manual'
 AND (OLD.counterparty_iban, OLD.recurring_payment_id, OLD.merchant_id)
 IS DISTINCT FROM (NEW.counterparty_iban, NEW.recurring_payment_id, NEW.merchant_id)
) EXECUTE FUNCTION reset_filing_on_evidence();
--> statement-breakpoint
CREATE FUNCTION wake_related_filings() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  party text;
  merchant text;
  iban text;
  recurring text;
  direction integer;
BEGIN
  IF TG_TABLE_NAME = 'transactions' THEN
    IF NEW.category_source IS NULL OR NEW.category_source NOT IN ('manual','rule','recurring')
       OR NEW.category_id IS NULL OR NEW.status <> 'booked' OR NEW.transfer_group_id IS NOT NULL
       OR NEW.type = 'transfer' THEN RETURN NULL; END IF;
    IF TG_OP = 'UPDATE' AND (OLD.category_id, OLD.category_source, OLD.status, OLD.merchant_id,
        OLD.counterparty_name, OLD.counterparty_iban, OLD.description, OLD.amount_minor)
        IS NOT DISTINCT FROM (NEW.category_id, NEW.category_source, NEW.status, NEW.merchant_id,
        NEW.counterparty_name, NEW.counterparty_iban, NEW.description, NEW.amount_minor)
        THEN RETURN NULL; END IF;
    party := NEW.counterparty_name;
    merchant := NEW.merchant_id;
    iban := NEW.counterparty_iban;
    direction := sign(NEW.amount_minor);
  ELSIF TG_TABLE_NAME = 'merchants' THEN
    merchant := NEW.id;
  ELSIF TG_TABLE_NAME = 'recurring_payments' THEN
    recurring := NEW.id;
  END IF;
  UPDATE transactions t SET ai_reviewed=false, ai_attempts=0, ai_reason=NULL,
      ai_reviewed_at=NULL, ai_retry_at=NULL
  WHERE t.user_id=NEW.user_id AND t.category_id IS NULL AND t.category_source IS DISTINCT FROM 'manual'
    AND t.status='booked' AND t.type <> 'transfer' AND t.transfer_group_id IS NULL
    AND (t.ai_reviewed OR t.ai_retry_at IS NOT NULL OR t.ai_attempts>0)
    AND (direction IS NULL OR sign(t.amount_minor)=direction)
    AND (TG_TABLE_NAME='categorization_rules' OR t.recurring_payment_id=recurring
      OR t.counterparty_iban=iban OR t.merchant_id=merchant OR t.counterparty_name=party);
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER filing_history AFTER INSERT OR UPDATE ON transactions
FOR EACH ROW WHEN (NEW.category_id IS NOT NULL AND NEW.category_source IN ('manual','rule','recurring'))
EXECUTE FUNCTION wake_related_filings();
--> statement-breakpoint
CREATE TRIGGER filing_default AFTER UPDATE ON merchants
FOR EACH ROW WHEN (NEW.default_category_id IS DISTINCT FROM OLD.default_category_id)
EXECUTE FUNCTION wake_related_filings();
--> statement-breakpoint
CREATE TRIGGER filing_recurring AFTER UPDATE ON recurring_payments
FOR EACH ROW WHEN (NEW.category_id IS DISTINCT FROM OLD.category_id)
EXECUTE FUNCTION wake_related_filings();
--> statement-breakpoint
CREATE TRIGGER filing_rules AFTER INSERT OR UPDATE OF category_id, is_active, priority,
 description_contains, merchant_contains, counterparty_iban, amount_min_minor, amount_max_minor,
 account_id, direction ON categorization_rules
FOR EACH ROW WHEN (NEW.is_active) EXECUTE FUNCTION wake_related_filings();
