/* ============================================================
   Finance > Import statements: for a card or account that can't be
   linked (Apple Card). Pick the account (or make a new card), add CSV
   exports or PDF statements, look each one over, then import.
   api/_family/finance/statements.js reads each file (CSV here and
   now, PDF through Claude) and saves only what's imported: already
   imported transactions are skipped, and each statement's balance
   becomes that month's month-end.
   Opened from the Transactions tab ("Import") and a hand-kept
   account's drawer: Fin.importStatements(accountId?).
   ============================================================ */
(function () {
  'use strict';
  var $ = Hub.$, $$ = Hub.$$, esc = Hub.esc;
  var MAX = 4 * 1024 * 1024;
  var UPLOAD = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 15V3"/><path d="m7 8 5-5 5 5"/><path d="M5 21h14"/></svg>';
  Fin.icons = Fin.icons || {};
  Fin.icons.upload = UPLOAD;

  function hand() { return (Fin.data.accounts || []).filter(function (a) { return a.src !== 'plaid'; }); }
  function acctName(a) { return (a.nick || a.name) + (a.mask ? ' ••' + a.mask : ''); }
  function day(d, opts) { return new Date(d + 'T12:00:00').toLocaleDateString('en-US', opts || { month: 'short', day: 'numeric' }); }
  // "October 2026" for a calendar-month statement, else "Sep 3 – Oct 2, 2026".
  function periodLabel(s) {
    if (!s.start || !s.end) return s.file;
    var last = new Date(+s.end.slice(0, 4), +s.end.slice(5, 7), 0).getDate();
    if (s.start.slice(0, 7) === s.end.slice(0, 7) && (s.kind === 'csv' || (+s.start.slice(8) === 1 && +s.end.slice(8) === last))) {
      return day(s.end, { month: 'long', year: 'numeric' });
    }
    return day(s.start) + ' – ' + day(s.end, { month: 'short', day: 'numeric', year: 'numeric' });
  }

  Fin.importStatements = function (acctId) {
    var items = [];   // { id, file, status: reading|ready|error, error, kind, start, end, closing, ..., transactions, open }
    var seq = 0, running = 0, queue = [];
    var accts = hand();
    var preset = acctId || (accts.filter(function (a) { return a.type === 'credit'; })[0] || accts[0] || {}).id || '_new';

    var m = document.createElement('div');
    m.className = 'hub-modal';
    m.innerHTML = '<div class="hub-modal-box fin-st-box" role="dialog" aria-modal="true" aria-labelledby="st-title">' +
      '<h3 id="st-title">Import statements</h3>' +
      '<p class="fin-muted">For a card or account that can’t be linked, like Apple Card. Nothing is saved until you’ve looked it over.</p>' +
      '<div class="cf-row"><label class="field"><span>Into</span><select name="acct">' +
        accts.map(function (a) { return '<option value="' + esc(a.id) + '"' + (a.id === preset ? ' selected' : '') + '>' + esc(acctName(a)) + '</option>'; }).join('') +
        '<option value="_new"' + (preset === '_new' ? ' selected' : '') + '>A new credit card…</option></select></label>' +
      '<label class="field" data-new' + (preset === '_new' ? '' : ' hidden') + '><span>Card name</span><input class="input" name="newName" maxlength="80" value="Apple Card" /></label></div>' +
      '<div class="fin-st-drop" data-drop>' + UPLOAD +
        '<span><b>Add CSV exports or PDF statements</b><br /><span class="fin-muted">Several at once is fine, a month or a year.</span></span>' +
        '<button class="btn btn-primary btn-sm" type="button" data-pick>Choose files</button>' +
        '<input type="file" multiple accept=".csv,.pdf,text/csv,application/pdf" hidden /></div>' +
      '<details class="fin-st-how"><summary>Getting them from Apple Card</summary><ol>' +
        '<li>Open the Wallet app and tap Apple Card.</li>' +
        '<li>Tap <b>Card Balance</b>, then a month under Statements.</li>' +
        '<li>Tap <b>Export Transactions</b> for a CSV (exact, and read right here), or <b>Download PDF Statement</b> (read by Claude, and it includes the statement’s balance).</li></ol>' +
        '<p class="fin-muted">Neither file is kept. A month that’s already been imported is skipped, so adding it again is safe.</p></details>' +
      '<ul class="fin-st-list" data-list></ul>' +
      '<label class="cf-check" data-setbal hidden><input type="checkbox" name="setBalance" checked /> <span></span></label>' +
      '<p class="cf-error" role="alert" hidden></p>' +
      '<div class="hub-modal-actions"><button class="btn btn-ghost" type="button" data-cancel>Cancel</button>' +
        '<button class="btn btn-primary" type="button" data-go disabled>Import</button></div></div>';

    var box = $('.hub-modal-box', m), input = $('input[type=file]', m), sel = $('select[name=acct]', m);
    var err = $('.cf-error', m), go = $('[data-go]', m);

    function close() { m.remove(); document.removeEventListener('keydown', onKey); }
    function onKey(e) { if (e.key === 'Escape') close(); }
    document.addEventListener('keydown', onKey);
    m.addEventListener('click', function (e) { if (e.target === m) close(); });
    $('[data-cancel]', m).addEventListener('click', close);
    sel.addEventListener('change', function () { $('[data-new]', m).hidden = sel.value !== '_new'; draw(); });
    $('[data-pick]', m).addEventListener('click', function () { input.click(); });
    input.addEventListener('change', function () { add(input.files); input.value = ''; });
    var drop = $('[data-drop]', m);
    ['dragenter', 'dragover'].forEach(function (t) { drop.addEventListener(t, function (e) { e.preventDefault(); drop.classList.add('is-over'); }); });
    ['dragleave', 'drop'].forEach(function (t) { drop.addEventListener(t, function (e) { e.preventDefault(); drop.classList.remove('is-over'); }); });
    drop.addEventListener('drop', function (e) { add(e.dataTransfer.files); });

    function add(files) {
      [].slice.call(files || []).forEach(function (f) {
        var it = { id: ++seq, file: f.name, status: 'reading', transactions: [] };
        items.push(it);
        if (!/\.(csv|pdf|txt)$/i.test(f.name) && !/csv|pdf|text/.test(f.type)) { it.status = 'error'; it.error = 'Not a CSV or PDF.'; return; }
        if (f.size > MAX) { it.status = 'error'; it.error = 'Too big (4 MB at most).' + (/\.pdf$/i.test(f.name) ? ' Try the CSV export.' : ''); return; }
        queue.push({ it: it, f: f });
      });
      pump(); draw();
    }
    // Two at a time: a PDF can take Claude half a minute.
    function pump() {
      while (running < 2 && queue.length) {
        var job = queue.shift(); running++;
        (function (it, f) {
          Hub.api('fin-statement-read', { raw: f, contentType: f.type || 'application/octet-stream' }).then(function (r) {
            Object.assign(it, r, { status: 'ready' });
            it.closingInput = r.closing != null ? Fin.moneyInput(Math.max(0, r.closing)) : '';
          }).catch(function (e) { it.status = 'error'; it.error = e.message; })
            .then(function () { running--; pump(); if (document.body.contains(m)) draw(); });
        })(job.it, job.f);
      }
    }

    function totals(it) {
      var out = 0, inn = 0;
      it.transactions.forEach(function (t) { if (t.amt < 0) out -= t.amt; else inn += t.amt; });
      return { out: out, inn: inn };
    }
    function closingOf(it) { var v = Fin.parseMoney(it.closingInput); return v == null || isNaN(v) ? null : v; }
    function ready() { return items.filter(function (it) { return it.status === 'ready'; }); }

    function itemHTML(it) {
      if (it.status === 'reading') return '<li class="fin-st-item is-busy"><span class="fin-st-name">' + esc(it.file) + '</span><span class="fin-muted">' + (/\.pdf$/i.test(it.file) ? 'Claude is reading the statement…' : 'Reading…') + '</span></li>';
      if (it.status === 'error') return '<li class="fin-st-item is-error"><span class="fin-st-name">' + esc(it.file) + '</span><span>' + esc(it.error) + '</span>' +
        '<button class="btn btn-ghost btn-icon btn-sm fin-st-x" type="button" data-remove="' + it.id + '" aria-label="Remove">' + Hub.icons.x + '</button></li>';
      var t = totals(it);
      return '<li class="fin-st-item">' +
        '<div class="fin-st-top"><span class="fin-st-name">' + esc(periodLabel(it)) + (it.issuer ? ' <span class="fin-muted">· ' + esc(it.issuer) + '</span>' : '') + '</span>' +
          '<button class="btn btn-ghost btn-icon btn-sm fin-st-x" type="button" data-remove="' + it.id + '" aria-label="Remove ' + esc(it.file) + '">' + Hub.icons.x + '</button></div>' +
        '<span class="fin-acct-sub">' + (it.kind === 'pdf' ? 'PDF' : 'CSV') + ' · ' + Hub.plural(it.transactions.length, 'transaction') +
          ' · ' + Fin.amt(t.out, { cents: true }) + ' out · ' + Fin.amt(t.inn, { cents: true }) + ' in</span>' +
        '<div class="fin-st-row"><label class="fin-st-bal"><span>Balance at the end</span><input class="input" inputmode="decimal" data-closing="' + it.id + '" value="' + esc(it.closingInput) + '" placeholder="' + (it.kind === 'csv' ? 'Optional' : '') + '" /></label>' +
          '<button class="btn btn-ghost btn-sm" type="button" data-open="' + it.id + '" aria-expanded="' + !!it.open + '">' + (it.open ? 'Hide' : 'Show') + ' transactions</button>' +
          '<button class="btn btn-ghost btn-sm" type="button" data-flip="' + it.id + '" title="If purchases show as money in, this turns every amount around">Flip in / out</button></div>' +
        (it.open ? '<ul class="fin-st-tx">' + it.transactions.map(function (x) {
          return '<li><span class="fin-muted">' + esc(day(x.date)) + '</span><span class="fin-st-tx-name">' + esc(x.name || Fin.niceName(x.raw)) + '</span>' +
            '<span class="fin-tx-amt' + (x.amt > 0 ? ' is-in' : '') + '">' + Fin.amt(x.amt, { cents: true, sign: true }) + '</span></li>';
        }).join('') + '</ul>' : '') +
      '</li>';
    }

    function draw() {
      $('[data-list]', m).innerHTML = items.map(itemHTML).join('');
      var r = ready(), n = r.reduce(function (s, it) { return s + it.transactions.length; }, 0);
      var busy = items.some(function (it) { return it.status === 'reading'; });
      // The newest statement with a balance can set the card's balance.
      var newest = r.filter(function (it) { return closingOf(it) != null && it.end; }).sort(function (a, b) { return a.end < b.end ? 1 : -1; })[0];
      var sb = $('[data-setbal]', m);
      sb.hidden = !newest;
      if (newest) $('span', sb).innerHTML = 'Set ' + (sel.value === '_new' ? 'the card' : esc(acctName(accts.filter(function (a) { return a.id === sel.value; })[0] || { name: 'the account' }))) +
        '’s balance to ' + Fin.amt(closingOf(newest), { cents: true }) + ', from the newest statement (' + esc(day(newest.end, { month: 'long', day: 'numeric', year: 'numeric' })) + ')';
      go.disabled = busy || !r.length;
      go.textContent = busy ? 'Reading…' : n ? 'Import ' + Hub.plural(n, 'transaction') : 'Import';
    }

    box.addEventListener('click', function (e) {
      var b = e.target.closest('[data-remove],[data-open],[data-flip]');
      if (!b) return;
      var id = +(b.getAttribute('data-remove') || b.getAttribute('data-open') || b.getAttribute('data-flip'));
      var it = items.filter(function (x) { return x.id === id; })[0];
      if (!it) return;
      if (b.hasAttribute('data-remove')) items = items.filter(function (x) { return x !== it; });
      else if (b.hasAttribute('data-open')) it.open = !it.open;
      else it.transactions.forEach(function (t) { t.amt = -t.amt; });
      draw();
    });
    box.addEventListener('input', function (e) {
      var c = e.target.closest('[data-closing]');
      if (!c) return;
      var it = items.filter(function (x) { return x.id === +c.getAttribute('data-closing'); })[0];
      if (it) { it.closingInput = c.value; clearTimeout(it.t); it.t = setTimeout(function () { var pos = c.selectionStart; draw(); var again = $('[data-closing="' + it.id + '"]', m); if (again) { again.focus(); try { again.setSelectionRange(pos, pos); } catch (x) {} } }, 400); }
    });

    go.addEventListener('click', function () {
      err.hidden = true;
      var r = ready();
      var bad = r.filter(function (it) { return it.closingInput && closingOf(it) == null; })[0];
      if (bad) { err.textContent = 'Check the balance for ' + periodLabel(bad) + ': it should be a number, like 1,234.56.'; err.hidden = false; return; }
      go.disabled = true; go.textContent = 'Importing…';
      var statements = r.map(function (it) {
        return { end: it.end, closing: closingOf(it), minPayment: it.minPayment, dueDate: it.dueDate, apr: it.apr,
          transactions: it.transactions.map(function (t) { return { date: t.date, amt: t.amt, raw: t.raw, name: t.name, hint: t.hint }; }) };
      });
      var setBalance = !$('[data-setbal]', m).hidden && $('[name=setBalance]', m).checked;
      var account = sel.value === '_new'
        ? Hub.api('fin-account', { body: { type: 'credit', name: $('[name=newName]', m).value.trim() || 'Apple Card', balance: 0, owner: 'joint' } }).then(function (data) {
            var before = {}; accts.forEach(function (a) { before[a.id] = 1; });
            var made = data.accounts.filter(function (a) { return !before[a.id] && a.src !== 'plaid'; })[0];
            if (!made) throw new Error('The card couldn’t be added.');
            Fin.apply(data);
            return made.id;
          })
        : Promise.resolve(sel.value);
      account.then(function (id) {
        // Point the dialog at the new card, so a failed import doesn't make a second one.
        if (sel.value === '_new') { accts = hand(); sel.innerHTML = accts.map(function (a) { return '<option value="' + esc(a.id) + '"' + (a.id === id ? ' selected' : '') + '>' + esc(acctName(a)) + '</option>'; }).join(''); $('[data-new]', m).hidden = true; }
        return Hub.api('fin-statement-import', { body: { acct: id, statements: statements, setBalance: setBalance } });
      }).then(function (data) {
        close(); Fin.invalidateTx && Fin.invalidateTx(); Fin.apply(data);
        Hub.toast('Imported ' + Hub.plural(data.added, 'transaction') + (data.skipped ? ' (' + data.skipped + ' already there, skipped)' : ''));
      }).catch(function (e) { err.textContent = e.message; err.hidden = false; go.disabled = false; draw(); });
    });

    document.body.appendChild(m);
    draw();
  };
})();
