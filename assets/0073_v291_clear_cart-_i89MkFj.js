const e=`-- 2.9 clear the cart / invoice (clear-cart-previews 1-4, approved 2026-12-07)
--   * bp_shortcut_defaults learns the Sale screen's «Cart» keys, so the web saves a person's own keys for them
--     (clearItems Ctrl+Delete, clearInvoice Alt+Delete, removeLast Ctrl+Backspace, undoClear Ctrl+Shift+Z)
--   * bp_log_add learns the client actions cart.clear / cart.restore (category cart) and cart.clear_many (an alert)
-- The shop's choices (confirm, undo, buttons, protection) live in sales_rules.cart_clear: the cloud keeps unknown keys
-- of sales_rules as they are, nothing to do for them here. Safe to run twice.

create or replace function bp_shortcut_defaults() returns jsonb language sql immutable set search_path = public as $$
  select '{"help":{"combo":"F1","scope":"global"},"shortcuts":{"combo":"?","scope":"global"},"search":{"combo":"Ctrl+K","scope":"global"},
    "switchUser":{"combo":"Ctrl+Shift+L","scope":"global"},"close":{"combo":"Esc","scope":"global"},"clockIn":{"combo":"Ctrl+Shift+I","scope":"global"},
    "clockOut":{"combo":"Ctrl+Shift+O","scope":"global"},"newPurchase":{"combo":"Ctrl+Shift+P","scope":"global"},"newExpense":{"combo":"Ctrl+Shift+E","scope":"global"},
    "newInvoice":{"combo":"F7","scope":"pos"},"productSearch":{"combo":"F2","scope":"pos"},"customer":{"combo":"F3","scope":"pos"},
    "discount":{"combo":"F4","scope":"pos"},"holdInvoice":{"combo":"F8","scope":"pos"},"checkout":{"combo":"F9","scope":"pos"},
    "cardPay":{"combo":"F10","scope":"pos"},"printLast":{"combo":"F12","scope":"pos"},"sendWhatsapp":{"combo":"Ctrl+Shift+W","scope":"pos"},
    "clearItems":{"combo":"Ctrl+Delete","scope":"pos"},"clearInvoice":{"combo":"Alt+Delete","scope":"pos"},
    "removeLast":{"combo":"Ctrl+Backspace","scope":"pos"},"undoClear":{"combo":"Ctrl+Shift+Z","scope":"pos"}}'::jsonb
$$;

create or replace function bp_log_add(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); act text := a->>'action'; cat text; lid uuid;
begin
  cat := case act when 'print.reprint' then 'print' when 'auth.sign_in' then 'auth' when 'auth.sign_out' then 'auth' when 'export.file' then 'export'
                    when 'terminal.update' then 'settings' when 'invoice.send' then 'print'
                    when 'import.file' then 'import' when 'import.undo' then 'import' -- 1.9.8 (b9)
                    when 'cart.clear' then 'cart' when 'cart.restore' then 'cart' when 'cart.clear_many' then 'cart' end; -- 2.9
  if cat is null then perform bp_raise('FORBIDDEN'); end if;
  -- web terminal profiles live in the browser (spec §4.6): their change is logged by the client
  if act = 'terminal.update' and not bp_can('settings', 'edit') then perform bp_raise('FORBIDDEN'); end if;
  lid := bp_log(act, cat, left(a->>'entity_type', 40), left(a->>'entity_id', 80), left(a->>'entity_label', 120),
                case when jsonb_typeof(a->'details') = 'object' and length((a->'details')::text) <= 4000
                     then (a->'details') - 'pin' - 'password' - 'mid' else '{}' end,
                case when act = 'cart.clear_many' then 'alert' else 'info' end);
  return (select bp_log_json(l) from activity_log l where id = lid);
end $$;
`;export{e as default};
