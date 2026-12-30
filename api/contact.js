// Vercel Function: POST /api/contact
// Signs website form submissions with DS_LEAD_SECRET and hands them to the DayStar mail
// service (saved first, then emailed to the business with Amazon SES). The recipient is
// set in the DayStar CRM (Agency > Website forms), never in the browser.
// GET /api/contact is a no-send check the CRM uses to confirm the right key is live.
import crypto from "node:crypto";

const SITE = "jkralovecgroup";
const ENDPOINT = "https://api-mail.daystardigital.co/v1/form";
const REALSCOUT_ENDPOINT = "https://www.realscout.com/api/agent/v1/contacts";
const FORMS = {
  contact: "Contact form",
  agent: "Agent contact form",
  valuation: "Home valuation request",
  subscribe: "Newsletter subscribe",
};

const clean = (v, n = 500) => String(v ?? "").trim().slice(0, n);
const fail = (res, status, error) => res.status(status).json({ ok: false, error });

async function createRealScoutContact(form, fields) {
  const token = process.env.REALSCOUT_API_TOKEN || "";
  if (!token || !fields.email) return;
  const parts = clean(fields.name, 120).split(/\s+/).filter(Boolean);
  const intent = clean(fields.intent || fields.interest || fields.type || "", 80).toLowerCase();
  let contactType = "OTHER";
  if (/both|buy.*sell|sell.*buy/.test(intent)) contactType = "BUYER_SELLER";
  else if (form === "valuation" || /sell|seller|valuation/.test(intent)) contactType = "SELLER";
  else if (/buy|buyer|showing|tour/.test(intent)) contactType = "BUYER";
  const payload = {
    email: fields.email,
    first_name: parts[0] || undefined,
    last_name: parts.slice(1).join(" ") || undefined,
    primary_mobile_phone: fields.phone || undefined,
    lead_source: "Website",
    contact_type: contactType,
    tags: ["jk-realty-website", `website-${form}`],
    external_user_key: `jkralovecgroup:${fields.email.toLowerCase()}`,
  };
  try {
    const r = await fetch(REALSCOUT_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000),
    });
    if (r.ok) return;
    const text = await r.text().catch(() => "");
    // RealScout refuses an email that already belongs to a live contact. That is dedupe success.
    if ((r.status === 409 || r.status === 422) && /exist|already|duplicate|email/i.test(text)) {
      console.log("RealScout contact already exists for website lead; no duplicate created.");
      return;
    }
    console.error("RealScout contact create failed:", r.status, text.slice(0, 300));
  } catch (err) {
    console.error("RealScout contact create unreachable:", err?.message || err);
  }
}

export default async function handler(req, res) {
  const secret = process.env.DS_LEAD_SECRET || "";

  if (req.method === "GET") {
    const keyid = secret
      ? crypto.createHash("sha256").update("dsform-keyid|" + secret).digest("hex").slice(0, 12)
      : undefined;
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).json({ sender: "daystar", via: "api-mail", site: SITE, ready: secret.length >= 32, realscout: Boolean(process.env.REALSCOUT_API_TOKEN), ...(keyid ? { keyid } : {}) });
  }
  if (req.method !== "POST") return fail(res, 405, "Method not allowed.");

  let data = req.body;
  if (typeof data === "string") {
    try { data = JSON.parse(data); } catch { return fail(res, 400, "Invalid request."); }
  }
  if (!data || typeof data !== "object") return fail(res, 400, "Invalid request.");
  if (data.company) return res.status(200).json({ ok: true }); // honeypot

  const form = FORMS[clean(data.form, 40)] ? clean(data.form, 40) : "contact";
  const fields = {
    name: clean(data.name, 120),
    email: clean(data.email, 160),
    phone: clean(data.phone, 40),
    message: clean(data.message, 4000),
  };
  for (const [k, v] of Object.entries(data)) {
    if (!(k in fields) && k !== "form" && k !== "company") fields[clean(k, 60)] = clean(v, 1000);
  }

  if (form === "subscribe") {
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(fields.email)) return fail(res, 400, "Please enter a valid email address.");
    fields.name = fields.name || "Newsletter subscriber";
    fields.message = fields.message || "Please add this email to the Jeff Kralovec Realty Group private list for off-market updates and market reports.";
  } else {
    if (!fields.name || (!fields.phone && !fields.email)) return fail(res, 400, "Please enter your name and a phone number or email.");
    if (fields.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(fields.email)) return fail(res, 400, "Please enter a valid email address.");
  }

  if (secret.length < 32) return fail(res, 500, "Email is not set up yet. Please call (267) 858-0914.");

  const page = clean(req.headers.referer ? new URL(req.headers.referer).pathname : "/", 200);
  const body = JSON.stringify({ site: SITE, t: Math.floor(Date.now() / 1000), form: FORMS[form], page, data: fields });
  const sig = crypto.createHmac("sha256", secret).update(body).digest("hex");
  try {
    const upstream = await fetch(ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-DS-Sig": sig },
      body,
      signal: AbortSignal.timeout(12000),
    });
    const out = await upstream.json().catch(() => ({}));
    if (upstream.ok && out.ok && (out.status === "sent" || out.status === "queued")) {
      await createRealScoutContact(form, fields);
      return res.status(200).json({ ok: true, via: "daystar" });
    }
    console.error("DayStar mail service refused form:", upstream.status, out.error || out.status || "");
    return fail(res, 500, "There was an issue sending your message. Please call (267) 858-0914.");
  } catch (err) {
    console.error("DayStar mail service unreachable:", err?.message || err);
    return fail(res, 500, "There was an issue sending your message. Please call (267) 858-0914.");
  }
}
