// What the AI is told about a client, and what is accepted back.
//
// Out: the kind of alert, its level, month and the figures listed below. A
// check or figure that isn't listed here is never sent. No names, bank text,
// contact details or account numbers.
// Back: text with placeholders, {F1} for a figure and {A1} for an alert. Text
// with a number the AI wrote itself, or an unknown placeholder, is thrown away.

export interface AlertIn { id: string; check: string; level: string; period: string | null; title: string; facts: Record<string, number> }
export interface StartResult { run_id: string; alerts: AlertIn[]; books_through: string | null; metrics: Record<string, number> }

type Unit = "money" | "loss" | "percent" | "drop" | "count" | "days";
type Facts = Record<string, [label: string, unit: Unit]>;
const total: Facts = { amount: ["total amount", "money"], count: ["number of transactions", "count"] };
const spike: Facts = { amount: ["amount that month", "money"], average: ["usual monthly amount", "money"] };
const lateDocs = (what: string): Facts => ({ count: [`number of overdue ${what}`, "count"], total: ["total overdue", "money"], oldest_days: ["days the oldest is late", "days"] });

const CHECKS: Record<string, { about: string; facts: Facts }> = {
  possible_duplicate: { about: "The same payee and amount appear more than once within a few days", facts: { amount: ["amount of each", "money"], count: ["times it appears", "count"] } },
  unusual_payment: { about: "One payment far above what this payee is usually paid", facts: { amount: ["amount paid", "money"], usual: ["usual amount", "money"], highest_before: ["highest amount before", "money"] } },
  new_payee: { about: "A large payment to a payee with no payments in the past year", facts: total },
  large_withdrawal: { about: "A withdrawal much larger than any in the year before", facts: { amount: ["amount", "money"], highest_before: ["largest before", "money"] } },
  unusual_deposit: { about: "A deposit much larger than any in the year before; its source isn't known", facts: { amount: ["amount", "money"], highest_before: ["largest before", "money"] } },
  frequent_payee: { about: "A payee is being paid much more often than usual", facts: { amount: ["total paid recently", "money"], count: ["payments in the last month", "count"], usual: ["usual payments a month", "count"] } },
  cash_withdrawn: { about: "Cash was taken out of the bank; its use isn't known", facts: total },
  bank_charges: { about: "Overdrafts or returned payments on the bank account", facts: total },
  round_payments: { about: "Several different round amounts were paid to one payee, which often have no receipt", facts: total },
  personal_question: { about: "Purchases of a kind that is often personal, recorded or waiting to be recorded as business spending", facts: total },
  unreviewed_lines: { about: "Imported bank transactions are waiting for review, so the books are incomplete", facts: { count: ["transactions waiting", "count"] } },
  negative_cash: { about: "A bank account has a negative balance in the books", facts: { balance: ["balance of the account", "money"], total_cash: ["cash in all accounts", "money"] } },
  books_behind: { about: "Nothing has been recorded in the books recently", facts: { days: ["days without entries", "days"] } },
  uncategorized: { about: "Income or expenses sit in uncategorized accounts", facts: { amount: ["uncategorized amount", "money"] } },
  undeposited: { about: "Customer payments have sat in Undeposited Funds for long", facts: { amount: ["amount", "money"] } },
  unclassified: { about: "Accounts with a balance have no account type, so reports leave them out", facts: { count: ["accounts without a type", "count"], amount: ["their balance", "money"] } },
  unreconciled: { about: "Bank accounts have not been reconciled recently", facts: { count: ["accounts not reconciled", "count"] } },
  cash_runway: { about: "Cash on hand would not last long at the recent level of spending", facts: { cash: ["cash on hand", "money"], average_monthly_out: ["average money out a month", "money"], days: ["days the cash would last", "days"] } },
  operating_cash_negative: { about: "Daily operations used more cash than they brought in over the last three complete months", facts: { total: ["cash used", "loss"] } },
  net_loss: { about: "Expenses were higher than revenue over the last three complete months", facts: { revenue: ["revenue", "money"], loss: ["loss", "loss"] } },
  revenue_decline: { about: "Average revenue over the last three complete months fell compared with the three before", facts: { recent_average: ["recent monthly average", "money"], earlier_average: ["earlier monthly average", "money"], change_pct: ["drop", "drop"] } },
  expense_increase: { about: "Expenses are rising faster than revenue, comparing the last three complete months with the three before", facts: { recent_average: ["recent monthly expenses", "money"], earlier_average: ["earlier monthly expenses", "money"], change_pct: ["increase in expenses", "drop"], revenue_change_pct: ["change in revenue, negative if it fell", "percent"] } },
  margin_decline: { about: "A smaller share of revenue is kept as profit, comparing the last three complete months with the three before", facts: { margin: ["profit margin now", "percent"], earlier_margin: ["profit margin before", "percent"] } },
  outflow_spike: { about: "Much more money went out in one month than usual", facts: spike },
  category_spike: { about: "One expense category was much higher than usual in one month", facts: spike },
  payee_increase: { about: "A regular payment to one payee went up", facts: { ...spike, change_pct: ["increase", "drop"] } },
  ar_overdue: { about: "Customers have not paid invoices that are past due", facts: lateDocs("invoices") },
  ap_overdue: { about: "Bills are past due", facts: lateDocs("bills") },
  ar_list_old: { about: "The list of customer invoices may be out of date", facts: { days: ["days since it was updated", "days"] } },
  ap_list_old: { about: "The list of bills may be out of date", facts: { days: ["days since it was updated", "days"] } },
  ar_slow_payer: { about: "One customer usually pays late", facts: { days_late: ["average days late", "days"], paid_count: ["paid invoices looked at", "count"], open: ["amount this customer owes now", "money"] } },
  ar_concentration: { about: "One customer owes a large part of all unpaid invoices", facts: { open: ["amount this customer owes", "money"], total: ["amount all customers owe", "money"] } },
  ap_cash_short: { about: "Bills due soon are more than the cash on hand", facts: { due: ["bills due soon", "money"], cash: ["cash on hand", "money"] } },
};

