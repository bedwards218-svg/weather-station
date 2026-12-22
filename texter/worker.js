// Weather warning texter: checks the National Weather Service every minute for warnings, watches and advisories
// at one location and texts each new one through Twilio.
//
// Settings (Cloudflare → Worker → Settings → Variables and Secrets):
//   LAT, LON                       location to check (decimal degrees)
//   TO_NUMBER                      phone(s) to text, comma-separated, e.g. +14145551234,+14145555678
//   TWILIO_ACCOUNT_SID             starts with AC
//   TWILIO_AUTH_TOKEN              secret
//   TWILIO_FROM                    your Twilio number, e.g. +14145550000
//     or TWILIO_MESSAGING_SERVICE_SID (starts with MG) if your number sends through a Messaging Service
//   TEST_KEY                       any secret word; visit /test?key=WORD to send a test text
// Binding: KV namespace named SENT (remembers which warnings were already texted)
// Cron trigger: * * * * *

const PAGE = "https://weather-station-steel.vercel.app/";

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(check(env));
  },
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/test") {
      if (!env.TEST_KEY || url.searchParams.get("key") !== env.TEST_KEY) return new Response("Not allowed", { status: 403 });
      const out = [];
      for (const to of numbers(env)) {
        const r = await sms(env, to, `Test from your weather station: warning texts are working. ${PAGE}`);
        out.push(`${mask(to)}: ${r.ok ? "sent" : "Twilio error: " + (await r.text()).slice(0, 200)}`);
      }
      return new Response(out.join("\n"));
    }
    if (url.pathname === "/check") {
      if (!env.TEST_KEY || url.searchParams.get("key") !== env.TEST_KEY) return new Response("Not allowed", { status: 403 });
      return new Response(JSON.stringify(await check(env), null, 2), { headers: { "content-type": "application/json" } });
    }
    return new Response("Weather warning texter is running.");
  },
};

async function check(env) {
  const res = await fetch(`https://api.weather.gov/alerts/active?point=${env.LAT},${env.LON}`, {
    headers: { "User-Agent": "weather-station-texter (personal use)", Accept: "application/geo+json" },
  });
  if (!res.ok) return { error: "NWS " + res.status };
  const data = await res.json();
  const log = [];
  for (const f of data.features || []) {
    const p = f.properties;
    if (!/warning|watch|advisory/i.test(p.event) || p.messageType === "Cancel" || p.status !== "Actual") continue;
    const key = "sent:" + f.id;
    if (await env.SENT.get(key)) { log.push("already sent: " + p.event); continue; }

    // NWS reissues a warning many times as it's updated; text the update only if the warning type changed
    const refs = (p.references || []).map(r => r["@id"] || r.identifier).filter(Boolean);
    let earlier = null;
    for (const id of refs) { const v = await env.SENT.get("sent:" + id); if (v) { earlier = v; break; } }
    if (earlier && earlier === p.event) {
      await env.SENT.put(key, p.event, { expirationTtl: 172800 });
      log.push("update of texted warning, skipped: " + p.event);
      continue;
    }

    const until = p.ends || p.expires;
    const time = until ? new Date(until).toLocaleString("en-US", { timeZone: "America/Chicago", weekday: "short", hour: "numeric", minute: "2-digit" }) : "";
    const what = (p.instruction || "").replace(/\s+/g, " ").trim().split(/(?<=\.)\s/)[0] || "";
    let body = `${earlier ? "Updated: " : ""}${p.event} at your house${time ? " until " + time : ""}. ${what}`.trim();
    body = body.slice(0, 280) + ` ${PAGE}`;

    // each number is tracked on its own, so a failed text is retried next minute without repeating the others
    let allOk = true;
    for (const to of numbers(env)) {
      const nk = key + "|" + to;
      if (await env.SENT.get(nk)) continue;
      const r = await sms(env, to, body);
      if (r.ok) { await env.SENT.put(nk, "1", { expirationTtl: 172800 }); log.push(`texted ${mask(to)}: ${p.event}`); }
      else { allOk = false; log.push(`Twilio error for ${mask(to)}: ${(await r.text()).slice(0, 200)}`); }
    }
    if (allOk) await env.SENT.put(key, p.event, { expirationTtl: 172800 });
  }
  return { checked: new Date().toISOString(), active: (data.features || []).length, log };
}

const numbers = env => String(env.TO_NUMBER || "").split(",").map(n => n.trim()).filter(Boolean);
const mask = n => n.slice(0, -4).replace(/\d/g, "•") + n.slice(-4);

function sms(env, to, body) {
  const form = new URLSearchParams({ To: to, Body: body });
  if (env.TWILIO_MESSAGING_SERVICE_SID) form.set("MessagingServiceSid", env.TWILIO_MESSAGING_SERVICE_SID);
  else form.set("From", env.TWILIO_FROM);
  return fetch(`https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Messages.json`, {
    method: "POST",
    headers: {
      Authorization: "Basic " + btoa(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: form,
  });
}
