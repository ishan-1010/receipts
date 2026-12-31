type Candidate = { client?: string; daysOverdue: number; outstandingPaise: number };

const DAYS = /(more than|over|above|older than|at least|>)\s*(\d+)\+?\s*days?/i;
const AMOUNT = /(more than|over|above|at least|>)\s*(?:₹|rs\.?|inr)?\s*(\d[\d,]*(?:\.\d+)?)\s*(k|thousand|lakhs?)?(?![\d,.]*\s*days?)/i;
// "skip those over 30 days" means the opposite, so a clause that says this is left to the model.
const REVERSED = /\b(skip|except|excluding|leave|ignore|not|don't|dont|under|below|less|unless)\b/i;

// The instruction treats another group differently, so no single limit speaks for the whole ledger.
// "skip the rest" is not another group, and "also skip disputes" only leaves more out.
const OTHER_GROUP = /(?<!\b(?:skip|leave|ignore)\s(?:the\s|all\s)?)\b(else|rest|others?|otherwise)\b|\b(also(?!\s+(?:skip|leave|ignore|exclude|don't|dont|do not))|as well)\b/i;
// "use a firm tone above 50000" says how to write, not who to leave out.
const TONE_ONLY = /\btone\b/i;

/**
 * The day and amount limits the owner stated plainly, read by code rather than by the model.
 * Returns why an invoice falls outside them, or "". Wording it cannot read for certain sets no limit.
 */
export function limitsIn(instruction: string, clients: string[] = []): (inv: Candidate) => string {
  const rules: ((inv: Candidate) => string)[] = [];
  if (!/\bor\b/i.test(instruction) && !OTHER_GROUP.test(instruction)) {
    for (const clause of instruction.split(/,(?!\d)|[.;](?!\d)|\bbut\b/i)) {
      if (REVERSED.test(clause) || TONE_ONLY.test(clause)) continue;
      const days = DAYS.exec(clause);
      if (days) {
        const n = Number(days[2]), inclusive = days[1]!.toLowerCase() === "at least";
        rules.push((i) => (inclusive ? i.daysOverdue >= n : i.daysOverdue > n) ? ""
          : `not ${inclusive ? "at least" : "more than"} ${n} days overdue (${i.daysOverdue} days)`);
      }
      // Take the day limit out first, so its number is not read as money.
      const money = AMOUNT.exec(clause.replace(DAYS, " "));
      if (money) {
        const unit = money[3]?.toLowerCase();
        const n = Number(money[2]!.replace(/,/g, "")) * (unit === "k" || unit === "thousand" ? 1000 : unit ? 100_000 : 1);
        const inclusive = money[1]!.toLowerCase() === "at least";
        const show = (rupees: number) => "₹" + rupees.toLocaleString("en-IN");
        rules.push((i) => (inclusive ? i.outstandingPaise >= n * 100 : i.outstandingPaise > n * 100) ? ""
          : `not ${inclusive ? "at least" : "above"} ${show(n)} (${show(i.outstandingPaise / 100)} owed)`);
      }
    }
  }
  // A client named apart from the limit ("remind Khan and everyone over 40 days") is left to the model.
  const named = new Set(instruction.split(/,(?!\d)|[.;](?!\d)|\b(?:and|but|plus)\b/i)
    .filter((part) => !REVERSED.test(part) && !DAYS.test(part) && !AMOUNT.test(part))
    .flatMap((part) => clients.filter((c) => part.toLowerCase().includes(c.toLowerCase()))).map((c) => c.toLowerCase()));
  return (inv) => named.has(inv.client?.toLowerCase() ?? "") ? "" : rules.map((rule) => rule(inv)).find(Boolean) ?? "";
}
