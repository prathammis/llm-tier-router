/**
 * The status page: one HTML string, no build step, no framework. It answers
 * the only question that matters when a prototype stops answering — which
 * providers still have quota, and when does the next one open up.
 */
import type { StatusPayload } from "./status.ts";

export function renderStatusPage(status: StatusPayload, port = 8787): string {
  const providerCards = status.providers.map(renderProvider).join("\n");
  const groupRows = status.groups
    .map(
      (g) => `<tr>
        <td><code>${esc(g.name)}</code></td>
        <td>${esc(g.description ?? "")}</td>
        <td>${g.providers.map((p) => `<span class="chip">${esc(p)}</span>`).join("")}</td>
      </tr>`,
    )
    .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>LLM Tier Router — free-tier quota</title>
<style>
  :root {
    --bg: #0f1115; --panel: #171a21; --line: #262b36; --text: #e6e9ef;
    --dim: #98a2b3; --ok: #34d399; --warn: #fbbf24; --bad: #f87171; --accent: #7dd3fc;
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--text);
    font: 14px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  header { padding: 20px 24px; border-bottom: 1px solid var(--line); }
  h1 { margin: 0 0 4px; font-size: 18px; }
  .sub { color: var(--dim); }
  main { padding: 20px 24px 48px; max-width: 1100px; }
  h2 { font-size: 13px; text-transform: uppercase; letter-spacing: .08em;
    color: var(--dim); margin: 28px 0 10px; }
  .grid { display: grid; gap: 14px; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); }
  .card { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 14px; }
  .card h3 { margin: 0 0 2px; font-size: 15px; }
  .row { display: flex; justify-content: space-between; gap: 8px; align-items: baseline; }
  .mono-dim { color: var(--dim); font-size: 12px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 7px 8px; border-bottom: 1px solid var(--line); }
  th { color: var(--dim); font-weight: 500; }
  code { color: var(--accent); }
  .chip { display: inline-block; border: 1px solid var(--line); border-radius: 999px;
    padding: 1px 8px; margin: 0 4px 4px 0; font-size: 11px; color: var(--dim); }
  .meter { height: 6px; background: #222733; border-radius: 4px; overflow: hidden; margin: 6px 0 2px; }
  .meter > i { display: block; height: 100%; }
  .ok > i { background: var(--ok); } .warn > i { background: var(--warn); } .bad > i { background: var(--bad); }
  .badge { font-size: 11px; padding: 1px 7px; border-radius: 4px; }
  .badge.ok { background: rgba(52,211,153,.15); color: var(--ok); }
  .badge.warn { background: rgba(251,191,36,.15); color: var(--warn); }
  .badge.bad { background: rgba(248,113,113,.15); color: var(--bad); }
  .muted { opacity: .55; }
  footer { color: var(--dim); border-top: 1px solid var(--line); margin-top: 32px; padding-top: 14px; }
</style>
</head>
<body>
<header>
  <h1>LLM Tier Router</h1>
  <div class="sub">
    limits registry updated ${esc(status.limits_updated ?? "unknown")} ·
    snapshot ${esc(status.generated_at)} ·
    <a href="/status" style="color:var(--accent)">/status</a>
    <a href="/attempts" style="color:var(--accent)">/attempts</a>
    <a href="/v1/models" style="color:var(--accent)">/v1/models</a>
  </div>
</header>
<main>
  <h2>Providers</h2>
  <div class="grid">
${providerCards}
  </div>

  <h2>Model groups</h2>
  <table>
    <thead><tr><th>alias</th><th>what it means</th><th>providers in it</th></tr></thead>
    <tbody>
${groupRows}
    </tbody>
  </table>

  <h2>Try it</h2>
  <pre style="background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:12px;overflow:auto">curl -s http://localhost:${port}/v1/chat/completions \\
  -H 'content-type: application/json' \\
  -d '{"model":"small-fast","messages":[{"role":"user","content":"hi"}]}' | jq .model</pre>
  <div class="sub">The <code>x-openllmrouter-provider</code> response header tells you which
  provider actually answered, and <code>x-openllmrouter-attempts</code> tells you how many
  it took to get there.</div>

  <footer>
    Edit <code>limits.yaml</code> and restart. Every limit in this page came from a
    provider's own docs; a stale number is a bug you can fix with a pull request.
  </footer>
</main>
</body>
</html>`;
}

function renderProvider(provider: StatusPayload["providers"][number]): string {
  const badge =
    provider.keys_configured === 0
      ? '<span class="badge warn">no key</span>'
      : provider.status === "no-longer-free"
        ? '<span class="badge bad">no longer free</span>'
        : '<span class="badge ok">ready</span>';

  const modelRows = provider.models
    .map((m) => {
      const cap = m.limits.rpm ?? m.remainingRequests ?? null;
      const left =
        m.remainingRequests ??
        (cap !== null ? Math.max(0, cap - m.usedMinute) : null);
      const pct = cap !== null && left !== null ? Math.round((left / cap) * 100) : null;
      const tone = pct === null ? "" : pct > 50 ? "ok" : pct > 15 ? "warn" : "bad";

      return `<tr class="${m.available ? "" : "muted"}">
        <td><code>${esc(m.modelId)}</code><br>
          <span class="mono-dim">${m.groups.map(esc).join(" · ")}</span></td>
        <td>${limitText(m.limits)}</td>
        <td>${left === null ? "—" : `${left}${cap !== null ? `/${cap}` : ""} left this minute`}</td>
        <td style="width:110px">
          ${pct === null ? "" : `<div class="meter ${tone}"><i style="width:${pct}%"></i></div>`}
          <span class="mono-dim">${esc(dayText(m))}</span>
        </td>
      </tr>`;
    })
    .join("\n");

  return `<div class="card">
  <div class="row">
    <h3>${esc(provider.display)}</h3>
    <div>${badge}</div>
  </div>
  <div class="mono-dim">
    ${provider.keys_configured} key${provider.keys_configured === 1 ? "" : "s"} ·
    ${provider.docs ? `<a href="${esc(provider.docs)}" style="color:var(--dim)">docs</a> · ` : ""}
    <code>${esc(provider.id)}</code>
  </div>
  <table>
    <thead><tr><th>model</th><th>limit</th><th>remaining</th><th>used</th></tr></thead>
    <tbody>${modelRows}</tbody>
  </table>
  ${
    provider.models.some((m) => !m.available && m.unavailableReason)
      ? `<div class="mono-dim" style="margin-top:8px">⚠ ${esc(
          provider.models.find((m) => m.unavailableReason)?.unavailableReason ?? "",
        )}</div>`
      : ""
  }
</div>`;
}

function limitText(limits: { rpm?: number; rpd?: number; tpm?: number; tpd?: number }): string {
  const bits: string[] = [];
  if (limits.rpm !== undefined) bits.push(`${limits.rpm}/min`);
  if (limits.rpd !== undefined) bits.push(`${limits.rpd}/day`);
  if (limits.tpm !== undefined) bits.push(`${formatK(limits.tpm)} tok/min`);
  if (limits.tpd !== undefined) bits.push(`${formatK(limits.tpd)} tok/day`);
  return bits.length > 0 ? bits.join("<br>") : '<span class="mono-dim">not published</span>';
}

function dayText(m: { usedDay: number; limits: { rpd?: number } }): string {
  if (m.limits.rpd === undefined) return `${m.usedDay} used today`;
  return `${m.usedDay}/${m.limits.rpd} today`;
}

function formatK(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(n % 1000 === 0 ? 0 : 1)}k` : String(n);
}

function esc(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
