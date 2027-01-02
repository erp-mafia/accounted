import { PROPOSALS_PLACE_SV } from '@/lib/pending-operations/proposals-place'
import { UNFINISHED_WARNING_CODES } from '@/lib/pending-operations/unfinished-warnings'
import type { UiWidget } from './types'

/**
 * Pending Operations Widget: MCP Apps inline HTML.
 * The approval queue for staged operations, rendered in the conversation.
 * Approve/reject are human CLICKS inside the widget, so the positive
 * acknowledgment for high-risk operations is first-party instead of
 * agent-asserted: the click sends confirmed=true. Only an operation that
 * cannot be taken back (the list's cannot_be_undone, risk-tiers.ts
 * cannotBeUndone) arms the button first and approves on the second click;
 * a booking approves on one. A click goes through the view's own
 * door (gnubok_approve_from_view, with the token the list result handed this
 * view) so the record names the person, not the AI (../view-approval.ts);
 * without a token it falls back to gnubok_approve_pending_operation.
 * Triggered by gnubok_list_pending_operations with render_ui=true.
 * On a key without pending_operations:approve (the default one-click
 * connection since issue #3408, can_approve=false in the list result) the AI
 * cannot approve, and the person's click can: through the view's own doors,
 * on the rows the list handed a token for, which are shown opened. There is
 * no fallback there: every other row, and one a click did not decide, is
 * opened in Accounted.
 */

