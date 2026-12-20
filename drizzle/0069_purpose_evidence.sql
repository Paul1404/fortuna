-- Compare the same local party even when imports differ in punctuation or case.
CREATE FUNCTION filing_party(value text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
 SELECT nullif(regexp_replace(replace(lower(normalize(value, NFKC)), 'ß', 'ss'), '[^[:alnum:]]+', '', 'g'), '')
$$;
--> statement-breakpoint
CREATE FUNCTION wake_purpose_filings() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='UPDATE' AND (OLD.category_id,OLD.category_source,OLD.status,OLD.transfer_group_id,OLD.type,
 OLD.counterparty_name,OLD.counterparty_iban,OLD.merchant_name,OLD.description,OLD.bank_details,OLD.amount_minor,OLD.currency)
 IS NOT DISTINCT FROM (NEW.category_id,NEW.category_source,NEW.status,NEW.transfer_group_id,NEW.type,
 NEW.counterparty_name,NEW.counterparty_iban,NEW.merchant_name,NEW.description,NEW.bank_details,NEW.amount_minor,NEW.currency)
 THEN RETURN NULL; END IF;
 UPDATE transactions t SET ai_reviewed=false, ai_attempts=0, ai_reason=NULL, ai_reviewed_at=NULL, ai_retry_at=NULL
 WHERE t.user_id=NEW.user_id AND t.category_id IS NULL AND t.category_source IS DISTINCT FROM 'manual'
 AND t.status='booked' AND t.type <> 'transfer' AND t.transfer_group_id IS NULL
 AND (t.ai_reviewed OR t.ai_retry_at IS NOT NULL OR t.ai_attempts>0)
 AND sign(t.amount_minor)=sign(NEW.amount_minor) AND t.currency=NEW.currency
 AND (filing_party(t.counterparty_iban)=filing_party(NEW.counterparty_iban)
 OR filing_party(coalesce(t.counterparty_name,t.merchant_name))=filing_party(coalesce(NEW.counterparty_name,NEW.merchant_name)));
 RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER filing_purpose AFTER INSERT OR UPDATE ON transactions
FOR EACH ROW WHEN (NEW.category_source='manual' AND NEW.category_id IS NOT NULL AND NEW.status='booked'
 AND NEW.type <> 'transfer' AND NEW.transfer_group_id IS NULL)
EXECUTE FUNCTION wake_purpose_filings();