const METRICS: Facts = {
  cash: ["cash on hand", "money"], cash_days: ["days that cash would last at recent spending", "days"], cash_out_avg: ["average money out a month", "money"],
  revenue_3m: ["revenue, last three complete months", "money"], net_profit_3m: ["net profit, last three complete months", "money"],
  operating_cash_3m: ["cash from operations, last three complete months", "money"],
  receivable: ["owed by customers", "money"], payable: ["owed to vendors", "money"], debt: ["loans and other debt", "money"],
};

/** Zero here can mean the books don't track it, so zero is left out. */
const MAYBE_UNTRACKED = ["receivable", "payable", "debt"];

export interface Figure { label: string; value: string; finding_id: string | null }
export interface Brief { text: string; figures: Map<string, Figure>; alerts: Map<string, { id: string; title: string }> }

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const num = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });
function show(v: number, unit: Unit): string {
  switch (unit) {
    case "money": return usd.format(v);
    case "loss": return usd.format(Math.abs(v));
    case "percent": return `${num.format(v)}%`;
    case "drop": return `${num.format(Math.abs(v))}%`;
    case "days": return `${num.format(v)} ${v === 1 ? "day" : "days"}`;
    case "count": return num.format(v);
  }
}
const month = (d: string) => new Date(`${d.slice(0, 7)}-15T12:00:00Z`).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });

/** Turns the database's answer into the message for the AI. */
export function buildBrief(s: StartResult): Brief {
  const figures: Brief["figures"] = new Map(), alerts: Brief["alerts"] = new Map(), lines: string[] = [];
  const add = (f: Figure) => { const key = `F${figures.size + 1}`; figures.set(key, f); return `  {${key}} ${f.label}: ${f.value}`; };
  lines.push(s.books_through && /^\d{4}-\d{2}/.test(s.books_through) ? `Books recorded through ${month(s.books_through)}.` : "It is not known how far the books are recorded.", "", "The business as a whole:");
  const before = lines.length;
  for (const [k, [label, unit]] of Object.entries(METRICS)) if (Number.isFinite(s.metrics[k]) && !(s.metrics[k] === 0 && MAYBE_UNTRACKED.includes(k))) lines.push(add({ label, value: show(s.metrics[k], unit), finding_id: null }));
  if (lines.length === before) lines.push("  No figures are available.");
  for (const a of s.alerts) {
    const c = Object.hasOwn(CHECKS, a.check) ? CHECKS[a.check] : null;
    if (!c) continue;
    const key = `A${alerts.size + 1}`;
    alerts.set(key, { id: a.id, title: a.title });
    lines.push("", `Alert {${key}}, level ${a.level}: ${c.about}.`);
    if (a.period) lines.push(add({ label: "month", value: month(a.period), finding_id: a.id }));
    for (const [k, [label, unit]] of Object.entries(c.facts)) if (Number.isFinite(a.facts[k])) lines.push(add({ label, value: show(a.facts[k], unit), finding_id: a.id }));
  }
  return { text: lines.join("\n"), figures, alerts };
}