export const PENDING_OPERATIONS_HTML = `<!DOCTYPE html>
<html lang="sv">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Att godkänna - Accounted</title>
<style>
  :root {
    --bg: #fafafa;
    --surface: #ffffff;
    --border: rgba(0,0,0,0.1);
    --text: #1a1a1a;
    --text-muted: #6b6b6b;
    --success: #5a7a5a;
    --success-bg: rgba(90,122,90,0.08);
    --error: #b35a3a;
    --error-bg: rgba(179,90,58,0.08);
    --warn: #a5813c;
    --warn-bg: rgba(165,129,60,0.1);
    --accent: #3b3b3b;
  }
  .dark {
    --bg: #161616;
    --surface: #1e1e1e;
    --border: rgba(255,255,255,0.1);
    --text: #e5e5e5;
    --text-muted: #999;
    --success: #7aab7a;
    --success-bg: rgba(122,171,122,0.1);
    --error: #d4816a;
    --error-bg: rgba(212,129,106,0.1);
    --warn: #c9a45e;
    --warn-bg: rgba(201,164,94,0.12);
    --accent: #ccc;
  }
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body {
    font-family: system-ui, -apple-system, sans-serif;
    background: var(--bg);
    color: var(--text);
    font-size: 13px;
    line-height: 1.5;
    padding: 12px;
  }
  .header {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    margin-bottom: 12px;
    padding-bottom: 8px;
    border-bottom: 1px solid var(--border);
  }
  .header h1 { font-size: 15px; font-weight: 600; }
  .counter { font-size: 12px; color: var(--text-muted); font-variant-numeric: tabular-nums; }
  .loading { text-align: center; padding: 32px; color: var(--text-muted); }
  .empty { text-align: center; padding: 32px; color: var(--text-muted); }
  table { width: 100%; border-collapse: collapse; }
  th {
    text-align: left; font-weight: 500; font-size: 11px;
    text-transform: uppercase; letter-spacing: 0.05em;
    color: var(--text-muted); padding: 6px 8px;
    border-bottom: 1px solid var(--border);
  }
  td { padding: 8px; border-bottom: 1px solid var(--border); vertical-align: middle; }
  tr.committed { background: var(--success-bg); }
  tr.rejected td { color: var(--text-muted); }
  tr.rejected .title { text-decoration: line-through; }
  tr.error-row { background: var(--error-bg); }
  .title { cursor: pointer; }
  .title:hover { text-decoration: underline; }
  .op-type { font-size: 11px; color: var(--text-muted); }
  .date { font-variant-numeric: tabular-nums; white-space: nowrap; color: var(--text-muted); }
  .chip {
    display: inline-block; font-size: 11px; padding: 1px 8px;
    border-radius: 99px; border: 1px solid var(--border);
    color: var(--text-muted); white-space: nowrap;
  }
  .chip.high { color: var(--error); border-color: var(--error); background: var(--error-bg); }
  .chip.medium { color: var(--warn); border-color: var(--warn); background: var(--warn-bg); }
  .actions { text-align: right; white-space: nowrap; }
  button {
    font-size: 12px; padding: 4px 12px; border-radius: 99px;
    border: 1px solid var(--border); background: var(--surface);
    color: var(--text); cursor: pointer; margin-left: 6px;
  }
  button:hover { background: var(--bg); }
  button:disabled { opacity: 0.5; cursor: default; }
  button.approve { border-color: var(--success); color: var(--success); }
  button.approve.armed { background: var(--error-bg); border-color: var(--error); color: var(--error); font-weight: 600; }
  button.reject { color: var(--text-muted); }
  .check { color: var(--success); font-weight: 600; }
  .status-note { font-size: 11px; color: var(--text-muted); }
  .readonly-note { font-size: 12px; color: var(--text-muted); margin: 0 0 8px; }
  .error-msg { color: var(--error); font-size: 11px; margin-top: 2px; }
  .preview-row td { background: var(--bg); padding: 8px 12px; }
  .preview-row pre {
    font-size: 11px; white-space: pre-wrap; word-break: break-word;
    max-height: 220px; overflow-y: auto; color: var(--text-muted);
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  }
  .arm-note { font-size: 11px; color: var(--error); display: block; margin-top: 2px; }
  .review { display: grid; gap: 10px; }
  .review .label {
    display: block; font-size: 11px; font-weight: 500; text-transform: uppercase;
    letter-spacing: 0.05em; color: var(--text-muted); margin-bottom: 3px;
  }
  .review .why { white-space: pre-wrap; }
  .warn-note { color: var(--warn); background: var(--warn-bg); border-radius: 6px; padding: 6px 8px; white-space: pre-wrap; }
  td > .warn-note { margin-top: 4px; }
  .review details summary { cursor: pointer; font-size: 11px; color: var(--text-muted); }
  .kontering { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
  .kontering th, .kontering td { padding: 3px 12px 3px 0; border-bottom: none; }
  .kontering th {
    padding-top: 0; padding-bottom: 4px; text-transform: none; letter-spacing: 0;
    font-weight: 400; border-bottom: 1px solid var(--border);
  }
  .kontering .num { text-align: right; white-space: nowrap; }
  /* Phone width: date and chip, then the proposal, then its buttons, so that none of them ends up outside the frame. */
  @media (max-width: 560px) {
    #content > table, #content > table > tbody { display: block; }
    #content > table > thead { display: none; }
    #content > table > tbody > tr {
      display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px;
      padding: 8px; border-bottom: 1px solid var(--border);
    }
    #content > table > tbody > tr > td { padding: 0; border-bottom: none; }
    #content > table > tbody > tr > td:nth-child(2) { order: 1; flex: 1 0 100%; }
    #content > table > tbody > tr > .actions { order: 2; margin-left: auto; white-space: normal; }
    #content > table > tbody > .preview-row > td { flex: 1 0 100%; min-width: 0; }
  }
</style>
</head>
<body>
<div class="header">
  <h1>Att godkänna</h1>
  <span class="counter" id="counter"></span>
</div>
<div id="content"><div class="loading">Hämtar förslag…</div></div>

<script>
(function() {
  // ── MCP Apps Bridge ──
  let rpcId = 1;
  const pending = new Map();
  let operations = [];
  let handled = 0;
  // false only when the list result says that the AI cannot approve or reject
  // through this key. Then no click may use the AI's own tools either.
  let canApprove = true;
  // One token per pending operation, handed to this view in the list
  // result's _meta (never to the model): with it a click goes through the
  // view's own door and is recorded as the person's approval. Empty when the
  // connection has no approval view: where the AI may approve, every click
  // then uses the ordinary approve tool, recorded as the AI's approval.
  let viewTokens = {};
  // Where each proposal is opened in Accounted; only where the AI may not approve.
  let appLinks = {};
  // No row of this list can be decided here.
  let readOnly = false;
  // A host that never answers must not strand a row in "Arbetar..." with its
  // buttons gone: time the RPC out so the catch path restores the row and
  // the user can retry. 30s covers slow commits (journal posting, emails).
  const RPC_TIMEOUT_MS = 30000;

  function sendRequest(method, params) {
    const id = rpcId++;
    return new Promise(function(resolve, reject) {
      const timer = setTimeout(function() {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error('Inget svar fr\\u00e5n v\\u00e4rden inom 30 sekunder. F\\u00f6rs\\u00f6k igen.'));
        }
      }, RPC_TIMEOUT_MS);
      pending.set(id, {
        resolve: function(v) { clearTimeout(timer); resolve(v); },
        reject: function(e) { clearTimeout(timer); reject(e); }
      });
      window.parent.postMessage({ jsonrpc: '2.0', id: id, method: method, params: params }, '*');
    });
  }

  function sendNotification(method, params) {
    window.parent.postMessage({ jsonrpc: '2.0', method: method, params: params }, '*');
  }

  function callTool(name, args) {
    return sendRequest('tools/call', { name: name, arguments: args });
  }

  window.addEventListener('message', function(e) {
    const msg = e.data;
    if (!msg || msg.jsonrpc !== '2.0') return;

    if (msg.id != null && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) entry.reject(msg.error);
      else entry.resolve(msg.result);
      return;
    }

    if (msg.method === 'ui/notifications/tool-result') {
      const sc = msg.params && msg.params.structuredContent;
      if (sc && sc.operations) {
        operations = sc.operations;
        canApprove = sc.can_approve !== false;
        const viewMeta = msg.params._meta && msg.params._meta['accounted/approval_view'];
        viewTokens = (viewMeta && viewMeta.tokens) || {};
        appLinks = (viewMeta && viewMeta.links) || {};
        readOnly = !canApprove && !operations.some(decidedHere);
        // The click is the only yes there is: what it approves is shown from the start.
        if (!canApprove) operations.forEach(function(op) { op._expanded = decidedHere(op); });
        handled = 0;
        render();
      }
      return;
    }

    if (msg.method === 'ui/notifications/tool-input') return;
    if (msg.method === 'ui/notifications/host-context-changed') {
      applyTheme(msg.params);
      return;
    }
  });

  function applyTheme(ctx) {
    if (!ctx) return;
    if (ctx.theme === 'dark') document.documentElement.classList.add('dark');
    else document.documentElement.classList.remove('dark');
  }

  // ── Initialize ──
  sendRequest('ui/initialize', {
    name: 'gnubok-pending-operations',
    version: '1.0.0'
  }).then(function(res) {
    if (res && res.hostContext) applyTheme(res.hostContext);
    sendNotification('ui/notifications/initialized');
  }).catch(function() {
    sendNotification('ui/notifications/initialized');
  });

  // ── Render ──
  function render() {
    const el = document.getElementById('content');
    const counterEl = document.getElementById('counter');
    counterEl.textContent = handled + ' av ' + operations.length + ' hanterade';

    if (!operations.length) {
      el.innerHTML = '<div class="empty">Inga v\\u00e4ntande operationer.</div>';
      return;
    }

    let html = (!readOnly ? '' : '<p class="readonly-note">Den h\\u00e4r anslutningen kan inte godk\\u00e4nna eller avvisa. G\\u00f6r det i Accounted under ${PROPOSALS_PLACE_SV}.</p>') +
      '<table><thead><tr>' +
      '<th>Skapad</th><th>\\u00c5tg\\u00e4rd</th><th></th><th></th>' +
      '</tr></thead><tbody>';

    operations.forEach(function(op, i) {
      const cls = op._done === 'committed' ? 'committed' : (op._done === 'rejected' ? 'rejected' : (op._error ? 'error-row' : ''));
      html += '<tr class="' + cls + '" data-idx="' + i + '">';
      html += '<td class="date">' + esc((op.created_at || '').slice(0, 10)) + '</td>';
      html += '<td><span class="title" data-toggle="' + i + '">' + esc(op.title || op.operation_type || '') + '</span>' +
        '<div class="op-type">' + numberLabel(op) + esc(op.operation_type || '') + (proposer(op) ? ' \\u00b7 ' + esc(proposer(op)) : '') + '</div>' +
        (op._error ? '<div class="error-msg">' + esc(op._error) + '</div>' : '') +
        (op._unfinished || []).map(function(text) { return '<div class="warn-note">' + esc(text) + '</div>'; }).join('') +
        '</td>';
      html += '<td>' + finalChip(op) + '</td>';
      html += '<td class="actions">' + actionCell(op, i) + '</td>';
      html += '</tr>';

      if (op._expanded && (op.preview_data || op.agent_reason)) {
        html += '<tr class="preview-row"><td colspan="4">' + reviewHtml(op) + '</td></tr>';
      }
    });

    html += '</tbody></table>';
    el.innerHTML = html;

    document.querySelectorAll('[data-toggle]').forEach(function(t) {
      t.addEventListener('click', function() {
        const idx = parseInt(t.dataset.toggle);
        operations[idx]._expanded = !operations[idx]._expanded;
        render();
      });
    });
    document.querySelectorAll('button[data-approve]').forEach(function(b) {
      b.addEventListener('click', function() { approve(parseInt(b.dataset.approve)); });
    });
    document.querySelectorAll('button[data-reject]').forEach(function(b) {
      b.addEventListener('click', function() { reject(parseInt(b.dataset.reject)); });
    });
    document.querySelectorAll('button[data-open]').forEach(function(b) {
      b.addEventListener('click', function() { openInAccounted(parseInt(b.dataset.open)); });
    });
  }

  // Whether a click here decides the proposal: where the AI may approve too,
  // every one that is shown, else while the view's own door takes it. One
  // that this connection may not read (preview_data.withheld) never is.
  function decidedHere(op) {
    if (op.preview_data && op.preview_data.withheld) return false;
    return canApprove || (!!viewTokens[op.id] && !op._inAccounted);
  }

  // The proposal's number in its company, as Accounted shows it
  // ("F\\u00f6rslag 128"), so the widget and the app name the same proposal.
  // Nothing for a row without one (an older server, or a proposal decided
  // before numbers).
  function numberLabel(op) {
    return Number.isInteger(op.operation_number) && op.operation_number > 0
      ? 'F\\u00f6rslag ' + op.operation_number + ' \\u00b7 '
      : '';
  }

  // Who staged it, as the list tool names it ("Claude \\u00e5t Jonas Ek");
  // the raw label from an older server that does not send proposed_by.
  function proposer(op) {
    return op.proposed_by || op.actor_label || '';
  }

  // Whether approving it cannot be taken back: the list says so; an older
  // list without the field keeps the second click on every high-risk row.
  function isFinal(op) {
    return op.cannot_be_undone === true || (op.cannot_be_undone === undefined && op.risk_level === 'high');
  }

  // The one exception chip: nothing for a booking or a setting.
  function finalChip(op) {
    return isFinal(op) ? '<span class="chip high">kan inte \\u00e5ngras</span>' : '';
  }

  // The button, named for what it does to a supplier invoice, as the app's is
  // (components/pending-operations/use-proposal-invoice.ts); the plain approval for the rest.
  function approveLabel(op) {
    if (op.operation_type === 'approve_supplier_invoice') return 'Attestera';
    const books = op.operation_type === 'create_supplier_invoice_from_inbox' && op.preview_data ? op.preview_data.will_post_journal_entry : null;
    return books === true ? 'Bokf\\u00f6r' : books === false ? 'Registrera' : 'Godk\\u00e4nn';
  }

  function actionCell(op, i) {
    if (op._done === 'committed') return '<span class="check">\\u2713 Godk\\u00e4nd</span>';
    if (op._done === 'rejected') return '<span class="status-note">Avvisad</span>';
    if (op._working) return '<span class="status-note">Arbetar\\u2026</span>';
    if (!decidedHere(op)) {
      return appLinks[op.id]
        ? '<button data-open="' + i + '">\\u00d6ppna i Accounted</button>'
        : '<span class="status-note">I Accounted</span>';
    }
    let html = '';
    if (op._armed) {
      // Something that cannot be taken back: the second click approves it.
      html += '<button class="approve armed" data-approve="' + i + '">Godk\\u00e4nn, kan inte \\u00e5ngras</button>';
      html += '<span class="arm-note">Klicka igen f\\u00f6r att godk\\u00e4nna.</span>';
    } else {
      html += '<button class="reject" data-reject="' + i + '">Avvisa</button>';
      html += '<button class="approve" data-approve="' + i + '">' + approveLabel(op) + '</button>';
    }
    return html;
  }

  // The expanded row: the warnings staging put on the proposal, the stager's
  // reason (agent_reason) and the kontering the approval posts, found in the
  // preview the way the app's review finds it (components/pending-operations/
  // review-model.ts, stagedPostingLines; vocabulary.ts, complianceWarningOf).
  // The whole preview stays one click away under "Alla uppgifter"; a preview
  // with neither a reason nor lines shows as before, as its raw data. Where
  // the click is the only yes, a warning always shows as one, and a preview
  // without lines is open.
  function reviewHtml(op) {
    const reason = typeof op.agent_reason === 'string' ? op.agent_reason.trim() : '';
    const lines = postingLines(op.preview_data);
    const warned = warnings(op.preview_data);
    const raw = op.preview_data ? '<pre>' + esc(JSON.stringify(op.preview_data, null, 2)) + '</pre>' : '';
    if (!reason && !lines.length && (canApprove || !warned.length)) return raw;
    let html = '<div class="review">';
    warned.forEach(function(text) {
      html += '<div class="warn-note">' + esc(text) + '</div>';
    });
    if (reason) {
      html += '<div><span class="label">Varf\\u00f6r</span><div class="why">' + esc(reason) + '</div></div>';
    }
    if (lines.length) {
      html += '<div><span class="label">Kontering</span><table class="kontering"><thead><tr>' +
        '<th>Konto</th><th class="num">Debet</th><th class="num">Kredit</th></tr></thead><tbody>';
      lines.forEach(function(line) {
        const account = line.account_number != null ? line.account_number : line.account;
        const name = line.account_name || line.line_description || '';
        html += '<tr><td>' + esc(account) + (name ? ' ' + esc(name) : '') + '</td>' +
          '<td class="num">' + money(line.debit_amount != null ? line.debit_amount : line.debit) + '</td>' +
          '<td class="num">' + money(line.credit_amount != null ? line.credit_amount : line.credit) + '</td></tr>';
      });
      html += '</tbody></table></div>';
    }
    const added = addedAccounts(op.preview_data, lines);
    if (added) html += '<div>' + esc(added) + '</div>';
    if (raw) html += '<details' + (canApprove || lines.length ? '' : ' open') + '><summary>Alla uppgifter</summary>' + raw + '</details>';
    return html + '</div>';
  }

  // The standard BAS accounts the approval adds to the kontoplan, as the
  // app's review says it (review-model.ts, addedAccountsFact).
  function addedAccounts(data, lines) {
    const numbers = data && Array.isArray(data.will_activate_accounts) ? data.will_activate_accounts : [];
    if (!numbers.length) return '';
    const named = numbers.map(function(number) {
      const line = lines.filter(function(l) { return l.account_number === number && l.account_name; })[0];
      return line ? number + ' ' + line.account_name : String(number);
    });
    return (numbers.length === 1 ? 'Kontot ' : 'Kontona ') + named.join(', ') + ' l\\u00e4ggs till i kontoplanen';
  }

  function warnings(data) {
    if (!data || typeof data !== 'object') return [];
    const out = [];
    if (typeof data.compliance_warning === 'string' && data.compliance_warning.trim()) out.push(data.compliance_warning.trim());
    if (Array.isArray(data.vat_warnings)) {
      data.vat_warnings.forEach(function(w) {
        if (w && typeof w.message_sv === 'string' && w.message_sv.trim()) out.push(w.message_sv.trim());
      });
    }
    return out;
  }

  // A kontering row as the staged previews write one (review-model.ts, isPostingLine).
  function isPostingLines(value) {
    return Array.isArray(value) && value.length > 0 && value.every(function(line) {
      return !!line && typeof line === 'object' &&
        ('account' in line || 'account_number' in line) &&
        ('debit' in line || 'credit' in line || 'debit_amount' in line || 'credit_amount' in line);
    });
  }

  function postingLines(data) {
    if (!data || typeof data !== 'object') return [];
    if (isPostingLines(data.lines)) return data.lines;
    if (isPostingLines(data.preview_lines)) return data.preview_lines;
    for (const key in data) {
      const nested = data[key];
      if (nested && typeof nested === 'object' && isPostingLines(nested.lines)) return nested.lines;
    }
    return [];
  }

  function money(value) {
    const n = Number(value);
    if (value == null || value === '' || !isFinite(n) || n === 0) return '';
    return n.toLocaleString('sv-SE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function esc(s) { const d = document.createElement('div'); d.textContent = s == null ? '' : String(s); return d.innerHTML; }

  function parseResult(res) {
    if (res && res.structuredContent) return res.structuredContent;
    if (res && res.content && res.content[0]) {
      try { return JSON.parse(res.content[0].text); } catch (e) { return {}; }
    }
    return {};
  }

  function errMsg(result, fallback) {
    if (result && result.error && typeof result.error === 'object') {
      return result.error.message_sv || result.error.message_en || fallback;
    }
    if (result && typeof result.error === 'string') return result.error;
    return null;
  }

  // A question this view has no answer to (the invoice was booked from another
  // copy meanwhile) is answered in Accounted, where the proposal waits.
  function whereToAnswer(result) {
    return result.error_code === 'VOUCHER_NEEDS_CONFIRMATION' && result.operation_status === 'pending'
      ? ' Ska den bokf\\u00f6ras \\u00e4nd\\u00e5: godk\\u00e4nn f\\u00f6rslaget i Accounted under ${PROPOSALS_PLACE_SV}.'
      : '';
  }

  // ── Actions ──
  function approve(idx) {
    const op = operations[idx];
    if (op._done || op._working) return;
    if (isFinal(op) && !op._armed) {
      op._armed = true;
      render();
      return;
    }

    op._working = true;
    op._armed = false;
    op._error = null;
    render();

    const args = { operation_id: op.id };
    if (op.risk_level === 'high') args.confirmed = true;

    approveCall(op, args).then(function(res) {
      op._working = false;
      const result = parseResult(res);
      const err = errMsg(result, 'Kunde inte godk\\u00e4nna operationen.');
      if (result.status === 'committed') {
        op._done = 'committed';
        op._unfinished = unfinishedWarnings(result.data);
        handled++;
        notifyProgress('Godk\\u00e4nde "' + (op.title || op.operation_type) + '" via widgeten.');
      } else {
        notDecided(op, (err || 'Kunde inte godk\\u00e4nna operationen (status: ' + (result.status || 'ok\\u00e4nd') + ').') + whereToAnswer(result));
      }
      render();
    }).catch(function(err) {
      op._working = false;
      notDecided(op, noAnswer(err, 'Kunde inte godk\\u00e4nna operationen.'));
      render();
    });
  }

  // What an approval that went through left to look at, as the app says it
  // (lib/pending-operations/unfinished-warnings.ts).
  function unfinishedWarnings(data) {
    const codes = ${JSON.stringify(UNFINISHED_WARNING_CODES)};
    return (data && Array.isArray(data.warnings) ? data.warnings : []).filter(function(w) {
      return w && codes.indexOf(w.code) !== -1 && typeof w.message_sv === 'string';
    }).map(function(w) { return w.message_sv; });
  }

  // The click did not decide it, and the row says why. Where the click is the
  // only way in, it is not tried twice: the proposal is opened in Accounted.
  function notDecided(op, why) {
    op._error = why;
    op._inAccounted = !canApprove;
  }

  // A call that broke may have been taken: the person is told to look.
  function noAnswer(err, fallback) {
    if (!canApprove) return 'Inget svar kom tillbaka. \\u00d6ppna f\\u00f6rslaget i Accounted och se om det \\u00e4r avgjort.';
    return (err && err.message) || fallback;
  }

  // Whether the answer says that the view's own door is shut to this view (no
  // view on the connection, tokens expired).
  function isShut(res) {
    const result = parseResult(res);
    return !!(result && result.error && result.error.code === 'VIEW_APPROVAL_UNAVAILABLE');
  }

  // Through the view's own door, with the token. Shut once, later clicks do
  // not try it again.
  function throughDoor(name, op, args) {
    return callTool(name, Object.assign({ view_token: viewTokens[op.id] }, args)).then(function(res) {
      if (isShut(res)) viewTokens = {};
      return res;
    });
  }

  // The person's click, through the view's own door when this view holds a
  // token for the operation. Only when that door is unavailable (no token,
  // a refused or expired token, a host that does not route it) does the
  // click go through the ordinary approve tool, which the record names as
  // the AI's approval: understated, never overstated. Where the AI may not
  // approve, the click never does: what the door answers stands.
  function approveCall(op, args) {
    if (!canApprove) return throughDoor('gnubok_approve_from_view', op, args);
    if (!viewTokens[op.id]) return callTool('gnubok_approve_pending_operation', args);
    return throughDoor('gnubok_approve_from_view', op, args).then(function(res) {
      return isShut(res) ? callTool('gnubok_approve_pending_operation', args) : res;
    }, function(err) {
      // A host that refused the call (a JSON-RPC error) will refuse the next
      // one too; a timeout may be one slow commit, so the tokens stay.
      if (err && typeof err.code === 'number') viewTokens = {};
      return callTool('gnubok_approve_pending_operation', args);
    });
  }

  // Avvisa: the ordinary tool where the AI may reject, else the view's own door.
  function rejectCall(op) {
    return canApprove
      ? callTool('gnubok_reject_pending_operation', { operation_id: op.id, reason: 'Avvisad i granskningswidgeten' })
      : throughDoor('gnubok_reject_from_view', op, { operation_id: op.id });
  }

  function reject(idx) {
    const op = operations[idx];
    if (op._done || op._working) return;

    op._working = true;
    op._error = null;
    render();

    rejectCall(op).then(function(res) {
      op._working = false;
      const result = parseResult(res);
      if (result.status === 'rejected') {
        op._done = 'rejected';
        handled++;
        notifyProgress('Avvisade "' + (op.title || op.operation_type) + '" via widgeten.');
      } else {
        notDecided(op, errMsg(result) || 'Kunde inte avvisa operationen.');
      }
      render();
    }).catch(function(err) {
      op._working = false;
      notDecided(op, noAnswer(err, 'Kunde inte avvisa operationen.'));
      render();
    });
  }

  // From the person's own click: the host asks before it opens the page, and
  // says so when it did not.
  function openInAccounted(idx) {
    const op = operations[idx];
    function notOpened() {
      op._error = 'L\\u00e4nken \\u00f6ppnades inte. F\\u00f6rslaget finns i Accounted under ${PROPOSALS_PLACE_SV}.';
      render();
    }
    sendRequest('ui/open-link', { url: appLinks[op.id] }).then(function(res) {
      if (res && res.isError) notOpened();
    }, notOpened);
  }

  function notifyProgress(line) {
    sendNotification('ui/updateContext', {
      content: [{ type: 'text', text: line + ' ' + handled + ' av ' + operations.length + ' hanterade.' }]
    });
  }
})();
</script>
</body>
</html>`

export const pendingOperationsWidget: UiWidget = {
  uri: 'ui://pending-operations/app.html',
  name: 'Pending Operations',
  description: 'Interactive approval queue for staged operations: approve or reject with a human click',
  html: PENDING_OPERATIONS_HTML,
}
