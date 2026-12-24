"use strict";

const { explain } = require("./reasons");

const STRIP_LENGTH = 60;

const esc = (value) => String(value ?? "")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const STYLE = `
:root{color-scheme:light dark;--bg:#f3f5f4;--card:#fff;--ink:#17211d;--dim:#66736d;--line:#e3e8e5;
--ok:#12804a;--ok-bg:#dff3e7;--bad:#c2341d;--bad-bg:#fde6e1}
@media(prefers-color-scheme:dark){:root{--bg:#101513;--card:#181f1c;--ink:#e6ece9;--dim:#8d9b95;--line:#28322e;
--ok:#4fcf8b;--ok-bg:#16352a;--bad:#ff8a73;--bad-bg:#3d1f19}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:12px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;
-webkit-text-size-adjust:100%;text-size-adjust:100%}
main{max-width:860px;margin:0 auto;padding:20px 14px 32px}
h1{font-size:19px;line-height:1.25;margin:0;overflow-wrap:anywhere}
.sub{color:var(--dim);margin:2px 0 14px}
.stats{display:grid;grid-template-columns:repeat(4,1fr);background:var(--card);border:1px solid var(--line);border-radius:12px}
.stats div{padding:10px 12px}.stats div+div{border-left:1px solid var(--line)}
.stats b{display:block;font-size:18px;line-height:1.2;font-variant-numeric:tabular-nums}
.stats span{color:var(--dim);font-size:11px}
.strip{display:flex;gap:2px;height:26px;margin:14px 0 4px}
.strip i{flex:1;max-width:14px;border-radius:2px;background:var(--ok)}.strip i.bad{background:var(--bad)}
.hint{color:var(--dim);font-size:11px;margin:0 0 14px}
ol{list-style:none;margin:0;padding:0;background:var(--card);border:1px solid var(--line);border-radius:12px;overflow:hidden}
li{display:grid;grid-template-columns:auto 1fr auto;gap:0 10px;align-items:baseline;padding:8px 12px}
li+li{border-top:1px solid var(--line)}
li.day{display:block;background:var(--bg);color:var(--dim);font-weight:600;font-size:11px;padding:6px 12px}
.code{min-width:38px;text-align:center;padding:1px 6px;border-radius:6px;font-weight:600;font-variant-numeric:tabular-nums;
color:var(--ok);background:var(--ok-bg)}
.bad .code{color:var(--bad);background:var(--bad-bg)}
.name{overflow-wrap:anywhere;min-width:0}
.time{color:var(--dim);white-space:nowrap;font-variant-numeric:tabular-nums}
.tag{color:var(--dim);font-size:11px}
.why{grid-column:2/-1;margin-top:2px;color:var(--dim);font-size:11px}.why b{color:var(--bad);font-weight:600}
@media(max-width:480px){.stats{grid-template-columns:1fr 1fr}.stats div:nth-child(3){border-left:0}
.stats div:nth-child(n+3){border-top:1px solid var(--line)}}
@media print{body{background:#fff}li{break-inside:avoid}}`;

function row(log, clock) {
  const reason = explain(log);
  const title = reason && (log.status ? reason.title : log.error || reason.title);
  return `<li class="${log.ok ? "ok" : "bad"}"><span class="code">${esc(log.status ?? "xato")}</span>` +
    `<span class="name">${esc(log.name)}${log.manual ? ` <span class="tag">qo'lda</span>` : ""}</span>` +
    `<span class="time">${esc(log.ms)} ms · ${esc(clock)}</span>` +
    (reason ? `<div class="why"><b>${esc(title)}</b>${reason.hint ? ` — ${esc(reason.hint)}` : ""}</div>` : "") +
    "</li>";
}

/**
 * Loglardan mustaqil HTML sahifa yasaydi: skriptsiz, tashqi fayllarsiz,
 * yorug' va qorong'i rejimga moslashadi.
 * logs: [{ at, ok, status, ms, error, code, manual, name }], yangisi birinchi.
 * formatDate: sana -> "YYYY-MM-DD HH:MM:SS".
 */
function buildLogFile({ title, logs, formatDate, now = new Date() }) {
  const total = logs.length;
  const good = logs.filter((log) => log.ok).length;
  const average = total ? Math.round(logs.reduce((sum, log) => sum + (Number(log.ms) || 0), 0) / total) : 0;
  const strip = logs.slice(0, STRIP_LENGTH).reverse();
  let lastDay = "";
  const rows = logs.map((log) => {
    const [day, clock] = formatDate(log.at).split(" ");
    const heading = day === lastDay ? "" : `<li class="day">${esc(day)}</li>\n`;
    lastDay = day;
    return heading + row(log, clock);
  });
  return `<!DOCTYPE html>
<html lang="uz"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>${STYLE}</style></head><body><main>
<h1>${esc(title)}</h1>
<p class="sub">${esc(formatDate(now).slice(0, 16))}, Toshkent vaqti</p>
<div class="stats"><div><b>${total}</b><span>jami so'rov</span></div>
<div><b>${total ? Math.floor((good / total) * 100) : 0}%</b><span>muvaffaqiyatli</span></div>
<div><b>${total - good}</b><span>xato</span></div>
<div><b>${average} ms</b><span>o'rtacha tezlik</span></div></div>
<div class="strip" aria-hidden="true">${strip.map((log) => `<i${log.ok ? "" : ' class="bad"'}></i>`).join("")}</div>
<p class="hint">Oxirgi ${strip.length} ta so'rov: chapda eskisi, o'ngda yangisi</p>
<ol>
${rows.join("\n")}
</ol></main></body></html>
`;
}

module.exports = { buildLogFile };
