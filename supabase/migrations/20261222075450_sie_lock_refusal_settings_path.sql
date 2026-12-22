-- Body from 20261005193558_sie_undo_lock_preflight.sql. Changed: the two
-- refusals that send the user to the fiscal-year page name it by the menu's
-- current path, Inställningar > Bokföring och skatt > Räkenskapsår. The lock
-- date refusal keeps Inställningar > Bokföring, the page that holds the field.
-- Signature, volatility, search_path and grants are unchanged.
CREATE OR REPLACE FUNCTION public.sie_write_lock_refusal(p_company_id uuid, p_period_id uuid,
  p_from date, p_to date, p_action text) RETURNS text
LANGUAGE plpgsql STABLE SET search_path = public AS $$
DECLARE v_period public.fiscal_periods; v_lock date; v_label text; v_dates text;
BEGIN
  IF p_action IS NULL OR p_action NOT IN ('undo','replace') THEN
    RAISE EXCEPTION 'Unknown SIE write action %', p_action USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_period FROM public.fiscal_periods WHERE id = p_period_id AND company_id = p_company_id;
  IF FOUND THEN
    v_label := format('Räkenskapsåret %s (%s till %s)', v_period.name,
      to_char(v_period.period_start, 'YYYY-MM-DD'), to_char(v_period.period_end, 'YYYY-MM-DD'));
    IF v_period.is_closed THEN
      IF coalesce(v_period.closed_externally, false) AND v_period.closing_entry_id IS NULL THEN
        RETURN v_label || ' är markerat som avslutat i ett tidigare program. Öppna det igen under '
          || 'Inställningar > Bokföring och skatt > Räkenskapsår (knappen Öppna igen) först och försök igen.';
      END IF;
      RETURN v_label || ' är stängt och tar inte emot fler verifikationer, så importen kan inte '
        || CASE p_action WHEN 'undo' THEN 'ångras.' ELSE 'ersättas.' END;
    END IF;
    IF v_period.locked_at IS NOT NULL THEN
      RETURN v_label || ' är låst. Lås upp det under Inställningar > Bokföring och skatt > Räkenskapsår först och försök igen.';
    END IF;
  END IF;
  IF p_from IS NULL THEN RETURN NULL; END IF;
  SELECT bookkeeping_locked_through INTO v_lock FROM public.company_settings WHERE company_id = p_company_id;
  IF v_lock IS NULL OR v_lock < p_from THEN RETURN NULL; END IF;
  v_dates := to_char(p_from, 'YYYY-MM-DD');
  IF p_to IS NOT NULL AND p_to > p_from THEN v_dates := v_dates || ' till ' || to_char(p_to, 'YYYY-MM-DD'); END IF;
  RETURN format('Bokföringen är låst t.o.m. %s, och %s %s. Lås upp till och med %s först: sätt '
      || 'Bokföring låst t.o.m. till %s eller tidigare, eller töm fältet, under Inställningar > Bokföring och '
      || 'försök igen. Lås bokföringen igen när %s är klar.',
    to_char(v_lock, 'YYYY-MM-DD'),
    CASE p_action WHEN 'undo' THEN 'ångringen bokför storno med de importerade verifikationernas datum,'
      ELSE 'ersättningen bokför storno och de nya verifikationerna i räkenskapsåret,' END,
    v_dates, to_char(p_from, 'YYYY-MM-DD'), to_char(p_from - 1, 'YYYY-MM-DD'),
    CASE p_action WHEN 'undo' THEN 'ångringen' ELSE 'den nya importen' END);
END;
$$;
