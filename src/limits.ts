type Candidate = { daysOverdue: number; outstandingPaise: number };

const DAYS = /(more than|over|above|older than|at least|>)\s*(\d+)\+?\s*days?/i;
const AMOUNT = /(more than|over|above|at least|>)\s*(?:₹|rs\.?|inr)?\s*(\d[\d,]*(?:\.\d+)?)\s*(k|thousand|lakhs?)?(?![\d,.]*\s*days?)/i;
// "skip those over 30 days" means the opposite, so a clause that says this is left to the model.
const REVERSED = /\b(skip|except|excluding|leave|ignore|not|don't|dont|under|below|less|unless)\b/i;

/**
 * The day and amount limits the owner stated plainly, read by code rather than by the model.
 * Returns why an invoice falls outside them, or "". Wording it cannot read for certain sets no limit.
 */
export function limitsIn(instruction: string): (inv: Candidate) => string {
  const rules: ((inv: Candidate) => string)[] = [];
  if (!/\bor\b/i.test(instruction)) {
    for (const clause of instruction.split(/,(?!\d)|[.;](?!\d)|\bbut\b/i)) {
      if (REVERSED.test(clause)) continue;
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
  return (inv) => rules.map((rule) => rule(inv)).find(Boolean) ?? "";
}
