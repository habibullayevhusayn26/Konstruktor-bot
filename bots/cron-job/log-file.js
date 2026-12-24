"use strict";

const { explain } = require("./reasons");

const esc = (value) => String(value ?? "")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const STYLE = `
:root{color-scheme:light dark}
body{font:9px/1.35 system-ui,sans-serif;margin:8px;-webkit-text-size-adjust:none;text-size-adjust:none}
h1{font-size:11px;margin:0 0 2px}p{margin:0 0 6px;opacity:.7}
table{border-collapse:collapse;width:100%}
th,td{text-align:left;vertical-align:top;padding:2px 4px;border-bottom:1px solid #8884}
th{position:sticky;top:0;background:Canvas}
td.n{white-space:nowrap;font-variant-numeric:tabular-nums}
.ok{color:#1a8f3c}.bad{color:#d33}small{display:block;font-size:8px;opacity:.7}`;

/**
 * Loglardan mustaqil HTML sahifa yasaydi (skriptsiz, tashqi fayllarsiz).
 * logs: [{ at, ok, status, ms, error, code, manual, name }], yangisi birinchi.
 */
function buildLogFile({ title, logs, formatDate, now = new Date() }) {
  const good = logs.filter((log) => log.ok).length;
  const rows = logs.map((log) => {
    const reason = explain(log);
    return `<tr><td class="n">${esc(formatDate(log.at))}</td><td>${esc(log.name)}</td>` +
      `<td class="n ${log.ok ? "ok" : "bad"}">${log.ok ? "✓" : "✗"} ${esc(log.status ?? "—")}</td>` +
      `<td class="n">${esc(log.ms)} ms</td><td>` +
      (reason ? `${esc(log.status ? reason.title : log.error || reason.title)}${reason.hint ? `<small>${esc(reason.hint)}</small>` : ""}` : "OK") +
      `${log.manual ? "<small>qo'lda</small>" : ""}</td></tr>`;
  });
  return `<!DOCTYPE html>
<html lang="uz"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>${STYLE}</style></head><body>
<h1>${esc(title)}</h1>
<p>${esc(formatDate(now))} (Toshkent) · jami ${logs.length} · muvaffaqiyatli ${good} · xato ${logs.length - good}</p>
<table><thead><tr><th>Vaqt</th><th>Ish</th><th>Kod</th><th>Tezlik</th><th>Natija</th></tr></thead>
<tbody>
${rows.join("\n")}
</tbody></table></body></html>
`;
}

module.exports = { buildLogFile };
