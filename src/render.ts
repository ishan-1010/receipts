const EN = {
  friendly_reminder: "Hi {client}, a friendly reminder that {amount} is outstanding on invoice {invoice}, due {due_date}. Could you let us know when to expect it?",
  firm_reminder: "Hi {client}, {amount} on invoice {invoice}, due {due_date}, is still outstanding. Please confirm a payment date.",
  final_notice: "Hi {client}, this is a final reminder for {amount} on invoice {invoice}, due {due_date}. Please arrange payment or reply to us.",
  statement: "Hi {client}, a friendly reminder that {amount} is outstanding across {count} invoices: {list}. Could you let us know when to expect it?",
  firm_statement: "Hi {client}, {amount} across {count} invoices is still outstanding: {list}. Please confirm a payment date.",
  reference_request: "Hi {client}, we can't see this payment yet. Could you share the transaction reference for invoice {invoice}?",
  promise_ack: "Thank you. We have noted this and will check back.",
  passed_to_owner: "Thank you. I have passed your message to the owner.",
} as const;

export type TemplateId = keyof typeof EN;

const HINGLISH: Record<TemplateId, string> = {
  friendly_reminder: "Namaste {client} ji, chhota sa reminder: invoice {invoice} par {amount} baaki hai, due date {due_date} thi. Kab tak bhej payenge, bata dijiye?",
  firm_reminder: "Namaste {client} ji, invoice {invoice} (due {due_date}) par {amount} abhi bhi baaki hai. Kripya payment ki date confirm karein.",
  final_notice: "Namaste {client} ji, invoice {invoice} (due {due_date}) ke {amount} ke liye yeh aakhri reminder hai. Kripya payment karein ya jawab dein.",
  statement: "Namaste {client} ji, chhota sa reminder: {count} invoices par kul {amount} baaki hai: {list}. Kab tak bhej payenge, bata dijiye?",
  firm_statement: "Namaste {client} ji, {count} invoices par kul {amount} abhi bhi baaki hai: {list}. Kripya payment ki date confirm karein.",
  reference_request: "Namaste {client} ji, yeh payment abhi dikh nahi rahi. Invoice {invoice} ka transaction reference bhej dijiye?",
  promise_ack: "Dhanyavaad. Humne note kar liya hai, baad mein check karenge.",
  passed_to_owner: "Dhanyavaad. Aapka message owner tak pahuncha diya hai.",
};

const HI: Record<TemplateId, string> = {
  friendly_reminder: "नमस्ते {client} जी, एक छोटा सा स्मरण: बिल {invoice} पर {amount} बाकी है, देय तारीख {due_date} थी। कब तक भेज पाएँगे, बता दीजिए?",
  firm_reminder: "नमस्ते {client} जी, बिल {invoice} (देय तारीख {due_date}) पर {amount} अभी भी बाकी है। कृपया भुगतान की तारीख बताइए।",
  final_notice: "नमस्ते {client} जी, बिल {invoice} (देय तारीख {due_date}) के {amount} के लिए यह अंतिम स्मरण है। कृपया भुगतान करें या जवाब दें।",
  statement: "नमस्ते {client} जी, एक छोटा सा स्मरण: {count} बिलों पर कुल {amount} बाकी है: {list}। कब तक भेज पाएँगे, बता दीजिए?",
  firm_statement: "नमस्ते {client} जी, {count} बिलों पर कुल {amount} अभी भी बाकी है: {list}। कृपया भुगतान की तारीख बताइए।",
  reference_request: "नमस्ते {client} जी, यह भुगतान अभी दिख नहीं रहा। बिल {invoice} का ट्रांज़ैक्शन रेफ़रेंस भेज दीजिए?",
  promise_ack: "धन्यवाद। हमने नोट कर लिया है, बाद में देखेंगे।",
  passed_to_owner: "धन्यवाद। आपका संदेश मालिक तक पहुँचा दिया है।",
};

export const TEMPLATES = EN;
const BY_LANGUAGE: Record<string, Record<TemplateId, string>> = { en: EN, hinglish: HINGLISH, hi: HI };
/** Wording that asks for money, so it carries the way to pay. */
export const CHASES: TemplateId[] = ["friendly_reminder", "firm_reminder", "final_notice", "statement", "firm_statement"];

export type Line = { invoice: string; amountPaise: number; dueDate: string };
export type Facts = { client: string; amountPaise: number; invoice: string; dueDate: string; lines?: Line[] };
export type Style = { lang?: string; upi?: string; payee?: string };

const rupees = (paise: number) =>
  "₹" + (paise / 100).toLocaleString("en-IN", { minimumFractionDigits: paise % 100 ? 2 : 0, maximumFractionDigits: 2 });
const longDate = (d: string, lang: string) =>
  new Date(`${d}T00:00:00Z`).toLocaleDateString(lang === "hi" ? "hi-IN" : "en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

/** The only way message text is made: an approved template filled from ledger facts. */
export function render(id: TemplateId, f: Facts, style: Style = {}): { body: string; receipt: Facts & { template: TemplateId; lang?: string } } {
  const lang = style.lang && Object.hasOwn(BY_LANGUAGE, style.lang) ? style.lang : "en";
  if (!Object.hasOwn(EN, id)) throw new Error(`unknown template ${id}`);
  const due = lang === "hi" ? "देय " : "due ";
  const values: Record<string, string> = {
    client: f.client, amount: rupees(f.amountPaise), invoice: f.invoice, due_date: longDate(f.dueDate, lang),
    count: String(f.lines?.length ?? 1),
    list: (f.lines ?? []).map((l) => `${l.invoice} (${rupees(l.amountPaise)}, ${due}${longDate(l.dueDate, lang)})`).join("; "),
  };
  let body = BY_LANGUAGE[lang]![id].replace(/\{(\w+)\}/g, (_, k: string) => values[k]!);
  if (style.upi && CHASES.includes(id)) {
    const q = (s: string) => encodeURIComponent(s);
    const link = `upi://pay?pa=${q(style.upi)}&pn=${q(style.payee || style.upi)}&am=${(f.amountPaise / 100).toFixed(2)}&cu=INR&tn=${q(f.lines ? "dues" : f.invoice)}`;
    body += lang === "hi" ? `\nUPI ID ${style.upi} पर भुगतान कर सकते हैं: ${link}` : lang === "hinglish" ? `\nUPI ID ${style.upi} par pay kar sakte hain: ${link}` : `\nYou can pay to UPI ID ${style.upi}: ${link}`;
  }
  return { body, receipt: { template: id, ...f, ...(lang !== "en" && { lang }) } };
}