export const SYSTEM_PROMPT = `You help the staff of an accounting firm understand one small-business client. You get alerts that the firm's software found in the client's books, with the figures behind them. Explain what they mean together: which alerts are connected, what matters most and why, and what the staff should check or do next. An accountant reads and approves everything before anyone else sees it.

Write between two and five insights, most important first. Write fewer when the alerts support fewer. Each insight should add something the separate alerts don't already say, usually by connecting several alerts or an alert with the business as a whole. When alerts have no real connection, explain the most serious ones by themselves. Problems with the books themselves (missing, unreviewed or late records) matter because they make other figures less reliable, so say that where it applies.

Figures: write every figure as its placeholder, such as {F3}. The software replaces it with the figure and its unit, so write "{F3}" and not "\${F3}" or "{F3} days". Never write a digit, a number in words, a percentage, or a comparison such as "double" or "half": an insight that contains one is thrown away. The only exception is the phrase "three months". Use a placeholder only for what its label says. To point to an alert in a text for staff, write its placeholder, such as {A2}; the software replaces it with the alert's title in quotes.

Facts: use only what you are given. You don't know the client's name, industry, payees or customers, or the reason behind any transaction, so don't guess them. Say what is possible as possible. The alerts are things to check, not proof of wrongdoing: never suggest or name dishonesty or a crime. Don't promise results, such as a loan being approved, and don't give tax or legal advice.

Style: plain, short sentences a busy person understands at once, without accounting jargon, headings, lists or markdown.

Fields of an insight:
- title: a short statement of the point, without placeholders.
- explanation: two to four sentences for staff.
- next_step: what staff should check or do first, in one or two sentences.
- client_text: two to four friendly sentences that could go to the client, asking for or suggesting something specific, without {A} placeholders. Use null when the matter is internal to the firm, such as the state of the books.
- alerts: the placeholders of the alerts it is based on, such as "A2".`;

const text = { type: "string" };
export const OUTPUT_SCHEMA = {
  type: "object", additionalProperties: false, required: ["insights"],
  properties: {
    insights: {
      type: "array",
      items: {
        type: "object", additionalProperties: false, required: ["title", "explanation", "next_step", "client_text", "alerts"],
        properties: { title: text, explanation: text, next_step: text, client_text: { anyOf: [text, { type: "null" }] }, alerts: { type: "array", items: text } },
      },
    },
  },
};

export interface Insight { title: string; explanation: string; next_step: string; client_text: string | null; figures: Figure[]; finding_ids: string[] }

const OWN_NUMBER = /[0-9$%€£]|\b(two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|(?:thir|four|fif|six|seven|eigh|nine)teen|(?:twen|thir|for|fif|six|seven|eigh|nine)ty|hundreds?|thousands?|millions?|billions?|dozens?|half|halved|doubl\w*|tripl\w*|quadrupl\w*|twice|thrice|percent\w*)\b/i;
const NOT_OURS = /\b(fraud\w*|steal\w*|stole\w*|theft|thief|embezzl\w*|launder\w*|crim\w*|illegal\w*|dishonest\w*|guarantee\w*)\b/i;

/** Checks one text and fills in its placeholders. Null = not acceptable. */
export function fill(raw: unknown, brief: Brief, max: number, used: { figures: Set<string>; alerts: Set<string> }, allowAlerts = true): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const bare = raw.replace(/\{[FA]\d+\}/g, " ").replace(/\bthree (complete |full )?months\b/gi, " ");
  if (OWN_NUMBER.test(bare) || NOT_OURS.test(bare) || /[{}<>]/.test(bare)) return null;
  const figures: string[] = [], alerts: string[] = [];
  let known = true;
  const out = raw.replace(/\{([FA]\d+)\}/g, (_, key: string) => {
    if (key[0] === "F") { const f = brief.figures.get(key); if (f) { figures.push(key); return f.value; } }
    else { const a = allowAlerts ? brief.alerts.get(key) : undefined; if (a) { alerts.push(key); return `“${a.title}”`; } }
    known = false; return "";
  }).replace(/[ \t]+/g, " ").trim();
  if (!known || out.length > max) return null;
  figures.forEach((k) => used.figures.add(k)); alerts.forEach((k) => used.alerts.add(k));
  return out;
}

/** The insights that can be kept, with every figure traceable to the books. */
export function acceptInsights(answer: unknown, brief: Brief): Insight[] {
  const list = (answer as { insights?: unknown } | null)?.insights;
  if (!Array.isArray(list)) return [];
  const kept: Insight[] = [];
  for (const i of list as Record<string, unknown>[]) {
    if (kept.length === 6) break;
    const used = { figures: new Set<string>(), alerts: new Set<string>() };
    const title = fill(i?.title, brief, 200, used), explanation = fill(i?.explanation, brief, 3000, used), next_step = fill(i?.next_step, brief, 1500, used);
    if (!title || !explanation || !next_step) continue;
    // A client text that can't be used is left out; staff can write their own.
    const client_text = fill(i.client_text, brief, 3000, used, false);
    if (Array.isArray(i.alerts)) for (const a of i.alerts) { const key = String(a).replace(/[{}]/g, ""); if (brief.alerts.has(key)) used.alerts.add(key); }
    const figures = [...used.figures].map((k) => brief.figures.get(k)!);
    const finding_ids = [...new Set([...[...used.alerts].map((k) => brief.alerts.get(k)!.id), ...figures.flatMap((f) => f.finding_id ? [f.finding_id] : [])])];
    if (!finding_ids.length) continue; // nothing in the books behind it
    kept.push({ title, explanation, next_step, client_text, figures, finding_ids });
  }
  return kept;
}
